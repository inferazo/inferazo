//! The desktop flag the server's web app sees: `window.__INFERAZO_DESKTOP__` on the selected server's pages only.
//! It exposes four calls (info, pair, status, openSettings), and the IPC behind them is allowed only for that
//! server's origin (a capability added at run time) and checked again in each command (the page's origin must be the
//! selected server's). Approving This computer requests is never reachable from here: that is the app's own window.

/// The commands the server's pages may call (the remote capability lists exactly these).
pub const REMOTE_COMMANDS: &[&str] =
    &["desktop_info", "desktop_pair", "desktop_status", "open_desktop_settings", "open_in_browser"];

pub fn init_script(origin: &str, version: &str, platform: &str) -> String {
    let o = serde_json::to_string(origin).unwrap();
    let v = serde_json::to_string(version).unwrap();
    let p = serde_json::to_string(platform).unwrap();
    format!(
        r#"(function () {{
  if (location.origin !== {o} || window.__INFERAZO_DESKTOP__) return;
  var call = function (cmd, args) {{
    var t = window.__TAURI_INTERNALS__;
    return t ? t.invoke(cmd, args || {{}}) : Promise.reject(new Error("desktop bridge unavailable"));
  }};
  window.__INFERAZO_DESKTOP__ = Object.freeze({{
    version: {v},
    platform: {p},
    server: {o},
    info: function () {{ return call("desktop_info"); }},
    status: function () {{ return call("desktop_status"); }},
    pair: function (code) {{ return call("desktop_pair", {{ code: String(code) }}); }},
    openSettings: function () {{ return call("open_desktop_settings"); }},
    openInBrowser: function (path) {{ return call("open_in_browser", {{ path: String(path) }}); }}
  }});
  document.documentElement.setAttribute("data-desktop", "1");
}})();"#
    )
}

/// Is this page (its URL) the selected server's? Bridge commands refuse every other origin.
pub fn same_origin(page: &url::Url, server: &str) -> bool {
    page.origin().ascii_serialization() == server
}

/// `open_in_browser`: a path on the server's own origin only (the desktop sign-in page, /sign-in/desktop?h=...), never
/// another site, so a server page cannot make the app open arbitrary addresses.
pub fn browser_url(server: &str, path: &str) -> Option<url::Url> {
    if !path.starts_with('/') || path.starts_with("//") || path.contains('\\') {
        return None;
    }
    let u = url::Url::parse(&format!("{server}{path}")).ok()?;
    same_origin(&u, server).then_some(u)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn script_is_bound_to_the_origin_and_escaped() {
        let s = init_script("https://a.example.com", "0.1.0", "macos-aarch64");
        assert!(s.contains(r#"location.origin !== "https://a.example.com""#));
        assert!(s.contains("Object.freeze"));
        let evil = init_script("https://a\"};alert(1)//", "0", "x");
        assert!(evil.contains(r#""https://a\"};alert(1)//""#));
    }

    #[test]
    fn opens_only_the_servers_own_pages() {
        let s = "https://a.example.com";
        assert_eq!(
            browser_url(s, "/sign-in/desktop?h=abc").unwrap().as_str(),
            "https://a.example.com/sign-in/desktop?h=abc"
        );
        assert!(browser_url(s, "https://evil.net/").is_none());
        assert!(browser_url(s, "//evil.net/").is_none());
        assert!(browser_url(s, "/\\evil.net").is_none());
        assert!(browser_url(s, "@evil.net/").is_none());
        assert!(browser_url(s, ".evil.net/").is_none());
    }

    #[test]
    fn checks_origins() {
        let u = url::Url::parse("https://a.example.com/settings/approvals").unwrap();
        assert!(same_origin(&u, "https://a.example.com"));
        assert!(!same_origin(&u, "https://b.example.com"));
        let evil = url::Url::parse("https://a.example.com.evil.net/").unwrap();
        assert!(!same_origin(&evil, "https://a.example.com"));
    }
}
