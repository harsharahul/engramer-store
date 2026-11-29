//! Listing what a folder holds, and fetching a message's bytes in ranges.

mod support;

use std::time::Duration;

use engram_mail::{Listed, Login, MailError, Session, RANGE_MAX};
use support::{expect, expect_bytes, gmail_login_steps, listed, login_steps, serve, Step};

const LOGIN: Login<'static> = Login {
    user: "sam@example.com",
    secret: "correct-horse-battery",
};

/// 17 July 2026, 02:44:25 UTC.
const JULY_17: i64 = 1_784_256_265_000;
const DAY: i64 = 86_400_000;

async fn open(steps: Vec<Step>) -> (Session<support::Stream>, support::Transcript) {
    let server = serve(steps);
    let session = Session::open(server.stream, LOGIN).await.expect("logs in");
    (session, server.transcript)
}

#[tokio::test]
async fn lists_new_mail_above_the_cursor_with_size_date_and_message_id() {
    let mut steps = login_steps();
    steps.push(expect(
        "UID SEARCH UID 4390:*",
        "* SEARCH 4390 4392 4391\r\n{tag} OK SEARCH completed\r\n",
    ));
    steps.push(expect(
        "UID FETCH 4390:4392 ",
        &format!(
            "{}{}{}{{tag}} OK FETCH completed\r\n",
            listed(
                170,
                4390,
                2048,
                "17-Jul-2026 02:44:25 +0000",
                Some("<one@example.com>"),
                ""
            ),
            listed(
                171,
                4391,
                512,
                "17-Jul-2026 04:44:25 +0200",
                Some("<two@example.com>"),
                ""
            ),
            listed(172, 4392, 99, "18-Jul-2026 02:44:25 +0000", None, ""),
        ),
    ));
    let (mut session, transcript) = open(steps).await;
    let new = session.list_new(4389, 100).await.expect("lists");
    assert_eq!(
        new,
        vec![
            Listed {
                uid: 4390,
                size: 2048,
                internal_date_ms: JULY_17,
                message_id: Some("<one@example.com>".to_string()),
                gm_msgid: None
            },
            // The same instant, stated in another zone.
            Listed {
                uid: 4391,
                size: 512,
                internal_date_ms: JULY_17,
                message_id: Some("<two@example.com>".to_string()),
                gm_msgid: None
            },
            // A message with no Message-ID is known only by its content.
            Listed {
                uid: 4392,
                size: 99,
                internal_date_ms: JULY_17 + DAY,
                message_id: None,
                gm_msgid: None
            },
        ]
    );
    // What is asked for marks nothing read, and a plain server is not asked for Gmail's id.
    let fetch = transcript
        .lines()
        .into_iter()
        .find(|line| line.starts_with("UID FETCH"))
        .expect("fetched");
    assert_eq!(
        fetch,
        "UID FETCH 4390:4392 (UID RFC822.SIZE INTERNALDATE BODY.PEEK[HEADER.FIELDS (MESSAGE-ID)])"
    );
}

#[tokio::test]
async fn asks_the_server_for_news_before_it_lists_new_mail() {
    // A server shows a connection what arrived only when the connection
    // asks: a search on a connection that did not ask does not see a
    // message that another connection was just told of.
    let mut steps = login_steps();
    steps.push(expect(
        "NOOP",
        "* 173 EXISTS\r\n{tag} OK NOOP completed\r\n",
    ));
    steps.push(expect(
        "UID SEARCH UID 4392:*",
        "* SEARCH 4392\r\n{tag} OK SEARCH completed\r\n",
    ));
    steps.push(expect(
        "UID FETCH 4392 ",
        &format!(
            "{}{{tag}} OK FETCH completed\r\n",
            listed(
                173,
                4392,
                99,
                "18-Jul-2026 02:44:25 +0000",
                Some("<new@example.com>"),
                ""
            ),
        ),
    ));
    let (mut session, transcript) = open(steps).await;
    let new = session.list_new(4391, 10).await.expect("lists");
    assert_eq!(
        new.iter().map(|message| message.uid).collect::<Vec<_>>(),
        vec![4392]
    );
    let sent = transcript.lines();
    let at = |command: &str| sent.iter().position(|line| line.starts_with(command));
    assert!(at("NOOP") < at("UID SEARCH"));
}

