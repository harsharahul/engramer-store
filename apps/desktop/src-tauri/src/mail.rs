//! Reads a mailbox for the vault app.
//!
//! The web layer asks; this module connects to the mail server over TLS,
//! logs in with the password it keeps in the Keychain, and hands back
//! listings and bytes. It can only read a mailbox: the crate it drives
//! holds no command that changes one.
//!
//! Two connections serve one mailbox. One lists and fetches, a step at a
//! time. The other waits in the inbox for new mail and tells the web layer
//! with `mail:changed`. Beside it a tick tells the time with `mail:tick`
//! once a minute, because a hidden window's own timers are slowed down.
//!
//! The password is kept together with the server it was typed for and is
//! sent to no other, so no later call can point a kept password at another
//! host. Reading mail is the Mac app's: every other target answers
//! `unavailable`.

use serde::Serialize;

/// An error as it crosses to the web layer: a code the web layer acts on,
/// and words for a person. Neither holds the password or a mail server's
/// own words.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct MailFailure {
    pub code: &'static str,
    pub detail: String,
}

impl MailFailure {
    fn new(code: &'static str, detail: impl Into<String>) -> Self {
        MailFailure {
            code,
            detail: detail.into(),
        }
    }

    #[cfg(not(target_os = "macos"))]
    fn unavailable() -> Self {
        MailFailure::new("unavailable", "this app cannot read mail")
    }
}

/// The folder a mailbox is read from.
#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MailFolder {
    name: String,
    uid_validity: u32,
    uid_next: u32,
    exists: u32,
}

/// A message as a listing states it.
#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MailListed {
    uid: u32,
    size: u32,
    internal_date_ms: i64,
    message_id: Option<String>,
    /// Gmail's own id as text: it is larger than a number holds exactly
    /// on the other side.
    gm_msg_id: Option<String>,
}

/// The most bytes one fetch hands over.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
const FETCH_MAX: u32 = 8 * 1024 * 1024;
/// The most messages one listing describes.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
const LIST_MAX: u32 = 500;

/// A mailbox id as the web layer makes one: 16 hex characters. It names
/// the Keychain entry, so nothing else is taken.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn checked_id(id: &str) -> Result<&str, MailFailure> {
    let hex = |byte: u8| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte);
    if id.len() == 16 && id.bytes().all(hex) {
        Ok(id)
    } else {
        Err(MailFailure::new(
            "protocol",
            "the mailbox id is not well formed",
        ))
    }
}

/// A mail server's name: letters, digits, dots and hyphens.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn checked_host(host: &str) -> Result<&str, MailFailure> {
    let named = |byte: u8| byte.is_ascii_alphanumeric() || byte == b'.' || byte == b'-';
    if !host.is_empty() && host.len() <= 253 && host.bytes().all(named) {
        Ok(host)
    } else {
        Err(MailFailure::new(
            "unreachable",
            "the mail server's name is not well formed",
        ))
    }
}

/// The length of a range that one fetch may hand over.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn checked_len(len: u32) -> Result<u32, MailFailure> {
    if len == 0 || len > FETCH_MAX {
        Err(MailFailure::new(
            "protocol",
            "a range of 1 byte to 8 MiB can be fetched",
        ))
    } else {
        Ok(len)
    }
}

#[cfg(not(target_os = "macos"))]
#[derive(Default)]
pub struct MailState;

#[cfg(target_os = "macos")]
pub use mac::MailState;

#[cfg(target_os = "macos")]
mod mac {
    use std::collections::HashMap;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{Arc, Mutex, MutexGuard};
    use std::time::Duration;

    use engram_mail::{
        wait_for_mail, Folder, Listed, Login, MailError, Session, Waited, WAIT_REFUSED,
    };
    use serde::{Deserialize, Serialize};
    use tauri::{AppHandle, Emitter};
    use tokio::net::TcpStream;
    use tokio::sync::Notify;
    use tokio_native_tls::{native_tls, TlsConnector, TlsStream};

    use super::{MailFailure, MailFolder, MailListed};

    const SERVICE: &str = "com.harsharahul.engramstore.mail";
    const INBOX: &str = "INBOX";
    /// The socket and its TLS, together.
    const CONNECT: Duration = Duration::from_secs(20);
    const TICK: Duration = Duration::from_secs(60);
    /// The wait before the watch connects again, and the most it grows to.
    const RETRY_FIRST: Duration = Duration::from_secs(5);
    const RETRY_MOST: Duration = Duration::from_secs(15 * 60);

