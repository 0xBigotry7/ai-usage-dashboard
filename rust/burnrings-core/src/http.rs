//! The local HTTP API: the request gate and the routes.
//!
//! Ported from the request handler of `collector/server.mjs`. Only programs
//! on this computer are served, under this computer's own names, and a web
//! page only when it is the dashboard's own.
//!
//! Served here: `/healthz`, `/api/usage`, `POST /api/refresh`,
//! `/api/history`, `/api/widget`, `/api/resets` (no events: detection is not
//! ported) and `/api/sources`. Known to the JavaScript collector and answered
//! here with 501: `/api/cost`, `/api/subscriptions`, `/api/export`, `/muse`.
//! Not known here (404): `/api/cloud-sync/*`, `/api/fleet/*`,
//! `/api/outbound-inspector`, `/league/*`.

use std::net::SocketAddr;
use std::sync::Arc;

use http_body_util::Full;
use hyper::body::{Bytes, Incoming};
use hyper::header::{HeaderName, HeaderValue};
use hyper::{Method, Request, Response, StatusCode};
use serde_json::{json, Value};

use crate::collector::App;
use crate::settings::read_desktop_preferences;
use crate::source::home_dir;
use crate::text::{iso, log_err, now_ms};
use crate::widget::widget_snapshot;

const MAX_REFRESH_BODY_BYTES: f64 = 65_536.0;

// What each address answers to. A known address asked the wrong way is told
// so, with the right ways, instead of "no such address".
const ROUTE_METHODS: [(&str, &str); 11] = [
    ("/muse", "GET, HEAD, POST"),
    ("/healthz", "GET, HEAD"),
    ("/api/resets", "GET, HEAD"),
    ("/api/usage", "GET, HEAD"),
    ("/api/history", "GET, HEAD"),
    ("/api/sources", "GET, HEAD"),
    ("/api/widget", "GET, HEAD"),
    ("/api/refresh", "POST"),
    ("/api/cost", "GET, HEAD"),
    ("/api/subscriptions", "GET, HEAD, POST"),
    ("/api/export", "GET, HEAD"),
];

const DESKTOP_ONLY_ROUTES: [&str; 2] = ["/api/sources", "/api/resets"];

type Answer = Response<Full<Bytes>>;

struct Reply<'a> {
    app: &'a App,
    origin: &'a str,
}

impl Reply<'_> {
    fn cors(&self, response: &mut Answer) {
        let headers = response.headers_mut();
        if !self.origin.is_empty() && self.app.config.allowed_origins.contains(self.origin) {
            if let Ok(origin) = HeaderValue::from_str(self.origin) {
                headers.insert("access-control-allow-origin", origin);
                headers.insert(
                    "access-control-allow-methods",
                    HeaderValue::from_static("GET, POST, OPTIONS"),
                );
                headers.insert(
                    "access-control-allow-headers",
                    HeaderValue::from_static("Content-Type, X-League-Local"),
                );
            }
        }
        headers.insert("vary", HeaderValue::from_static("Origin"));
    }

    fn json(&self, status: StatusCode, payload: &Value, extra: &[(&'static str, &'static str)]) -> Answer {
        let mut response = Response::new(Full::new(Bytes::from(payload.to_string())));
        *response.status_mut() = status;
        let headers = response.headers_mut();
        headers.insert(
            "content-type",
            HeaderValue::from_static("application/json; charset=utf-8"),
        );
        headers.insert("cache-control", HeaderValue::from_static("no-store"));
        headers.insert("x-content-type-options", HeaderValue::from_static("nosniff"));
        self.cors(&mut response);
        for (name, value) in extra {
            response
                .headers_mut()
                .insert(HeaderName::from_static(name), HeaderValue::from_static(value));
        }
        response
    }

    fn error(&self, status: StatusCode, code: &str) -> Answer {
        self.json(status, &json!({ "error": code }), &[])
    }
}

fn header<'a>(request: &'a Request<Incoming>, name: &str) -> &'a str {
    request
        .headers()
        .get(name)
        .and_then(|value| value.to_str().ok())
        .unwrap_or("")
}

// Stops DNS rebinding: a web page that points its own domain at 127.0.0.1
// still sends that domain as Host.
fn allowed_host_header(host: &str, port: u16) -> bool {
    let normalized = host.to_lowercase();
    ["127.0.0.1", "localhost", "[::1]"]
        .iter()
        .any(|name| normalized == format!("{name}:{port}") || (port == 80 && normalized == *name))
}

// Only programs on this computer are served, also when USAGE_HUB_HOST binds a
// wider address. The Host rule does not see to that: a caller on the network
// can send whatever Host it likes.
fn local_peer(peer: &SocketAddr) -> bool {
    let address = peer.ip().to_string();
    ["127.0.0.1", "::1", "::ffff:127.0.0.1"].contains(&address.as_str())
}

fn allowed_browser_origin(app: &App, request: &Request<Incoming>) -> bool {
    let origin = header(request, "origin");
    if !origin.is_empty() {
        return app.config.allowed_origins.contains(origin);
    }
    !header(request, "sec-fetch-site").eq_ignore_ascii_case("cross-site")
}

