//! Logging in, finding the folder to fetch, and opening it read-only.

mod support;

use engram_mail::{Folder, Login, MailError, Session};
use support::{expect, greeting, login_steps, serve, Step};

const LOGIN: Login<'static> = Login {
    user: "sam@example.com",
    secret: "correct-horse-battery",
};

const EXAMINED: &str = "* 172 EXISTS\r\n* 1 RECENT\r\n* OK [UIDVALIDITY 3857529045] UIDs valid\r\n* OK [UIDNEXT 4392] Predicted next UID\r\n* FLAGS (\\Answered \\Flagged \\Deleted \\Seen \\Draft)\r\n* OK [PERMANENTFLAGS ()] No permanent flags permitted\r\n{tag} OK [READ-ONLY] EXAMINE completed\r\n";

#[tokio::test]
async fn logs_in_and_opens_a_folder_read_only() {
    let mut steps = login_steps();
    steps.push(expect("EXAMINE", EXAMINED));
    let server = serve(steps);
    let mut session = Session::open(server.stream, LOGIN).await.expect("logs in");
    let folder = session.examine("INBOX").await.expect("opens the folder");
    assert_eq!(folder.name, "INBOX");
    assert_eq!(folder.uid_validity, 3857529045);
    assert_eq!(folder.exists, 172);
    // The folder is examined, never selected: nothing in it can change.
    assert!(server.transcript.has("EXAMINE \"INBOX\""));
    assert!(!server.transcript.has("SELECT"));
}

#[tokio::test]
async fn a_refused_login_is_login_refused() {
    let server = serve(vec![
        greeting(),
        expect(
            "LOGIN",
            "{tag} NO [AUTHENTICATIONFAILED] Invalid credentials (Failure)\r\n",
        ),
    ]);
    let refused = Session::open(server.stream, LOGIN)
        .await
        .expect_err("is refused");
    assert_eq!(
        refused,
        MailError::LoginRefused {
            needs_app_password: false
        }
    );
}

#[tokio::test]
async fn gmail_asking_for_an_app_password_says_so() {
    let server = serve(vec![
        greeting(),
        expect("LOGIN", "{tag} NO [ALERT] Application-specific password required: https://support.google.com/accounts/answer/185833 (Failure)\r\n"),
    ]);
    let refused = Session::open(server.stream, LOGIN)
        .await
        .expect_err("is refused");
    assert_eq!(
        refused,
        MailError::LoginRefused {
            needs_app_password: true
        }
    );
}

#[tokio::test(start_paused = true)]
async fn a_server_that_never_greets_is_a_timeout_not_a_hang() {
    let server = serve(vec![Step::Stall]);
    let late = Session::open(server.stream, LOGIN)
        .await
        .expect_err("times out");
    assert_eq!(late, MailError::Timeout("greeting"));
}

#[tokio::test(start_paused = true)]
async fn a_server_that_never_answers_a_command_is_a_timeout() {
    let mut steps = login_steps();
    steps.push(Step::Stall);
    let server = serve(steps);
    let mut session = Session::open(server.stream, LOGIN).await.expect("logs in");
    let late = session.examine("INBOX").await.expect_err("times out");
    assert_eq!(late, MailError::Timeout("examine"));
    // The command is still in flight, so the session is over.
    assert_eq!(session.examine("INBOX").await, Err(MailError::Closed));
}

#[tokio::test]
async fn a_throttled_folder_is_throttled_not_absent() {
    let mut steps = login_steps();
    steps.push(expect("EXAMINE", "{tag} NO [THROTTLED] slow down\r\n"));
    steps.push(expect("EXAMINE", EXAMINED));
    let server = serve(steps);
    let mut session = Session::open(server.stream, LOGIN).await.expect("logs in");
    assert_eq!(
        session.examine("INBOX").await,
        Err(MailError::Throttled {
            retry_after_s: None
        })
    );
    // The session goes on.
    session.examine("INBOX").await.expect("opens the folder");
}

