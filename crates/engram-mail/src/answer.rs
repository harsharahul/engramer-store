//! Reads a command's answer to its last line.
//!
//! Every command this crate sends for a listing, a search or a fetch goes
//! through `ask`, which reads what the server states and then the server's
//! last word on the command. A refusal is an error. This matters most for
//! a server that says "slow down": its NO must not read as "nothing there",
//! or a throttled fetch would look like a folder with no mail in it.

use std::fmt;

use async_imap::error::Error as ImapError;
use async_imap::imap_proto::{AttributeValue, MailboxDatum, NameAttribute, Response, Status};
use tokio::io::{AsyncRead, AsyncWrite};

use crate::fetch::internal_date_ms;

/// What one line of a FETCH answer states about a message.
#[derive(Default)]
pub(crate) struct Fetched {
    pub uid: Option<u32>,
    pub size: Option<u32>,
    pub internal_date_ms: Option<i64>,
    /// The bytes of the one section asked for: a header field, or a range of the body.
    pub section: Option<Vec<u8>>,
    pub gm_msgid: Option<u64>,
}

impl Fetched {
    fn of(attributes: &[AttributeValue<'_>]) -> Fetched {
        let mut fetched = Fetched::default();
        for attribute in attributes {
            match attribute {
                AttributeValue::Uid(uid) => fetched.uid = Some(*uid),
                AttributeValue::Rfc822Size(size) => fetched.size = Some(*size),
                AttributeValue::InternalDate(date) => {
                    fetched.internal_date_ms = internal_date_ms(date)
                }
                AttributeValue::BodySection { data, .. } => {
                    fetched.section = Some(data.as_deref().map(<[u8]>::to_vec).unwrap_or_default());
                }
                AttributeValue::GmailMsgId(id) => fetched.gm_msgid = Some(*id),
                _ => {}
            }
        }
        fetched
    }
}

/// Everything a server stated in answer to one command.
#[derive(Default)]
pub(crate) struct Answer {
    /// One entry per message a FETCH answered for.
    pub fetched: Vec<Fetched>,
    /// The ids a SEARCH found.
    pub found: Vec<u32>,
    /// The first folder a LIST marked as the one that holds all mail.
    pub all_mail: Option<String>,
}

/// Sends a command and gathers what the server states, up to its last
/// word on it. The server's words are read for what they say (a refusal,
/// a "slow down") and kept only inside the error the caller maps away.
pub(crate) async fn ask<S: AsyncRead + AsyncWrite + Unpin + Send + fmt::Debug>(
    inner: &mut async_imap::Session<S>,
    command: &str,
) -> Result<Answer, ImapError> {
    let id = inner.run_command(command).await?;
    let mut answer = Answer::default();
    loop {
        let Some(response) = inner.read_response().await? else {
            return Err(ImapError::ConnectionLost);
        };
        match response.parsed() {
            Response::Fetch(_, attributes) => answer.fetched.push(Fetched::of(attributes)),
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
            Response::Done {
                tag,
                status,
                outcome,
            } if *tag == id => {
                let said = format!("{:?} {:?}", outcome.code, outcome.information);
                return match status {
                    Status::Ok => Ok(answer),
                    Status::No => Err(ImapError::No(said)),
                    _ => Err(ImapError::Bad(said)),
                };
            }
            // What a server tells unasked (a new message, a flag) is not this answer.
            _ => {}
        }
    }
}
