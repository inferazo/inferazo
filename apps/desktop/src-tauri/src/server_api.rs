//! The app's own calls to an Inferazo server (the window's pages make their own): Check connection
//! (GET /api/health), pairing this computer for Inferazo Connect (POST /api/connect/pair), and This computer's
//! requests (POST /api/desktop/this-computer/poll and /api/desktop/this-computer/<id>). Every call carries the
//! server's custom headers from the keychain.

use crate::approval::Request;
use crate::keychain::Device;
use serde::{Deserialize, Serialize};
use std::time::Duration;

pub const VERSION: &str = env!("CARGO_PKG_VERSION");

pub fn platform() -> String {
    format!("{}-{}", std::env::consts::OS, std::env::consts::ARCH)
}

pub fn client(headers: &[(String, String)], timeout: Duration) -> Result<reqwest::Client, String> {
    let mut map = reqwest::header::HeaderMap::new();
    for (k, v) in headers {
        let name = reqwest::header::HeaderName::from_bytes(k.as_bytes()).map_err(|_| format!("Bad header {k}"))?;
        let value = reqwest::header::HeaderValue::from_str(v).map_err(|_| format!("Bad value for {k}"))?;
        map.insert(name, value);
    }
    reqwest::Client::builder()
        .default_headers(map)
        .user_agent(format!("InferazoDesktop/{VERSION} ({})", platform()))
        .timeout(timeout)
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|e| e.to_string())
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct Health {
    pub ok: bool,
    #[serde(default)]
    pub service: Option<String>,
    #[serde(default)]
    pub version: Option<String>,
    #[serde(default)]
    pub mode: Option<String>,
    #[serde(default)]
    pub name: Option<String>,
}

/// What Check connection says, in words a person can act on.
#[derive(Debug, Clone, Serialize)]
pub struct CheckResult {
    pub ok: bool,
    pub message: String,
    pub health: Option<Health>,
}

/// Pure: read the health answer (status and body) into a CheckResult.
pub fn read_health(status: u16, location: Option<&str>, body: &str) -> CheckResult {
    let fail = |m: String| CheckResult { ok: false, message: m, health: None };
    if (300..400).contains(&status) {
        let to = location.unwrap_or("another page");
        return fail(format!(
            "The server sent the app to {to}: a sign-in proxy may be in front of it. Add its headers (for example \
             Cloudflare Access service-token headers) under Headers."
        ));
    }
    if status == 401 || status == 403 {
        return fail(format!(
            "The server refused the app ({status}). If a proxy guards it, add its headers under Headers."
        ));
    }
    if status != 200 {
        return fail(format!("The server answered {status} instead of Inferazo's health check."));
    }
    match serde_json::from_str::<Health>(body) {
        Ok(h) if h.ok => {
            let what = match (h.service.as_deref(), h.version.as_deref()) {
                (Some("inferazo"), Some(v)) => format!("Inferazo {v}"),
                (Some("inferazo"), None) => "Inferazo".to_string(),
                // An older server answers {ok:true} only.
                _ => "an Inferazo server".to_string(),
            };
            CheckResult { ok: true, message: format!("Connected to {what}."), health: Some(h) }
        }
        _ => fail("Something answered, but it is not an Inferazo server.".into()),
    }
}

pub async fn check(url: &str, headers: &[(String, String)]) -> CheckResult {
    let c = match client(headers, Duration::from_secs(10)) {
        Ok(c) => c,
        Err(e) => return CheckResult { ok: false, message: e, health: None },
    };
    match c.get(format!("{url}/api/health")).send().await {
        Ok(r) => {
            let status = r.status().as_u16();
            let loc = r.headers().get("location").and_then(|v| v.to_str().ok()).map(str::to_string);
            let body = r.text().await.unwrap_or_default();
            read_health(status, loc.as_deref(), &body)
        }
        Err(e) if e.is_timeout() => CheckResult {
            ok: false,
            message: "The server did not answer within 10 seconds.".into(),
            health: None,
        },
        Err(e) => CheckResult {
            ok: false,
            message: format!("Cannot reach the server: {}", short_err(&e)),
            health: None,
        },
    }
}

fn short_err(e: &reqwest::Error) -> String {
    let s = format!("{e:?}");
    if s.contains("dns") || s.contains("resolve") || s.contains("lookup") {
        "the name does not resolve".into()
    } else if s.contains("certificate") || s.contains("Certificate") {
        "its certificate is not trusted".into()
    } else if s.contains("refused") || s.contains("Refused") {
        "nothing is listening there".into()
    } else {
        e.to_string().chars().take(160).collect()
    }
}

#[derive(Deserialize)]
struct PairReply {
    device: String,
    token: String,
    #[serde(default)]
    name: Option<String>,
}