    type Stream = TlsStream<TcpStream>;

    /// An error of the reader as it crosses to the web layer.
    pub fn failure(error: &MailError) -> MailFailure {
        let code = match error {
            MailError::Unreachable(_) => "unreachable",
            MailError::Tls(_) => "tls",
            MailError::LoginRefused {
                needs_app_password: true,
            } => "app-password",
            MailError::LoginRefused {
                needs_app_password: false,
            } => "login",
            MailError::Throttled { .. } => "throttled",
            MailError::NoSuchFolder(_) => "no-folder",
            MailError::NoSuchMessage => "no-message",
            MailError::Timeout(_) => "timeout",
            MailError::Protocol(_) => "protocol",
            MailError::Closed => "closed",
        };
        MailFailure::new(code, error.to_string())
    }

    fn no_keychain() -> MailFailure {
        MailFailure::new("no-secret", "the Keychain could not be read")
    }

    impl From<Folder> for MailFolder {
        fn from(folder: Folder) -> Self {
            MailFolder {
                name: folder.name,
                uid_validity: folder.uid_validity,
                uid_next: folder.uid_next,
                exists: folder.exists,
            }
        }
    }

    impl From<Listed> for MailListed {
        fn from(listed: Listed) -> Self {
            MailListed {
                uid: listed.uid,
                size: listed.size,
                internal_date_ms: listed.internal_date_ms,
                message_id: listed.message_id,
                gm_msg_id: listed.gm_msgid.map(|id| id.to_string()),
            }
        }
    }

    /// What the Keychain holds for a mailbox: the password, and the server
    /// it was typed for.
    #[derive(Serialize, Deserialize)]
    struct Kept {
        host: String,
        secret: String,
    }

    fn account(id: &str) -> String {
        format!("mail-{id}")
    }

    /// The password out of a Keychain entry, for the server it was kept for
    /// and for no other.
    pub fn secret_of(kept: &[u8], host: &str) -> Result<String, MailFailure> {
        let kept: Kept = serde_json::from_slice(kept)
            .map_err(|_| MailFailure::new("no-secret", "the kept password could not be read"))?;
        if !kept.host.eq_ignore_ascii_case(host) {
            return Err(MailFailure::new(
                "no-secret",
                "the password was kept for another mail server",
            ));
        }
        Ok(kept.secret)
    }

    pub fn secret_store(id: &str, host: &str, secret: &str) -> Result<(), MailFailure> {
        if secret.is_empty() {
            return Err(MailFailure::new(
                "no-secret",
                "there is no password to keep",
            ));
        }
        let kept = serde_json::to_vec(&Kept {
            host: host.to_string(),
            secret: secret.to_string(),
        })
        .map_err(|_| no_keychain())?;
        crate::keychain::store(SERVICE, &account(id), &kept)
            .map_err(|_| MailFailure::new("no-secret", "the Keychain could not keep the password"))
    }

    pub fn secret_delete(id: &str) -> Result<(), MailFailure> {
        crate::keychain::delete(SERVICE, &account(id)).map_err(|_| {
            MailFailure::new("no-secret", "the Keychain could not remove the password")
        })
    }

    fn secret_for(id: &str, host: &str) -> Result<String, MailFailure> {
        match crate::keychain::get(SERVICE, &account(id)) {
            Ok(Some(kept)) => secret_of(&kept, host),
            Ok(None) => Err(MailFailure::new(
                "no-secret",
                "this device keeps no password for the mailbox",
            )),
            Err(_) => Err(no_keychain()),
        }
    }

    /// Where a mailbox is read from.
    struct Target {
        host: String,
        port: u16,
        user: String,
    }

    /// One open mailbox.
    struct Open {
        target: Target,
        /// The connection that lists and fetches, one step at a time. None
        /// once the mailbox is closed.
        fetch: tokio::sync::Mutex<Option<Session<Stream>>>,
        stopped: AtomicBool,
        watching: AtomicBool,
        stop_watch: Notify,
        stop_tick: Notify,
    }

    impl Open {
        /// Ends the wait for new mail, the tick and the connection. A step
        /// that is under way ends first; nothing can start a further one.
        fn end(&self) {
            self.stopped.store(true, Ordering::SeqCst);
            self.stop_watch.notify_one();
            self.stop_tick.notify_one();
            if let Ok(mut fetch) = self.fetch.try_lock() {
                *fetch = None;
            }
        }

