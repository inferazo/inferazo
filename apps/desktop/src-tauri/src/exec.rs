//! What This computer does after the person clicked Allow: run the one command shown on the card, or read the one
//! file they picked. Limits: 60 s per command (then it is killed), 64 KB of output, 256 KB of file text. Commands
//! run as the signed-in person (no elevation), in their home folder unless the card named another folder.

use serde::Serialize;
use std::path::Path;
use std::time::Duration;
use tokio::io::AsyncReadExt;

pub const RUN_SECONDS: u64 = 60;
pub const MAX_OUTPUT: usize = 64 * 1024;
pub const MAX_FILE: u64 = 256 * 1024;

#[derive(Debug, Serialize, PartialEq, Eq)]
pub struct RunResult {
    #[serde(rename = "exitCode")]
    pub exit_code: Option<i32>,
    #[serde(rename = "timedOut")]
    pub timed_out: bool,
    pub output: String,
    pub truncated: bool,
}

pub fn cut(mut bytes: Vec<u8>) -> (String, bool) {
    let truncated = bytes.len() > MAX_OUTPUT;
    bytes.truncate(MAX_OUTPUT);
    (String::from_utf8_lossy(&bytes).into_owned(), truncated)
}

async fn drain<R: tokio::io::AsyncRead + Unpin>(r: &mut R) -> Vec<u8> {
    let mut keep = Vec::new();
    let mut buf = [0u8; 8192];
    loop {
        match r.read(&mut buf).await {
            Ok(0) | Err(_) => break,
            Ok(n) => {
                if keep.len() <= MAX_OUTPUT {
                    keep.extend_from_slice(&buf[..n]);
                }
            }
        }
    }
    keep
}

fn shell(cmd: &str) -> tokio::process::Command {
    if cfg!(windows) {
        let mut c = tokio::process::Command::new("cmd");
        c.arg("/C").arg(cmd);
        c
    } else {
        let mut c = tokio::process::Command::new("/bin/sh");
        c.arg("-c").arg(cmd);
        c
    }
}

pub async fn run(cmd: &str, cwd: Option<&str>, limit: Duration) -> Result<RunResult, String> {
    let dir = match cwd {
        Some(d) if !d.trim().is_empty() => d.trim().to_string(),
        _ => dirs::home_dir().map(|p| p.to_string_lossy().into_owned()).unwrap_or_else(|| ".".into()),
    };
    if !Path::new(&dir).is_dir() {
        return Err(format!("The folder {dir} does not exist here"));
    }
    let mut c = shell(cmd);
    c.current_dir(&dir)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true);
    let mut child = c.spawn().map_err(|e| format!("Could not start it: {e}"))?;
    let mut out = child.stdout.take().unwrap();
    let mut err = child.stderr.take().unwrap();
    let read = async {
        // Keep at most a little past the cap from each pipe and drain the rest (so the command never blocks on a
        // full pipe and a flood cannot fill memory).
        let (a, b) = tokio::join!(drain(&mut out), drain(&mut err));
        let status = child.wait().await;
        (a, b, status)
    };
    match tokio::time::timeout(limit, read).await {
        Ok((mut a, b, status)) => {
            if !b.is_empty() {
                if !a.is_empty() && !a.ends_with(b"\n") {
                    a.push(b'\n');
                }
                a.extend_from_slice(&b);
            }
            let (output, truncated) = cut(a);
            Ok(RunResult { exit_code: status.ok().and_then(|s| s.code()), timed_out: false, output, truncated })
        }
        // Dropping the future drops the child: kill_on_drop stops it.
        Err(_) => Ok(RunResult { exit_code: None, timed_out: true, output: String::new(), truncated: false }),
    }
}

#[derive(Debug, Serialize, PartialEq, Eq)]
pub struct FileResult {
    pub name: String,
    pub bytes: u64,
    pub text: String,
}

/// Read the picked file as text (UTF-8; at most MAX_FILE).
pub fn read_file(path: &Path) -> Result<FileResult, String> {
    let meta = std::fs::metadata(path).map_err(|e| format!("Could not open it: {e}"))?;
    if !meta.is_file() {
        return Err("That is not a file".into());
    }
    if meta.len() > MAX_FILE {
        return Err(format!("The file is {} KB; at most {} KB can be shared", meta.len() / 1024, MAX_FILE / 1024));
    }
    let bytes = std::fs::read(path).map_err(|e| format!("Could not read it: {e}"))?;
    let text = String::from_utf8(bytes).map_err(|_| "Only text files can be shared for now".to_string())?;
    Ok(FileResult {
        name: path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default(),
        bytes: meta.len(),
        text,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cuts_output() {
        let (s, t) = cut(vec![b'a'; MAX_OUTPUT + 10]);
        assert_eq!((s.len(), t), (MAX_OUTPUT, true));
        assert_eq!(cut(b"hi".to_vec()), ("hi".to_string(), false));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn runs_with_exit_code_and_timeout() {
        let r = run("echo hi; echo oops 1>&2; exit 3", Some("/tmp"), Duration::from_secs(5)).await.unwrap();
        assert_eq!(r.exit_code, Some(3));
        assert!(r.output.contains("hi") && r.output.contains("oops"));
        let r = run("sleep 5", None, Duration::from_millis(300)).await.unwrap();
        assert!(r.timed_out);
        assert!(run("true", Some("/no/such/folder"), Duration::from_secs(1)).await.is_err());
        let r = run("head -c 200000 /dev/zero | tr '\\0' a", None, Duration::from_secs(5)).await.unwrap();
        assert!(r.truncated);
    }

    #[test]
    fn reads_text_files_only() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("notes.txt");
        std::fs::write(&p, "hello").unwrap();
        assert_eq!(read_file(&p).unwrap(), FileResult { name: "notes.txt".into(), bytes: 5, text: "hello".into() });
        let b = dir.path().join("x.bin");
        std::fs::write(&b, [0xff, 0xfe, 0x00]).unwrap();
        assert!(read_file(&b).is_err());
        let big = dir.path().join("big.txt");
        std::fs::write(&big, vec![b'a'; MAX_FILE as usize + 1]).unwrap();
        assert!(read_file(&big).unwrap_err().contains("KB"));
        assert!(read_file(dir.path()).is_err());
    }
}
