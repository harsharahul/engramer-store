//! Reads a mailbox over IMAP.
//!
//! One session is a connection that has logged in. It finds the folder to
//! fetch, opens it read-only, lists messages, fetches a message's bytes in
//! bounded ranges, and waits for new mail. It is generic over the byte
//! stream, so the caller brings the socket and its TLS, and the tests bring
//! a scripted server.
//!
//! The crate cannot change a mailbox: it holds no function that stores a
//! flag, appends, expunges, copies, moves or deletes, and it opens folders
//! with EXAMINE, never SELECT. A test reads the sources to keep it so, and
//! the server the tests run against refuses every command that could.
//!
//! One step runs at a time, and each has a deadline. A step that does not
//! end with the server's last word on it ends the session: after a
//! deadline, a lost connection, or a step the caller dropped, every
//! further step is `MailError::Closed` and the caller connects again. A
//! refusal the server stated in full (a folder that is not there, "slow
//! down") leaves the session good.
//!
//! The password is in the login command and nowhere else: no error holds
//! it or a server's own words, and the trace level of the log, where the
//! IMAP library writes what it sends and reads, is compiled out.

mod answer;
mod error;
mod fetch;
mod idle;
mod session;

pub use error::MailError;
pub use fetch::{Listed, RANGE_MAX};
pub use idle::{wait_for_mail, Waited, WAIT_REFUSED};
pub use session::{Folder, Login, Session};