        fn stopped(&self) -> bool {
            self.stopped.load(Ordering::SeqCst)
        }
    }

    /// The open mailboxes by id, and how often each was closed.
    #[derive(Default)]
    struct Held {
        open: HashMap<String, Arc<Open>>,
        closes: HashMap<String, u64>,
    }

    #[derive(Default)]
    pub struct MailState(Mutex<Held>);

    impl MailState {
        fn held(&self) -> MutexGuard<'_, Held> {
            self.0
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
        }

        fn get(&self, id: &str) -> Result<Arc<Open>, MailFailure> {
            self.held()
                .open
                .get(id)
                .cloned()
                .ok_or_else(|| failure(&MailError::Closed))
        }

        /// What an open takes before it connects: how often the mailbox
        /// was closed so far.
        fn ticket(&self, id: &str) -> u64 {
            self.held().closes.get(id).copied().unwrap_or(0)
        }

        /// Takes in a mailbox that was opened, in place of the one before
        /// it. A mailbox that was closed while it was being opened is not
        /// taken in: a sign-out that comes during the login wins, and no
        /// connection outlives it.
        fn admit(&self, id: &str, ticket: u64, open: Arc<Open>) -> Result<(), MailFailure> {
            let mut held = self.held();
            if held.closes.get(id).copied().unwrap_or(0) != ticket {
                drop(held);
                open.end();
                return Err(failure(&MailError::Closed));
            }
            if let Some(old) = held.open.insert(id.to_string(), open) {
                old.end();
            }
            Ok(())
        }

