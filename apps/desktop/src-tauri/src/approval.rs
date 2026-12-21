//! This computer's approval cards: what a server asked this computer to do, and the person's answer.
//!
//! Rules (docs/desktop.md, "This computer"):
//!   - nothing runs unless the person clicks Allow on that one request in this app's own window (never in the
//!     server's page, which cannot reach these commands); closing the card, ignoring it, or the switch being off is a
//!     No;
//!   - a card lasts at most CARD_SECONDS (or less when the server's request expires sooner), then it is a No;
//!   - each request is answered once; a second answer, or an answer to an unknown id, changes nothing;
//!   - the card shows the exact command (and folder) or what the file is for, and which bot asks.

use serde::{Deserialize, Serialize};

pub const CARD_SECONDS: u64 = 120;
pub const MAX_COMMAND: usize = 2000;
pub const MAX_QUEUE: usize = 5;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Kind {
    OpenFile,
    Run,
}

/// A request as the server sends it.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct Request {
    pub id: String,
    pub kind: Kind,
    /// The bot's name.
    pub bot: String,
    /// Who it is for (the person's name or email), shown on the card.
    #[serde(default)]
    pub person: String,
    /// One line from the bot: why.
    #[serde(default)]
    pub reason: String,
    #[serde(default)]
    pub command: Option<String>,
    #[serde(default)]
    pub cwd: Option<String>,
    /// Unix ms when the server stops waiting.
    #[serde(rename = "expiresAt")]
    pub expires_at: u64,
}

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Outcome {
    Approved,
    Denied,
    Expired,
}

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
pub struct Card {
    pub request: Request,
    /// The server this came from (name and address), shown on the card.
    pub server: String,
    pub server_id: String,
    pub shown_at: u64,
    pub deadline: u64,
    /// What the card says, in one line.
    pub title: String,
}

/// Check a request before it is shown: anything odd is refused without asking.
pub fn validate(r: &Request) -> Result<(), String> {
    if r.id.is_empty() || r.id.len() > 80 || !r.id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-') {
        return Err("bad id".into());
    }
    match r.kind {
        Kind::Run => {
            let c = r.command.as_deref().unwrap_or("");
            if c.trim().is_empty() {
                return Err("no command".into());
            }
            if c.len() > MAX_COMMAND {
                return Err("command too long".into());
            }
            if c.contains('\0') {
                return Err("command has a NUL byte".into());
            }
            if let Some(d) = &r.cwd {
                if d.len() > 500 || d.contains('\0') {
                    return Err("bad folder".into());
                }
            }
        }
        Kind::OpenFile => {
            if r.command.is_some() {
                return Err("open_file takes no command".into());
            }
        }
    }
    Ok(())
}

pub fn title(r: &Request) -> String {
    let bot = if r.bot.trim().is_empty() { "A bot" } else { r.bot.trim() };
    match r.kind {
        Kind::OpenFile => format!("{bot} wants to read a file you choose"),
        Kind::Run => format!("{bot} wants to run a command on this computer"),
    }
}

#[derive(Default)]
pub struct Queue {
    pub cards: Vec<Card>,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Added {
    Shown,
    /// Already on screen (the server sent it again).
    Duplicate,
    /// Refused without asking (the reason).
    Refused(String),
}

impl Queue {
    pub fn add(&mut self, r: Request, server_id: &str, server: &str, enabled: bool, now: u64) -> Added {
        if !enabled {
            return Added::Refused("This computer is switched off in the desktop app".into());
        }
        if self.cards.iter().any(|c| c.request.id == r.id) {
            return Added::Duplicate;
        }
        if let Err(e) = validate(&r) {
            return Added::Refused(e);
        }
        if self.cards.len() >= MAX_QUEUE {
            return Added::Refused("Too many requests are waiting on this computer".into());
        }
        if r.expires_at <= now {
            return Added::Refused("expired".into());
        }
        let deadline = r.expires_at.min(now + CARD_SECONDS * 1000);
        self.cards.push(Card {
            title: title(&r),
            request: r,
            server: server.to_string(),
            server_id: server_id.to_string(),
            shown_at: now,
            deadline,
        });
        Added::Shown
    }