#[tokio::test]
async fn lists_new_mail_oldest_first_and_at_most_the_limit() {
    let mut steps = login_steps();
    steps.push(expect(
        "UID SEARCH UID 11:*",
        "* SEARCH 40 12 30 11 21 20\r\n{tag} OK SEARCH completed\r\n",
    ));
    steps.push(expect(
        "UID FETCH 11:12,20 ",
        &format!(
            "{}{}{}{{tag}} OK FETCH completed\r\n",
            // A server may answer in any order.
            listed(
                3,
                20,
                3,
                "17-Jul-2026 02:44:25 +0000",
                Some("<c@example.com>"),
                ""
            ),
            listed(
                1,
                11,
                1,
                "17-Jul-2026 02:44:25 +0000",
                Some("<a@example.com>"),
                ""
            ),
            listed(
                2,
                12,
                2,
                "17-Jul-2026 02:44:25 +0000",
                Some("<b@example.com>"),
                ""
            ),
        ),
    ));
    let (mut session, _) = open(steps).await;
    let new = session.list_new(10, 3).await.expect("lists");
    assert_eq!(
        new.iter().map(|m| m.uid).collect::<Vec<_>>(),
        vec![11, 12, 20]
    );
}

#[tokio::test]
async fn the_newest_message_is_not_new_again_when_nothing_arrived() {
    // "4393:*" names the newest message whatever its UID: a server answers with it.
    let mut steps = login_steps();
    steps.push(expect(
        "UID SEARCH UID 4393:*",
        "* SEARCH 4392\r\n{tag} OK SEARCH completed\r\n",
    ));
    let (mut session, transcript) = open(steps).await;
    assert_eq!(session.list_new(4392, 100).await.expect("lists"), vec![]);
    // With nothing to list, nothing more is asked.
    assert!(!transcript.has("UID FETCH"));
}

#[tokio::test]
async fn lists_older_mail_newest_first_and_stops_at_the_window() {
    let since = JULY_17 - 2 * DAY;
    let mut steps = login_steps();
    // The search is by day, and a server counts days in its own zone: it is
    // asked from the day before, and the window is then cut to the millisecond.
    steps.push(expect(
        "UID SEARCH UID 1:99 SINCE 14-Jul-2026",
        "* SEARCH 90 95 97 98\r\n{tag} OK SEARCH completed\r\n",
    ));
    steps.push(expect(
        "UID FETCH 95,97:98 ",
        &format!(
            "{}{}{}{{tag}} OK FETCH completed\r\n",
            listed(
                5,
                95,
                10,
                "15-Jul-2026 01:00:00 +0000",
                Some("<early@example.com>"),
                ""
            ),
            listed(
                6,
                97,
                10,
                "16-Jul-2026 02:44:25 +0000",
                Some("<mid@example.com>"),
                ""
            ),
            listed(
                7,
                98,
                10,
                "17-Jul-2026 02:44:25 +0000",
                Some("<late@example.com>"),
                ""
            ),
        ),
    ));
    let (mut session, _) = open(steps).await;
    let older = session.list_older(100, since, 3).await.expect("lists");
    // UID 95 arrived on the window's first day, before the window opens.
    assert_eq!(
        older.iter().map(|m| m.uid).collect::<Vec<_>>(),
        vec![98, 97]
    );
}

#[tokio::test]
async fn nothing_below_the_first_message() {
    let (mut session, transcript) = open(login_steps()).await;
    assert_eq!(session.list_older(1, 0, 10).await.expect("lists"), vec![]);
    assert!(!transcript.has("UID SEARCH"));
}

#[tokio::test]
async fn gmail_states_its_own_id_for_each_message() {
    let mut steps = gmail_login_steps();
    steps.push(expect(
        "UID SEARCH UID 8:*",
        "* SEARCH 8\r\n{tag} OK SEARCH completed (Success)\r\n",
    ));
    steps.push(expect(
        "UID FETCH 8 ",
        &format!(
            "{}{{tag}} OK Success\r\n",
            listed(
                1,
                8,
                4096,
                "17-Jul-2026 02:44:25 +0000",
                Some("<one@example.com>"),
                " X-GM-MSGID 1278455344230334865"
            ),
        ),
    ));
    let (mut session, transcript) = open(steps).await;
    assert!(session.is_gmail());
    let new = session.list_new(7, 10).await.expect("lists");
    assert_eq!(new[0].gm_msgid, Some(1278455344230334865));
    assert!(transcript.has("UID FETCH 8 (UID RFC822.SIZE INTERNALDATE BODY.PEEK[HEADER.FIELDS (MESSAGE-ID)] X-GM-MSGID)"));
}

