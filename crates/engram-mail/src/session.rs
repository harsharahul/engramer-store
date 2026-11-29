//! One logged-in connection to a mailbox.

use std::fmt;
use std::time::Duration;

use async_imap::error::Error as ImapError;
use async_imap::types::NameAttribute;
use futures_util::TryStreamExt as _;
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::time::timeout;

use crate::error::{command_error, login_error, MailError};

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
    /// How many messages the folder holds.
    pub exists: u32,
}

/// A logged-in connection. Every step has a deadline; after a deadline or a
/// lost connection the session is over and every further step is `Closed`.
pub struct Session<S: AsyncRead + AsyncWrite + Unpin + Send + fmt::Debug> {
    /// None once the session is over.
    inner: Option<async_imap::Session<S>>,
    /// Whether the server speaks Gmail's extensions (its own message ids).
    gmail: bool,
}

impl<S: AsyncRead + AsyncWrite + Unpin + Send + fmt::Debug> fmt::Debug for Session<S> {
    /// Says only whether the session is alive: the stream is the caller's.
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Session")
            .field("alive", &self.inner.is_some())
            .field("gmail", &self.gmail)
            .finish()
    }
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
        let inner = match timeout(COMMAND, client.login(login.user, login.secret)).await {
            Err(_) => return Err(MailError::Timeout("login")),
            Ok(Ok(session)) => session,
            Ok(Err((error, _client))) => return Err(login_error(error)),
        };
        let mut session = Session {
            inner: Some(inner),
            gmail: false,
        };
        let capabilities = {
            let inner = session.live()?;
            timeout(COMMAND, inner.capabilities()).await
        };
        match capabilities {
            Err(_) => return Err(session.over(MailError::Timeout("capability"))),
            Ok(Err(error)) => {
                return Err(session.failed(error, "the server did not state what it can do"))
            }
            Ok(Ok(capabilities)) => session.gmail = capabilities.has_str("X-GM-EXT-1"),
        }
        Ok(session)
    }

    /// Whether the server states Gmail's own id for each message.
    pub fn is_gmail(&self) -> bool {
        self.gmail
    }

    /// The folder that holds all mail (Gmail's All Mail), found by its
    /// flag and never by its name, which follows the account's language.
    /// None where the server has no such folder.
    pub async fn all_mail(&mut self) -> Result<Option<String>, MailError> {
        let inner = self.live()?;
        let listing = async {
            let mut names = inner.list(Some(""), Some("*")).await?;
            let mut found = None;
            // Read to the end: the answer is over only with its last line.
            while let Some(name) = names.try_next().await? {
                if found.is_none()
                    && name
                        .attributes()
                        .iter()
                        .any(|attribute| matches!(attribute, NameAttribute::All))
                {
                    found = Some(name.name().to_string());
                }
            }
            Ok::<_, ImapError>(found)
        };
        match timeout(COMMAND, listing).await {
            Err(_) => Err(self.over(MailError::Timeout("list"))),
            Ok(Err(error)) => Err(self.failed(error, "the server refused to list the folders")),
            Ok(Ok(found)) => Ok(found),
        }
    }

    /// Opens a folder read-only (EXAMINE). Nothing in it can change through
    /// this session.
    pub async fn examine(&mut self, folder: &str) -> Result<Folder, MailError> {
        let inner = self.live()?;
        match timeout(COMMAND, inner.examine(folder)).await {
            Err(_) => Err(self.over(MailError::Timeout("examine"))),
            Ok(Err(ImapError::No(_))) => Err(MailError::NoSuchFolder(folder.to_string())),
            Ok(Err(error)) => Err(self.failed(error, "the server refused to open the folder")),
            Ok(Ok(mailbox)) => match mailbox.uid_validity {
                Some(uid_validity) => Ok(Folder {
                    name: folder.to_string(),
                    uid_validity,
                    exists: mailbox.exists,
                }),
                None => Err(MailError::Protocol("the folder states no UIDVALIDITY")),
            },
        }
    }

    /// The connection, while the session is alive.
    pub(crate) fn live(&mut self) -> Result<&mut async_imap::Session<S>, MailError> {
        self.inner.as_mut().ok_or(MailError::Closed)
    }

    /// Ends the session and hands the error back: after a deadline a
    /// command may still be in flight, so nothing more can be asked.
    pub(crate) fn over(&mut self, error: MailError) -> MailError {
        self.inner = None;
        error
    }

    /// A failed command in this crate's terms; a lost connection ends the session.
    pub(crate) fn failed(&mut self, error: ImapError, refused: &'static str) -> MailError {
        let error = command_error(error, refused);
        if error == MailError::Closed {
            self.inner = None;
        }
        error
    }
}
