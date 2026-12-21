//! Inferazo Connect as a sidecar: the app keeps `inferazo-connect run --events` going for the selected server while
//! it is open, so "Route Bot's traffic through this computer" works without a terminal. The app pairs itself
//! (server_api::pair) and keeps the device token in the keychain; at each start it writes the client's device file
//! (0600, in the app's data folder, INFERAZO_CONNECT_CONFIG) and removes it when the sidecar stops.
//!
//! The binary: `inferazo-connect` next to the app's executable (Tauri externalBin, built from apps/connect, the Go
//! client, by scripts/build-sidecar.sh), else one on PATH. Without either, Connect shows "not included in this
//! build" and everything else works. Its `--events` output is one JSON object per line on stdout
//! (apps/connect/connect/tunnel.go Event: online, opened, refused, unreachable, closed); exit code 2 means the
//! device was removed in Settings or its token is no longer valid.
//!
//! TODO(connect-go): the Go client reads the token only from its device file and sends no custom headers; when it
//! takes INFERAZO_CONNECT_TOKEN / INFERAZO_CONNECT_HEADERS, pass them here instead and drop the file.

use serde::Serialize;
use std::path::{Path, PathBuf};
use std::time::Duration;

#[derive(Clone, Debug, Serialize, PartialEq, Eq, Default)]
#[serde(rename_all = "snake_case")]
pub enum State {
    /// No server selected, or not paired.
    #[default]
    Off,
    /// The binary is not in this build and not on PATH.
    NotInstalled,
    Starting,
    Online,
    Reconnecting,
    /// The device was removed in the server's Settings: the app stops and does not pair again by itself.
    Removed,
}

#[derive(Clone, Debug, Serialize, Default, PartialEq, Eq)]
pub struct Status {
    pub state: State,
    pub routed: u64,
    pub message: String,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Event {
    Online,
    Routed(u64),
    Disconnected(u64),
    CannotReach(String),
    Removed,
}

/// Pure: one line of the client's output -> what it means. JSON event lines (`--events`) first; the plain
/// messages it writes on stderr are understood too.
pub fn parse_line(line: &str) -> Option<Event> {
    let l = line.trim();
    if l.starts_with('{') {
        let v: serde_json::Value = serde_json::from_str(l).ok()?;
        let routed = v.get("routed").and_then(|r| r.as_u64()).unwrap_or(0);
        let why = v.get("why").and_then(|r| r.as_str()).unwrap_or("").to_string();
        return match v.get("kind")?.as_str()? {
            "online" => Some(Event::Online),
            "opened" => Some(Event::Routed(routed)),
            "unreachable" => Some(Event::CannotReach(why.chars().take(200).collect())),
            "closed" if why == "removed" => Some(Event::Removed),
            "closed" if why == "stopped" => None,
            "closed" => Some(Event::Disconnected(0)),
            _ => None,
        };
    }
    if l.starts_with("Online now") {
        return Some(Event::Online);
    }
    if let Some(n) = l.strip_suffix(" connections routed this session") {
        return n.trim().parse().ok().map(Event::Routed);
    }
    if l.starts_with("Disconnected") {
        let n = l
            .split(". ")
            .nth(1)
            .and_then(|s| s.split_whitespace().next())
            .and_then(|s| s.parse().ok())
            .unwrap_or(0);
        return Some(Event::Disconnected(n));
    }
    if l.contains("was removed in Settings") {
        return Some(Event::Removed);
    }
    if let Some(rest) = l.strip_prefix("Cannot reach ") {
        return Some(Event::CannotReach(rest.chars().take(200).collect()));
    }
    None
}

pub fn apply(s: &mut Status, e: Event) {
    match e {
        Event::Online => {
            s.state = State::Online;
            s.message = "Online: bots browse through this computer".into();
        }
        Event::Routed(n) => s.routed = s.routed.max(n),
        Event::Disconnected(n) => {
            s.routed = s.routed.max(n);
            s.state = State::Reconnecting;
            s.message = "Reconnecting…".into();
        }
        Event::CannotReach(why) => {
            s.state = State::Reconnecting;
            s.message = format!("Cannot reach the server: {why}");
        }
        Event::Removed => {
            s.state = State::Removed;
            s.message = "This computer was removed in the server's Settings".into();
        }
    }
}

/// Restart delays: 1 s doubling to 60 s; back to 1 s after the sidecar was online.
pub struct Backoff(u64);
impl Default for Backoff {
    fn default() -> Self {
        Backoff(1000)
    }
}
impl Backoff {
    pub fn next(&mut self) -> Duration {
        let d = self.0;
        self.0 = (self.0 * 2).min(60_000);
        Duration::from_millis(d)
    }
    pub fn reset(&mut self) {
        self.0 = 1000;
    }
}

/// What to do when the sidecar exits.
#[derive(Debug, PartialEq, Eq)]
pub enum AfterExit {
    Restart,
    /// Exit code 2: removed in Settings, or the token is no longer valid (apps/connect exits 2 then).
    StopRemoved,
    /// The app asked it to stop.
    Stop,
}

pub fn after_exit(code: Option<i32>, stopping: bool) -> AfterExit {
    if stopping {
        AfterExit::Stop
    } else if code == Some(2) {
        AfterExit::StopRemoved
    } else {
        AfterExit::Restart
    }
}

fn exe_name() -> &'static str {
    if cfg!(windows) {
        "inferazo-connect.exe"
    } else {
        "inferazo-connect"
    }
}

