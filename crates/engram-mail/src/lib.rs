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
//! with EXAMINE, never SELECT. A test reads the sources to keep it so.

mod answer;
mod error;
mod fetch;
mod idle;
mod session;

pub use error::MailError;
pub use fetch::{Listed, RANGE_MAX};
pub use idle::{wait_for_mail, Waited};
pub use session::{Folder, Login, Session};
