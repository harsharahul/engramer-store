//! Listing what a folder holds, and fetching a message's bytes in ranges.
//!
//! Nothing here marks a message read: a body is asked for with BODY.PEEK,
//! and a listing asks for the size, the day of arrival and one header.

use std::fmt;
use std::time::Duration;

use tokio::io::{AsyncRead, AsyncWrite};

use crate::error::MailError;
use crate::session::Session;

/// Any command that is not a body.
const COMMAND: Duration = Duration::from_secs(60);
/// One range of a message's bytes.
const BODY: Duration = Duration::from_secs(120);
/// The most bytes one range may hold.
pub const RANGE_MAX: u32 = 8 * 1024 * 1024;

const DAY_MS: i64 = 86_400_000;
const MONTHS: [&str; 12] = [
    "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
];

/// A message as a listing states it, before any of its bytes are fetched.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Listed {
    pub uid: u32,
    /// The whole message's size in bytes.
    pub size: u32,
    /// When the server took the message in, in milliseconds since 1970.
    pub internal_date_ms: i64,
    /// The value of the Message-ID header as the server sent it, a fold
    /// included; None where the message has none.
    pub message_id: Option<String>,
    /// Gmail's own id for the message, where the server states one.
    pub gm_msgid: Option<u64>,
}

/// Days since 1970 of a civil date (the proleptic Gregorian calendar).
fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let year = if month <= 2 { year - 1 } else { year };
    let era = year.div_euclid(400);
    let year_of_era = year.rem_euclid(400);
    let shifted_month = if month > 2 { month - 3 } else { month + 9 };
    let day_of_year = (153 * shifted_month + 2) / 5 + day - 1;
    let day_of_era = year_of_era * 365 + year_of_era / 4 - year_of_era / 100 + day_of_year;
    era * 146_097 + day_of_era - 719_468
}

/// The day of an instant as IMAP writes it ("15-Jul-2026"), in UTC.
fn imap_day(ms: i64) -> String {
    let z = ms.div_euclid(DAY_MS) + 719_468;
    let era = z.div_euclid(146_097);
    let day_of_era = z.rem_euclid(146_097);
    let year_of_era =
        (day_of_era - day_of_era / 1_460 + day_of_era / 36_524 - day_of_era / 146_096) / 365;
    let day_of_year = day_of_era - (365 * year_of_era + year_of_era / 4 - year_of_era / 100);
    let shifted_month = (5 * day_of_year + 2) / 153;
    let day = day_of_year - (153 * shifted_month + 2) / 5 + 1;
    let month = if shifted_month < 10 {
        shifted_month + 3
    } else {
        shifted_month - 9
    };
    let year = year_of_era + era * 400 + i64::from(month <= 2);
    format!("{day}-{}-{year}", MONTHS[(month - 1) as usize])
}

/// The instant an INTERNALDATE states ("17-Jul-2026 02:44:25 +0000"), in
/// milliseconds since 1970; None where it is not written that way.
pub(crate) fn internal_date_ms(text: &str) -> Option<i64> {
    let mut parts = text.split_whitespace();
    let (date, time, zone) = (parts.next()?, parts.next()?, parts.next()?);
    let mut date = date.split('-');
    let day: i64 = date.next()?.parse().ok()?;
    let month = date.next()?;
    let month = MONTHS
        .iter()
        .position(|name| name.eq_ignore_ascii_case(month))? as i64
        + 1;
    let year: i64 = date.next()?.parse().ok()?;
    let mut time = time.split(':');
    let hour: i64 = time.next()?.parse().ok()?;
    let minute: i64 = time.next()?.parse().ok()?;
    let second: i64 = time.next()?.parse().ok()?;
    let (sign, digits) = match zone.split_at_checked(1)? {
        ("+", digits) => (1, digits),
        ("-", digits) => (-1, digits),
        _ => return None,
    };
    if digits.len() != 4 || !(1..=31).contains(&day) || hour > 23 || minute > 59 || second > 60 {
        return None;
    }
    let offset: i64 = digits.parse().ok()?;
    let offset_ms = sign * ((offset / 100) * 3_600_000 + (offset % 100) * 60_000);
    Some(
        days_from_civil(year, month, day) * DAY_MS
            + hour * 3_600_000
            + minute * 60_000
            + second * 1_000
            - offset_ms,
    )
}

