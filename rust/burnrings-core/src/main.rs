//! The collector process: environment, port, lock, rounds, signals.
//!
//! Ported from the top level of `collector/server.mjs`. It takes no
//! arguments; everything is environment plus files under `~/.usage-hub`.

use std::collections::HashSet;
use std::convert::Infallible;
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream, ToSocketAddrs};
use std::sync::Arc;
use std::time::Duration;

use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper_util::rt::{TokioIo, TokioTimer};
use hyper_util::server::graceful::GracefulShutdown;
use tokio::net::TcpListener;
use tokio::signal::unix::{signal, SignalKind};
use tokio::sync::mpsc;

use burnrings_core::antigravity::Antigravity;
use burnrings_core::collector::{App, Config};
use burnrings_core::history::HistoryStore;
use burnrings_core::settings::{resolve_poll_interval_ms, PrivateEnvironment};
use burnrings_core::source::{Env, Source};
use burnrings_core::text::{iso, log_err, log_out, now_ms};
use burnrings_core::{http, lock};

// How long a request that is under way gets to finish once the collector has
// been told to stop.
const SHUTDOWN_GRACE: Duration = Duration::from_millis(2_000);

fn fail(message: &str) -> ! {
    log_err(message);
    std::process::exit(1);
}

fn port_is_taken(port: u16) -> ! {
    fail(&format!(
        "Port {port} is already in use, perhaps by another program or collector. Stop that program and start again, \
         or set USAGE_HUB_PORT to move both the collector and local web dashboard."
    ));
}

fn valid_port(text: &str) -> Option<u16> {
    (!text.is_empty() && text.bytes().all(|byte| byte.is_ascii_digit()))
        .then(|| text.parse::<u16>().ok())
        .flatten()
        .filter(|port| *port >= 1)
}

/// Node's IPC channel, when a Node program started this one: a line of JSON
/// each way on an inherited socket. Says "listening", then reports when the
/// parent is gone. `/dev/fd` is used so that no raw descriptor is handled.
fn open_parent_channel(env: &Env, stop: mpsc::UnboundedSender<String>) {
    let Some(descriptor) = env
        .get("NODE_CHANNEL_FD")
        .filter(|fd| !fd.is_empty() && fd.bytes().all(|byte| byte.is_ascii_digit()))
    else {
        return;
    };
    let Ok(mut channel) = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .open(format!("/dev/fd/{descriptor}"))
    else {
        return;
    };
    let _ = channel.write_all(b"\"listening\"\n");
    std::thread::spawn(move || {
        let mut buffer = [0u8; 4096];
        loop {
            match channel.read(&mut buffer) {
                Ok(0) => break,
                Ok(_) => {}
                Err(error) if error.kind() == std::io::ErrorKind::Interrupted => {}
                Err(_) => break,
            }
        }
        let _ = stop.send("parent IPC disconnected".to_string());
    });
}