/// Swap a one-time pairing code for this computer's device token (Inferazo Connect; same call as the CLI's pair).
pub async fn pair(url: &str, headers: &[(String, String)], code: &str, name: &str) -> Result<Device, String> {
    let c = client(headers, Duration::from_secs(20))?;
    let r = c
        .post(format!("{url}/api/connect/pair"))
        .json(&serde_json::json!({"code": code, "name": name, "platform": platform(), "version": VERSION}))
        .send()
        .await
        .map_err(|e| format!("Cannot reach the server: {}", short_err(&e)))?;
    let status = r.status().as_u16();
    let body = r.text().await.unwrap_or_default();
    read_pair(status, &body, name)
}

/// Pure: the pairing answer -> the device, or the server's words.
pub fn read_pair(status: u16, body: &str, name: &str) -> Result<Device, String> {
    if status == 200 {
        if let Ok(p) = serde_json::from_str::<PairReply>(body) {
            if p.token.starts_with("izd1.") && !p.device.is_empty() {
                return Ok(Device { device: p.device, name: p.name.unwrap_or_else(|| name.to_string()), token: p.token });
            }
        }
    }
    let e: serde_json::Value = serde_json::from_str(body).unwrap_or_default();
    Err(e
        .get("error")
        .and_then(|v| v.as_str())
        .map(str::to_string)
        .unwrap_or_else(|| format!("Pairing failed ({status})")))
}

#[derive(Deserialize, Default)]
pub struct PollReply {
    #[serde(default)]
    pub requests: Vec<Request>,
}

pub enum PollError {
    /// 401/403: the device was removed in Settings.
    Removed,
    /// 404/409: the server has no This computer (older server, or not set up there).
    Unavailable,
    Other(String),
}

/// Long-poll (up to ~25 s) for requests to this computer. `enabled` tells the server the switch is on.
pub async fn poll(url: &str, headers: &[(String, String)], d: &Device, enabled: bool) -> Result<PollReply, PollError> {
    let c = client(headers, Duration::from_secs(40)).map_err(PollError::Other)?;
    let r = c
        .post(format!("{url}/api/desktop/this-computer/poll"))
        .bearer_auth(&d.token)
        .json(&serde_json::json!({"enabled": enabled, "version": VERSION, "platform": platform()}))
        .send()
        .await
        .map_err(|e| PollError::Other(short_err(&e)))?;
    match r.status().as_u16() {
        200 => r.json::<PollReply>().await.map_err(|e| PollError::Other(e.to_string())),
        401 | 403 => Err(PollError::Removed),
        404 | 405 | 409 => Err(PollError::Unavailable),
        s => Err(PollError::Other(format!("the server answered {s}"))),
    }
}

/// The answer to one request: approved (with the result), denied or expired.
pub async fn answer(
    url: &str,
    headers: &[(String, String)],
    d: &Device,
    id: &str,
    body: &serde_json::Value,
) -> Result<(), String> {
    let c = client(headers, Duration::from_secs(20))?;
    let r = c
        .post(format!("{url}/api/desktop/this-computer/{id}"))
        .bearer_auth(&d.token)
        .json(body)
        .send()
        .await
        .map_err(|e| short_err(&e))?;
    if r.status().is_success() {
        Ok(())
    } else {
        Err(format!("the server answered {}", r.status()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_health_answers() {
        let r = read_health(200, None, r#"{"ok":true,"service":"inferazo","version":"0.1.0","mode":"onprem"}"#);
        assert!(r.ok);
        assert_eq!(r.message, "Connected to Inferazo 0.1.0.");
        assert!(read_health(200, None, r#"{"ok":true}"#).message.contains("an Inferazo server"));
        assert!(!read_health(200, None, "<html>").ok);
        assert!(read_health(302, Some("https://team.cloudflareaccess.com/login"), "").message.contains("Headers"));
        assert!(read_health(403, None, "").message.contains("Headers"));
        assert!(read_health(502, None, "").message.contains("502"));
    }

    #[test]
    fn reads_pair_answers() {
        let d = read_pair(200, r#"{"device":"d1","token":"izd1.a.b","name":"Mac"}"#, "x").unwrap();
        assert_eq!((d.device.as_str(), d.name.as_str()), ("d1", "Mac"));
        assert_eq!(
            read_pair(400, r#"{"error":"That pairing code is not valid"}"#, "x").unwrap_err(),
            "That pairing code is not valid"
        );
        assert!(read_pair(200, r#"{"device":"d1","token":"nope"}"#, "x").is_err());
        assert_eq!(read_pair(500, "oops", "x").unwrap_err(), "Pairing failed (500)");
    }

    #[test]
    fn client_rejects_bad_header_values() {
        assert!(client(&[("X-A".into(), "ok".into())], Duration::from_secs(1)).is_ok());
        assert!(client(&[("X-A".into(), "bad\nvalue".into())], Duration::from_secs(1)).is_err());
    }
}