/// UIDs in ascending order as a sequence set: "11:12,20".
fn sequence_set(uids: &[u32]) -> String {
    let mut parts: Vec<String> = Vec::new();
    let mut at = 0;
    while at < uids.len() {
        let mut end = at;
        while end + 1 < uids.len() && uids[end + 1] == uids[end] + 1 {
            end += 1;
        }
        parts.push(if end == at {
            uids[at].to_string()
        } else {
            format!("{}:{}", uids[at], uids[end])
        });
        at = end + 1;
    }
    parts.join(",")
}

/// The value of the one header a listing asks for, as sent: the text after
/// the colon up to the end of the header, without the spaces that follow
/// the colon and without the closing line ends.
fn message_id_of(header: Option<&[u8]>) -> Option<String> {
    let text = String::from_utf8_lossy(header?);
    let (name, value) = text.split_once(':')?;
    if !name.trim().eq_ignore_ascii_case("message-id") {
        return None;
    }
    let value = value.trim_start_matches([' ', '\t']).trim_end();
    (!value.is_empty()).then(|| value.to_string())
}

impl<S: AsyncRead + AsyncWrite + Unpin + Send + fmt::Debug> Session<S> {
    /// Messages with a UID above `after` (new mail), oldest first; at most
    /// `limit`.
    pub async fn list_new(&mut self, after: u32, limit: u32) -> Result<Vec<Listed>, MailError> {
        let Some(first) = after.checked_add(1) else {
            return Ok(Vec::new());
        };
        // A server shows a connection what arrived only when the connection
        // asks. Without this, a search that follows the news another
        // connection was told of still sees the folder as it was, and
        // finds nothing new.
        self.ask(
            COMMAND,
            "search",
            "the server refused a check for new mail",
            "NOOP",
        )
        .await?;
        // "first:*" names the newest message whatever its UID, so a server
        // answers with it even when nothing is new.
        let mut uids: Vec<u32> = self
            .search(&format!("UID {first}:*"))
            .await?
            .into_iter()
            .filter(|uid| *uid > after)
            .collect();
        uids.sort_unstable();
        uids.truncate(limit as usize);
        let mut listed = self.describe(&uids).await?;
        listed.sort_by_key(|message| message.uid);
        Ok(listed)
    }

    /// Messages with a UID below `before` that arrived at or after
    /// `since_ms`, newest first; at most `limit`. An empty answer says that
    /// no message below `before` lies in the window.
    pub async fn list_older(
        &mut self,
        before: u32,
        since_ms: i64,
        limit: u32,
    ) -> Result<Vec<Listed>, MailError> {
        if before <= 1 || limit == 0 {
            return Ok(Vec::new());
        }
        // A search is by day, and a server counts days in its own zone: it
        // is asked from the day before, and the window is cut exactly below.
        let day = imap_day(since_ms - DAY_MS);
        let mut uids: Vec<u32> = self
            .search(&format!("UID 1:{} SINCE {day}", before - 1))
            .await?
            .into_iter()
            .filter(|uid| *uid < before)
            .collect();
        uids.sort_unstable_by(|a, b| b.cmp(a));
        uids.dedup();
        // The newest `limit` are looked at first. Where all of them arrived
        // in the extra day, the next ones are looked at: a message keeps
        // the day it first arrived when it is moved into a folder, so UIDs
        // do not follow the days.
        for newest in uids.chunks(limit as usize) {
            let mut ascending = newest.to_vec();
            ascending.reverse();
            let mut listed = self.describe(&ascending).await?;
            listed.retain(|message| message.internal_date_ms >= since_ms);
            if !listed.is_empty() {
                listed.sort_by_key(|message| std::cmp::Reverse(message.uid));
                return Ok(listed);
            }
        }
        Ok(Vec::new())
    }

