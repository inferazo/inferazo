//! Saved servers and desktop settings (servers.json in the app's config folder).
//!
//! The file holds only what is safe to keep in plain text: each server's name, address and kind, which one is
//! selected, and the desktop switches. Anything secret (custom headers such as a Cloudflare Access service token,
//! the Inferazo Connect device token) lives in the OS keychain (keychain.rs), keyed by the server's id.

use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use url::Url;

pub const CLOUD_URL: &str = "https://app.inferazo.com";
/// Where choosing Inferazo Cloud lands the first time: sign up or sign in, create the workspace, then the plan page
/// (apps/web, docs/cloud.md). Later starts open the server's root.
pub const CLOUD_START_PATH: &str = "/cloud/start";

/// The page the window opens for a server just added: Inferazo Cloud's start page, else the server's root.
pub fn first_page(kind: ServerKind, origin: &str) -> String {
    match kind {
        ServerKind::Cloud => format!("{origin}{CLOUD_START_PATH}"),
        _ => origin.to_string(),
    }
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ServerKind {
    /// Inferazo Cloud (app.inferazo.com).
    Cloud,
    /// An Inferazo install on this computer (docker compose in its infra/ folder).
    Local,
    /// A server you or your team already run.
    Existing,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct Server {
    pub id: String,
    pub name: String,
    /// The origin only (https://host[:port]); paths are dropped.
    pub url: String,
    pub kind: ServerKind,
    /// Whether custom headers are saved for it (their values are in the keychain).
    #[serde(default)]
    pub has_headers: bool,
    /// For Local: the folder holding infra/docker-compose.onprem.yml.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub local_dir: Option<String>,
    /// Inferazo Connect: paired here (the token is in the keychain), or removed in the server's Settings (then the
    /// app does not pair again on its own; the person clicks Connect).
    #[serde(default)]
    pub connect: ConnectState,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ConnectState {
    #[default]
    NotPaired,
    Paired,
    Removed,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct Settings {
    /// "Open files and run tasks here": off until the person switches it on. Each request still asks.
    #[serde(default)]
    pub this_computer: bool,
    #[serde(default)]
    pub open_at_login: bool,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct Store {
    #[serde(default)]
    pub servers: Vec<Server>,
    #[serde(default)]
    pub selected: Option<String>,
    #[serde(default)]
    pub settings: Settings,
}

impl Store {
    pub fn load(path: &Path) -> Store {
        let mut s: Store = std::fs::read_to_string(path)
            .ok()
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_default();
        s.rename_old_names();
        s
    }

    /// 0.1.2 saved the hosted server under its address, "app.inferazo.com"; it is called "Inferazo Cloud" again.
    fn rename_old_names(&mut self) {
        for sv in self.servers.iter_mut().filter(|s| s.kind == ServerKind::Cloud && s.name == "app.inferazo.com") {
            sv.name = "Inferazo Cloud".into();
        }
    }

    pub fn save(&self, path: &Path) -> std::io::Result<()> {
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir)?;
        }
        let tmp = path.with_extension("json.tmp");
        std::fs::write(&tmp, serde_json::to_vec_pretty(self).expect("serialise"))?;
        std::fs::rename(tmp, path)
    }

    pub fn selected(&self) -> Option<&Server> {
        let id = self.selected.as_deref()?;
        self.servers.iter().find(|s| s.id == id)
    }

    pub fn get(&self, id: &str) -> Option<&Server> {
        self.servers.iter().find(|s| s.id == id)
    }

    pub fn get_mut(&mut self, id: &str) -> Option<&mut Server> {
        self.servers.iter_mut().find(|s| s.id == id)
    }

    /// Add a server, or return the existing one with the same address (one entry per address).
    pub fn upsert(&mut self, name: &str, url: &str, kind: ServerKind) -> Server {
        if let Some(s) = self.servers.iter().find(|s| s.url == url) {
            return s.clone();
        }
        let s = Server {
            id: new_id(),
            name: clean_name(name, url),
            url: url.to_string(),
            kind,
            has_headers: false,
            local_dir: None,
            connect: ConnectState::NotPaired,
        };
        self.servers.push(s.clone());
        s
    }

    /// Forget a server: it leaves the list; when it was selected, the next one (if any) is.
    pub fn forget(&mut self, id: &str) -> Option<Server> {
        let i = self.servers.iter().position(|s| s.id == id)?;
        let gone = self.servers.remove(i);
        if self.selected.as_deref() == Some(id) {
            self.selected = self.servers.first().map(|s| s.id.clone());
        }
        Some(gone)
    }
}

pub fn new_id() -> String {
    use rand::Rng;
    let n: u64 = rand::thread_rng().gen();
    format!("s{n:016x}")
}

fn clean_name(name: &str, url: &str) -> String {
    let n: String = name.trim().chars().take(60).collect();
    if !n.is_empty() {
        return n;
    }
    Url::parse(url)
        .ok()
        .and_then(|u| u.host_str().map(str::to_string))
        .unwrap_or_else(|| url.to_string())
}

fn is_loopback(host: &str) -> bool {
    matches!(host, "localhost" | "127.0.0.1" | "[::1]" | "::1")
}

/// An address inside the office network: a private, shared-address (Tailscale and other carrier-grade NAT, 100.64/10)
/// or unique-local IPv6 address, a `.local` name or a one-word name ("inferazo-server"). Plain http is allowed only to
/// these. Rakazo and OpenMausBot draw the same line (Dec 2026): most small offices have no certificates, and the
/// browser already works there over plain http. Other internal names (.lan, .ts.net) are left out: macOS blocks plain
/// http to them in the window, so the person is told to use the IP address or https.
pub fn is_office_host(u: &Url) -> bool {
    match u.host() {
        Some(url::Host::Ipv4(ip)) => {
            let [a, b, ..] = ip.octets();
            ip.is_loopback() || ip.is_private() || (a == 100 && (64..=127).contains(&b))
        }
        Some(url::Host::Ipv6(ip)) => ip.is_loopback() || (ip.segments()[0] & 0xfe00) == 0xfc00,
        Some(url::Host::Domain(d)) => {
            let d = d.trim_end_matches('.').to_ascii_lowercase();
            is_loopback(&d) || d.ends_with(".local") || (!d.is_empty() && !d.contains('.'))
        }
        None => false,
    }
}

/// Plain http to another machine (an office server): it works, but nothing on the way is encrypted.
pub fn is_office_http(origin: &str) -> bool {
    Url::parse(origin)
        .map(|u| u.scheme() == "http" && !u.host_str().map(is_loopback).unwrap_or(false))
        .unwrap_or(false)
}

/// What the app says next to such a server.
pub const OFFICE_HTTP_NOTE: &str = "Office network, not encrypted";

/// A server address as typed ("inferazo.example.com", "https://x.y/path") -> its origin. https, or plain http to this
/// computer itself (a local install) or to an office network address (is_office_host).
pub fn normalize_url(raw: &str) -> Result<String, String> {
    let t = raw.trim();
    if t.is_empty() {
        return Err("Type the server's address".into());
    }
    let with_scheme = if t.contains("://") { t.to_string() } else { format!("https://{t}") };
    let u = Url::parse(&with_scheme).map_err(|_| "That is not a web address".to_string())?;
    let host = u.host_str().ok_or("That is not a web address")?.to_string();
    match u.scheme() {
        "https" => {}
        "http" if is_loopback(&host) || is_office_host(&u) => {}
        "http" => {
            return Err(
                "Use https://. Plain http works only for an office network address, such as http://192.168.1.20:3000"
                    .into(),
            )
        }
        _ => return Err("The address must start with https://".into()),
    }
    if !u.username().is_empty() || u.password().is_some() {
        return Err("Leave the user name and password out of the address".into());
    }
    let origin = u.origin().ascii_serialization();
    Ok(origin)
}

/// Header names a person may not set: they would break or hijack the connection.
const RESERVED: &[&str] = &[
    "host",
    "content-length",
    "content-type",
    "connection",
    "transfer-encoding",
    "upgrade",
    "cookie",
    // The app's own calls carry the device token in Authorization (Inferazo Connect, This computer).
    "authorization",
];

/// "Name: value" per line (blank lines and lines starting with # are skipped) -> pairs, or the first problem.
/// For a proxy in front of the server, e.g. `CF-Access-Client-Id: ...` and `CF-Access-Client-Secret: ...`.
pub fn parse_headers(text: &str) -> Result<Vec<(String, String)>, String> {
    let mut out: Vec<(String, String)> = Vec::new();
    for (i, line) in text.lines().enumerate() {
        let l = line.trim();
        if l.is_empty() || l.starts_with('#') {
            continue;
        }
        let (name, value) = l
            .split_once(':')
            .ok_or_else(|| format!("Line {}: write it as Name: value", i + 1))?;
        let name = name.trim();
        let value = value.trim();
        if name.is_empty() || !name.bytes().all(|b| b.is_ascii_alphanumeric() || b"-_".contains(&b)) {
            return Err(format!("Line {}: a header name has only letters, digits and -", i + 1));
        }
        if RESERVED.contains(&name.to_ascii_lowercase().as_str()) {
            return Err(format!("Line {}: {name} cannot be set here", i + 1));
        }
        if value.is_empty() || value.len() > 4096 || value.chars().any(|c| c.is_control()) {
            return Err(format!("Line {}: give {name} a value on one line", i + 1));
        }
        if out.iter().any(|(n, _)| n.eq_ignore_ascii_case(name)) {
            return Err(format!("Line {}: {name} is there twice", i + 1));
        }
        out.push((name.to_string(), value.to_string()));
    }
    if out.len() > 20 {
        return Err("At most 20 headers".into());
    }
    Ok(out)
}

/// A pairing link from the server's Settings (izp1.<base64url {"a": app address, "c": code}>), bare or inside
/// `inferazo-connect pair izp1...` or `inferazo://pair?code=izp1...` -> the server origin and the code to send.
pub struct PairingLink {
    pub app: String,
    /// The code inside (what POST /api/connect/pair takes).
    pub code: String,
}

pub fn parse_pairing_link(text: &str) -> Result<PairingLink, String> {
    use base64::Engine;
    let t = text.trim();
    let code = t
        .split(|c: char| c.is_whitespace() || c == '=' || c == '&' || c == '?')
        .find(|p| p.starts_with("izp1."))
        .ok_or("That is not a pairing link (it starts with izp1.)")?;
    let body = &code[5..];
    if body.is_empty() || !body.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_') {
        return Err("That pairing link is cut off: copy it again".into());
    }
    let raw = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(body)
        .map_err(|_| "That pairing link is cut off: copy it again".to_string())?;
    let j: serde_json::Value = serde_json::from_slice(&raw).map_err(|_| "That pairing link is not valid".to_string())?;
    let app = j.get("a").and_then(|v| v.as_str()).ok_or("That pairing link is not valid")?;
    let inner = j.get("c").and_then(|v| v.as_str()).unwrap_or("");
    if inner.is_empty() {
        return Err("That pairing link is not valid".into());
    }
    Ok(PairingLink { app: normalize_url(app)?, code: inner.to_string() })
}

pub fn config_path(dir: &Path) -> PathBuf {
    dir.join("servers.json")
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Without this App Transport Security key the window stays blank on an office http address (0.1.3 build, 22 Dec 2026).
    #[test]
    fn office_http_loads_in_the_window() {
        let plist = include_str!("../Info.plist");
        assert!(plist.contains("<key>NSAllowsArbitraryLoadsInWebContent</key>\n\t\t<true/>"));
    }

    #[test]
    fn cloud_starts_at_its_start_page() {
        assert_eq!(first_page(ServerKind::Cloud, CLOUD_URL), "https://app.inferazo.com/cloud/start");
        assert_eq!(first_page(ServerKind::Existing, "https://x.example"), "https://x.example");
    }
    use base64::Engine;

    #[test]
    fn normalizes_addresses() {
        assert_eq!(normalize_url("inferazo.example.com").unwrap(), "https://inferazo.example.com");
        assert_eq!(normalize_url(" https://x.example.com/ask?x=1 ").unwrap(), "https://x.example.com");
        assert_eq!(normalize_url("https://x.example.com:8443/").unwrap(), "https://x.example.com:8443");
        assert_eq!(normalize_url("http://localhost:3000").unwrap(), "http://localhost:3000");
        assert_eq!(normalize_url("http://127.0.0.1:3000/x").unwrap(), "http://127.0.0.1:3000");
        // Office network addresses may use plain http; anything public may not.
        assert_eq!(normalize_url("http://192.168.1.20:3000/ask").unwrap(), "http://192.168.1.20:3000");
        assert_eq!(normalize_url("http://10.0.0.5").unwrap(), "http://10.0.0.5");
        assert_eq!(normalize_url("http://172.20.1.1:3400").unwrap(), "http://172.20.1.1:3400");
        assert_eq!(normalize_url("http://100.101.102.103:3400").unwrap(), "http://100.101.102.103:3400");
        assert_eq!(normalize_url("http://inferazo.local:3000").unwrap(), "http://inferazo.local:3000");
        assert_eq!(normalize_url("http://inferazo-server:3000").unwrap(), "http://inferazo-server:3000");
        assert_eq!(normalize_url("http://[fd12::5]:3000").unwrap(), "http://[fd12::5]:3000");
        assert!(normalize_url("http://office.lan").is_err());
        assert!(normalize_url("http://box.tail1234.ts.net").is_err());
        assert!(normalize_url("http://inferazo.example.com").is_err());
        assert!(normalize_url("http://8.8.8.8").is_err());
        assert!(normalize_url("http://172.32.0.1").is_err());
        assert!(normalize_url("http://100.128.0.1").is_err());
        assert!(normalize_url("http://[2001:db8::1]").is_err());
        assert!(is_office_http("http://192.168.1.20:3000"));
        assert!(!is_office_http("http://localhost:3000"));
        assert!(!is_office_http("https://x.example.com"));
        assert!(normalize_url("ftp://x.example.com").is_err());
        assert!(normalize_url("https://me:pw@x.example.com").is_err());
        assert!(normalize_url("").is_err());
    }

    #[test]
    fn parses_headers() {
        let h = parse_headers("CF-Access-Client-Id: abc.access\n\n# note\nCF-Access-Client-Secret:  s3cr3t ").unwrap();
        assert_eq!(
            h,
            vec![
                ("CF-Access-Client-Id".into(), "abc.access".into()),
                ("CF-Access-Client-Secret".into(), "s3cr3t".into())
            ]
        );
        assert!(parse_headers("NoColon").unwrap_err().contains("Line 1"));
        assert!(parse_headers("Host: evil").unwrap_err().contains("cannot be set"));
        assert!(parse_headers("Bad Name: x").is_err());
        assert!(parse_headers("X-A: 1\nx-a: 2").unwrap_err().contains("twice"));
        assert!(parse_headers("X-A:").is_err());
        assert!(parse_headers("").unwrap().is_empty());
        // A value may hold colons (URLs, tokens).
        assert_eq!(parse_headers("X-Url: https://a:b").unwrap()[0].1, "https://a:b");
    }

    fn link(app: &str) -> String {
        let j = serde_json::json!({"a": app, "c": "abc.def"}).to_string();
        format!("izp1.{}", base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(j))
    }

    #[test]
    fn parses_pairing_links() {
        let l = link("https://team.example.com/");
        let p = parse_pairing_link(&l).unwrap();
        assert_eq!(p.app, "https://team.example.com");
        assert_eq!(p.code, "abc.def");
        assert_eq!(parse_pairing_link(&format!("inferazo-connect pair {l}")).unwrap().code, "abc.def");
        assert_eq!(parse_pairing_link(&format!("inferazo://pair?code={l}")).unwrap().code, "abc.def");
        assert!(parse_pairing_link("hello").is_err());
        assert!(parse_pairing_link("izp1.!!!").is_err());
        assert!(parse_pairing_link(&link("http://evil.lan")).is_err());
    }

    #[test]
    fn store_round_trip_and_forget() {
        let dir = tempfile::tempdir().unwrap();
        let p = config_path(dir.path());
        let mut s = Store::default();
        let a = s.upsert("", "https://a.example.com", ServerKind::Existing);
        let b = s.upsert("Team", "https://b.example.com", ServerKind::Existing);
        assert_eq!(a.name, "a.example.com");
        assert_eq!(s.upsert("again", "https://a.example.com", ServerKind::Existing).id, a.id);
        s.selected = Some(a.id.clone());
        s.save(&p).unwrap();
        let mut back = Store::load(&p);
        assert_eq!(back, s);
        assert_eq!(back.selected().unwrap().id, a.id);
        back.forget(&a.id);
        assert_eq!(back.selected().unwrap().id, b.id);
        back.forget(&b.id);
        assert!(back.selected().is_none());
        // A broken file starts empty instead of failing.
        std::fs::write(&p, "{not json").unwrap();
        assert_eq!(Store::load(&p), Store::default());
    }

    #[test]
    fn the_old_hosted_name_is_renamed_on_load() {
        let dir = tempfile::tempdir().unwrap();
        let p = config_path(dir.path());
        let mut s = Store::default();
        s.upsert("app.inferazo.com", CLOUD_URL, ServerKind::Cloud);
        s.upsert("app.inferazo.com", "https://team.example.com", ServerKind::Existing);
        s.save(&p).unwrap();
        let back = Store::load(&p);
        assert_eq!(back.servers[0].name, "Inferazo Cloud");
        // Only the hosted server: a team may have named its own server that way.
        assert_eq!(back.servers[1].name, "app.inferazo.com");
    }

    #[test]
    fn plain_config_never_holds_header_values() {
        let mut s = Store::default();
        let a = s.upsert("x", "https://a.example.com", ServerKind::Existing);
        s.get_mut(&a.id).unwrap().has_headers = true;
        let text = serde_json::to_string(&s).unwrap();
        assert!(!text.to_lowercase().contains("secret"));
        assert!(text.contains("\"has_headers\":true"));
    }
}