fn desktop_only_violation(request: &Request<Incoming>) -> bool {
    let site = header(request, "sec-fetch-site").to_lowercase();
    !header(request, "origin").is_empty() || (!site.is_empty() && site != "none")
}

/// Percent-decoding as `URLSearchParams` does it: `+` is a space, a broken
/// escape stays as it is written.
fn decode_component(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut decoded = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        let hex = |offset: usize| bytes.get(index + offset).and_then(|byte| (*byte as char).to_digit(16));
        match (bytes[index], hex(1), hex(2)) {
            (b'%', Some(high), Some(low)) => {
                decoded.push((high * 16 + low) as u8);
                index += 3;
            }
            (b'+', _, _) => {
                decoded.push(b' ');
                index += 1;
            }
            (byte, _, _) => {
                decoded.push(byte);
                index += 1;
            }
        }
    }
    String::from_utf8_lossy(&decoded).into_owned()
}

/// `url.searchParams.get(name)`: the first value of that name.
fn query_parameter(query: &str, name: &str) -> Option<String> {
    query.split('&').filter(|pair| !pair.is_empty()).find_map(|pair| {
        let (key, value) = pair.split_once('=').unwrap_or((pair, ""));
        (decode_component(key) == name).then(|| decode_component(value))
    })
}

/// `new URL(...).pathname`: `.` and `..` parts are resolved, as a browser
/// and Node do before a path is compared.
fn normalized_path(path: &str) -> String {
    let mut parts: Vec<&str> = Vec::new();
    let segments: Vec<&str> = path.split(['/', '\\']).skip(1).collect();
    let last = segments.len().saturating_sub(1);
    for (index, segment) in segments.iter().enumerate() {
        let lower = segment.to_ascii_lowercase().replace("%2e", ".");
        match lower.as_str() {
            "." => {
                if index == last {
                    parts.push("");
                }
            }
            ".." => {
                parts.pop();
                if index == last {
                    parts.push("");
                }
            }
            _ => parts.push(segment),
        }
    }
    format!("/{}", parts.join("/"))
}

/// Home folder and local paths never leave in an error message.
fn without_local_details(message: &str) -> String {
    crate::text::sanitize_error_text(message, 300, &home_dir())
}