#[tokio::test]
async fn a_warning_while_a_folder_opens_does_not_read_as_an_absent_folder() {
    let mut steps = login_steps();
    steps.push(expect(
        "EXAMINE",
        "* NO [ALERT] Mailbox is at 95% of quota\r\n* 172 EXISTS\r\n* OK [UIDVALIDITY 7] UIDs valid\r\n* OK [UIDNEXT 4392] Predicted next UID\r\n{tag} OK [READ-ONLY] EXAMINE completed\r\n",
    ));
    let server = serve(steps);
    let mut session = Session::open(server.stream, LOGIN).await.expect("logs in");
    assert_eq!(
        session.examine("INBOX").await,
        Ok(Folder {
            name: "INBOX".to_string(),
            uid_validity: 7,
            uid_next: 4392,
            exists: 172
        })
    );
}

#[tokio::test]
async fn a_folder_states_where_its_next_message_will_be() {
    // A fetch of a folder nothing is known of starts there: what arrives
    // later lies at or above it, and the folder's history below it.
    let mut steps = login_steps();
    steps.push(expect("EXAMINE", EXAMINED));
    steps.push(expect(
        "EXAMINE",
        "* 0 EXISTS\r\n* OK [UIDVALIDITY 7] UIDs valid\r\n{tag} OK [READ-ONLY] EXAMINE completed\r\n",
    ));
    let server = serve(steps);
    let mut session = Session::open(server.stream, LOGIN).await.expect("logs in");
    let folder = session.examine("INBOX").await.expect("opens the folder");
    assert_eq!(folder.uid_next, 4392);
    assert_eq!(
        session.examine("INBOX").await,
        Err(MailError::Protocol("the folder states no UIDNEXT"))
    );
}

#[tokio::test]
async fn a_stream_that_ends_while_a_folder_opens_is_closed() {
    let stated = "* 172 EXISTS\r\n* OK [UIDVALIDITY 7] UIDs valid\r\n";
    let mut steps = login_steps();
    steps.push(Step::CutAfter {
        command: "EXAMINE",
        reply: format!("{stated}{{tag}} OK [READ-ONLY] EXAMINE completed\r\n").into_bytes(),
        keep: stated.len(),
    });
    let server = serve(steps);
    let mut session = Session::open(server.stream, LOGIN).await.expect("logs in");
    // The folder is open only with the server's last word on it.
    assert_eq!(session.examine("INBOX").await, Err(MailError::Closed));
}

#[tokio::test]
async fn a_folder_name_is_quoted_and_cannot_carry_a_second_command() {
    let mut steps = login_steps();
    steps.push(expect("EXAMINE \"Work \\\"2026\\\" \\\\ taxes\"", EXAMINED));
    let server = serve(steps);
    let mut session = Session::open(server.stream, LOGIN).await.expect("logs in");
    assert_eq!(
        session.examine("INBOX\r\na9 NOOP").await,
        Err(MailError::Protocol(
            "the folder's name holds a character that cannot be sent"
        ))
    );
    assert!(!server.transcript.has("EXAMINE"));
    session
        .examine("Work \"2026\" \\ taxes")
        .await
        .expect("opens the folder");
}

#[tokio::test]
async fn a_stream_that_closes_is_closed() {
    let server = serve(vec![greeting(), Step::Cut]);
    let gone = Session::open(server.stream, LOGIN)
        .await
        .expect_err("is closed");
    assert_eq!(gone, MailError::Closed);
}

#[tokio::test]
async fn finds_all_mail_by_its_flag_whatever_it_is_called() {
    let mut steps = login_steps();
    steps.push(expect(
        "LIST",
        "* LIST (\\HasNoChildren) \"/\" \"INBOX\"\r\n* LIST (\\HasChildren \\Noselect) \"/\" \"[Google Mail]\"\r\n* LIST (\\All \\HasNoChildren) \"/\" \"[Google Mail]/Alle Nachrichten\"\r\n* LIST (\\HasNoChildren \\Sent) \"/\" \"[Google Mail]/Gesendet\"\r\n{tag} OK Success\r\n",
    ));
    let server = serve(steps);
    let mut session = Session::open(server.stream, LOGIN).await.expect("logs in");
    assert_eq!(
        session.all_mail().await.expect("lists"),
        Some("[Google Mail]/Alle Nachrichten".to_string())
    );
}

