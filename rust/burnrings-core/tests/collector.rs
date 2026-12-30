//! The collector as it really runs: its own process, on a spare port, with a
//! home folder made for the test and a shell script standing in for `agy`.
//! Nothing here contacts a vendor.

use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

use serde_json::Value;

const TABLE: &str = "printf 'Gemini Models\\tWeekly Limit Remaining\\t75%%\\t2099-01-02T21:46:48Z\\n'
printf 'Gemini Models\\tFive Hour Limit Remaining\\t89%%\\t2099-01-01T20:01:00Z\\n'
printf 'Claude and GPT Models\\tWeekly Limit Remaining\\t100%%\\t\\n'
printf 'Claude and GPT Models\\tFive Hour Limit Remaining\\t100%%\\t\\n'";

struct Collector {
    child: Child,
    port: u16,
    home: PathBuf,
}

struct Answer {
    status: u16,
    head: String,
    body: String,
}

impl Answer {
    fn json(&self) -> Value {
        serde_json::from_str(&self.body).unwrap_or_else(|error| panic!("{error}: {}", self.body))
    }

    fn header(&self, name: &str) -> Option<&str> {
        self.head.lines().find_map(|line| {
            let (key, value) = line.split_once(':')?;
            key.eq_ignore_ascii_case(name).then(|| value.trim())
        })
    }
}

fn temp_home(name: &str) -> PathBuf {
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |since| since.as_nanos());
    let home = std::env::temp_dir().join(format!("burnrings-core-it-{name}-{}-{stamp}", std::process::id()));
    std::fs::create_dir_all(home.join(".usage-hub")).expect("home");
    home
}

fn free_port() -> u16 {
    TcpListener::bind("127.0.0.1:0")
        .and_then(|probe| probe.local_addr())
        .expect("port")
        .port()
}

/// A script that records each run and then does `body`.
fn fake_agy(home: &Path, body: &str) -> PathBuf {
    let path = home.join("agy");
    let script = format!(
        "#!/bin/sh\necho \"$@\" >> \"{}\"\n{body}\n",
        home.join("agy-calls").display()
    );
    std::fs::write(&path, script).expect("script");
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).expect("mode");
    path
}

impl Collector {
    fn start(home: PathBuf, env: &[(&str, String)]) -> Collector {
        let port = free_port();
        let child = Command::new(env!("CARGO_BIN_EXE_burnrings-collector"))
            .env_clear()
            .env("HOME", &home)
            .env("PATH", "/usr/bin:/bin")
            .env("USAGE_HUB_PORT", port.to_string())
            .envs(env.iter().map(|(key, value)| (key, value)))
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("collector starts");
        let collector = Collector { child, port, home };
        let deadline = Instant::now() + Duration::from_secs(10);
        while TcpStream::connect(("127.0.0.1", port)).is_err() {
            assert!(Instant::now() < deadline, "the collector did not listen");
            std::thread::sleep(Duration::from_millis(20));
        }
        collector
    }

    fn ask_with(&self, method: &str, path: &str, headers: &[(&str, &str)]) -> Answer {
        let mut stream = TcpStream::connect(("127.0.0.1", self.port)).expect("connect");
        stream.set_read_timeout(Some(Duration::from_secs(30))).expect("timeout");
        let mut request = format!("{method} {path} HTTP/1.1\r\nConnection: close\r\n");
        if !headers.iter().any(|(name, _)| name.eq_ignore_ascii_case("host")) {
            request.push_str(&format!("Host: 127.0.0.1:{}\r\n", self.port));
        }
        for (name, value) in headers {
            request.push_str(&format!("{name}: {value}\r\n"));
        }
        request.push_str("\r\n");
        stream.write_all(request.as_bytes()).expect("send");
        let mut text = String::new();
        stream.read_to_string(&mut text).expect("answer");
        let (head, body) = text.split_once("\r\n\r\n").unwrap_or((&text, ""));
        let status = head.split(' ').nth(1).and_then(|code| code.parse().ok()).unwrap_or(0);
        Answer {
            status,
            head: head.to_string(),
            body: body.to_string(),
        }
    }

