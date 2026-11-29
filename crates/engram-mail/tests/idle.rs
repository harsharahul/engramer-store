//! Waiting for new mail.

mod support;

use std::time::Duration;

use engram_mail::{wait_for_mail, Login, MailError, Session, Waited, WAIT_REFUSED};
use support::{expect, login_steps, serve, Step};
use tokio::sync::Notify;
use tokio::time::Instant;

const LOGIN: Login<'static> = Login {
    user: "sam@example.com",
    secret: "correct-horse-battery",
};

const EXAMINED: &str =
    "* 172 EXISTS\r\n* OK [UIDVALIDITY 7] UIDs valid\r\n* OK [UIDNEXT 4392] Predicted next UID\r\n{tag} OK [READ-ONLY] EXAMINE completed\r\n";

fn done() -> Step {
    Step::ExpectRaw {
        line: "DONE",
        reply: b"{tag} OK IDLE terminated\r\n".to_vec(),
    }
}

fn say(text: &str) -> Step {
    Step::Say(text.as_bytes().to_vec())
}

#[tokio::test]
async fn an_exists_line_while_idling_is_new_mail() {
    let mut steps = login_steps();
    steps.push(expect("IDLE", "+ idling\r\n"));
    // A server's keepalive, and a flag that changed, are not new mail.
    steps.push(say("* OK Still here\r\n"));
    steps.push(say("* 12 FETCH (FLAGS (\\Seen))\r\n"));
    steps.push(say("* 173 EXISTS\r\n"));
    steps.push(done());
    steps.push(expect("EXAMINE", EXAMINED));
    let server = serve(steps);
    let mut session = Session::open(server.stream, LOGIN).await.expect("logs in");
    let stop = Notify::new();
    assert_eq!(
        wait_for_mail(&mut session, &stop).await,
        Ok(Waited::NewMail)
    );
    // The wait is ended properly, and the session goes on.
    assert_eq!(
        server.transcript.lines().last().map(String::as_str),
        Some("DONE")
    );
    session
        .examine("INBOX")
        .await
        .expect("the session is still good");
}

#[tokio::test(start_paused = true)]
async fn twenty_five_quiet_minutes_is_rearm() {
    let mut steps = login_steps();
    steps.push(expect("IDLE", "+ idling\r\n"));
    steps.push(done());
    let server = serve(steps);
    let mut session = Session::open(server.stream, LOGIN).await.expect("logs in");
    let stop = Notify::new();
    let started = Instant::now();
    assert_eq!(wait_for_mail(&mut session, &stop).await, Ok(Waited::Rearm));
    let waited = started.elapsed();
    // Before the 29 minutes after which a server may drop an idle client.
    assert!(waited >= Duration::from_secs(25 * 60), "{waited:?}");
    assert!(waited < Duration::from_secs(29 * 60), "{waited:?}");
    assert!(server.transcript.has("DONE"));
}

#[tokio::test(start_paused = true)]
async fn a_keepalive_does_not_move_the_time_to_rearm() {
    let mut steps = login_steps();
    steps.push(expect("IDLE", "+ idling\r\n"));
    steps.push(say("* OK Still here\r\n"));
    steps.push(done());
    let server = serve(steps);
    let mut session = Session::open(server.stream, LOGIN).await.expect("logs in");
    let started = Instant::now();
    assert_eq!(
        wait_for_mail(&mut session, &Notify::new()).await,
        Ok(Waited::Rearm)
    );
    assert!(started.elapsed() < Duration::from_secs(26 * 60));
}

#[tokio::test]
async fn stop_ends_the_wait_and_sends_done() {
    let mut steps = login_steps();
    steps.push(expect("IDLE", "+ idling\r\n"));
    steps.push(done());
    let server = serve(steps);
    let mut session = Session::open(server.stream, LOGIN).await.expect("logs in");
    let stop = Notify::new();
    // Asked to stop before the wait began: it ends at once.
    stop.notify_one();
    assert_eq!(
        wait_for_mail(&mut session, &stop).await,
        Ok(Waited::Stopped)
    );
    assert!(server.transcript.has("DONE"));
}

#[tokio::test(start_paused = true)]
async fn stop_ends_a_wait_that_is_under_way() {
    let mut steps = login_steps();
    steps.push(expect("IDLE", "+ idling\r\n"));
    steps.push(done());
    let server = serve(steps);
    let mut session = Session::open(server.stream, LOGIN).await.expect("logs in");
    let stop = Notify::new();
    let started = Instant::now();
    let (waited, ()) = tokio::join!(wait_for_mail(&mut session, &stop), async {
        tokio::time::sleep(Duration::from_secs(90)).await;
        stop.notify_one();
    });
    assert_eq!(waited, Ok(Waited::Stopped));
    assert!(started.elapsed() < Duration::from_secs(100));
}

#[tokio::test]
async fn a_server_without_idle_says_so_and_the_session_goes_on() {
    let mut steps = login_steps();
    steps.push(expect("IDLE", "{tag} BAD Unknown command\r\n"));
    steps.push(expect("EXAMINE", EXAMINED));
    let server = serve(steps);
    let mut session = Session::open(server.stream, LOGIN).await.expect("logs in");
    assert_eq!(
        wait_for_mail(&mut session, &Notify::new()).await,
        Err(WAIT_REFUSED)
    );
    assert_eq!(
        WAIT_REFUSED,
        MailError::Protocol("the server does not announce new mail")
    );
    // The caller falls back to its periodic check on the same session.
    session
        .examine("INBOX")
        .await
        .expect("the session is still good");
}