#[tokio::test]
async fn a_folded_message_id_header_is_handed_over_as_the_server_sent_it() {
    let mut steps = login_steps();
    steps.push(expect(
        "UID SEARCH UID 8:*",
        "* SEARCH 8\r\n{tag} OK SEARCH completed\r\n",
    ));
    let header = "Message-ID:\r\n <folded@example.com>\r\n\r\n";
    steps.push(expect(
        "UID FETCH 8 ",
        &format!(
            "* 1 FETCH (UID 8 RFC822.SIZE 10 INTERNALDATE \"17-Jul-2026 02:44:25 +0000\" BODY[HEADER.FIELDS (MESSAGE-ID)] {{{}}}\r\n{header})\r\n{{tag}} OK FETCH completed\r\n",
            header.len()
        ),
    ));
    let (mut session, _) = open(steps).await;
    let new = session.list_new(7, 10).await.expect("lists");
    // The value of the header, with its fold: the caller unfolds it the way it unfolds a stored message's.
    assert_eq!(
        new[0].message_id.as_deref(),
        Some("\r\n <folded@example.com>")
    );
}

/// A message of `len` bytes that no two places of which look alike.
fn message(len: usize) -> Vec<u8> {
    (0..len)
        .map(|i| (i.wrapping_mul(31) ^ (i >> 8)) as u8)
        .collect()
}

/// Answers `UID FETCH <uid> (UID BODY.PEEK[]<offset.len>)` from `whole`, as a server does.
fn body_server(whole: Vec<u8>) -> Step {
    Step::Serve(Box::new(move |command| {
        let asked = command
            .split_once("BODY.PEEK[]<")
            .map(|(_, rest)| rest.trim_end_matches(">)"));
        let Some((offset, len)) = asked.and_then(|range| range.split_once('.')) else {
            return b"{tag} BAD unknown command\r\n".to_vec();
        };
        let offset: usize = offset.parse().unwrap();
        let len: usize = len.parse().unwrap();
        let slice = &whole[offset.min(whole.len())..(offset + len).min(whole.len())];
        let mut reply =
            format!("* 1 FETCH (UID 7 BODY[]<{offset}> {{{}}}\r\n", slice.len()).into_bytes();
        reply.extend_from_slice(slice);
        reply.extend_from_slice(b")\r\n{tag} OK FETCH completed\r\n");
        reply
    }))
}

#[tokio::test]
async fn fetches_a_message_in_ranges_whose_bytes_join_to_the_whole() {
    let whole = message(20 * 1024 * 1024 + 123);
    // Any split joins to the same bytes: even ranges, uneven ones, a last one past the end.
    for range in [RANGE_MAX, 5 * 1024 * 1024 + 7, 3 * 1024 * 1024] {
        let mut steps = login_steps();
        steps.push(body_server(whole.clone()));
        let (mut session, transcript) = open(steps).await;
        let mut joined = Vec::new();
        while joined.len() < whole.len() {
            let part = session
                .fetch_range(7, joined.len() as u32, range)
                .await
                .expect("fetches");
            assert!(!part.is_empty());
            assert!(part.len() as u32 <= range);
            joined.extend_from_slice(&part);
        }
        assert!(
            joined == whole,
            "ranges of {range} bytes do not join to the whole"
        );
        // Nothing is asked for in a way that marks the message read.
        for line in transcript.lines() {
            assert!(
                !line.contains("BODY[") && !line.contains("RFC822)"),
                "{line}"
            );
        }
    }
}

#[tokio::test]
async fn a_range_past_the_end_is_empty() {
    let mut steps = login_steps();
    steps.push(body_server(message(100)));
    let (mut session, _) = open(steps).await;
    assert_eq!(
        session.fetch_range(7, 100, 50).await.expect("fetches"),
        Vec::<u8>::new()
    );
}