    fn ask(&self, path: &str) -> Answer {
        self.ask_with("GET", path, &[])
    }

    /// The Antigravity card, once a round has been published.
    fn card(&self) -> Value {
        let deadline = Instant::now() + Duration::from_secs(15);
        loop {
            let usage = self.ask("/api/usage").json();
            let card = usage["providers"]
                .as_array()
                .and_then(|cards| cards.iter().find(|card| card["id"] == "antigravity"));
            if let (Some(card), false) = (card, usage["generatedAt"].is_null()) {
                return card.clone();
            }
            assert!(Instant::now() < deadline, "no card: {usage}");
            std::thread::sleep(Duration::from_millis(50));
        }
    }

    fn calls(&self) -> usize {
        std::fs::read_to_string(self.home.join("agy-calls")).map_or(0, |text| text.lines().count())
    }

    /// Asks the collector to stop and returns its exit code.
    fn stop(&mut self) -> Option<i32> {
        Command::new("kill")
            .args(["-TERM", &self.child.id().to_string()])
            .status()
            .expect("kill");
        let deadline = Instant::now() + Duration::from_secs(6);
        loop {
            if let Some(status) = self.child.try_wait().expect("wait") {
                return status.code();
            }
            assert!(Instant::now() < deadline, "the collector did not stop");
            std::thread::sleep(Duration::from_millis(20));
        }
    }
}

impl Drop for Collector {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
        let _ = std::fs::remove_dir_all(&self.home);
    }
}

#[test]
fn serves_the_card_of_a_fake_agy_and_asks_it_once() {
    let home = temp_home("card");
    let agy = fake_agy(&home, TABLE);
    let mut collector = Collector::start(
        home,
        &[
            ("USAGE_HUB_PROVIDERS", "antigravity".into()),
            ("USAGE_HUB_AGY_BIN", agy.to_string_lossy().into_owned()),
            ("USAGE_HUB_ANTIGRAVITY_PLAN", "Google AI Ultra".into()),
            ("SECRET_FOR_ANOTHER_SOURCE", "must-not-reach-the-tool".into()),
        ],
    );
    let card = collector.card();
    assert_eq!(card["state"], "ready");
    assert_eq!(card["source"], "Antigravity CLI quota");
    assert_eq!(card["sourceKind"], "cli");
    assert_eq!(card["plan"], "Google AI Ultra");
    let windows: Vec<(&str, f64, Option<&str>)> = card["windows"]
        .as_array()
        .expect("windows")
        .iter()
        .map(|window| {
            (
                window["id"].as_str().unwrap_or(""),
                window["usedPercent"].as_f64().unwrap_or(-1.0),
                window["resetsAt"].as_str(),
            )
        })
        .collect();
    assert_eq!(
        windows,
        [
            ("3p_5h", 0.0, None),
            ("gemini_5h", 11.0, Some("2099-01-01T20:01:00.000Z")),
            ("3p_weekly", 0.0, None),
            ("gemini_weekly", 25.0, Some("2099-01-02T21:46:48.000Z")),
        ]
    );
    assert_eq!(card["gauge"]["pools"][0]["rings"][0]["id"], "gemini_weekly");
    assert_eq!(card["gauge"]["defaultView"], "beside");
    assert_eq!(card["tokenUsage"], Value::Null);
    assert_eq!(card["tokenEstimates"], serde_json::json!([]));

    let health = collector.ask("/healthz").json();
    assert_eq!(
        (health["ok"].as_bool(), health["state"].as_str()),
        (Some(true), Some("online"))
    );

    // A refresh does not bypass the source's clock: still one run of the tool.
    for _ in 0..3 {
        assert_eq!(collector.ask_with("POST", "/api/refresh", &[]).status, 200);
    }
    assert_eq!(collector.calls(), 1);
    assert_eq!(
        std::fs::read_to_string(collector.home.join("agy-calls"))
            .expect("calls")
            .trim(),
        "usage"
    );

    let history = collector.ask("/api/history?provider=antigravity&hours=24").json();
    assert_eq!(history["points"].as_array().map(Vec::len), Some(4));
    assert_eq!(history["bucketSeconds"], 300);
    let widget = collector.ask("/api/widget").json();
    assert_eq!(widget["pools"][0]["remaining"], 75);
    assert_eq!(collector.ask("/api/resets").json(), serde_json::json!({ "events": [] }));
    let sources = collector.ask("/api/sources").json();
    assert_eq!(sources["sources"][0]["fields"][0]["set"], true);

    assert_eq!(collector.stop(), Some(0));
    // The lock file stays; nothing was written into the log cache.
    assert!(collector.home.join(".usage-hub/collector-lock.sqlite").exists());
    assert!(!collector.home.join(".usage-hub/cache").exists());
}