#[tokio::test]
async fn a_server_with_no_all_mail_folder_has_none() {
    let mut steps = login_steps();
    steps.push(expect("LIST", "* LIST (\\HasNoChildren) \".\" \"INBOX\"\r\n* LIST (\\HasNoChildren) \".\" \"INBOX.Sent\"\r\n{tag} OK LIST completed\r\n"));
    let server = serve(steps);
    let mut session = Session::open(server.stream, LOGIN).await.expect("logs in");
    assert_eq!(session.all_mail().await.expect("lists"), None);
}

#[tokio::test]
async fn a_refused_folder_listing_is_an_error_not_an_absent_folder() {
    let mut steps = login_steps();
    steps.push(expect("LIST", "{tag} NO [THROTTLED] slow down\r\n"));
    let server = serve(steps);
    let mut session = Session::open(server.stream, LOGIN).await.expect("logs in");
    assert_eq!(
        session.all_mail().await,
        Err(MailError::Throttled {
            retry_after_s: None
        })
    );
    let mut steps = login_steps();
    steps.push(expect("LIST", "{tag} NO LIST is not possible now\r\n"));
    let server = serve(steps);
    let mut session = Session::open(server.stream, LOGIN).await.expect("logs in");
    assert_eq!(
        session.all_mail().await,
        Err(MailError::Protocol(
            "the server refused to list the folders"
        ))
    );
}

#[tokio::test]
async fn a_folder_that_is_not_there_is_no_such_folder() {
    let mut steps = login_steps();
    steps.push(expect(
        "EXAMINE",
        "{tag} NO [NONEXISTENT] Unknown Mailbox: Archive (Failure)\r\n",
    ));
    let server = serve(steps);
    let mut session = Session::open(server.stream, LOGIN).await.expect("logs in");
    assert_eq!(
        session.examine("Archive").await.err(),
        Some(MailError::NoSuchFolder("Archive".to_string()))
    );
}

#[tokio::test]
async fn an_error_never_carries_the_secret() {
    // A server that echoes the whole command back in its refusal.
    let echo = "{tag} NO LOGIN failed for \"sam@example.com\" \"correct-horse-battery\"\r\n";
    let server = serve(vec![greeting(), expect("LOGIN", echo)]);
    let refused = Session::open(server.stream, LOGIN)
        .await
        .expect_err("is refused");
    for text in [format!("{refused:?}"), format!("{refused}")] {
        assert!(!text.contains("correct-horse-battery"), "{text}");
    }
    // And a protocol error that quotes a server line does not either.
    let server = serve(vec![
        greeting(),
        expect("LOGIN", "{tag} BAD cannot parse: correct-horse-battery\r\n"),
    ]);
    let bad = Session::open(server.stream, LOGIN)
        .await
        .expect_err("is refused");
    for text in [format!("{bad:?}"), format!("{bad}")] {
        assert!(!text.contains("correct-horse-battery"), "{text}");
    }
}

#[tokio::test]
async fn the_password_goes_to_the_server_once_in_the_login_command_only() {
    let mut steps = login_steps();
    steps.push(expect("EXAMINE", EXAMINED));
    let server = serve(steps);
    let mut session = Session::open(server.stream, LOGIN).await.expect("logs in");
    session.examine("INBOX").await.expect("opens the folder");
    let with_secret: Vec<String> = server
        .transcript
        .lines()
        .into_iter()
        .filter(|line| line.contains("correct-horse-battery"))
        .collect();
    assert_eq!(with_secret.len(), 1);
    assert!(with_secret[0].starts_with("LOGIN "));
}