    /// The person's answer. Returns the card (taken off the queue), or None when it is gone (answered or expired).
    pub fn decide(&mut self, id: &str, allow: bool, now: u64) -> Option<(Card, Outcome)> {
        let i = self.cards.iter().position(|c| c.request.id == id)?;
        let card = self.cards.remove(i);
        if now >= card.deadline {
            return Some((card, Outcome::Expired));
        }
        Some((card, if allow { Outcome::Approved } else { Outcome::Denied }))
    }

    /// Cards past their deadline come off as Expired (a No).
    pub fn sweep(&mut self, now: u64) -> Vec<Card> {
        let (gone, keep): (Vec<Card>, Vec<Card>) = self.cards.drain(..).partition(|c| now >= c.deadline);
        self.cards = keep;
        gone
    }

    /// The switch went off: every waiting card is a No.
    pub fn deny_all(&mut self) -> Vec<Card> {
        self.cards.drain(..).collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn req(id: &str, kind: Kind, cmd: Option<&str>, exp: u64) -> Request {
        Request {
            id: id.into(),
            kind,
            bot: "Ada".into(),
            person: "me@example.com".into(),
            reason: "check disk".into(),
            command: cmd.map(str::to_string),
            cwd: None,
            expires_at: exp,
        }
    }

    #[test]
    fn off_switch_refuses_without_showing() {
        let mut q = Queue::default();
        let a = q.add(req("r1", Kind::Run, Some("ls"), 10_000_000), "s", "S", false, 0);
        assert!(matches!(a, Added::Refused(_)));
        assert!(q.cards.is_empty());
    }

    #[test]
    fn validates_requests() {
        assert!(validate(&req("r1", Kind::Run, Some("df -h"), 1)).is_ok());
        assert!(validate(&req("r1", Kind::Run, Some("  "), 1)).is_err());
        assert!(validate(&req("r1", Kind::Run, None, 1)).is_err());
        assert!(validate(&req("r1", Kind::Run, Some(&"x".repeat(MAX_COMMAND + 1)), 1)).is_err());
        assert!(validate(&req("r1", Kind::Run, Some("a\0b"), 1)).is_err());
        assert!(validate(&req("r 1", Kind::Run, Some("ls"), 1)).is_err());
        assert!(validate(&req("r1", Kind::OpenFile, Some("ls"), 1)).is_err());
        assert!(validate(&req("r1", Kind::OpenFile, None, 1)).is_ok());
    }

    #[test]
    fn answers_once_and_expires_to_no() {
        let mut q = Queue::default();
        assert_eq!(q.add(req("r1", Kind::Run, Some("ls"), 1_000_000), "s", "S", true, 0), Added::Shown);
        assert_eq!(q.add(req("r1", Kind::Run, Some("ls"), 1_000_000), "s", "S", true, 0), Added::Duplicate);
        // The card lasts at most CARD_SECONDS even when the server would wait longer.
        assert_eq!(q.cards[0].deadline, CARD_SECONDS * 1000);
        let (c, o) = q.decide("r1", true, 5).unwrap();
        assert_eq!(o, Outcome::Approved);
        assert_eq!(c.title, "Ada wants to run a command on this computer");
        assert!(q.decide("r1", true, 6).is_none(), "a second answer changes nothing");
        assert!(q.decide("nope", true, 6).is_none());

        q.add(req("r2", Kind::OpenFile, None, 50_000), "s", "S", true, 0);
        // Allow after the deadline is still a No.
        assert_eq!(q.decide("r2", true, 50_000).unwrap().1, Outcome::Expired);

        q.add(req("r3", Kind::OpenFile, None, 50_000), "s", "S", true, 0);
        q.add(req("r4", Kind::OpenFile, None, 500_000), "s", "S", true, 0);
        let gone = q.sweep(60_000);
        assert_eq!(gone.len(), 1);
        assert_eq!(gone[0].request.id, "r3");
        assert_eq!(q.deny_all().len(), 1);
        assert!(q.cards.is_empty());
    }

    #[test]
    fn caps_the_queue_and_refuses_expired() {
        let mut q = Queue::default();
        for i in 0..MAX_QUEUE {
            assert_eq!(q.add(req(&format!("r{i}"), Kind::OpenFile, None, 999_999), "s", "S", true, 0), Added::Shown);
        }
        assert!(matches!(q.add(req("rx", Kind::OpenFile, None, 999_999), "s", "S", true, 0), Added::Refused(_)));
        let mut q = Queue::default();
        assert!(matches!(q.add(req("ry", Kind::OpenFile, None, 10), "s", "S", true, 10), Added::Refused(_)));
    }
}