        fn close(&self, id: &str) {
            let mut held = self.held();
            *held.closes.entry(id.to_string()).or_default() += 1;
            if let Some(open) = held.open.remove(id) {
                open.end();
            }
        }
    }

    /// A socket to the server with TLS on it. The certificate is checked
    /// against the server's name by the system's own trust store.
    async fn connect(host: &str, port: u16) -> Result<Stream, MailError> {
        let attempt = async {
            let socket = TcpStream::connect((host, port))
                .await
                .map_err(|error| MailError::Unreachable(error.to_string()))?;
            let connector = native_tls::TlsConnector::builder()
                .min_protocol_version(Some(native_tls::Protocol::Tlsv12))
                .build()
                .map_err(|error| MailError::Tls(error.to_string()))?;
            TlsConnector::from(connector)
                .connect(host, socket)
                .await
                .map_err(|error| MailError::Tls(error.to_string()))
        };
        match tokio::time::timeout(CONNECT, attempt).await {
            Err(_) => Err(MailError::Timeout("connect")),
            Ok(connected) => connected,
        }
    }

    /// A logged-in connection for the mailbox, with the password the
    /// Keychain holds for this server.
    async fn connected(id: &str, target: &Target) -> Result<Session<Stream>, MailFailure> {
        let (id, host) = (id.to_string(), target.host.clone());
        let secret = tauri::async_runtime::spawn_blocking(move || secret_for(&id, &host))
            .await
            .map_err(|_| no_keychain())??;
        let stream = connect(&target.host, target.port)
            .await
            .map_err(|error| failure(&error))?;
        let login = Login {
            user: &target.user,
            secret: &secret,
        };
        Session::open(stream, login)
            .await
            .map_err(|error| failure(&error))
    }

    pub async fn open(
        state: &MailState,
        id: &str,
        host: String,
        port: u16,
        user: String,
        kind: &str,
    ) -> Result<MailFolder, MailFailure> {
        let target = Target { host, port, user };
        // Taken before the first step: a close that comes while the
        // mailbox is still being opened is seen when it is taken in.
        let ticket = state.ticket(id);
        let mut session = connected(id, &target).await?;
        // Gmail holds every message in one folder, found by its flag. Any
        // other server is read from the inbox.
        let folder = match kind {
            "gmail" => session
                .all_mail()
                .await
                .map_err(|error| failure(&error))?
                .unwrap_or_else(|| INBOX.to_string()),
            _ => INBOX.to_string(),
        };
        let folder = session
            .examine(&folder)
            .await
            .map_err(|error| failure(&error))?;
        let open = Arc::new(Open {
            target,
            fetch: tokio::sync::Mutex::new(Some(session)),
            stopped: AtomicBool::new(false),
            watching: AtomicBool::new(false),
            stop_watch: Notify::new(),
            stop_tick: Notify::new(),
        });
        state.admit(id, ticket, open)?;
        Ok(folder.into())
    }

    pub async fn list_new(
        state: &MailState,
        id: &str,
        after: u32,
        limit: u32,
    ) -> Result<Vec<MailListed>, MailFailure> {
        let open = state.get(id)?;
        let mut fetch = open.fetch.lock().await;
        let session = fetch.as_mut().ok_or_else(|| failure(&MailError::Closed))?;
        let listed = session
            .list_new(after, limit.min(super::LIST_MAX))
            .await
            .map_err(|error| failure(&error))?;
        Ok(listed.into_iter().map(MailListed::from).collect())
    }

    pub async fn list_older(
        state: &MailState,
        id: &str,
        before: u32,
        since_ms: i64,
        limit: u32,
    ) -> Result<Vec<MailListed>, MailFailure> {
        let open = state.get(id)?;
        let mut fetch = open.fetch.lock().await;
        let session = fetch.as_mut().ok_or_else(|| failure(&MailError::Closed))?;
        let listed = session
            .list_older(before, since_ms, limit.min(super::LIST_MAX))
            .await
            .map_err(|error| failure(&error))?;
        Ok(listed.into_iter().map(MailListed::from).collect())
    }

    pub async fn fetch(
        state: &MailState,
        id: &str,
        uid: u32,
        offset: u32,
        len: u32,
    ) -> Result<Vec<u8>, MailFailure> {
        let open = state.get(id)?;
        let mut fetch = open.fetch.lock().await;
        let session = fetch.as_mut().ok_or_else(|| failure(&MailError::Closed))?;
        session
            .fetch_range(uid, offset, len)
            .await
            .map_err(|error| failure(&error))
    }

    /// Starts the wait for new mail and the tick for an open mailbox. Both
    /// end with the mailbox.
    pub fn watch(app: AppHandle, state: &MailState, id: &str) -> Result<(), MailFailure> {
        let open = state.get(id)?;
        if open.watching.swap(true, Ordering::SeqCst) {
            return Ok(());
        }
        let (ticking, tick_app, tick_id) = (open.clone(), app.clone(), id.to_string());
        tauri::async_runtime::spawn(async move {
            loop {
                tokio::select! {
                    _ = ticking.stop_tick.notified() => return,
                    _ = tokio::time::sleep(TICK) => {}
                }
                if ticking.stopped() {
                    return;
                }
                let _ = tick_app.emit("mail:tick", serde_json::json!({ "mailboxId": tick_id }));
            }
        });
        let id = id.to_string();
        tauri::async_runtime::spawn(async move {
            let mut retry = RETRY_FIRST;
            while !open.stopped() {
                match wait_in_inbox(&app, &id, &open).await {
                    Wait::Over => return,
                    Wait::Lost { waited: true } => retry = RETRY_FIRST,
                    Wait::Lost { waited: false } => {}
                }
                tokio::select! {
                    _ = open.stop_watch.notified() => return,
                    _ = tokio::time::sleep(retry) => {}
                }
                retry = (retry * 2).min(RETRY_MOST);
            }
        });
        Ok(())
    }

    /// How one connection's wait for new mail ended.
    enum Wait {
        /// For good: the mailbox was closed, or the server or the account
        /// cannot be waited on. The tick's check goes on.
        Over,
        /// The connection is lost and is made again after a pause. `waited`
        /// where it had waited at least once.
        Lost { waited: bool },
    }

    async fn wait_in_inbox(app: &AppHandle, id: &str, open: &Open) -> Wait {
        let mut session = match connected(id, &open.target).await {
            Ok(session) => session,
            Err(refused) if matches!(refused.code, "login" | "app-password" | "no-secret") => {
                return Wait::Over
            }
            Err(_) => return Wait::Lost { waited: false },
        };
        match session.examine(INBOX).await {
            Ok(_) => {}
            Err(MailError::NoSuchFolder(_)) => return Wait::Over,
            Err(_) => return Wait::Lost { waited: false },
        }
        let mut waited = false;
        loop {
            match wait_for_mail(&mut session, &open.stop_watch).await {
                Ok(Waited::NewMail) => {
                    waited = true;
                    let _ = app.emit("mail:changed", serde_json::json!({ "mailboxId": id }));
                }
                Ok(Waited::Rearm) => waited = true,
                Ok(Waited::Stopped) => return Wait::Over,
                Err(refused) if refused == WAIT_REFUSED => return Wait::Over,
                Err(_) => return Wait::Lost { waited },
            }
        }
    }

    pub fn close(state: &MailState, id: &str) {
        state.close(id);
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn an_error_maps_to_its_code_and_carries_no_secret() {
            let cases = [
                (MailError::Unreachable("no route".into()), "unreachable"),
                (MailError::Tls("bad certificate".into()), "tls"),
                (
                    MailError::LoginRefused {
                        needs_app_password: false,
                    },
                    "login",
                ),
                (
                    MailError::LoginRefused {
                        needs_app_password: true,
                    },
                    "app-password",
                ),
                (
                    MailError::Throttled {
                        retry_after_s: None,
                    },
                    "throttled",
                ),
                (MailError::NoSuchFolder("Archive".into()), "no-folder"),
                (MailError::NoSuchMessage, "no-message"),
                (MailError::Timeout("body"), "timeout"),
                (
                    MailError::Protocol("the answer could not be read"),
                    "protocol",
                ),
                (MailError::Closed, "closed"),
            ];
            for (error, code) in cases {
                let crossed = failure(&error);
                assert_eq!(crossed.code, code);
                // The words are the reader's own.
                assert_eq!(crossed.detail, error.to_string());
            }
            // A password that was kept for another server is not handed
            // over, and no error says what it is.
            let kept = serde_json::to_vec(&Kept {
                host: "imap.example.com".into(),
                secret: "correct-horse-battery".into(),
            })
            .unwrap();
            for refused in [
                secret_of(&kept, "imap.example.net").unwrap_err(),
                secret_of(b"correct-horse-battery", "imap.example.com").unwrap_err(),
            ] {
                assert_eq!(refused.code, "no-secret");
                assert!(!format!("{refused:?}").contains("correct-horse-battery"));
            }
        }

        #[test]
        fn a_password_goes_only_to_the_server_it_was_typed_for() {
            let kept = serde_json::to_vec(&Kept {
                host: "imap.example.com".into(),
                secret: "correct-horse-battery".into(),
            })
            .unwrap();
            assert_eq!(
                secret_of(&kept, "imap.example.com").unwrap(),
                "correct-horse-battery"
            );
            // A server's name is the same name in any case of its letters.
            assert_eq!(
                secret_of(&kept, "IMAP.Example.com").unwrap(),
                "correct-horse-battery"
            );
            for other in [
                "imap.example.net",
                "example.com",
                "imap.example.com.evil.example",
                "",
            ] {
                assert!(secret_of(&kept, other).is_err(), "{other}");
            }
        }

        #[test]
        fn the_fetch_limit_is_the_readers() {
            assert_eq!(super::super::FETCH_MAX, engram_mail::RANGE_MAX);
        }

        #[test]
        fn gmails_id_crosses_as_text() {
            let listed = MailListed::from(Listed {
                uid: 8,
                size: 4096,
                internal_date_ms: 1_784_256_265_000,
                message_id: Some("<one@example.com>".into()),
                gm_msgid: Some(1_278_455_344_230_334_865),
            });
            let crossed = serde_json::to_value(&listed).unwrap();
            assert_eq!(crossed["gmMsgId"], "1278455344230334865");
            assert_eq!(crossed["internalDateMs"], 1_784_256_265_000_i64);
            assert_eq!(crossed["messageId"], "<one@example.com>");
        }

        #[test]
        fn the_entry_in_the_keychain_is_named_by_the_mailbox_id() {
            assert_eq!(account("00112233445566aa"), "mail-00112233445566aa");
        }

        /// A mailbox as it is taken in, without a connection.
        fn opened() -> Arc<Open> {
            Arc::new(Open {
                target: Target {
                    host: "imap.example.com".into(),
                    port: 993,
                    user: "sam".into(),
                },
                fetch: tokio::sync::Mutex::new(None),
                stopped: AtomicBool::new(false),
                watching: AtomicBool::new(false),
                stop_watch: Notify::new(),
                stop_tick: Notify::new(),
            })
        }

        #[test]
        fn a_close_that_comes_while_a_mailbox_is_being_opened_wins() {
            const ID: &str = "00112233445566aa";
            let state = MailState::default();
            // The login is under way when the sign-out closes the mailbox.
            let ticket = state.ticket(ID);
            close(&state, ID);
            let late = opened();
            assert_eq!(
                state.admit(ID, ticket, late.clone()).unwrap_err().code,
                "closed"
            );
            assert!(state.get(ID).is_err());
            // What was opened is ended: its watch and its tick start nothing.
            assert!(late.stopped());
            // An open after the close is taken in.
            let ticket = state.ticket(ID);
            assert!(state.admit(ID, ticket, opened()).is_ok());
            assert!(state.get(ID).is_ok());
            // Closing one mailbox does not hold back another.
            let other = state.ticket("ffeeddccbbaa9988");
            close(&state, ID);
            assert!(state.admit("ffeeddccbbaa9988", other, opened()).is_ok());
        }

        /// A connection to the mail server of `tools/mailbox/start.sh`, which
        /// shows a certificate made for the run: the test trusts that one
        /// certificate, and checks the server's name against it as always.
        async fn live_stream(run: &std::path::Path, port: u16) -> Stream {
            let pem = std::fs::read(run.join("cert.pem")).expect("the run's certificate");
            let root = native_tls::Certificate::from_pem(&pem).expect("a certificate");
            let connector = native_tls::TlsConnector::builder()
                .min_protocol_version(Some(native_tls::Protocol::Tlsv12))
                .add_root_certificate(root)
                .build()
                .expect("a connector");
            let socket = TcpStream::connect(("localhost", port))
                .await
                .expect("the mail server is up");
            TlsConnector::from(connector)
                .connect("localhost", socket)
                .await
                .expect("TLS with the run's certificate")
        }

        /// All of a message, fetched in ranges of `range` bytes.
        async fn whole(session: &mut Session<Stream>, uid: u32, range: u32) -> Vec<u8> {
            let mut joined = Vec::new();
            loop {
                let part = session
                    .fetch_range(uid, joined.len() as u32, range)
                    .await
                    .expect("a range");
                let last = (part.len() as u32) < range;
                joined.extend_from_slice(&part);
                if last {
                    return joined;
                }
            }
        }

        /// Reads the synthetic mailbox of `tools/mailbox` from a real IMAP
        /// server over real TLS, with the reader the commands use.
        ///
        /// ```sh
        /// tools/mailbox/start.sh
        /// ENGRAM_MAILBOX_RUN=$PWD/tools/mailbox/.run \
        ///   cargo test -p engram-store-desktop --lib live_mailbox -- --ignored --nocapture
        /// ```
        #[tokio::test]
        #[ignore = "needs the mail server of tools/mailbox/start.sh"]
        async fn live_mailbox_is_read_like_the_scripted_one() {
            let run = std::path::PathBuf::from(
                std::env::var("ENGRAM_MAILBOX_RUN").expect("ENGRAM_MAILBOX_RUN names the run"),
            );
            let read = |name: &str| {
                std::fs::read_to_string(run.join(name))
                    .unwrap_or_else(|_| panic!("the run's {name}"))
                    .trim()
                    .to_string()
            };
            let (user, secret) = (read("user"), read("password"));
            let port: u16 = read("port").parse().expect("a port");

            // A wrong password is a refused login, and not a lost connection.
            let wrong = Login {
                user: &user,
                secret: "not-the-password",
            };
            assert_eq!(
                Session::open(live_stream(&run, port).await, wrong)
                    .await
                    .err(),
                Some(MailError::LoginRefused {
                    needs_app_password: false
                })
            );

            let login = Login {
                user: &user,
                secret: &secret,
            };
            let mut session = Session::open(live_stream(&run, port).await, login)
                .await
                .expect("logs in");
            assert!(!session.is_gmail());
            assert_eq!(session.all_mail().await, Ok(None));
            assert_eq!(
                session.examine("No Such Folder").await.err(),
                Some(MailError::NoSuchFolder("No Such Folder".into()))
            );
            let folder = session.examine(INBOX).await.expect("opens the inbox");
            assert!(folder.exists >= 150, "{} messages", folder.exists);
            assert!(folder.uid_next > folder.exists);

            // The last 12 months, newest first; some of the mailbox is older.
            let now_ms = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .expect("a clock")
                .as_millis() as i64;
            let since = now_ms - 365 * 86_400_000;
            let listed = session
                .list_older(folder.uid_next, since, 500)
                .await
                .expect("lists");
            assert!(listed.len() > 100 && (listed.len() as u32) < folder.exists);
            assert!(listed.windows(2).all(|pair| pair[0].uid > pair[1].uid));
            assert!(listed
                .iter()
                .all(|message| message.internal_date_ms >= since && message.size > 0));
            assert!(listed.iter().all(|message| message.message_id.is_some()));

            // A message that does not fit one range joins to the same bytes
            // whatever the ranges, and to the size the listing states.
            let large = listed
                .iter()
                .max_by_key(|message| message.size)
                .expect("a message");
            assert!(large.size > engram_mail::RANGE_MAX);
            let bytes = whole(&mut session, large.uid, engram_mail::RANGE_MAX).await;
            assert_eq!(bytes.len() as u32, large.size);
            let again = whole(&mut session, large.uid, 5 * 1024 * 1024 + 7).await;
            assert!(bytes == again, "the ranges do not join to the same bytes");
            let head = String::from_utf8_lossy(&bytes[..2048]).into_owned();
            assert!(head.contains(large.message_id.as_deref().expect("its id")));
            assert_eq!(
                session.fetch_range(large.uid, large.size, 100).await,
                Ok(Vec::new())
            );
            assert_eq!(
                session.fetch_range(folder.uid_next + 1000, 0, 100).await,
                Err(MailError::NoSuchMessage)
            );

            // New mail is announced to a connection that waits, and is then
            // listed above the cursor.
            let mut watch = Session::open(live_stream(&run, port).await, login)
                .await
                .expect("logs in");
            watch.examine(INBOX).await.expect("opens the inbox");
            let stop = Notify::new();
            let deliver = run.parent().expect("tools/mailbox").join("deliver.sh");
            let started = std::time::Instant::now();
            let (waited, delivered) = tokio::time::timeout(Duration::from_secs(90), async {
                tokio::join!(wait_for_mail(&mut watch, &stop), async {
                    tokio::time::sleep(Duration::from_secs(1)).await;
                    tokio::task::spawn_blocking(move || {
                        std::process::Command::new(deliver)
                            .arg("A live check")
                            .output()
                    })
                    .await
                })
            })
            .await
            .expect("new mail is announced within 90 s");
            assert!(delivered.expect("ran").expect("delivered").status.success());
            assert_eq!(waited, Ok(Waited::NewMail));
            eprintln!(
                "new mail was announced {:?} after the wait began",
                started.elapsed()
            );
            let new = session
                .list_new(folder.uid_next - 1, 10)
                .await
                .expect("lists");
            assert_eq!(new.len(), 1);
            assert!(new[0]
                .message_id
                .as_deref()
                .is_some_and(|id| id.starts_with("<delivered-")));
            assert_eq!(new[0].uid, folder.uid_next);

            // A wait that is told to stop ends, and the connection goes on.
            stop.notify_one();
            assert_eq!(wait_for_mail(&mut watch, &stop).await, Ok(Waited::Stopped));
            watch.examine(INBOX).await.expect("the connection goes on");
        }

        #[test]
        fn opening_again_ends_the_mailbox_that_was_open() {
            const ID: &str = "00112233445566aa";
            let state = MailState::default();
            let first = opened();
            state.admit(ID, state.ticket(ID), first.clone()).unwrap();
            state.admit(ID, state.ticket(ID), opened()).unwrap();
            assert!(first.stopped());
            assert!(!state.get(ID).unwrap().stopped());
        }
    }
}