    /// At most `len` bytes of a message from `offset`; fewer at its end, and
    /// none past it. `len` is at most `RANGE_MAX`, checked before anything
    /// is asked of the server. The bytes are the ones asked for, whole, or
    /// there are none: a connection that ends inside a range is `Closed`,
    /// an answer that holds no bytes for this range of this message is an
    /// error, and a message that is no longer in the folder is
    /// `NoSuchMessage`.
    pub async fn fetch_range(
        &mut self,
        uid: u32,
        offset: u32,
        len: u32,
    ) -> Result<Vec<u8>, MailError> {
        if len == 0 {
            return Err(MailError::Protocol("an empty range was asked for"));
        }
        if len > RANGE_MAX {
            return Err(MailError::Protocol(
                "a range of more than 8 MiB was asked for",
            ));
        }
        let command = format!("UID FETCH {uid} (UID BODY.PEEK[]<{offset}.{len}>)");
        let mut answer = self
            .ask(
                BODY,
                "body",
                "the server refused to send the message",
                &command,
            )
            .await?;
        let Some(message) = answer.take(uid) else {
            return Err(MailError::NoSuchMessage);
        };
        // The range is known by the byte it starts at. A server may leave
        // that out only where the range starts at the first byte.
        let range = message
            .ranges
            .into_iter()
            .find(|range| range.origin == Some(offset) || (range.origin.is_none() && offset == 0));
        match range {
            None => Err(MailError::Protocol(
                "the server did not send the range asked for",
            )),
            Some(range) => match range.bytes {
                None => Err(MailError::Protocol(
                    "the server sent no bytes for the range",
                )),
                Some(bytes) if bytes.len() > len as usize => Err(MailError::Protocol(
                    "the server sent more than was asked for",
                )),
                Some(bytes) => Ok(bytes),
            },
        }
    }

    /// The UIDs a search finds.
    async fn search(&mut self, query: &str) -> Result<Vec<u32>, MailError> {
        let command = format!("UID SEARCH {query}");
        let answer = self
            .ask(
                COMMAND,
                "search",
                "the server refused to search the folder",
                &command,
            )
            .await?;
        Ok(answer.found)
    }

