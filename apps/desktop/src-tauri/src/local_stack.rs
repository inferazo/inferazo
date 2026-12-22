//! "This computer" as a server (v1): find an Inferazo install on this computer (a folder with
//! infra/docker-compose.onprem.yml and infra/.env.onprem, docs/self-hosting/install.md) and start it with Docker,
//! showing progress and the raw output under Technical details. No bundled database yet: without Docker the app says
//! so and links the install guide (follow-up in docs/desktop.md).
//!
//! Where the bots' desktops run is the install's own choice (LocalDesktops below): on this computer (desk containers
//! under Docker, the default), or rented from Inferazo Cloud. The cloud side is built elsewhere; this app only asks
//! and records the choice (DESKTOPS_PROVIDER in infra/.env.onprem). TODO(cloud-desktops): when the server supports
//! it, the "cloud" choice also signs the install in to Inferazo Cloud.

use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

pub const COMPOSE: &str = "infra/docker-compose.onprem.yml";
pub const ENV_FILE: &str = "infra/.env.onprem";
pub const INSTALL_DOCS: &str = "https://github.com/inferazo/inferazo/blob/main/docs/self-hosting/install.md";

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct Detected {
    pub docker: DockerState,
    /// Install folders found in the usual places.
    pub installs: Vec<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum DockerState {
    Missing,
    /// Installed but the engine is not running (Docker Desktop closed).
    NotRunning,
    Ready,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum LocalDesktops {
    /// The bots' desktops run as containers on this computer.
    ThisComputer,
    /// Rented from Inferazo Cloud (hook only; see the module comment).
    Cloud,
}

pub fn is_install(dir: &Path) -> bool {
    dir.join(COMPOSE).is_file()
}

/// Where an install usually is.
pub fn candidates(home: &Path) -> Vec<PathBuf> {
    ["inferazo", "inferazo-stack", "Documents/inferazo", "Documents/inferazo-stack", "Documents/projects/inferazo-stack"]
        .iter()
        .map(|p| home.join(p))
        .collect()
}

pub fn find_installs(home: &Path) -> Vec<String> {
    candidates(home)
        .into_iter()
        .filter(|d| is_install(d))
        .map(|d| d.to_string_lossy().into_owned())
        .collect()
}

/// The compose command for an install folder (an env file is used when present).
pub fn compose_args(dir: &Path) -> Vec<String> {
    let mut a = vec!["compose".to_string(), "-f".into(), COMPOSE.into()];
    if dir.join(ENV_FILE).is_file() {
        a.push("--env-file".into());
        a.push(ENV_FILE.into());
    }
    // Bots' desktops on this computer need the computers profile (the desk image and the live-screen proxy, which the
    // web app forwards /desk/ to). Without it a bot's computer never started on a desktop-app install (22 Dec 2026).
    if desktops_here(dir) {
        a.push("--profile".into());
        a.push("computers".into());
    }
    a.push("up".into());
    a.push("-d".into());
    a
}

/// The address the install's web app listens on (WEB_PORT in the env file, else 3000).
pub fn local_url(dir: &Path) -> String {
    let port = std::fs::read_to_string(dir.join(ENV_FILE))
        .ok()
        .and_then(|s| {
            s.lines()
                .filter_map(|l| l.trim().strip_prefix("WEB_PORT="))
                .map(|v| v.trim().trim_matches('"').to_string())
                .find(|v| v.parse::<u16>().is_ok())
        })
        .unwrap_or_else(|| "3000".into());
    format!("http://localhost:{port}")
}

/// Record where the bots' desktops run (DESKTOPS_PROVIDER=local|cloud) in the env file; other lines are kept.
/// DESKTOPS_PROVIDER in the env file is local, or unset (the compose default is local).
pub fn desktops_here(dir: &Path) -> bool {
    let text = std::fs::read_to_string(dir.join(ENV_FILE)).unwrap_or_default();
    text.lines()
        .filter_map(|l| l.trim().strip_prefix("DESKTOPS_PROVIDER="))
        .last()
        .map(|v| v.trim().trim_matches('"') == "local")
        .unwrap_or(true)
}

pub fn set_desktops(dir: &Path, choice: LocalDesktops) -> std::io::Result<()> {
    let p = dir.join(ENV_FILE);
    let text = std::fs::read_to_string(&p).unwrap_or_default();
    let v = match choice {
        LocalDesktops::ThisComputer => "local",
        LocalDesktops::Cloud => "cloud",
    };
    let mut lines: Vec<String> =
        text.lines().filter(|l| !l.trim_start().starts_with("DESKTOPS_PROVIDER=")).map(str::to_string).collect();
    lines.push(format!("DESKTOPS_PROVIDER={v}"));
    std::fs::write(p, lines.join("\n") + "\n")
}

pub fn docker_bin() -> String {
    // Apps started from the Finder do not get the shell's PATH: look where Docker Desktop puts it.
    for p in ["/usr/local/bin/docker", "/opt/homebrew/bin/docker", "/Applications/Docker.app/Contents/Resources/bin/docker"] {
        if Path::new(p).is_file() {
            return p.into();
        }
    }
    "docker".into()
}

pub async fn docker_state() -> DockerState {
    let out = tokio::process::Command::new(docker_bin())
        .args(["info", "--format", "{{.ServerVersion}}"])
        .stdin(std::process::Stdio::null())
        .output()
        .await;
    match out {
        Err(_) => DockerState::Missing,
        Ok(o) if o.status.success() => DockerState::Ready,
        Ok(_) => DockerState::NotRunning,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_installs_and_builds_the_command() {
        let home = tempfile::tempdir().unwrap();
        let d = home.path().join("inferazo-stack");
        std::fs::create_dir_all(d.join("infra")).unwrap();
        assert!(find_installs(home.path()).is_empty());
        std::fs::write(d.join(COMPOSE), "services: {}").unwrap();
        assert_eq!(find_installs(home.path()), vec![d.to_string_lossy().to_string()]);
        assert_eq!(compose_args(&d), vec!["compose", "-f", COMPOSE, "--profile", "computers", "up", "-d"]);
        assert_eq!(local_url(&d), "http://localhost:3000");
        std::fs::write(d.join(ENV_FILE), "A=1\nWEB_PORT=3300\n").unwrap();
        assert!(compose_args(&d).contains(&"--env-file".to_string()));
        assert_eq!(local_url(&d), "http://localhost:3300");
        set_desktops(&d, LocalDesktops::Cloud).unwrap();
        set_desktops(&d, LocalDesktops::ThisComputer).unwrap();
        let env = std::fs::read_to_string(d.join(ENV_FILE)).unwrap();
        assert_eq!(env, "A=1\nWEB_PORT=3300\nDESKTOPS_PROVIDER=local\n");
        assert!(compose_args(&d).contains(&"computers".to_string()));
        set_desktops(&d, LocalDesktops::Cloud).unwrap();
        assert!(!compose_args(&d).contains(&"computers".to_string()));
    }
}