/// Whether this app can read a mailbox.
#[tauri::command]
pub fn mail_available() -> bool {
    cfg!(target_os = "macos")
}

/// Keeps a mailbox's password in the Keychain of this device, together
/// with the server it was typed for.
#[tauri::command]
pub async fn mail_secret_store(
    mailbox_id: String,
    host: String,
    secret: String,
) -> Result<(), MailFailure> {
    #[cfg(target_os = "macos")]
    {
        let id = checked_id(&mailbox_id)?.to_string();
        let host = checked_host(&host)?.to_string();
        tauri::async_runtime::spawn_blocking(move || mac::secret_store(&id, &host, &secret))
            .await
            .map_err(|_| MailFailure::new("no-secret", "the Keychain could not be reached"))?
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (mailbox_id, host, secret);
        Err(MailFailure::unavailable())
    }
}

#[tauri::command]
pub async fn mail_secret_delete(mailbox_id: String) -> Result<(), MailFailure> {
    #[cfg(target_os = "macos")]
    {
        let id = checked_id(&mailbox_id)?.to_string();
        tauri::async_runtime::spawn_blocking(move || mac::secret_delete(&id))
            .await
            .map_err(|_| MailFailure::new("no-secret", "the Keychain could not be reached"))?
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = mailbox_id;
        Ok(())
    }
}