#[test]
fn the_tool_gets_a_whitelisted_environment_and_its_own_folder() {
    let home = temp_home("env");
    let seen = home.join("seen-env");
    let agy = fake_agy(
        &home,
        &format!("env > \"{}\"\npwd >> \"{}\"\n{TABLE}", seen.display(), seen.display()),
    );
    let collector = Collector::start(
        home,
        &[
            ("USAGE_HUB_PROVIDERS", "antigravity".into()),
            ("USAGE_HUB_AGY_BIN", agy.to_string_lossy().into_owned()),
            ("OPENAI_ADMIN_KEY", "must-not-reach-the-tool".into()),
            ("LANG", "en_US.UTF-8".into()),
        ],
    );
    collector.card();
    let env = std::fs::read_to_string(&seen).expect("env");
    assert!(env.contains("LANG=en_US.UTF-8"), "{env}");
    assert!(
        !env.contains("must-not-reach-the-tool") && !env.contains("USAGE_HUB_"),
        "{env}"
    );
}

#[test]
fn a_missing_sign_in_a_wrong_path_and_a_failure_each_have_their_card() {
    let cases: [(&str, &str, &str, &str); 3] = [
        (
            "echo 'Please sign in to continue.'",
            "auth_error",
            "Open agy to finish signing in before the next refresh.",
            "false",
        ),
        (
            "echo 'boom at /Users/someone/secret for a@b.example' >&2; exit 3",
            "error",
            "agy usage failed: boom at [path] for [account]",
            "true",
        ),
        (
            "echo 'Welcome'",
            "error",
            "agy usage did not report any quota limits.",
            "true",
        ),
    ];
    for (body, state, message, retryable) in cases {
        let home = temp_home("errors");
        let agy = fake_agy(&home, body);
        let collector = Collector::start(
            home,
            &[
                ("USAGE_HUB_PROVIDERS", "antigravity".into()),
                ("USAGE_HUB_AGY_BIN", agy.to_string_lossy().into_owned()),
            ],
        );
        let card = collector.card();
        assert_eq!(
            (card["state"].as_str(), card["message"].as_str()),
            (Some(state), Some(message))
        );
        assert_eq!(card["retryable"].to_string(), retryable);
        assert_eq!(card["windows"], serde_json::json!([]));
        // A failure is tried once more after three seconds; a sign-in is not.
        assert_eq!(collector.calls(), if state == "error" { 2 } else { 1 });
    }
    let home = temp_home("no-program");
    let missing = home.join("not-there").to_string_lossy().into_owned();
    let collector = Collector::start(
        home,
        &[
            ("USAGE_HUB_PROVIDERS", "antigravity".into()),
            ("USAGE_HUB_AGY_BIN", missing),
        ],
    );
    let card = collector.card();
    assert_eq!(card["state"], "needs_configuration");
    assert_eq!(
        card["message"],
        "USAGE_HUB_AGY_BIN does not point to a program that can be run."
    );
}

#[test]
fn a_status_line_snapshot_is_read_without_running_anything() {
    let home = temp_home("passive");
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .expect("clock")
        .as_millis() as i64;
    let snapshot = serde_json::json!({ "version": 1, "capturedAt": now - 30_000, "limits": {
        "gemini_5h": { "remaining": 1, "resetMs": null },
        "gemini_weekly": { "remaining": 0.4, "resetMs": now + 3 * 86_400_000 },
    }});
    std::fs::write(home.join(".usage-hub/antigravity-quota.json"), snapshot.to_string()).expect("snapshot");
    // No list and no executable: the source is found by its file.
    let collector = Collector::start(home, &[]);
    let card = collector.card();
    assert_eq!(card["source"], "Antigravity CLI status line");
    assert_eq!(card["sourceKind"], "local_cache");
    assert_eq!(card["windows"][1]["usedPercent"], 60);
    assert_eq!(collector.calls(), 0);
}