async fn serve(config: Config, base_env: Env, bind: SocketAddr) {
    let port = config.port;
    let host = config.host.clone();
    let poll_interval = Duration::from_millis(config.poll_interval_ms as u64);
    let listener = match TcpListener::bind(bind).await {
        Ok(listener) => listener,
        Err(error) => match error.kind() {
            std::io::ErrorKind::AddrInUse => port_is_taken(port),
            std::io::ErrorKind::PermissionDenied => fail(&format!(
                "Port {port} is reserved for the system. Set USAGE_HUB_PORT to one above 1023."
            )),
            std::io::ErrorKind::AddrNotAvailable => {
                fail(&format!("USAGE_HUB_HOST={host} is not an address of this computer."))
            }
            _ => fail(&format!("The collector cannot listen on {bind}: {error}")),
        },
    };
    // Opened once the collector holds its port, so a second launch on an
    // occupied port never touches or contends on ~/.usage-hub/usage.db.
    let launch_env = PrivateEnvironment::new(base_env.clone()).load();
    let mut collector_lock = lock::acquire(&launch_env).unwrap_or_else(|message| fail(&message));
    let history = HistoryStore::open(&launch_env);
    let sources: Vec<Arc<dyn Source>> = vec![Arc::new(Antigravity)];
    let app = App::new(config, sources, base_env.clone(), history);

    // The address really bound: a name such as "localhost" can mean ::1 alone.
    let bound = listener.local_addr().unwrap_or(bind);
    log_out(&format!(
        "BurnRings collector: http://{}:{port}",
        if bound.is_ipv6() {
            format!("[{}]", bound.ip())
        } else {
            bound.ip().to_string()
        }
    ));
    let (stop, mut stopping) = mpsc::unbounded_channel::<String>();
    open_parent_channel(&base_env, stop.clone());
    if !["127.0.0.1", "localhost", "::1"].contains(&host.as_str()) {
        log_err(&format!(
            "USAGE_HUB_HOST={host} does not open the collector to other computers: only this one is answered."
        ));
    }

    // Only now: a collector that cannot listen asks no vendor anything.
    {
        let app = Arc::clone(&app);
        tokio::spawn(async move { app.refresh(false).await });
    }
    {
        let app = Arc::clone(&app);
        tokio::spawn(async move {
            let mut ticks = tokio::time::interval_at(tokio::time::Instant::now() + poll_interval, poll_interval);
            loop {
                ticks.tick().await;
                let app = Arc::clone(&app);
                tokio::spawn(async move { app.refresh(false).await });
            }
        });
    }
    // A changed consent applies at once, not at the next round.
    {
        let app = Arc::clone(&app);
        tokio::spawn(async move {
            let stamp = |path: &std::path::Path| {
                std::fs::metadata(path)
                    .ok()
                    .map(|info| (info.modified().ok(), info.len()))
            };
            let mut known = stamp(app.policy.path());
            loop {
                tokio::time::sleep(Duration::from_millis(300)).await;
                let now = stamp(app.policy.path());
                if now != known {
                    known = now;
                    app.refresh(false).await;
                }
            }
        });
    }
    // The menu bar app passes its own pid. If the app is killed without the
    // chance to stop this process, the collector is re-parented; stop then, so
    // a later launch starts current code instead of adopting a stale collector.
    if let Some(owner) = base_env
        .get("USAGE_HUB_OWNER_PID")
        .and_then(|pid| pid.trim().parse::<u32>().ok())
        .filter(|pid| *pid > 1)
    {
        let stop = stop.clone();
        tokio::spawn(async move {
            loop {
                tokio::time::sleep(Duration::from_secs(5)).await;
                if std::os::unix::process::parent_id() != owner {
                    let _ = stop.send("the app that started it is gone".to_string());
                }
            }
        });
    }
    // SIGHUP too: a closed terminal would otherwise end the collector mid-write.
    for (kind, name) in [
        (SignalKind::interrupt(), "SIGINT"),
        (SignalKind::terminate(), "SIGTERM"),
        (SignalKind::hangup(), "SIGHUP"),
    ] {
        let stop = stop.clone();
        if let Ok(mut stream) = signal(kind) {
            tokio::spawn(async move {
                while stream.recv().await.is_some() {
                    let _ = stop.send(format!("received {name}"));
                }
            });
        }
    }

    let mut builder = http1::Builder::new();
    builder
        .timer(TokioTimer::new())
        .header_read_timeout(Duration::from_secs(10))
        .max_headers(100);
    let graceful = GracefulShutdown::new();
    let reason = loop {
        tokio::select! {
            reason = stopping.recv() => break reason.unwrap_or_default(),
            accepted = listener.accept() => {
                let Ok((stream, peer)) = accepted else { continue };
                let app = Arc::clone(&app);
                let service = service_fn(move |request| {
                    let app = Arc::clone(&app);
                    async move { Ok::<_, Infallible>(http::handle(request, peer, app).await) }
                });
                let connection = graceful.watch(builder.serve_connection(TokioIo::new(stream), service));
                tokio::spawn(async move {
                    let _ = connection.await;
                });
            }
        }
    };
    // The log is where a collector that is no longer there gets explained.
    log_out(&format!("Collector stopping at {}: {reason}.", iso(now_ms())));
    drop(listener);
    // Idle keep-alive connections close at once; a request under way gets the
    // grace period; asked a second time, stop now.
    tokio::select! {
        () = graceful.shutdown() => {}
        () = tokio::time::sleep(SHUTDOWN_GRACE + Duration::from_millis(250)) => {}
        _ = stopping.recv() => {}
    }
    if let Ok(mut history) = app.history.lock() {
        history.close();
    }
    collector_lock.release();
    std::process::exit(0);
}

fn main() {
    let base_env: Env = std::env::vars_os()
        .map(|(key, value)| (key.to_string_lossy().into_owned(), value.to_string_lossy().into_owned()))
        .collect();
    let trimmed = |key: &str| {
        base_env
            .get(key)
            .map(|value| value.trim())
            .filter(|value| !value.is_empty())
    };
    let host = trimmed("USAGE_HUB_HOST").unwrap_or("127.0.0.1").to_string();
    let port = match trimmed("USAGE_HUB_PORT") {
        None => 4317,
        Some(raw) => valid_port(raw).unwrap_or_else(|| {
            fail(&format!(
                "USAGE_HUB_PORT must be a port number from 1 to 65535, not \"{}\".",
                base_env.get("USAGE_HUB_PORT").map_or("", String::as_str)
            ))
        }),
    };
    let poll_interval_ms = resolve_poll_interval_ms(base_env.get("USAGE_HUB_POLL_INTERVAL_MS").map(String::as_str));
    // The dashboard's own page, on its usual port and on the one PORT moves it to.
    let mut dashboard_ports = vec![3000];
    dashboard_ports.extend(trimmed("PORT").and_then(valid_port));
    let allowed_origins: HashSet<String> = dashboard_ports
        .iter()
        .flat_map(|port| ["localhost", "127.0.0.1", "[::1]"].map(|name| format!("http://{name}:{port}")))
        .collect();

    // macOS lets one address be bound while another program holds the port on
    // every address, and from then on hands this process that program's local
    // traffic. Listening would not fail, so ask first whether anything answers.
    let probe_host = match host.as_str() {
        "0.0.0.0" => "127.0.0.1",
        "::" => "::1",
        other => other,
    };
    if let Some(address) = (probe_host, port)
        .to_socket_addrs()
        .ok()
        .and_then(|mut found| found.next())
    {
        if TcpStream::connect_timeout(&address, Duration::from_millis(1_000)).is_ok() {
            port_is_taken(port);
        }
    }
    let Some(bind) = (host.as_str(), port)
        .to_socket_addrs()
        .ok()
        .and_then(|mut found| found.next())
    else {
        fail(&format!("USAGE_HUB_HOST={host} is not a name this computer knows."));
    };
    let config = Config {
        host,
        port,
        poll_interval_ms,
        started_at: iso(now_ms()),
        allowed_origins,
    };
    let runtime = match tokio::runtime::Builder::new_current_thread().enable_all().build() {
        Ok(runtime) => runtime,
        Err(error) => fail(&format!("The collector cannot start: {error}")),
    };
    runtime.block_on(serve(config, base_env, bind));
}
