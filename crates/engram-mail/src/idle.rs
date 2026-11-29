//! Waiting for new mail.
//!
//! A session that has a folder open asks the server to tell it when a
//! message arrives (IDLE). The wait ends when one does, when the caller
//! says stop, or by itself after 25 minutes: a server may drop a client
//! that waits 29, so the caller starts a new wait before that.

use std::fmt;
use std::time::Duration;

use async_imap::error::Error as ImapError;
use async_imap::imap_proto::{MailboxDatum, Response, Status};
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::sync::Notify;
use tokio::time::{sleep_until, timeout, Instant};

use crate::error::MailError;
use crate::session::Session;

/// The server's answer to the start of a wait, and to its end.
const COMMAND: Duration = Duration::from_secs(60);
/// How long one wait lasts when nothing happens.
const REARM: Duration = Duration::from_secs(25 * 60);

/// How a wait ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Waited {
    /// The folder holds a message it did not hold before.
    NewMail,
    /// Nothing happened for 25 minutes; the caller waits again.
    Rearm,
    /// The caller said stop.
    Stopped,
}

/// What ended the waiting itself.
enum Ended {
    Waited(Waited),
    Gone,
}

/// Waits in the folder the session has open until a message arrives, the
/// caller stops it (`stop.notify_one()`, also before the wait began), or 25
/// minutes pass. The wait is ended with the server before this returns, so
/// the session goes on. A server that does not announce new mail answers
/// `Protocol`, and the session goes on as well: the caller checks by the
/// clock instead.
pub async fn wait_for_mail<S: AsyncRead + AsyncWrite + Unpin + Send + fmt::Debug>(
    session: &mut Session<S>,
    stop: &Notify,
) -> Result<Waited, MailError> {
    const REFUSED: &str = "the server does not announce new mail";
    let inner = session.live()?;
    let begin = async {
        let id = inner.run_command("IDLE").await?;
        loop {
            let Some(response) = inner.read_response().await? else {
                return Err(ImapError::ConnectionLost);
            };
            match response.parsed() {
                Response::Continue { .. } => return Ok(Some(id)),
                // The command is over before it began: the server has no such wait.
                Response::Done { tag, .. } if *tag == id => return Ok(None),
                _ => {}
            }
        }
    };
    let id = match timeout(COMMAND, begin).await {
        Err(_) => return Err(session.over(MailError::Timeout("idle"))),
        Ok(Err(error)) => return Err(session.failed(error, REFUSED)),
        Ok(Ok(None)) => return Err(MailError::Protocol(REFUSED)),
        Ok(Ok(Some(id))) => id,
    };

    let deadline = Instant::now() + REARM;
    let inner = session.live()?;
    let ended = loop {
        tokio::select! {
            biased;
            _ = stop.notified() => break Ended::Waited(Waited::Stopped),
            _ = sleep_until(deadline) => break Ended::Waited(Waited::Rearm),
            response = inner.read_response() => match response {
                Err(_) | Ok(None) => break Ended::Gone,
                Ok(Some(response)) => match response.parsed() {
                    Response::MailboxData(MailboxDatum::Exists(_)) => break Ended::Waited(Waited::NewMail),
                    Response::Data { status: Status::Bye, .. } => break Ended::Gone,
                    // A keepalive, a flag that changed: the wait goes on to its own time.
                    _ => {}
                },
            },
        }
    };
    let mut waited = match ended {
        Ended::Gone => return Err(session.over(MailError::Closed)),
        Ended::Waited(waited) => waited,
    };

    let inner = session.live()?;
    let end = async {
        inner.run_command_untagged("DONE").await?;
        let mut arrived = false;
        loop {
            let Some(response) = inner.read_response().await? else {
                return Err(ImapError::ConnectionLost);
            };
            match response.parsed() {
                Response::Done { tag, .. } if *tag == id => return Ok(arrived),
                // A message that arrives while the wait is being ended still counts.
                Response::MailboxData(MailboxDatum::Exists(_)) => arrived = true,
                _ => {}
            }
        }
    };
    match timeout(COMMAND, end).await {
        Err(_) => Err(session.over(MailError::Timeout("idle"))),
        Ok(Err(error)) => Err(session.failed(error, "the server did not end the wait")),
        Ok(Ok(arrived)) => {
            if arrived && waited == Waited::Rearm {
                waited = Waited::NewMail;
            }
            Ok(waited)
        }
    }
}
