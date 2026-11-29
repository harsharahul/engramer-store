//! A scripted IMAP server for the tests: it plays a transcript over an
//! in-memory stream. Each step either says something unprompted, or waits
//! for one line from the client and answers it. It can also stall (never
//! answer) or cut the stream at any step.
//!
//! The server is strict. A test fails when the client sends a command that
//! can change a mailbox, a command the script does not expect, or less than
//! the script expects. The check runs when the client lets go of its end of
//! the stream, so no test has to ask for it.

#![allow(dead_code)]

use std::fmt;
use std::io;
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll};

use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, DuplexStream, ReadBuf};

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
    /// Reads what the client sends and never answers. The last step of a script.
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

/// How the script went so far, as the server sees it.
#[derive(Default)]
struct Verdict {
    /// The first thing the client sent that the script does not allow.
    failure: Option<String>,
    /// Whether every step was reached.
    played: bool,
    /// What the server waits for.
    waiting: Option<&'static str>,
}

#[derive(Clone, Default)]
struct Watch(Arc<Mutex<Verdict>>);

impl Watch {
    fn waits_for(&self, command: &'static str) {
        self.0.lock().unwrap().waiting = Some(command);
    }

    fn played(&self) {
        self.0.lock().unwrap().played = true;
    }

    fn failed(&self, failure: String) {
        self.0.lock().unwrap().failure.get_or_insert(failure);
    }

    /// What is wrong with the script's run, if anything.
    fn complaint(&self) -> Option<String> {
        let verdict = self.0.lock().unwrap();
        if let Some(failure) = &verdict.failure {
            return Some(failure.clone());
        }
        if !verdict.played {
            return Some(match verdict.waiting {
                Some(command) => {
                    format!("the script was not played out: the server still waits for {command}")
                }
                None => "the script was not played out".to_string(),
            });
        }
        None
    }
}

/// The client's end of the stream. When the client lets go of it, the
/// script must be played out, and the client must have sent nothing that
/// the script does not allow.
pub struct Stream {
    inner: DuplexStream,
    watch: Watch,
}

impl fmt::Debug for Stream {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("Stream")
    }
}

impl AsyncRead for Stream {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        Pin::new(&mut self.inner).poll_read(cx, buf)
    }
}

impl AsyncWrite for Stream {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        Pin::new(&mut self.inner).poll_write(cx, buf)
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.inner).poll_flush(cx)
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.inner).poll_shutdown(cx)
    }
}

impl Drop for Stream {
    fn drop(&mut self) {
        // A test that already fails says why itself.
        if std::thread::panicking() {
            return;
        }
        if let Some(complaint) = self.watch.complaint() {
            panic!("{complaint}");
        }
    }
}

pub struct Server {
    /// The client's end of the stream.
    pub stream: Stream,
    pub transcript: Transcript,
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

/// Why a client that only reads may not send `command` (its text without
/// the tag), if it may not. A command is one in any case of its letters.
fn forbidden(command: &str) -> Option<String> {
    let upper = command.to_ascii_uppercase();
    let reads_only = [
        "LOGIN ",
        "CAPABILITY",
        "LIST ",
        "EXAMINE ",
        "UID SEARCH ",
        "UID FETCH ",
        "IDLE",
        "DONE",
        "NOOP",
        "LOGOUT",
    ]
    .iter()
    .any(|allowed| upper.starts_with(allowed));
    // A fetch of a body marks the message read, unless it only peeks.
    let marks_read = upper.starts_with("UID FETCH ")
        && ["BODY[", "RFC822)", "RFC822 ", "RFC822.TEXT"]
            .iter()
            .any(|item| upper.contains(item));
    (!reads_only || marks_read)
        .then(|| format!("the client sent a command that can change a mailbox: {command}"))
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

/// The client's next line as its tag and its text; None when the client
/// went. The line that ends a wait has no tag.
async fn next_line(
    stream: &mut DuplexStream,
    seen: &Transcript,
) -> Result<Option<(String, String)>, String> {
    let Some(line) = read_line(stream).await else {
        return Ok(None);
    };
    let (tag, text) = match line.split_once(' ') {
        Some((tag, text)) if line != "DONE" => (tag.to_string(), text.to_string()),
        _ => (String::new(), line),
    };
    seen.push(text.clone());
    match forbidden(&text) {
        Some(why) => Err(why),
        None => Ok(Some((tag, text))),
    }
}

/// Plays the script. An error says what the client did that the script
/// does not allow. A client that goes early is found by the check that
/// runs as it lets go of the stream.
async fn play(
    steps: Vec<Step>,
    mut server: DuplexStream,
    seen: Transcript,
    watch: Watch,
) -> Result<(), String> {
    let mut last_tag = String::new();
    for step in steps {
        match step {
            Step::Say(bytes) => {
                let _ = server.write_all(&bytes).await;
            }
            Step::Expect { command, reply } => {
                watch.waits_for(command);
                let (tag, text) = loop {
                    let Some((tag, text)) = next_line(&mut server, &seen).await? else {
                        return Ok(());
                    };
                    // A client may ask for news at any time. A script that
                    // does not look at that answers it and goes on.
                    if text == "NOOP" && command != "NOOP" {
                        let done = format!("{tag} OK NOOP completed\r\n");
                        let _ = server.write_all(done.as_bytes()).await;
                        continue;
                    }
                    break (tag, text);
                };
                if !text.starts_with(command) {
                    return Err(format!("expected {command}, got {text}"));
                }
                let _ = server.write_all(&with_tag(&reply, &tag)).await;
                last_tag = tag;
            }
            Step::ExpectRaw { line, reply } => {
                watch.waits_for(line);
                let Some((_, text)) = next_line(&mut server, &seen).await? else {
                    return Ok(());
                };
                if text != line {
                    return Err(format!("expected {line}, got {text}"));
                }
                let _ = server.write_all(&with_tag(&reply, &last_tag)).await;
            }
            Step::Stall => {
                watch.played();
                // Holds the stream open and says nothing more.
                while next_line(&mut server, &seen).await?.is_some() {}
                return Ok(());
            }
            Step::Cut => {
                watch.played();
                return Ok(());
            }
            Step::Serve(answer) => {
                watch.played();
                while let Some((tag, text)) = next_line(&mut server, &seen).await? {
                    let reply = with_tag(&answer(&text), &tag);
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
                watch.waits_for(command);
                let Some((tag, text)) = next_line(&mut server, &seen).await? else {
                    return Ok(());
                };
                if !text.starts_with(command) {
                    return Err(format!("expected {command}, got {text}"));
                }
                watch.played();
                let reply = with_tag(&reply, &tag);
                let _ = server.write_all(&reply[..keep.min(reply.len())]).await;
                return Ok(());
            }
        }
    }
    watch.played();
    // The script is played out: the stream stays open until the client
    // goes, and a line the client sends now is one too many.
    match next_line(&mut server, &seen).await? {
        Some((_, text)) => Err(format!("the script is over, and the client sent {text}")),
        None => Ok(()),
    }
}

/// Starts a server that plays `steps` and hands back the client's end.
pub fn serve(steps: Vec<Step>) -> Server {
    let (client, server) = tokio::io::duplex(64 * 1024);
    let transcript = Transcript::default();
    let watch = Watch::default();
    let (seen, watching) = (transcript.clone(), watch.clone());
    tokio::spawn(async move {
        if let Err(failure) = play(steps, server, seen, watching.clone()).await {
            watching.failed(failure);
        }
    });
    Server {
        stream: Stream {
            inner: client,
            watch,
        },
        transcript,
    }
}