pub async fn handle(request: Request<Incoming>, peer: SocketAddr, app: Arc<App>) -> Answer {
    let origin = header(&request, "origin").to_string();
    let reply = Reply {
        app: &app,
        origin: &origin,
    };
    if !local_peer(&peer) || !allowed_host_header(header(&request, "host"), app.config.port) {
        return reply.error(StatusCode::FORBIDDEN, "host_not_allowed");
    }
    // Not every request target is a path: a web page can send another kind.
    let uri = request.uri();
    if uri.scheme().is_some() || uri.authority().is_some() || !uri.path().starts_with('/') {
        return reply.error(StatusCode::BAD_REQUEST, "bad_request");
    }
    let path = normalized_path(uri.path());
    let query = uri.query().unwrap_or("").to_string();

    if request.method() == Method::OPTIONS {
        if !allowed_browser_origin(&app, &request)
            || (!origin.is_empty() && DESKTOP_ONLY_ROUTES.contains(&path.as_str()))
        {
            return reply.error(StatusCode::FORBIDDEN, "origin_not_allowed");
        }
        let mut response = Response::new(Full::new(Bytes::new()));
        *response.status_mut() = StatusCode::NO_CONTENT;
        reply.cors(&mut response);
        return response;
    }

    // HEAD is GET without the body, which the HTTP library leaves out by itself.
    let get = request.method() == Method::GET || request.method() == Method::HEAD;
    let post = request.method() == Method::POST;
    let refused = || reply.error(StatusCode::FORBIDDEN, "origin_not_allowed");
    match path.as_str() {
        "/api/widget" if get => {
            if !allowed_browser_origin(&app, &request) {
                return refused();
            }
            match read_desktop_preferences() {
                Ok(prefs) => {
                    let cards = app.cards_for(&prefs);
                    let widget = widget_snapshot(&cards, prefs.widget_enabled, now_ms(), prefs.language.clone());
                    reply.json(StatusCode::OK, &json!(widget), &[])
                }
                Err(message) => {
                    log_err(&format!("{} {path} failed: {message}", request.method()));
                    reply.json(
                        StatusCode::INTERNAL_SERVER_ERROR,
                        &json!({ "error": "collector_error", "message": without_local_details(&message) }),
                        &[],
                    )
                }
            }
        }
        // `ok` says that the collector runs; `state` says whether it collects.
        "/healthz" if get => reply.json(StatusCode::OK, &app.health(), &[]),
        "/api/resets" if get => {
            // Only requested by the calendar on this Mac.
            if desktop_only_violation(&request) {
                refused()
            } else if !app.history.lock().is_ok_and(|history| history.available()) {
                reply.error(StatusCode::SERVICE_UNAVAILABLE, "history_unavailable")
            } else {
                // Reset detection is not part of this build: no events.
                reply.json(StatusCode::OK, &json!({ "events": [] }), &[])
            }
        }
        "/api/usage" if get => reply.json(StatusCode::OK, &app.usage(), &[]),
        "/api/sources" if get => {
            // For the desktop app only: it names local paths, so no web page,
            // the dashboard's included, gets to read it.
            if desktop_only_violation(&request) {
                return refused();
            }
            match read_desktop_preferences() {
                Ok(prefs) => reply.json(StatusCode::OK, &app.describe_sources(&prefs), &[]),
                Err(message) => reply.json(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    &json!({ "error": "collector_error", "message": without_local_details(&message) }),
                    &[],
                ),
            }
        }
        "/api/history" if get => {
            let now = now_ms();
            if query_parameter(&query, "includeCloud").as_deref() == Some("1") && desktop_only_violation(&request) {
                return refused();
            }
            let parameter = |name: &str| query_parameter(&query, name);
            let (hours, range, since, provider) = (
                parameter("hours"),
                parameter("range"),
                parameter("since"),
                parameter("provider"),
            );
            let answer = {
                let history = app.history.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
                history
                    .query(
                        hours.as_deref(),
                        range.as_deref(),
                        since.as_deref(),
                        provider.as_deref(),
                        now,
                    )
                    .unwrap_or_else(|error| {
                        log_err(&format!("GET /api/history failed: {error}"));
                        history.empty_answer(hours.as_deref(), range.as_deref())
                    })
            };
            let mut payload = json!({ "generatedAt": iso(now) });
            if let (Some(target), Value::Object(fields)) = (payload.as_object_mut(), json!(answer)) {
                target.extend(fields);
            }
            reply.json(StatusCode::OK, &payload, &[])
        }
        "/api/refresh" if post => {
            if !allowed_browser_origin(&app, &request) {
                return refused();
            }
            if let Some(declared) = request.headers().get("content-length") {
                let length = declared.to_str().ok().and_then(|text| text.trim().parse::<f64>().ok());
                if !length.is_some_and(|length| length.is_finite() && (0.0..=MAX_REFRESH_BODY_BYTES).contains(&length))
                {
                    return reply.error_with(
                        StatusCode::PAYLOAD_TOO_LARGE,
                        "payload_too_large",
                        &[("connection", "close")],
                    );
                }
            }
            let close: &[(&str, &str)] = if request.headers().contains_key("transfer-encoding") {
                &[("connection", "close")]
            } else {
                &[]
            };
            // A refresh does not bypass a source's own clock: pressing it adds
            // no traffic at a vendor.
            app.refresh(true).await;
            reply.json(StatusCode::OK, &app.usage(), close)
        }
        "/api/cost" | "/api/export" if get => reply.error(StatusCode::NOT_IMPLEMENTED, "not_implemented"),
        "/api/subscriptions" | "/muse" if get || post => reply.error(StatusCode::NOT_IMPLEMENTED, "not_implemented"),
        _ => match ROUTE_METHODS.iter().find(|(route, _)| *route == path) {
            Some((_, allowed)) => reply.error_with(
                StatusCode::METHOD_NOT_ALLOWED,
                "method_not_allowed",
                &[("allow", allowed)],
            ),
            None => reply.error(StatusCode::NOT_FOUND, "not_found"),
        },
    }
}

impl Reply<'_> {
    fn error_with(&self, status: StatusCode, code: &str, extra: &[(&'static str, &'static str)]) -> Answer {
        self.json(status, &json!({ "error": code }), extra)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_query_parameters_as_a_browser_writes_them() {
        let query = "hours=%ZZ&since=+033658-01-01T00:00:00.000Z&provider=anti%67ravity&provider=x";
        assert_eq!(query_parameter(query, "hours").as_deref(), Some("%ZZ"));
        assert_eq!(
            query_parameter(query, "since").as_deref(),
            Some(" 033658-01-01T00:00:00.000Z")
        );
        assert_eq!(query_parameter(query, "provider").as_deref(), Some("antigravity"));
        assert_eq!(query_parameter(query, "range"), None);
    }

    #[test]
    fn resolves_dot_segments() {
        assert_eq!(normalized_path("/api/usage"), "/api/usage");
        assert_eq!(normalized_path("/api/../healthz"), "/healthz");
        assert_eq!(normalized_path("/api/./usage"), "/api/usage");
        assert_eq!(normalized_path("//"), "//");
        assert_eq!(normalized_path("/a/%2E%2e/b/.."), "/");
    }

    #[test]
    fn knows_this_machines_names() {
        assert!(allowed_host_header("LOCALHOST:4317", 4317));
        assert!(allowed_host_header("[::1]:4317", 4317));
        assert!(!allowed_host_header("127.0.0.1", 4317));
        assert!(!allowed_host_header("rebound.example:4317", 4317));
        assert!(allowed_host_header("127.0.0.1", 80));
        assert!(local_peer(&"127.0.0.1:5000".parse().expect("address")));
        assert!(!local_peer(&"192.168.1.20:5000".parse().expect("address")));
    }
}
