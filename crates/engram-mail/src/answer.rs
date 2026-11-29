//! Reads a command's answer to its last line.
//!
//! Every command this crate sends after the login goes through `ask`,
//! which reads what the server states and then the server's last word on
//! the command. A refusal is an error. This matters most for a server that
//! says "slow down": its NO must not read as "nothing there", or a
//! throttled fetch would look like a folder with no mail in it.

use std::fmt;
use std::io;

use async_imap::error::Error as ImapError;
use async_imap::imap_proto::{
    AttributeValue, MailboxDatum, NameAttribute, Response, ResponseCode, Status,
};
use tokio::io::{AsyncRead, AsyncWrite};

use crate::error::{says_throttled, MailError};
use crate::fetch::internal_date_ms;

/// A range of a message's bytes as a server states it.
pub(crate) struct Range {
    /// The byte the range starts at, where the server says so.
    pub origin: Option<u32>,
    /// None where the server states that it holds no bytes.
    pub bytes: Option<Vec<u8>>,
}

/// What a server states about one message in answer to a FETCH, gathered
/// from every line that tells of the message.
#[derive(Default)]
pub(crate) struct Fetched {
    pub uid: Option<u32>,
    pub size: Option<u32>,
    /// None also where the server's date cannot be read.
    pub internal_date_ms: Option<i64>,
    /// The header fields asked for.
    pub header: Option<Vec<u8>>,
    /// The ranges of the whole message the server sent.
    pub ranges: Vec<Range>,
    pub gm_msgid: Option<u64>,
}

impl Fetched {
    /// Takes in one line's statements. What an earlier line stated stays.
    fn take_in(&mut self, attributes: &[AttributeValue<'_>]) {
        for attribute in attributes {
            match attribute {
                AttributeValue::Uid(uid) => {
                    self.uid.get_or_insert(*uid);
                }
                AttributeValue::Rfc822Size(size) => {
                    self.size.get_or_insert(*size);
                }
                AttributeValue::InternalDate(date) => {
                    if self.internal_date_ms.is_none() {
                        self.internal_date_ms = internal_date_ms(date);
                    }
                }
                AttributeValue::BodySection {
                    section: None,
                    index,
                    data,
                } => self.ranges.push(Range {
                    origin: *index,
                    bytes: data.as_deref().map(<[u8]>::to_vec),
                }),
                AttributeValue::BodySection {
                    section: Some(_),
                    data,
                    ..
                } => {
                    if self.header.is_none() {
                        self.header = data.as_deref().map(<[u8]>::to_vec);
                    }
                }
                AttributeValue::GmailMsgId(id) => {
                    self.gm_msgid.get_or_insert(*id);
                }
                _ => {}
            }
        }
    }
}

/// Everything a server stated in answer to one command.
#[derive(Default)]
pub(crate) struct Answer {
    /// One entry per message a FETCH told of, by the message's place in the
    /// folder. A server may tell of one message in more than one line (a
    /// flag another device changed, then what was asked for).
    fetched: Vec<(u32, Fetched)>,
    /// The ids a SEARCH found.
    pub found: Vec<u32>,
    /// The first folder a LIST marked as the one that holds all mail.
    pub all_mail: Option<String>,
    /// How many messages the open folder holds, where the server said so:
    /// it does as a folder opens, and whenever the folder grows.
    pub exists: Option<u32>,
    /// The number under which the open folder's UIDs mean something.
    pub uid_validity: Option<u32>,
    /// The UID the open folder's next message will get, or a higher one.
    pub uid_next: Option<u32>,
}

impl Answer {
    /// What the server stated about the message with this UID, if anything.
    pub fn take(&mut self, uid: u32) -> Option<Fetched> {
        let at = self
            .fetched
            .iter()
            .position(|(_, message)| message.uid == Some(uid))?;
        Some(self.fetched.swap_remove(at).1)
    }

    fn at(&mut self, place: u32) -> &mut Fetched {
        let at = match self.fetched.iter().position(|(known, _)| *known == place) {
            Some(at) => at,
            None => {
                self.fetched.push((place, Fetched::default()));
                self.fetched.len() - 1
            }
        };
        &mut self.fetched[at].1
    }
}

/// Why a command has no answer to act on.
pub(crate) enum Failed {
    /// The server said NO. `throttled` where its words ask the client to
    /// slow down or to come back later.
    No { throttled: bool },
    /// The server said BAD.
    Bad,
    /// The connection is lost, or the answer could not be read to its
    /// end. Nothing more can be asked on this connection.
    Lost(MailError),
}

impl Failed {
    /// How a command ended, by the server's last line on it. The server's
    /// words are read here for what they say and go no further.
    pub(crate) fn unless_ok(status: &Status, said: &str) -> Result<(), Failed> {
        match status {
            Status::Ok => Ok(()),
            Status::No => Err(Failed::No {
                throttled: says_throttled(said),
            }),
            _ => Err(Failed::Bad),
        }
    }
}

impl From<io::Error> for Failed {
    fn from(_: io::Error) -> Self {
        Failed::Lost(MailError::Closed)
    }
}

impl From<ImapError> for Failed {
    fn from(error: ImapError) -> Self {
        match error {
            ImapError::Io(_) | ImapError::ConnectionLost => Failed::Lost(MailError::Closed),
            _ => Failed::Lost(MailError::Protocol("the answer could not be read")),
        }
    }
}

/// Sends a command and gathers what the server states, up to its last
/// word on it.
pub(crate) async fn ask<S: AsyncRead + AsyncWrite + Unpin + Send + fmt::Debug>(
    conn: &mut async_imap::Session<S>,
    command: &str,
) -> Result<Answer, Failed> {
    let id = conn.run_command(command).await?;
    let mut answer = Answer::default();
    loop {
        let Some(response) = conn.read_response().await? else {
            return Err(Failed::Lost(MailError::Closed));
        };
        match response.parsed() {
            Response::Fetch(place, attributes) => answer.at(*place).take_in(attributes),
            Response::MailboxData(MailboxDatum::Search(ids)) => answer.found.extend_from_slice(ids),
            Response::MailboxData(MailboxDatum::List(folder)) => {
                let holds_all = folder
                    .name_attributes
                    .iter()
                    .any(|attribute| matches!(attribute, NameAttribute::All));
                if holds_all && answer.all_mail.is_none() {
                    answer.all_mail = Some(folder.name.to_string());
                }
            }
            Response::MailboxData(MailboxDatum::Exists(count)) => answer.exists = Some(*count),
            Response::Data {
                status: Status::Ok,
                outcome,
            } => match &outcome.code {
                Some(ResponseCode::UidValidity(uid_validity)) => {
                    answer.uid_validity = Some(*uid_validity)
                }
                Some(ResponseCode::UidNext(uid_next)) => answer.uid_next = Some(*uid_next),
                _ => {}
            },
            Response::Done {
                tag,
                status,
                outcome,
            } if *tag == id => {
                let said = format!("{:?} {:?}", outcome.code, outcome.information);
                Failed::unless_ok(status, &said)?;
                return Ok(answer);
            }
            // A warning, a flag another device changed: not this answer.
            _ => {}
        }
    }
}
