//! HTTP to the local Ollama only. The web page has no network access (its CSP
//! has no connect-src beyond Tauri's IPC); it asks the app for these requests
//! and keeps Ollama's protocol logic in TypeScript (`src/lib/ollama.ts`), as
//! the Electron main process did.
//!
//! Every URL must be local (the same rule as `isLocalOllamaUrl`): localhost,
//! *.localhost, 127.0.0.0/8 or ::1 over http(s). Redirects are not followed,
//! so a local server can't bounce a request elsewhere.

use std::io::{BufRead, BufReader};
use std::net::IpAddr;
use std::sync::atomic::{AtomicBool, Ordering};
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

fn client(timeout: Option<Duration>) -> Result<reqwest::blocking::Client, String> {
    reqwest::blocking::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .no_proxy() // the proxy is for the internet; Ollama is on this machine
        .connect_timeout(Duration::from_secs(5))
        .timeout(timeout)
        .build()
        .map_err(|e| e.to_string())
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
    if !is_local_url(url) {
        return HttpResponse::failed(REMOTE_ERROR.into());
    }
    let client = match client(timeout) {
        Ok(c) => c,
        Err(e) => return HttpResponse::failed(e),
    };
    let mut req = match method {
        "POST" => client.post(url),
        "DELETE" => client.delete(url),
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
                Ok(body) => HttpResponse { ok, status, body, error: None },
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
    if !is_local_url(url) {
        return fail(REMOTE_ERROR.into());
    }
    let client = match client(None) {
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
}
