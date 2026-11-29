//! One logged-in connection to a mailbox.

use std::fmt;
use std::time::Duration;

use async_imap::error::Error as ImapError;
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::time::timeout;

use crate::answer::{ask, Answer, Failed};
use crate::error::{login_error, MailError};

/// The server's greeting, as part of connecting.
const GREETING: Duration = Duration::from_secs(20);
/// Any command that is not a body.
const COMMAND: Duration = Duration::from_secs(60);

/// Who logs in. The secret is used for the login command and kept nowhere.
#[derive(Clone, Copy)]
pub struct Login<'a> {
    pub user: &'a str,
    pub secret: &'a str,
}

/// A folder opened read-only.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Folder {
    pub name: String,
    /// UIDs in this folder mean something only under this number.
    pub uid_validity: u32,
    /// The UID the folder's next message will get, or a higher one. What
    /// arrives from now on lies at or above it, and all the folder holds
    /// now lies below it.
    pub uid_next: u32,
    /// How many messages the folder holds.
    pub exists: u32,
}

/// A logged-in connection. Every step has a deadline. The session is over
/// after a deadline, after a lost connection, after an answer that could
/// not be read to its end, and when the caller drops a step before it
/// ends: in each case a command may still be in flight, and its answer
/// must never read as the answer to the next one. Every further step is
/// then `Closed`, and the caller connects again.
pub struct Session<S: AsyncRead + AsyncWrite + Unpin + Send + fmt::Debug> {
    /// None once the session is over, and for the length of each step.
    conn: Option<async_imap::Session<S>>,
    /// Whether the server speaks Gmail's extensions (its own message ids).
    gmail: bool,
    /// Whether the open folder grew since the caller last waited for mail.
    grew: bool,
}

/// How the server ended a command that it answered to the last line.
pub(crate) enum Said {
    Ok(Answer),
    No,
    Bad,
}

impl<S: AsyncRead + AsyncWrite + Unpin + Send + fmt::Debug> fmt::Debug for Session<S> {
    /// Says only whether the session is alive: the stream is the caller's.
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Session")
            .field("alive", &self.conn.is_some())
            .field("gmail", &self.gmail)
            .finish()
    }
}

/// A folder's name as a quoted string. A line end cannot be sent inside
/// one, and would begin a command of its own.
fn quoted(folder: &str) -> Result<String, MailError> {
    if folder.contains(['\r', '\n', '\0']) {
        return Err(MailError::Protocol(
            "the folder's name holds a character that cannot be sent",
        ));
    }
    Ok(format!(
        "\"{}\"",
        folder.replace('\\', "\\\\").replace('"', "\\\"")
    ))
}

impl<S: AsyncRead + AsyncWrite + Unpin + Send + fmt::Debug> Session<S> {
    /// Reads the greeting and logs in over a stream the caller connected
    /// (and secured).
    pub async fn open(stream: S, login: Login<'_>) -> Result<Self, MailError> {
        let mut client = async_imap::Client::new(stream);
        match timeout(GREETING, client.read_response()).await {
            Err(_) => return Err(MailError::Timeout("greeting")),
            Ok(Ok(Some(_))) => {}
            Ok(Ok(None)) | Ok(Err(_)) => return Err(MailError::Closed),
        }
        let mut conn = match timeout(COMMAND, client.login(login.user, login.secret)).await {
            Err(_) => return Err(MailError::Timeout("login")),
            Ok(Ok(conn)) => conn,
            Ok(Err((error, _client))) => return Err(login_error(error)),
        };
        let gmail = match timeout(COMMAND, conn.capabilities()).await {
            Err(_) => return Err(MailError::Timeout("capability")),
            Ok(Err(ImapError::Io(_) | ImapError::ConnectionLost)) => return Err(MailError::Closed),
            Ok(Err(_)) => {
                return Err(MailError::Protocol(
                    "the server did not state what it can do",
                ))
            }
            Ok(Ok(capabilities)) => capabilities.has_str("X-GM-EXT-1"),
        };
        Ok(Session {
            conn: Some(conn),
            gmail,
            grew: false,
        })
    }

