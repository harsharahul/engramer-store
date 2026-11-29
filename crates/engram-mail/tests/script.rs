//! The scripted server the other tests run against is strict: a test fails
//! when the client sends a command that can change a mailbox, a command the
//! script does not expect, or less than the script expects. So every test
//! also checks what the client really sent.

mod support;

use support::{expect, greeting, serve, Step};
use tokio::io::AsyncWriteExt;

/// Lets the server read what the client wrote.
async fn let_the_server_read() {
    for _ in 0..10 {
        tokio::task::yield_now().await;
    }
}

fn answers_ok_to_all() -> Step {
    Step::Serve(Box::new(|_| b"{tag} OK done\r\n".to_vec()))
}

#[tokio::test]
#[should_panic(expected = "can change a mailbox")]
async fn a_command_that_can_change_a_mailbox_fails_the_test() {
    let mut server = serve(vec![greeting(), answers_ok_to_all()]);
    // A command is a command in any case of its letters.
    server
        .stream
        .write_all(b"a1 uid store 7 +FLAGS (\\Seen)\r\n")
        .await
        .expect("writes");
    let_the_server_read().await;
}

#[tokio::test]
#[should_panic(expected = "can change a mailbox")]
async fn a_fetch_that_marks_a_message_read_fails_the_test() {
    let mut server = serve(vec![greeting(), answers_ok_to_all()]);
    server
        .stream
        .write_all(b"a1 UID FETCH 7 (UID BODY[]<0.10>)\r\n")
        .await
        .expect("writes");
    let_the_server_read().await;
}

#[tokio::test]
#[should_panic(expected = "expected NOOP")]
async fn a_command_the_script_does_not_expect_fails_the_test() {
    let mut server = serve(vec![greeting(), expect("NOOP", "{tag} OK done\r\n")]);
    server
        .stream
        .write_all(b"a1 CAPABILITY\r\n")
        .await
        .expect("writes");
    let_the_server_read().await;
}

#[tokio::test]
#[should_panic(expected = "the script was not played out")]
async fn a_script_the_client_does_not_play_out_fails_the_test() {
    let server = serve(vec![greeting(), expect("NOOP", "{tag} OK done\r\n")]);
    let_the_server_read().await;
    drop(server);
}

#[tokio::test]
async fn a_script_the_client_plays_out_passes() {
    let mut server = serve(vec![greeting(), expect("NOOP", "{tag} OK done\r\n")]);
    server
        .stream
        .write_all(b"a1 NOOP\r\n")
        .await
        .expect("writes");
    let_the_server_read().await;
    assert!(server.transcript.has("NOOP"));
}
