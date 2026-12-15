//! HTTP to the local Ollama only. The web page has no network access (its CSP
//! has no connect-src beyond Tauri's IPC); it asks the app for these requests
//! and keeps Ollama's protocol logic in TypeScript (`src/lib/ollama.ts`), as
//! the Electron main process did.
//!
//! Every URL must be local (the same rule as `isLocalOllamaUrl`): localhost,
//! *.localhost, 127.0.0.0/8 or ::1 over http(s). Redirects are not followed,
//! so a local server can't bounce a request elsewhere, and host names are
//! pinned to the loopback addresses (no DNS lookup, so a resolver or a hosts
//! file can't send "localhost" to another machine).
//!
//! The local Ollama itself can reach the internet (cloud models, pulls), so
//! only the endpoints Ghost AI needs are allowed (`check_ollama`), and requests
//! for cloud models are refused here too, not only in the UI.

use std::collections::HashSet;
use std::io::{BufRead, BufReader};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::Duration;

use serde::Serialize;

pub const REMOTE_ERROR: &str =
    "Ghost AI only talks to a local Ollama (localhost, 127.0.0.1 or ::1). Remote servers are blocked so your data never leaves this computer.";

pub fn is_local_url(raw: &str) -> bool {
    let Ok(url) = url::Url::parse(raw) else { return false };
    if !matches!(url.scheme(), "http" | "https") || !url.username().is_empty() || url.password().is_some() {
        return false;
    }
    match url.host() {
        Some(url::Host::Domain(d)) => {
            let d = d.to_ascii_lowercase();
            d == "localhost" || d.ends_with(".localhost")
        }
        Some(url::Host::Ipv4(ip)) => IpAddr::V4(ip).is_loopback(),
        Some(url::Host::Ipv6(ip)) => IpAddr::V6(ip).is_loopback(),
        None => false,
    }
}

pub const ENDPOINT_ERROR: &str = "Ghost AI only uses Ollama's chat, embedding and model-list endpoints.";

pub const CLOUD_ERROR: &str =
    "Cloud models run on ollama.com, not on this machine, so Ghost AI blocks them. Pick a local model.";

/// The Ollama endpoints Ghost AI calls. Everything else (pull, push, create,
/// copy, delete, web search…) is refused: some of them reach the internet.
const OLLAMA_ENDPOINTS: &[(&str, &str)] = &[("GET", "/api/tags"), ("GET", "/api/version"), ("POST", "/api/chat"), ("POST", "/api/embed")];

/// Cloud models seen in the last /api/tags (marked with remote_host/remote_model)
static CLOUD_MODELS: Mutex<Option<HashSet<String>>> = Mutex::new(None);

/// Cloud models (e.g. "qwen3.5:397b-cloud", "glm-5:cloud") are proxied by the
/// local Ollama to ollama.com.
pub fn is_cloud_model_name(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    lower.ends_with(":cloud") || lower.ends_with("-cloud")
}

fn is_known_cloud_model(name: &str) -> bool {
    is_cloud_model_name(name) || CLOUD_MODELS.lock().unwrap().as_ref().is_some_and(|set| set.contains(name))
}

/// Remember which models of a /api/tags response are cloud models
fn record_tags(body: &str) {
    let Ok(json) = serde_json::from_str::<serde_json::Value>(body) else { return };
    let Some(models) = json.get("models").and_then(|m| m.as_array()) else { return };
    let cloud = models
        .iter()
        .filter(|m| {
            let remote = |k: &str| m.get(k).is_some_and(|v| v.as_str().is_some_and(|s| !s.is_empty()));
            let name = m.get("name").and_then(|n| n.as_str()).unwrap_or("");
            remote("remote_host") || remote("remote_model") || is_cloud_model_name(name)
        })
        .filter_map(|m| m.get("name").and_then(|n| n.as_str()).map(str::to_string))
        .collect();
    *CLOUD_MODELS.lock().unwrap() = Some(cloud);
}

/// Allowed only when the URL is local, the endpoint is one Ghost AI uses and
/// the model (for POSTs) runs on this machine.
pub fn check_ollama(raw_url: &str, method: &str, body: Option<&str>) -> Result<(), &'static str> {
    if !is_local_url(raw_url) {
        return Err(REMOTE_ERROR);
    }
    let url = url::Url::parse(raw_url).map_err(|_| REMOTE_ERROR)?;
    let path = url.path().trim_end_matches('/');
    if url.query().is_some() || !OLLAMA_ENDPOINTS.iter().any(|(m, p)| *m == method && path.ends_with(p)) {
        return Err(ENDPOINT_ERROR);
    }
    if method == "POST" {
        let model = body
            .and_then(|b| serde_json::from_str::<serde_json::Value>(b).ok())
            .and_then(|j| j.get("model").and_then(|m| m.as_str()).map(str::to_string))
            .ok_or(ENDPOINT_ERROR)?;
        if is_known_cloud_model(&model) {
            return Err(CLOUD_ERROR);
        }
    }
    Ok(())
}