/// The sidecar: next to the app (bundled), else on PATH.
pub fn find_binary() -> Option<PathBuf> {
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            let p = dir.join(exe_name());
            if p.is_file() {
                return Some(p);
            }
        }
    }
    let path = std::env::var_os("PATH")?;
    std::env::split_paths(&path).map(|d| d.join(exe_name())).find(|p| p.is_file())
}

/// The client's device file (apps/connect/connect/client.go Config), written only while the sidecar runs.
pub fn write_device_file(path: &Path, app: &str, d: &crate::keychain::Device) -> std::io::Result<()> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let body = serde_json::json!({"app": app, "device": d.device, "token": d.token, "name": d.name});
    #[cfg(unix)]
    {
        use std::io::Write;
        use std::os::unix::fs::OpenOptionsExt;
        let mut f = std::fs::OpenOptions::new().write(true).create(true).truncate(true).mode(0o600).open(path)?;
        f.write_all(body.to_string().as_bytes())?;
        Ok(())
    }
    #[cfg(not(unix))]
    {
        std::fs::write(path, body.to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_the_event_lines() {
        assert_eq!(parse_line(r#"{"kind":"online","device":"d1"}"#), Some(Event::Online));
        assert_eq!(parse_line(r#"{"kind":"opened","host":"x.com","port":443,"routed":9}"#), Some(Event::Routed(9)));
        assert_eq!(parse_line(r#"{"kind":"closed","code":1006,"why":"removed"}"#), Some(Event::Removed));
        assert_eq!(parse_line(r#"{"kind":"closed","code":1006}"#), Some(Event::Disconnected(0)));
        assert_eq!(parse_line(r#"{"kind":"closed","why":"stopped"}"#), None);
        assert!(matches!(parse_line(r#"{"kind":"unreachable","host":"a","why":"dns"}"#), Some(Event::CannotReach(_))));
        assert_eq!(parse_line(r#"{"kind":"refused","host":"nas.local","port":80,"reason":"lan"}"#), None);
        assert_eq!(parse_line("{not json"), None);
    }

    #[test]
    fn reads_the_cli_lines() {
        assert_eq!(parse_line("Online now: bots' browsing goes out through this computer (Mac)."), Some(Event::Online));
        assert_eq!(parse_line("75 connections routed this session"), Some(Event::Routed(75)));
        assert_eq!(
            parse_line("Disconnected (closed). 12 connections routed. Reconnecting…"),
            Some(Event::Disconnected(12))
        );
        assert_eq!(parse_line("This computer was removed in Settings."), Some(Event::Removed));
        assert!(matches!(parse_line("Cannot reach x.example.com: boom. Retrying…"), Some(Event::CannotReach(_))));
        assert_eq!(parse_line("opened example.com:443"), None);
    }

    #[test]
    fn status_follows_events() {
        let mut s = Status::default();
        apply(&mut s, Event::Online);
        apply(&mut s, Event::Routed(25));
        assert_eq!((s.state.clone(), s.routed), (State::Online, 25));
        apply(&mut s, Event::Disconnected(30));
        assert_eq!((s.state.clone(), s.routed), (State::Reconnecting, 30));
        apply(&mut s, Event::Removed);
        assert_eq!(s.state, State::Removed);
    }

    #[test]
    fn supervision_policy() {
        let mut b = Backoff::default();
        let d: Vec<u64> = (0..8).map(|_| b.next().as_millis() as u64).collect();
        assert_eq!(d, vec![1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000]);
        b.reset();
        assert_eq!(b.next().as_millis(), 1000);
        assert_eq!(after_exit(Some(1), false), AfterExit::Restart);
        assert_eq!(after_exit(None, false), AfterExit::Restart);
        assert_eq!(after_exit(Some(2), false), AfterExit::StopRemoved);
        assert_eq!(after_exit(Some(2), true), AfterExit::Stop);
    }

    #[cfg(unix)]
    #[test]
    fn device_file_is_private() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("c/device.json");
        let d = crate::keychain::Device { device: "d".into(), name: "n".into(), token: "izd1.a.b".into() };
        write_device_file(&p, "https://x.example.com", &d).unwrap();
        assert_eq!(std::fs::metadata(&p).unwrap().permissions().mode() & 0o777, 0o600);
        let j: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(&p).unwrap()).unwrap();
        assert_eq!(j["app"], "https://x.example.com");
    }
}
