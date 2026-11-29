//! Waiting for new mail.
//!
//! A session that has a folder open asks the server to tell it when a
//! message arrives (IDLE). The wait ends when one does, when the caller
//! says stop, or by itself after 25 minutes: a server may drop a client
//! that waits 29, so the caller starts a new wait before that.

use std::fmt;
use std::time::Duration;

use async_imap::imap_proto::{MailboxDatum, Response, Status};
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::sync::Notify;
use tokio::time::{sleep_until, timeout, Instant};

use crate::answer::Failed;
use crate::error::MailError;
use crate::session::Session;

/// The server's answer to the start of a wait, and to its end.
const COMMAND: Duration = Duration::from_secs(60);
/// How long one wait lasts when nothing happens.
const REARM: Duration = Duration::from_secs(25 * 60);

/// What `wait_for_mail` answers on a server that does not announce new
/// mail. The session goes on, and the caller checks by the clock instead.
pub const WAIT_REFUSED: MailError = MailError::Protocol("the server does not announce new mail");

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

/// Waits in the folder the session has open until a message arrives, the
/// caller stops it (`stop.notify_one()`, also before the wait began), or 25
/// minutes pass. The wait is ended with the server before this returns, so
/// the session goes on.
///
/// A message the server told of while it answered an earlier step (a
/// listing, a fetch) is new mail at once, with no wait: the listing that
/// was under way may not hold it.
///
/// A server that does not announce new mail answers `WAIT_REFUSED`, and
/// the session goes on as well: the caller checks by the clock instead.
///
/// To end a wait, notify `stop`. A wait that is dropped leaves the server
/// waiting, so it ends the session.
pub async fn wait_for_mail<S: AsyncRead + AsyncWrite + Unpin + Send + fmt::Debug>(
    session: &mut Session<S>,
    stop: &Notify,
) -> Result<Waited, MailError> {
    if session.take_news() {
        return Ok(Waited::NewMail);
    }
    let mut conn = session.take()?;

    let begin = async {
        let id = conn.run_command("IDLE").await?;
        let mut arrived = false;
        loop {
            let Some(response) = conn.read_response().await? else {
                return Err(Failed::Lost(MailError::Closed));
            };
            match response.parsed() {
                Response::Continue { .. } => return Ok((id, arrived)),
                Response::MailboxData(MailboxDatum::Exists(_)) => arrived = true,
                Response::Done {
                    tag,
                    status,
                    outcome,
                } if *tag == id => {
                    let said = format!("{:?} {:?}", outcome.code, outcome.information);
                    Failed::unless_ok(status, &said)?;
                    // The command ended before a wait began.
                    return Err(Failed::Bad);
                }
                _ => {}
            }
        }
    };
    let (id, arrived) = match timeout(COMMAND, begin).await {
        Err(_) => return Err(MailError::Timeout("idle")),
        Ok(Err(Failed::Lost(error))) => return Err(error),
        Ok(Err(refusal)) => {
            // The server answered to the last line: the session goes on.
            session.keep(conn);
            return Err(match refusal {
                Failed::No { throttled: true } => MailError::Throttled {
                    retry_after_s: None,
                },
                _ => WAIT_REFUSED,
            });
        }
        Ok(Ok(begun)) => begun,
    };

    // A message that arrived as the wait began ends it at once.
    let mut waited = Waited::NewMail;
    if !arrived {
        let deadline = Instant::now() + REARM;
        waited = loop {
            tokio::select! {
                biased;
                _ = stop.notified() => break Waited::Stopped,
                _ = sleep_until(deadline) => break Waited::Rearm,
                response = conn.read_response() => match response {
                    Err(_) | Ok(None) => return Err(MailError::Closed),
                    Ok(Some(response)) => match response.parsed() {
                        Response::MailboxData(MailboxDatum::Exists(_)) => break Waited::NewMail,
                        Response::Data { status: Status::Bye, .. } => return Err(MailError::Closed),
                        // A keepalive, a flag that changed: the wait goes on to its own time.
                        _ => {}
                    },
                },
            }
        };
    }

    let end = async {
        conn.run_command_untagged("DONE").await?;
        let mut arrived = false;
        loop {
            let Some(response) = conn.read_response().await? else {
                return Err(Failed::Lost(MailError::Closed));
            };
            match response.parsed() {
                Response::Done { tag, .. } if *tag == id => return Ok(arrived),
                Response::MailboxData(MailboxDatum::Exists(_)) => arrived = true,
                _ => {}
            }
        }
    };
    let arrived = match timeout(COMMAND, end).await {
        Err(_) => return Err(MailError::Timeout("idle")),
        Ok(Err(Failed::Lost(error))) => return Err(error),
        Ok(Err(_)) => return Err(MailError::Protocol("the server did not end the wait")),
        Ok(Ok(arrived)) => arrived,
    };
    session.keep(conn);
    // A message that arrives while the wait is being ended still counts:
    // now, or at the next wait where the caller asked to stop.
    if arrived {
        match waited {
            Waited::Rearm => waited = Waited::NewMail,
            Waited::Stopped => session.note_news(),
            Waited::NewMail => {}
        }
    }
    Ok(waited)
}