#[tokio::test]
async fn a_range_of_more_than_8_mib_is_refused_before_any_byte_moves() {
    let (mut session, transcript) = open(login_steps()).await;
    assert_eq!(RANGE_MAX, 8 * 1024 * 1024);
    let refused = session
        .fetch_range(7, 0, RANGE_MAX + 1)
        .await
        .expect_err("is refused");
    assert_eq!(
        refused,
        MailError::Protocol("a range of more than 8 MiB was asked for")
    );
    assert!(!transcript.has("UID FETCH"));
    // The session is still good for a range that fits.
    assert_eq!(
        session.fetch_range(7, 0, 0).await.expect_err("is refused"),
        MailError::Protocol("an empty range was asked for")
    );
}

#[tokio::test]
async fn a_stream_cut_in_the_middle_of_a_body_is_closed_and_returns_no_partial_bytes() {
    let mut reply = b"* 1 FETCH (UID 7 BODY[]<0> {1000}\r\n".to_vec();
    reply.extend_from_slice(&message(1000));
    reply.extend_from_slice(b")\r\n{tag} OK FETCH completed\r\n");
    let mut steps = login_steps();
    steps.push(Step::CutAfter {
        command: "UID FETCH 7 ",
        reply,
        keep: 400,
    });
    let (mut session, _) = open(steps).await;
    assert_eq!(
        session.fetch_range(7, 0, 1000).await,
        Err(MailError::Closed)
    );
    // The session is over: nothing more is asked of a dead connection.
    assert_eq!(
        session.fetch_range(7, 0, 1000).await,
        Err(MailError::Closed)
    );
}

#[tokio::test(start_paused = true)]
async fn a_body_that_never_arrives_is_a_timeout() {
    let mut steps = login_steps();
    steps.push(Step::Stall);
    let (mut session, _) = open(steps).await;
    assert_eq!(
        session.fetch_range(7, 0, 1000).await,
        Err(MailError::Timeout("body"))
    );
    // The command is still in flight, so the session is over.
    assert_eq!(
        session.fetch_range(7, 0, 1000).await,
        Err(MailError::Closed)
    );
}

#[tokio::test(start_paused = true)]
async fn after_a_timeout_the_session_is_over() {
    // A search that gets no answer.
    let mut steps = login_steps();
    steps.push(Step::Stall);
    let (mut session, _) = open(steps).await;
    assert_eq!(
        session.list_new(1, 10).await,
        Err(MailError::Timeout("search"))
    );
    assert_eq!(session.list_new(1, 10).await, Err(MailError::Closed));
    // A listing that gets none.
    let mut steps = login_steps();
    steps.push(expect(
        "UID SEARCH",
        "* SEARCH 2\r\n{tag} OK SEARCH completed\r\n",
    ));
    steps.push(Step::Stall);
    let (mut session, _) = open(steps).await;
    assert_eq!(
        session.list_new(1, 10).await,
        Err(MailError::Timeout("list"))
    );
    assert_eq!(session.fetch_range(2, 0, 10).await, Err(MailError::Closed));
}

#[tokio::test(start_paused = true)]
async fn a_step_the_caller_gives_up_on_ends_the_session() {
    let mut steps = login_steps();
    steps.push(Step::Stall);
    let (mut session, _) = open(steps).await;
    let given_up =
        tokio::time::timeout(Duration::from_secs(1), session.fetch_range(7, 0, 10)).await;
    assert!(given_up.is_err());
    // The command is still in flight: its answer must never read as the
    // answer to the next step.
    assert_eq!(session.fetch_range(7, 10, 10).await, Err(MailError::Closed));
}

#[tokio::test]
async fn after_a_throttle_the_session_goes_on() {
    let mut steps = login_steps();
    steps.push(expect("UID FETCH 7 ", "{tag} NO [THROTTLED] slow down\r\n"));
    steps.push(body_server(message(100)));
    let (mut session, _) = open(steps).await;
    assert_eq!(
        session.fetch_range(7, 0, 10).await,
        Err(MailError::Throttled {
            retry_after_s: None
        })
    );
    assert_eq!(
        session.fetch_range(7, 0, 10).await.expect("fetches"),
        message(100)[..10].to_vec()
    );
}

#[tokio::test]
async fn a_flag_change_told_before_the_body_does_not_read_as_an_empty_range() {
    // Another device opens the message while it is fetched, and the server
    // tells of the flag first.
    let mut steps = login_steps();
    steps.push(expect_bytes(
        "UID FETCH 7 ",
        b"* 1 FETCH (UID 7 FLAGS (\\Seen))\r\n* 1 FETCH (UID 7 BODY[]<0> {5}\r\nHELLO)\r\n{tag} OK FETCH completed\r\n".to_vec(),
    ));
    let (mut session, _) = open(steps).await;
    assert_eq!(session.fetch_range(7, 0, 5).await, Ok(b"HELLO".to_vec()));
}