#[test]
fn the_request_gate_answers_as_the_javascript_collector_does() {
    let mut collector = Collector::start(temp_home("gate"), &[("PORT", "3456".into())]);
    let port = collector.port;
    assert_eq!(
        collector
            .ask_with("GET", "/api/usage", &[("Host", &format!("rebound.example:{port}"))])
            .status,
        403
    );
    let allowed = collector.ask_with("GET", "/api/usage", &[("Origin", "http://localhost:3456")]);
    assert_eq!(
        allowed.header("access-control-allow-origin"),
        Some("http://localhost:3456")
    );
    assert_eq!(allowed.header("vary"), Some("Origin"));
    assert_eq!(allowed.header("cache-control"), Some("no-store"));
    let elsewhere = collector.ask_with("GET", "/api/usage", &[("Origin", "https://evil.example")]);
    assert_eq!(
        (elsewhere.status, elsewhere.header("access-control-allow-origin")),
        (200, None)
    );
    assert_eq!(
        collector
            .ask_with("POST", "/api/refresh", &[("Origin", "https://evil.example")])
            .status,
        403
    );
    assert_eq!(
        collector
            .ask_with("GET", "/api/sources", &[("Origin", "http://localhost:3000")])
            .status,
        403
    );
    assert_eq!(
        collector
            .ask_with("GET", "/api/resets", &[("Sec-Fetch-Site", "Same-Origin")])
            .status,
        403
    );
    assert_eq!(
        collector
            .ask_with("OPTIONS", "/api/usage", &[("Origin", "http://[::1]:3456")])
            .status,
        204
    );
    let wrong = collector.ask("/api/refresh");
    assert_eq!((wrong.status, wrong.header("allow")), (405, Some("POST")));
    assert_eq!(
        collector.ask_with("DELETE", "/api/usage", &[]).header("allow"),
        Some("GET, HEAD")
    );
    assert_eq!(collector.ask("/api/nothing").status, 404);
    let head = collector.ask_with("HEAD", "/healthz", &[]);
    assert_eq!((head.status, head.body.as_str()), (200, ""));
    assert_eq!(
        collector
            .ask_with("POST", "/api/refresh", &[("Content-Length", "99999999")])
            .status,
        413
    );
    // Before a first card there is nothing to publish; the collector says so.
    let usage = collector.ask("/api/usage").json();
    assert_eq!(usage["collector"]["pollIntervalMs"], 60_000);

    // A second collector on the same port stops before touching a database.
    let second_home = temp_home("second");
    let second = Command::new(env!("CARGO_BIN_EXE_burnrings-collector"))
        .env_clear()
        .env("HOME", &second_home)
        .env("USAGE_HUB_PORT", port.to_string())
        .output()
        .expect("second");
    assert_eq!(second.status.code(), Some(1));
    assert!(String::from_utf8_lossy(&second.stderr).starts_with(&format!("Port {port} is already in use")));
    assert!(!second_home.join(".usage-hub/usage.db").exists());
    std::fs::remove_dir_all(second_home).ok();

    let started = Instant::now();
    assert_eq!(collector.stop(), Some(0));
    assert!(started.elapsed() < Duration::from_secs(1));
}

#[test]
fn a_port_that_cannot_be_one_stops_the_collector_with_a_sentence() {
    let output = Command::new(env!("CARGO_BIN_EXE_burnrings-collector"))
        .env_clear()
        .env("HOME", std::env::temp_dir())
        .env("USAGE_HUB_PORT", "abc")
        .output()
        .expect("runs");
    assert_eq!(output.status.code(), Some(1));
    assert_eq!(
        String::from_utf8_lossy(&output.stderr),
        "USAGE_HUB_PORT must be a port number from 1 to 65535, not \"abc\".\n"
    );
}
