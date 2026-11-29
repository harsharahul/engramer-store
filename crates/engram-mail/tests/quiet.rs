//! The IMAP library writes every command it sends and every byte it reads
//! to the log at the trace level: the login command with the password in
//! it, and all mail. This crate caps the log below that level at build
//! time, for the whole program it is built into, so no logger a later
//! change installs can write either to a file.

#[test]
fn the_log_cannot_reach_the_level_that_holds_the_password_and_the_mail() {
    assert!(log::STATIC_MAX_LEVEL < log::LevelFilter::Trace);
}