/// Connects, logs in and opens the folder the mailbox is read from. One
/// connection per mailbox: opening again replaces it, and ends a watch that
/// was on it.
#[tauri::command]
pub async fn mail_open(
    state: tauri::State<'_, MailState>,
    mailbox_id: String,
    host: String,
    port: u16,
    user: String,
    kind: String,
) -> Result<MailFolder, MailFailure> {
    #[cfg(target_os = "macos")]
    {
        let id = checked_id(&mailbox_id)?;
        let host = checked_host(&host)?.to_string();
        mac::open(&state, id, host, port, user, &kind).await
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (state, mailbox_id, host, port, user, kind);
        Err(MailFailure::unavailable())
    }
}

/// Messages with a UID above `after`, oldest first.
#[tauri::command]
pub async fn mail_list_new(
    state: tauri::State<'_, MailState>,
    mailbox_id: String,
    after: u32,
    limit: u32,
) -> Result<Vec<MailListed>, MailFailure> {
    #[cfg(target_os = "macos")]
    {
        mac::list_new(&state, checked_id(&mailbox_id)?, after, limit).await
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (state, mailbox_id, after, limit);
        Err(MailFailure::unavailable())
    }
}

/// Messages with a UID below `before` that arrived at or after `since_ms`,
/// newest first.
#[tauri::command]
pub async fn mail_list_older(
    state: tauri::State<'_, MailState>,
    mailbox_id: String,
    before: u32,
    since_ms: i64,
    limit: u32,
) -> Result<Vec<MailListed>, MailFailure> {
    #[cfg(target_os = "macos")]
    {
        mac::list_older(&state, checked_id(&mailbox_id)?, before, since_ms, limit).await
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (state, mailbox_id, before, since_ms, limit);
        Err(MailFailure::unavailable())
    }
}