    /// Whether the server states Gmail's own id for each message.
    pub fn is_gmail(&self) -> bool {
        self.gmail
    }

    /// The folder that holds all mail (Gmail's All Mail), found by its
    /// flag and never by its name, which follows the account's language.
    /// None where the server has no such folder.
    pub async fn all_mail(&mut self) -> Result<Option<String>, MailError> {
        let answer = self
            .ask(
                COMMAND,
                "list",
                "the server refused to list the folders",
                "LIST \"\" \"*\"",
            )
            .await?;
        Ok(answer.all_mail)
    }

    /// Opens a folder read-only (EXAMINE). Nothing in it can change through
    /// this session.
    pub async fn examine(&mut self, folder: &str) -> Result<Folder, MailError> {
        let command = format!("EXAMINE {}", quoted(folder)?);
        let answer = match self.say(COMMAND, "examine", &command).await? {
            Said::Ok(answer) => answer,
            Said::No => return Err(MailError::NoSuchFolder(folder.to_string())),
            Said::Bad => return Err(MailError::Protocol("the server refused to open the folder")),
        };
        // What a folder holds as it opens is not news.
        self.grew = false;
        let Some(uid_validity) = answer.uid_validity else {
            return Err(MailError::Protocol("the folder states no UIDVALIDITY"));
        };
        let Some(uid_next) = answer.uid_next else {
            return Err(MailError::Protocol("the folder states no UIDNEXT"));
        };
        Ok(Folder {
            name: folder.to_string(),
            uid_validity,
            uid_next,
            exists: answer.exists.unwrap_or(0),
        })
    }

    /// Takes the connection out of the session for the length of a step.
    /// The step hands it back with `keep` only when the server has
    /// answered to the last line. On any other end, also when the caller
    /// drops the step, the connection goes with it and the session is over.
    pub(crate) fn take(&mut self) -> Result<async_imap::Session<S>, MailError> {
        self.conn.take().ok_or(MailError::Closed)
    }

    /// Hands back a connection with no command in flight.
    pub(crate) fn keep(&mut self, conn: async_imap::Session<S>) {
        self.conn = Some(conn);
    }

    /// Notes that the server told of a new message.
    pub(crate) fn note_news(&mut self) {
        self.grew = true;
    }

    /// Whether the server told of a new message since this was last asked.
    pub(crate) fn take_news(&mut self) -> bool {
        std::mem::take(&mut self.grew)
    }

    /// Sends one command and reads its answer under a deadline.
    pub(crate) async fn say(
        &mut self,
        limit: Duration,
        step: &'static str,
        command: &str,
    ) -> Result<Said, MailError> {
        let mut conn = self.take()?;
        let said = match timeout(limit, ask(&mut conn, command)).await {
            Err(_) => return Err(MailError::Timeout(step)),
            Ok(Err(Failed::Lost(error))) => return Err(error),
            Ok(Err(Failed::No { throttled: true })) => Err(MailError::Throttled {
                retry_after_s: None,
            }),
            Ok(Err(Failed::No { throttled: false })) => Ok(Said::No),
            Ok(Err(Failed::Bad)) => Ok(Said::Bad),
            Ok(Ok(answer)) => {
                if answer.exists.is_some() {
                    self.note_news();
                }
                Ok(Said::Ok(answer))
            }
        };
        self.keep(conn);
        said
    }

    /// Sends one command whose refusal is an error in the crate's own words.
    pub(crate) async fn ask(
        &mut self,
        limit: Duration,
        step: &'static str,
        refused: &'static str,
        command: &str,
    ) -> Result<Answer, MailError> {
        match self.say(limit, step, command).await? {
            Said::Ok(answer) => Ok(answer),
            Said::No | Said::Bad => Err(MailError::Protocol(refused)),
        }
    }
}