#[tokio::test]
async fn a_server_that_goes_away_while_idling_is_closed() {
    let mut steps = login_steps();
    steps.push(expect("IDLE", "+ idling\r\n"));
    steps.push(say("* BYE Server shutting down\r\n"));
    steps.push(Step::Cut);
    let server = serve(steps);
    let mut session = Session::open(server.stream, LOGIN).await.expect("logs in");
    assert_eq!(
        wait_for_mail(&mut session, &Notify::new()).await,
        Err(MailError::Closed)
    );
    assert_eq!(
        wait_for_mail(&mut session, &Notify::new()).await,
        Err(MailError::Closed)
    );
}

#[tokio::test(start_paused = true)]
async fn a_server_that_never_answers_idle_is_a_timeout() {
    let mut steps = login_steps();
    steps.push(Step::Stall);
    let server = serve(steps);
    let mut session = Session::open(server.stream, LOGIN).await.expect("logs in");
    assert_eq!(
        wait_for_mail(&mut session, &Notify::new()).await,
        Err(MailError::Timeout("idle"))
    );
    // The command is still in flight, so the session is over.
    assert_eq!(session.examine("INBOX").await, Err(MailError::Closed));
}

#[tokio::test(start_paused = true)]
async fn a_server_that_never_ends_the_wait_is_a_timeout() {
    let mut steps = login_steps();
    steps.push(expect("IDLE", "+ idling\r\n"));
    steps.push(say("* 173 EXISTS\r\n"));
    // DONE is sent and nothing comes back.
    steps.push(Step::Stall);
    let server = serve(steps);
    let mut session = Session::open(server.stream, LOGIN).await.expect("logs in");
    assert_eq!(
        wait_for_mail(&mut session, &Notify::new()).await,
        Err(MailError::Timeout("idle"))
    );
    assert_eq!(
        wait_for_mail(&mut session, &Notify::new()).await,
        Err(MailError::Closed)
    );
}

#[tokio::test(start_paused = true)]
async fn a_wait_the_caller_drops_ends_the_session() {
    let mut steps = login_steps();
    steps.push(expect("IDLE", "+ idling\r\n"));
    let server = serve(steps);
    let mut session = Session::open(server.stream, LOGIN).await.expect("logs in");
    let stop = Notify::new();
    let dropped =
        tokio::time::timeout(Duration::from_secs(5), wait_for_mail(&mut session, &stop)).await;
    assert!(dropped.is_err());
    // The server still waits: a command sent now would not be read as one.
    assert_eq!(session.examine("INBOX").await, Err(MailError::Closed));
}

#[tokio::test]
async fn mail_that_arrived_during_a_listing_is_new_mail_without_a_wait() {
    let mut steps = login_steps();
    // The server tells of a new message while it answers the search, too
    // late for the search to hold it.
    steps.push(expect(
        "UID SEARCH UID 5:*",
        "* 173 EXISTS\r\n* SEARCH 4\r\n{tag} OK SEARCH completed\r\n",
    ));
    steps.push(expect("IDLE", "+ idling\r\n"));
    steps.push(done());
    let server = serve(steps);
    let mut session = Session::open(server.stream, LOGIN).await.expect("logs in");
    assert_eq!(session.list_new(4, 10).await.expect("lists"), vec![]);
    let stop = Notify::new();
    assert_eq!(
        wait_for_mail(&mut session, &stop).await,
        Ok(Waited::NewMail)
    );
    assert!(!server.transcript.has("IDLE"));
    // It is told once: the next wait is a wait.
    stop.notify_one();
    assert_eq!(
        wait_for_mail(&mut session, &stop).await,
        Ok(Waited::Stopped)
    );
    assert!(server.transcript.has("IDLE"));
}

#[tokio::test(start_paused = true)]
async fn mail_that_arrives_as_the_wait_begins_is_new_mail_at_once() {
    let mut steps = login_steps();
    steps.push(expect("IDLE", "* 173 EXISTS\r\n+ idling\r\n"));
    steps.push(done());
    let server = serve(steps);
    let mut session = Session::open(server.stream, LOGIN).await.expect("logs in");
    let started = Instant::now();
    assert_eq!(
        wait_for_mail(&mut session, &Notify::new()).await,
        Ok(Waited::NewMail)
    );
    assert!(started.elapsed() < Duration::from_secs(60));
}

#[tokio::test]
async fn the_count_a_folder_opens_with_is_not_new_mail() {
    let mut steps = login_steps();
    steps.push(expect("EXAMINE", EXAMINED));
    steps.push(expect("IDLE", "+ idling\r\n"));
    steps.push(done());
    let server = serve(steps);
    let mut session = Session::open(server.stream, LOGIN).await.expect("logs in");
    session.examine("INBOX").await.expect("opens the folder");
    let stop = Notify::new();
    stop.notify_one();
    assert_eq!(
        wait_for_mail(&mut session, &stop).await,
        Ok(Waited::Stopped)
    );
    assert!(server.transcript.has("IDLE"));
}
