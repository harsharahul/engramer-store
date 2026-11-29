//! What can go wrong while reading a mailbox.

use std::fmt;

use async_imap::error::Error as ImapError;

/// What went wrong, in terms the caller can act on.
///
/// No variant carries the password, and none carries a server's own words:
/// a server may echo a command back in its refusal, and the login command
/// holds the password. `Unreachable` and `Tls` carry the text of the
/// caller's own connection error, which the caller made before any login.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MailError {
    /// The server could not be reached.
    Unreachable(String),
    /// The secure connection could not be made, or the certificate not checked.
    Tls(String),
    /// The server refused the user or the password. Gmail asks for an app
    /// password where a plain one was given.
    LoginRefused { needs_app_password: bool },
    /// The server asks the client to slow down or come back later.
    Throttled { retry_after_s: Option<u32> },
    /// The mailbox has no such folder.
    NoSuchFolder(String),
    /// The named step got no answer in its time.
    Timeout(&'static str),
    /// The server answered in a way this client cannot act on; the words
    /// are this crate's own.
    Protocol(&'static str),
    /// The connection ended.
    Closed,
}

impl fmt::Display for MailError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            MailError::Unreachable(detail) => {
                write!(f, "the mail server could not be reached: {detail}")
            }
            MailError::Tls(detail) => {
                write!(f, "no secure connection to the mail server: {detail}")
            }
            MailError::LoginRefused {
                needs_app_password: true,
            } => write!(f, "the mail server asks for an app password"),
            MailError::LoginRefused {
                needs_app_password: false,
            } => write!(f, "the mail server refused the user or the password"),
            MailError::Throttled {
                retry_after_s: Some(seconds),
            } => write!(f, "the mail server asks to wait {seconds} s"),
            MailError::Throttled {
                retry_after_s: None,
            } => write!(f, "the mail server asks to come back later"),
            MailError::NoSuchFolder(folder) => write!(f, "the mailbox has no folder {folder}"),
            MailError::Timeout(step) => {
                write!(f, "the mail server did not answer in time ({step})")
            }
            MailError::Protocol(what) => {
                write!(f, "the mail server's answer could not be used: {what}")
            }
            MailError::Closed => write!(f, "the connection to the mail server ended"),
        }
    }
}

impl std::error::Error for MailError {}

/// Whether a server's refusal says "slow down" or "come back later": the
/// words servers use for it, Gmail's and others'.
pub(crate) fn says_throttled(text: &str) -> bool {
    let text = text.to_ascii_lowercase();
    [
        "throttled",
        "overquota",
        "too many",
        "rate limit",
        "try again later",
        "unavailable",
    ]
    .iter()
    .any(|word| text.contains(word))
}

/// The error for a command that failed, in this crate's terms. `refused`
/// names what the server said no to; the server's own text goes nowhere.
pub(crate) fn command_error(error: ImapError, refused: &'static str) -> MailError {
    match error {
        ImapError::Io(_) | ImapError::ConnectionLost => MailError::Closed,
        ImapError::No(text) if says_throttled(&text) => MailError::Throttled {
            retry_after_s: None,
        },
        ImapError::No(_) | ImapError::Bad(_) => MailError::Protocol(refused),
        _ => MailError::Protocol("the answer could not be read"),
    }
}

/// The error for a refused login.
pub(crate) fn login_error(error: ImapError) -> MailError {
    match error {
        ImapError::No(text)
            if text
                .to_ascii_lowercase()
                .contains("application-specific password") =>
        {
            MailError::LoginRefused {
                needs_app_password: true,
            }
        }
        ImapError::No(text) if says_throttled(&text) => MailError::Throttled {
            retry_after_s: None,
        },
        ImapError::No(_) => MailError::LoginRefused {
            needs_app_password: false,
        },
        ImapError::Io(_) | ImapError::ConnectionLost => MailError::Closed,
        ImapError::Bad(_) => MailError::Protocol("the server could not read the login"),
        ImapError::Validate(_) => {
            MailError::Protocol("the user or the password holds a character that cannot be sent")
        }
        _ => MailError::Protocol("the answer to the login could not be read"),
    }
}