/// At most `len` bytes of a message from `offset`, and at most 8 MiB.
/// Nothing is marked read.
#[tauri::command]
pub async fn mail_fetch(
    state: tauri::State<'_, MailState>,
    mailbox_id: String,
    uid: u32,
    offset: u32,
    len: u32,
) -> Result<tauri::ipc::Response, MailFailure> {
    #[cfg(target_os = "macos")]
    {
        let len = checked_len(len)?;
        mac::fetch(&state, checked_id(&mailbox_id)?, uid, offset, len)
            .await
            .map(tauri::ipc::Response::new)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (state, mailbox_id, uid, offset, len);
        Err(MailFailure::unavailable())
    }
}

/// Starts the wait for new mail (`mail:changed`) and the minute tick
/// (`mail:tick`) for an open mailbox.
#[tauri::command]
pub async fn mail_watch(
    app: tauri::AppHandle,
    state: tauri::State<'_, MailState>,
    mailbox_id: String,
) -> Result<(), MailFailure> {
    #[cfg(target_os = "macos")]
    {
        mac::watch(app, &state, checked_id(&mailbox_id)?)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (app, state, mailbox_id);
        Err(MailFailure::unavailable())
    }
}

/// Ends the connection, the wait and the tick.
#[tauri::command]
pub async fn mail_close(
    state: tauri::State<'_, MailState>,
    mailbox_id: String,
) -> Result<(), MailFailure> {
    #[cfg(target_os = "macos")]
    {
        mac::close(&state, checked_id(&mailbox_id)?);
        Ok(())
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (state, mailbox_id);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_fetch_longer_than_8_mib_is_refused() {
        assert_eq!(checked_len(1), Ok(1));
        assert_eq!(checked_len(FETCH_MAX), Ok(FETCH_MAX));
        for len in [0, FETCH_MAX + 1, u32::MAX] {
            assert_eq!(checked_len(len).unwrap_err().code, "protocol", "{len}");
        }
    }

    #[test]
    fn a_mailbox_id_is_16_hex_characters() {
        assert_eq!(checked_id("00112233445566aa"), Ok("00112233445566aa"));
        for id in [
            "",
            "00112233445566a",
            "00112233445566aaa",
            "00112233445566AA",
            "0011223344556 6a",
            "../../../../etc/x",
            "mail-00112233445",
        ] {
            assert!(checked_id(id).is_err(), "{id}");
        }
    }

    #[test]
    fn a_server_name_is_letters_digits_dots_and_hyphens() {
        assert_eq!(checked_host("imap.mail.me.com"), Ok("imap.mail.me.com"));
        for host in [
            "",
            "imap.example.com:993",
            "imap example.com",
            "imap.example.com/x",
            "a@b",
        ] {
            assert_eq!(
                checked_host(host).unwrap_err().code,
                "unreachable",
                "{host}"
            );
        }
        assert!(checked_host(&"a".repeat(254)).is_err());
    }
}