    /// What the server states about the messages with these UIDs
    /// (ascending). A message that went since the search is left out; a
    /// message the server tells of without its size or the day it arrived
    /// fails the listing, so that no caller moves past a message it never saw.
    async fn describe(&mut self, uids: &[u32]) -> Result<Vec<Listed>, MailError> {
        if uids.is_empty() {
            return Ok(Vec::new());
        }
        let wanted = if self.is_gmail() {
            "(UID RFC822.SIZE INTERNALDATE BODY.PEEK[HEADER.FIELDS (MESSAGE-ID)] X-GM-MSGID)"
        } else {
            "(UID RFC822.SIZE INTERNALDATE BODY.PEEK[HEADER.FIELDS (MESSAGE-ID)])"
        };
        let command = format!("UID FETCH {} {wanted}", sequence_set(uids));
        let mut answer = self
            .ask(
                COMMAND,
                "list",
                "the server refused to list the messages",
                &command,
            )
            .await?;
        let mut listed = Vec::with_capacity(uids.len());
        for uid in uids {
            let Some(message) = answer.take(*uid) else {
                continue;
            };
            let (Some(size), Some(internal_date_ms)) = (message.size, message.internal_date_ms)
            else {
                return Err(MailError::Protocol(
                    "the server left out a message's size or the day it arrived",
                ));
            };
            listed.push(Listed {
                uid: *uid,
                size,
                internal_date_ms,
                message_id: message_id_of(message.header.as_deref()),
                gm_msgid: message.gm_msgid,
            });
        }
        Ok(listed)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_day_is_written_as_imap_writes_it() {
        assert_eq!(imap_day(0), "1-Jan-1970");
        assert_eq!(imap_day(1_784_256_265_000), "17-Jul-2026");
        assert_eq!(imap_day(1_784_256_265_000 - 3 * DAY_MS), "14-Jul-2026");
        // The last day of a leap February, and the day after.
        assert_eq!(imap_day(1_835_481_600_000 - DAY_MS), "29-Feb-2028");
        assert_eq!(imap_day(1_835_481_600_000), "1-Mar-2028");
        assert_eq!(imap_day(1_798_761_599_999), "31-Dec-2026");
    }

    #[test]
    fn an_internal_date_is_read_to_the_millisecond_in_any_zone() {
        assert_eq!(
            internal_date_ms("17-Jul-2026 02:44:25 +0000"),
            Some(1_784_256_265_000)
        );
        assert_eq!(
            internal_date_ms("17-Jul-2026 04:44:25 +0200"),
            Some(1_784_256_265_000)
        );
        assert_eq!(
            internal_date_ms("16-Jul-2026 19:44:25 -0700"),
            Some(1_784_256_265_000)
        );
        // A day below ten is padded with a space.
        assert_eq!(
            internal_date_ms(" 1-Mar-2028 00:00:00 +0000"),
            Some(1_835_481_600_000)
        );
        assert_eq!(
            internal_date_ms("29-Feb-2028 00:00:00 +0000"),
            Some(1_835_481_600_000 - DAY_MS)
        );
        assert_eq!(internal_date_ms("1-Jan-1970 00:00:00 +0000"), Some(0));
        // Not a date this client can place.
        for text in [
            "",
            "yesterday",
            "17-Foo-2026 02:44:25 +0000",
            "17-Jul-2026 02:44:25",
            "17-Jul-2026 25:00:00 +0000",
            "17-Jul-2026 02:44:25 0000",
        ] {
            assert_eq!(internal_date_ms(text), None, "{text}");
        }
    }

    #[test]
    fn the_two_calendars_agree() {
        for ms in [
            0,
            1_784_256_265_000,
            1_835_481_600_000,
            951_782_400_000,
            4_102_444_800_000,
        ] {
            let written = imap_day(ms);
            let read =
                internal_date_ms(&format!("{written} 00:00:00 +0000")).expect("reads its own day");
            assert_eq!(read, ms.div_euclid(DAY_MS) * DAY_MS, "{written}");
        }
    }

    #[test]
    fn uids_are_written_as_a_sequence_set() {
        assert_eq!(sequence_set(&[7]), "7");
        assert_eq!(sequence_set(&[11, 12, 20]), "11:12,20");
        assert_eq!(sequence_set(&[1, 2, 3, 5, 7, 8]), "1:3,5,7:8");
        assert_eq!(sequence_set(&[]), "");
    }

    #[test]
    fn the_message_id_is_the_headers_value_as_sent() {
        assert_eq!(
            message_id_of(Some(b"Message-ID: <one@example.com>\r\n\r\n")),
            Some("<one@example.com>".to_string())
        );
        assert_eq!(
            message_id_of(Some(b"MESSAGE-ID:<one@example.com>\r\n\r\n")),
            Some("<one@example.com>".to_string())
        );
        assert_eq!(
            message_id_of(Some(b"Message-ID:\r\n <one@example.com>\r\n\r\n")),
            Some("\r\n <one@example.com>".to_string())
        );
        assert_eq!(message_id_of(Some(b"\r\n")), None);
        assert_eq!(message_id_of(Some(b"Message-ID: \r\n\r\n")), None);
        assert_eq!(message_id_of(None), None);
    }
}