fn client(url: &str, timeout: Option<Duration>) -> Result<reqwest::blocking::Client, String> {
    let mut builder = reqwest::blocking::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .no_proxy() // the proxy is for the internet; Ollama is on this machine
        .referer(false)
        .connect_timeout(Duration::from_secs(5))
        .timeout(timeout);
    // A host name (localhost, *.localhost) goes straight to loopback: no DNS
    let parsed = url::Url::parse(url).map_err(|e| e.to_string())?;
    if let Some(url::Host::Domain(domain)) = parsed.host() {
        let port = parsed.port_or_known_default().unwrap_or(80);
        let loopback = [
            SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), port),
            SocketAddr::new(IpAddr::V6(Ipv6Addr::LOCALHOST), port),
        ];
        builder = builder.resolve_to_addrs(domain, &loopback);
    }
    builder.build().map_err(|e| e.to_string())
}

/// Pages the app's windows may show: the bundled UI (tauri://localhost on
/// macOS, http(s)://tauri.localhost elsewhere), about:blank, and in a debug
/// build the Vite dev server on 127.0.0.1:5174.
pub fn is_app_page(url: &url::Url, dev: bool) -> bool {
    match url.scheme() {
        "tauri" => url.host_str() == Some("localhost"),
        "about" => url.path() == "blank",
        "http" | "https" => {
            let host = url.host_str().unwrap_or("");
            (host == "tauri.localhost" && url.port().is_none())
                || (dev && url.scheme() == "http" && matches!(host, "127.0.0.1" | "localhost") && url.port() == Some(5174))
        }
        _ => false,
    }
}