#[tokio::test]
async fn an_answer_without_the_range_is_an_error_and_never_an_empty_range() {
    let mut steps = login_steps();
    steps.push(expect(
        "UID FETCH 7 ",
        "* 1 FETCH (UID 7 FLAGS (\\Seen))\r\n{tag} OK FETCH completed\r\n",
    ));
    // The server holds no bytes for the range.
    steps.push(expect(
        "UID FETCH 7 ",
        "* 1 FETCH (UID 7 BODY[]<0> NIL)\r\n{tag} OK FETCH completed\r\n",
    ));
    steps.push(body_server(message(100)));
    let (mut session, _) = open(steps).await;
    assert_eq!(
        session.fetch_range(7, 0, 5).await,
        Err(MailError::Protocol(
            "the server did not send the range asked for"
        ))
    );
    assert_eq!(
        session.fetch_range(7, 0, 5).await,
        Err(MailError::Protocol(
            "the server sent no bytes for the range"
        ))
    );
    // The answers were read to their end, so the session goes on.
    assert_eq!(
        session.fetch_range(7, 0, 5).await.expect("fetches"),
        message(100)[..5].to_vec()
    );
}

#[tokio::test]
async fn bytes_from_another_place_in_the_message_are_refused() {
    let from_the_start =
        b"* 1 FETCH (UID 7 BODY[]<0> {5}\r\nHELLO)\r\n{tag} OK FETCH completed\r\n".to_vec();
    // A server may leave the origin out, which says the first byte.
    let no_origin =
        b"* 1 FETCH (UID 7 BODY[] {5}\r\nHELLO)\r\n{tag} OK FETCH completed\r\n".to_vec();
    let mut steps = login_steps();
    steps.push(expect_bytes("UID FETCH 7 ", from_the_start));
    steps.push(expect_bytes("UID FETCH 7 ", no_origin.clone()));
    steps.push(expect_bytes("UID FETCH 7 ", no_origin));
    let (mut session, _) = open(steps).await;
    let refused = Err(MailError::Protocol(
        "the server did not send the range asked for",
    ));
    assert_eq!(session.fetch_range(7, 100, 5).await, refused);
    assert_eq!(session.fetch_range(7, 100, 5).await, refused);
    assert_eq!(session.fetch_range(7, 0, 5).await, Ok(b"HELLO".to_vec()));
}

#[tokio::test]
async fn a_message_described_over_two_lines_is_one_message() {
    let mut steps = login_steps();
    steps.push(expect(
        "UID SEARCH UID 8:*",
        "* SEARCH 8 9\r\n{tag} OK SEARCH completed\r\n",
    ));
    let header = "Message-ID: <split@example.com>\r\n\r\n";
    steps.push(expect(
        "UID FETCH 8:9 ",
        &format!(
            "* 1 FETCH (UID 8 RFC822.SIZE 10)\r\n* 1 FETCH (INTERNALDATE \"17-Jul-2026 02:44:25 +0000\" BODY[HEADER.FIELDS (MESSAGE-ID)] {{{}}}\r\n{header})\r\n{}{{tag}} OK FETCH completed\r\n",
            header.len(),
            listed(
                2,
                9,
                20,
                "17-Jul-2026 02:44:25 +0000",
                Some("<nine@example.com>"),
                ""
            ),
        ),
    ));
    let (mut session, _) = open(steps).await;
    let new = session.list_new(7, 10).await.expect("lists");
    assert_eq!(
        new,
        vec![
            Listed {
                uid: 8,
                size: 10,
                internal_date_ms: JULY_17,
                message_id: Some("<split@example.com>".to_string()),
                gm_msgid: None
            },
            Listed {
                uid: 9,
                size: 20,
                internal_date_ms: JULY_17,
                message_id: Some("<nine@example.com>".to_string()),
                gm_msgid: None
            },
        ]
    );
}

