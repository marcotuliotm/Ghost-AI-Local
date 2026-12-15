//! Which pages the app's windows may show. The UI has no network access (its
//! CSP allows only Tauri's IPC) and the windows may never navigate away from
//! the bundled app, so a link in a reply or a document can't open a site.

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

#[cfg(test)]
mod tests {
    use super::*;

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
}