#[derive(Debug, Serialize)]
pub struct HttpResponse {
    pub ok: bool,
    pub status: u16,
    pub body: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

impl HttpResponse {
    fn failed(error: String) -> Self {
        Self { ok: false, status: 0, body: String::new(), error: Some(error) }
    }
}

/// One request; the whole body comes back as text.
pub fn request(url: &str, method: &str, body: Option<String>, timeout: Option<Duration>) -> HttpResponse {
    let method = method.to_ascii_uppercase();
    if let Err(e) = check_ollama(url, &method, body.as_deref()) {
        return HttpResponse::failed(e.into());
    }
    let client = match client(url, timeout) {
        Ok(c) => c,
        Err(e) => return HttpResponse::failed(e),
    };
    let mut req = match method.as_str() {
        "POST" => client.post(url),
        _ => client.get(url),
    };
    if let Some(body) = body {
        req = req.header("Content-Type", "application/json").body(body);
    }
    match req.send() {
        Ok(res) => {
            let status = res.status().as_u16();
            let ok = res.status().is_success();
            match res.text() {
                Ok(body) => {
                    if ok && url::Url::parse(url).is_ok_and(|u| u.path().trim_end_matches('/').ends_with("/api/tags")) {
                        record_tags(&body);
                    }
                    HttpResponse { ok, status, body, error: None }
                }
                Err(e) => HttpResponse::failed(e.to_string()),
            }
        }
        Err(e) => HttpResponse::failed(e.to_string()),
    }
}

#[derive(Debug, Serialize)]
pub struct StreamResponse {
    pub ok: bool,
    pub status: u16,
    /// the body of a non-2xx response (Ollama's error message)
    pub body: String,
    pub aborted: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// POST `body` and hand each line of the response to `on_line` as it arrives
/// (Ollama streams newline-delimited JSON). Stops when `cancel` is set.
pub fn stream_lines(url: &str, body: String, cancel: &AtomicBool, mut on_line: impl FnMut(String)) -> StreamResponse {
    let fail = |error: String| StreamResponse { ok: false, status: 0, body: String::new(), aborted: false, error: Some(error) };
    if let Err(e) = check_ollama(url, "POST", Some(&body)) {
        return fail(e.into());
    }
    let client = match client(url, None) {
        Ok(c) => c,
        Err(e) => return fail(e),
    };
    let res = match client.post(url).header("Content-Type", "application/json").body(body).send() {
        Ok(r) => r,
        Err(e) => return fail(e.to_string()),
    };
    let status = res.status().as_u16();
    if !res.status().is_success() {
        let body = res.text().unwrap_or_default();
        return StreamResponse { ok: false, status, body, aborted: false, error: None };
    }
    let mut reader = BufReader::new(res);
    let mut buf = Vec::new();
    loop {
        if cancel.load(Ordering::Relaxed) {
            // dropping the response closes the connection: Ollama stops generating
            return StreamResponse { ok: true, status, body: String::new(), aborted: true, error: None };
        }
        buf.clear();
        match reader.read_until(b'\n', &mut buf) {
            Ok(0) => break,
            Ok(_) => {
                let line = String::from_utf8_lossy(&buf).trim_end().to_string();
                if !line.is_empty() {
                    on_line(line);
                }
            }
            Err(e) => {
                if cancel.load(Ordering::Relaxed) {
                    return StreamResponse { ok: true, status, body: String::new(), aborted: true, error: None };
                }
                return StreamResponse { ok: false, status, body: String::new(), aborted: false, error: Some(e.to_string()) };
            }
        }
    }
    StreamResponse { ok: true, status, body: String::new(), aborted: cancel.load(Ordering::Relaxed), error: None }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_local_urls() {
        for ok in [
            "http://localhost:11434",
            "http://LOCALHOST:11434/api/tags",
            "http://ollama.localhost:11434",
            "http://127.0.0.1:11434",
            "http://127.8.9.10",
            "https://[::1]:11434/api/chat",
        ] {
            assert!(is_local_url(ok), "{ok}");
        }
        for bad in [
            "http://example.com",
            "http://localhost.example.com",
            "http://10.0.0.2:11434",
            "http://192.168.1.5:11434",
            "ftp://localhost",
            "http://user:pw@localhost:11434",
            "file:///etc/passwd",
            "not a url",
        ] {
            assert!(!is_local_url(bad), "{bad}");
        }
    }

    #[test]
    fn remote_requests_never_leave() {
        let res = request("http://example.com/api/tags", "GET", None, None);
        assert!(!res.ok);
        assert_eq!(res.error.as_deref(), Some(REMOTE_ERROR));
        let cancel = AtomicBool::new(false);
        let s = stream_lines("http://example.com/api/chat", "{}".into(), &cancel, |_| panic!("no lines"));
        assert_eq!(s.error.as_deref(), Some(REMOTE_ERROR));
    }

    #[test]
    fn only_the_endpoints_ghost_ai_uses() {
        let chat = Some(r#"{"model":"gemma4:latest","messages":[]}"#);
        assert_eq!(check_ollama("http://localhost:11434/api/tags", "GET", None), Ok(()));
        assert_eq!(check_ollama("http://localhost:11434/api/chat", "POST", chat), Ok(()));
        assert_eq!(check_ollama("http://localhost:11434/api/embed", "POST", Some(r#"{"model":"nomic-embed-text","input":[]}"#)), Ok(()));
        for (url, method, body) in [
            ("http://localhost:11434/api/pull", "POST", Some(r#"{"model":"llama3"}"#)),
            ("http://localhost:11434/api/push", "POST", Some(r#"{"model":"me/x"}"#)),
            ("http://localhost:11434/api/create", "POST", Some(r#"{"model":"x"}"#)),
            ("http://localhost:11434/api/delete", "DELETE", Some(r#"{"model":"x"}"#)),
            ("http://localhost:11434/api/web_search", "POST", Some(r#"{"model":"x"}"#)),
            ("http://localhost:11434/api/chat", "GET", None),
            ("http://localhost:11434/api/tags?x=1", "GET", None),
            ("http://localhost:11434/api/chat", "POST", Some("{}")),
        ] {
            assert_eq!(check_ollama(url, method, body), Err(ENDPOINT_ERROR), "{method} {url}");
        }
    }

    #[test]
    fn windows_only_show_the_app() {
        let page = |s: &str, dev| is_app_page(&url::Url::parse(s).unwrap(), dev);
        assert!(page("tauri://localhost/index.html", false));
        assert!(page("http://tauri.localhost/", false));
        assert!(page("about:blank", false));
        assert!(page("http://127.0.0.1:5174/", true));
        assert!(!page("http://127.0.0.1:5174/", false));
        for bad in ["https://example.com/", "http://tauri.localhost.evil.com/", "file:///etc/passwd", "http://127.0.0.1:11434/", "tauri://evil/"] {
            assert!(!page(bad, true), "{bad}");
        }
    }

    #[test]
    fn cloud_models_are_refused() {
        for model in ["qwen3.5:397b-cloud", "glm-5:cloud", "GPT-OSS:120B-CLOUD"] {
            let body = format!(r#"{{"model":"{model}","messages":[]}}"#);
            assert_eq!(check_ollama("http://localhost:11434/api/chat", "POST", Some(&body)), Err(CLOUD_ERROR), "{model}");
        }
        // A cloud model with an ordinary name, marked by /api/tags
        record_tags(r#"{"models":[{"name":"mymodel:latest","remote_host":"https://ollama.com:443"},{"name":"gemma4:latest"}]}"#);
        let body = r#"{"model":"mymodel:latest","messages":[]}"#;
        assert_eq!(check_ollama("http://localhost:11434/api/chat", "POST", Some(body)), Err(CLOUD_ERROR));
        assert_eq!(check_ollama("http://localhost:11434/api/chat", "POST", Some(r#"{"model":"gemma4:latest"}"#)), Ok(()));
    }
}