#[tokio::test]
async fn a_listing_never_leaves_a_message_out_without_a_word() {
    let search = "* SEARCH 8 9\r\n{tag} OK SEARCH completed\r\n";
    let nine = listed(
        2,
        9,
        20,
        "17-Jul-2026 02:44:25 +0000",
        Some("<nine@example.com>"),
        "",
    );
    let mut steps = login_steps();
    // The server states no day of arrival for UID 8: the listing fails
    // whole, so the caller's cursor cannot move past the message.
    steps.push(expect("UID SEARCH UID 8:*", search));
    steps.push(expect(
        "UID FETCH 8:9 ",
        &format!("* 1 FETCH (UID 8 RFC822.SIZE 10)\r\n{nine}{{tag}} OK FETCH completed\r\n"),
    ));
    // A message that went between the search and the listing is gone, and
    // only then is it left out.
    steps.push(expect("UID SEARCH UID 8:*", search));
    steps.push(expect(
        "UID FETCH 8:9 ",
        &format!("{nine}{{tag}} OK FETCH completed\r\n"),
    ));
    let (mut session, _) = open(steps).await;
    assert_eq!(
        session.list_new(7, 10).await,
        Err(MailError::Protocol(
            "the server left out a message's size or the day it arrived"
        ))
    );
    let new = session.list_new(7, 10).await.expect("lists");
    assert_eq!(new.iter().map(|m| m.uid).collect::<Vec<_>>(), vec![9]);
}

#[tokio::test]
async fn a_batch_that_lies_wholly_before_the_window_is_not_the_end_of_older_mail() {
    let since = JULY_17 - 2 * DAY;
    let mut steps = login_steps();
    steps.push(expect(
        "UID SEARCH UID 1:99 SINCE 14-Jul-2026",
        "* SEARCH 90 91 97 98\r\n{tag} OK SEARCH completed\r\n",
    ));
    // The two newest arrived in the day before the window: mail that was
    // moved into the folder keeps the day it first arrived.
    steps.push(expect(
        "UID FETCH 97:98 ",
        &format!(
            "{}{}{{tag}} OK FETCH completed\r\n",
            listed(3, 97, 10, "14-Jul-2026 23:00:00 +0000", None, ""),
            listed(4, 98, 10, "14-Jul-2026 23:30:00 +0000", None, ""),
        ),
    ));
    steps.push(expect(
        "UID FETCH 90:91 ",
        &format!(
            "{}{}{{tag}} OK FETCH completed\r\n",
            listed(1, 90, 10, "16-Jul-2026 02:44:25 +0000", None, ""),
            listed(2, 91, 10, "16-Jul-2026 02:44:25 +0000", None, ""),
        ),
    ));
    let (mut session, _) = open(steps).await;
    let older = session.list_older(100, since, 2).await.expect("lists");
    assert_eq!(
        older.iter().map(|m| m.uid).collect::<Vec<_>>(),
        vec![91, 90]
    );
}

#[tokio::test]
async fn a_throttle_answer_is_throttled() {
    for refusal in [
        "{tag} NO [THROTTLED] Too many requests, slow down\r\n",
        "{tag} NO [OVERQUOTA] Account exceeded command or bandwidth limits. (Failure)\r\n",
    ] {
        let mut steps = login_steps();
        steps.push(expect("UID FETCH 7 ", refusal));
        let (mut session, _) = open(steps).await;
        assert_eq!(
            session.fetch_range(7, 0, 1000).await,
            Err(MailError::Throttled {
                retry_after_s: None
            })
        );
    }
    let mut steps = login_steps();
    steps.push(expect("UID SEARCH", "{tag} NO [THROTTLED] slow down\r\n"));
    let (mut session, _) = open(steps).await;
    assert_eq!(
        session.list_new(1, 10).await,
        Err(MailError::Throttled {
            retry_after_s: None
        })
    );
}

#[tokio::test]
async fn a_message_that_is_gone_is_said_so() {
    let mut steps = login_steps();
    steps.push(expect_bytes(
        "UID FETCH 7 ",
        b"{tag} OK FETCH completed\r\n".to_vec(),
    ));
    // An answer for another message is not an answer for this one.
    steps.push(expect_bytes(
        "UID FETCH 7 ",
        b"* 2 FETCH (UID 8 BODY[]<0> {5}\r\nHELLO)\r\n{tag} OK FETCH completed\r\n".to_vec(),
    ));
    let (mut session, _) = open(steps).await;
    assert_eq!(
        session.fetch_range(7, 0, 1000).await,
        Err(MailError::NoSuchMessage)
    );
    assert_eq!(
        session.fetch_range(7, 0, 1000).await,
        Err(MailError::NoSuchMessage)
    );
}
