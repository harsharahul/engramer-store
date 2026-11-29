//! A scripted IMAP server for the tests: it plays a transcript over an
//! in-memory stream. Each step either says something unprompted, or waits
//! for one line from the client and answers it. It can also stall (never
//! answer) or cut the stream at any step.

#![allow(dead_code)]

use std::sync::{Arc, Mutex};

use tokio::io::{AsyncReadExt, AsyncWriteExt, DuplexStream};
use tokio::task::JoinHandle;

/// What a serving step answers a command with: the command's text in, the answer's bytes out.
pub type Answerer = Box<dyn Fn(&str) -> Vec<u8> + Send>;

pub enum Step {
    /// Bytes the server sends unprompted: the greeting, a line while the client idles.
    Say(Vec<u8>),
    /// A tagged command the client must send (the text after its tag starts
    /// with `command`), and the answer. `{tag}` in the answer is the
    /// command's own tag.
    Expect {
        command: &'static str,
        reply: Vec<u8>,
    },
    /// A line the client sends with no tag (`DONE`), and the answer, where
    /// `{tag}` is the tag of the last tagged command.
    ExpectRaw { line: &'static str, reply: Vec<u8> },
    /// Reads the next command and never answers it.
    Stall,
    /// Closes the stream.
    Cut,
    /// Answers every further tagged command with what the function makes of
    /// it (the command's text without its tag; `{tag}` in the answer is the
    /// command's tag), until the client goes.
    Serve(Answerer),
    /// Reads the next tagged command, sends only the first `keep` bytes of
    /// the answer, and closes the stream.
    CutAfter {
        command: &'static str,
        reply: Vec<u8>,
        keep: usize,
    },
}

/// The greeting every script starts with.
pub fn greeting() -> Step {
    Step::Say(b"* OK IMAP4rev1 server ready\r\n".to_vec())
}

/// A tagged command and its answer as text.
pub fn expect(command: &'static str, reply: &str) -> Step {
    Step::Expect {
        command,
        reply: reply.as_bytes().to_vec(),
    }
}

/// A tagged command and its answer as bytes (an answer that carries a literal).
pub fn expect_bytes(command: &'static str, reply: Vec<u8>) -> Step {
    Step::Expect { command, reply }
}

/// One line of a FETCH answer that lists a message: its UID, size, the day
/// it arrived, and its Message-ID header as a literal (none when `id` is
/// None). `extra` goes in as it is (Gmail's own id).
pub fn listed(seq: u32, uid: u32, size: u32, date: &str, id: Option<&str>, extra: &str) -> String {
    let header = match id {
        Some(id) => format!("Message-ID: {id}\r\n\r\n"),
        None => "\r\n".to_string(),
    };
    format!(
        "* {seq} FETCH (UID {uid} RFC822.SIZE {size} INTERNALDATE \"{date}\"{extra} BODY[HEADER.FIELDS (MESSAGE-ID)] {{{}}}\r\n{header})\r\n",
        header.len()
    )
}

/// The steps of a successful login to Gmail, which states its own message ids.
pub fn gmail_login_steps() -> Vec<Step> {
    vec![
        greeting(),
        expect(
            "LOGIN",
            "{tag} OK sam@example.com authenticated (Success)\r\n",
        ),
        expect(
            "CAPABILITY",
            "* CAPABILITY IMAP4rev1 IDLE X-GM-EXT-1 SPECIAL-USE\r\n{tag} OK Success\r\n",
        ),
    ]
}

/// The three steps of a successful login to a server with no extensions.
pub fn login_steps() -> Vec<Step> {
    vec![
        greeting(),
        expect("LOGIN", "{tag} OK LOGIN completed\r\n"),
        expect(
            "CAPABILITY",
            "* CAPABILITY IMAP4rev1 IDLE\r\n{tag} OK CAPABILITY completed\r\n",
        ),
    ]
}

/// What the client sent, line by line, tags removed.
#[derive(Clone, Default)]
pub struct Transcript(Arc<Mutex<Vec<String>>>);

impl Transcript {
    pub fn lines(&self) -> Vec<String> {
        self.0.lock().unwrap().clone()
    }

    /// Whether any line the client sent starts with `command`.
    pub fn has(&self, command: &str) -> bool {
        self.lines().iter().any(|line| line.starts_with(command))
    }

    fn push(&self, line: String) {
        self.0.lock().unwrap().push(line);
    }
}

pub struct Server {
    /// The client's end of the stream.
    pub stream: DuplexStream,
    pub transcript: Transcript,
    /// Resolves when the script is played out, or says which step failed.
    pub done: JoinHandle<Result<(), String>>,
}

fn with_tag(reply: &[u8], tag: &str) -> Vec<u8> {
    let marker = b"{tag}";
    let mut out = Vec::with_capacity(reply.len());
    let mut at = 0;
    while at < reply.len() {
        if reply[at..].starts_with(marker) {
            out.extend_from_slice(tag.as_bytes());
            at += marker.len();
        } else {
            out.push(reply[at]);
            at += 1;
        }
    }
    out
}

async fn read_line(stream: &mut DuplexStream) -> Option<String> {
    let mut line = Vec::new();
    loop {
        let mut byte = [0u8; 1];
        match stream.read(&mut byte).await {
            Ok(0) | Err(_) => return None,
            Ok(_) => {
                line.push(byte[0]);
                if line.ends_with(b"\r\n") {
                    line.truncate(line.len() - 2);
                    return Some(String::from_utf8_lossy(&line).into_owned());
                }
            }
        }
    }
}

/// Starts a server that plays `steps` and hands back the client's end.
pub fn serve(steps: Vec<Step>) -> Server {
    let (client, mut server) = tokio::io::duplex(64 * 1024);
    let transcript = Transcript::default();
    let seen = transcript.clone();
    let done = tokio::spawn(async move {
        let mut last_tag = String::new();
        for (index, step) in steps.into_iter().enumerate() {
            match step {
                Step::Say(bytes) => {
                    server
                        .write_all(&bytes)
                        .await
                        .map_err(|e| format!("step {index}: {e}"))?;
                }
                Step::Expect { command, reply } => {
                    let line = read_line(&mut server)
                        .await
                        .ok_or(format!("step {index}: the client hung up before {command}"))?;
                    let (tag, rest) = line.split_once(' ').unwrap_or((line.as_str(), ""));
                    seen.push(rest.to_string());
                    if !rest.starts_with(command) {
                        return Err(format!("step {index}: expected {command}, got {rest}"));
                    }
                    last_tag = tag.to_string();
                    server
                        .write_all(&with_tag(&reply, tag))
                        .await
                        .map_err(|e| format!("step {index}: {e}"))?;
                }
                Step::ExpectRaw {
                    line: expected,
                    reply,
                } => {
                    let line = read_line(&mut server).await.ok_or(format!(
                        "step {index}: the client hung up before {expected}"
                    ))?;
                    seen.push(line.clone());
                    if line != expected {
                        return Err(format!("step {index}: expected {expected}, got {line}"));
                    }
                    server
                        .write_all(&with_tag(&reply, &last_tag))
                        .await
                        .map_err(|e| format!("step {index}: {e}"))?;
                }
                Step::Stall => {
                    if let Some(line) = read_line(&mut server).await {
                        let rest = line.split_once(' ').map(|(_, rest)| rest).unwrap_or("");
                        seen.push(rest.to_string());
                    }
                    // Holds the stream open and says nothing more.
                    std::future::pending::<()>().await;
                }
                Step::Cut => {
                    drop(server);
                    return Ok(());
                }
                Step::Serve(answer) => {
                    while let Some(line) = read_line(&mut server).await {
                        let (tag, rest) = line.split_once(' ').unwrap_or((line.as_str(), ""));
                        seen.push(rest.to_string());
                        let reply = with_tag(&answer(rest), tag);
                        if server.write_all(&reply).await.is_err() {
                            break;
                        }
                    }
                    return Ok(());
                }
                Step::CutAfter {
                    command,
                    reply,
                    keep,
                } => {
                    let line = read_line(&mut server)
                        .await
                        .ok_or(format!("step {index}: the client hung up before {command}"))?;
                    let (tag, rest) = line.split_once(' ').unwrap_or((line.as_str(), ""));
                    seen.push(rest.to_string());
                    if !rest.starts_with(command) {
                        return Err(format!("step {index}: expected {command}, got {rest}"));
                    }
                    let reply = with_tag(&reply, tag);
                    let _ = server.write_all(&reply[..keep.min(reply.len())]).await;
                    drop(server);
                    return Ok(());
                }
            }
        }
        // The script is played out: keep the stream open until the client goes.
        let mut rest = Vec::new();
        let _ = server.read_to_end(&mut rest).await;
        Ok(())
    });
    Server {
        stream: client,
        transcript,
        done,
    }
}
