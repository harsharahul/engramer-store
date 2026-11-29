//! Leases: which of an account's devices does a job that only one should
//! do at a time, such as fetching mail.
//!
//! A lease is a name, a device and a time; the server knows nothing about
//! the job. The first device to ask holds the lease until its time is over
//! or it lets go, and asking again renews it. A change of holder advances
//! the account's change sequence, so the change feed pokes the account's
//! other devices; a renewal does not. The rules are the server's
//! (`apps/server/src/routes/leases.ts`), statement for statement.

use std::sync::Arc;

use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::Json;
use rusqlite::{params, Connection, OptionalExtension};
use serde::Deserialize;
use serde_json::{json, Value};

use crate::error::ApiError;
use crate::extract::{blocking, AuthUser, JsonBody};
use crate::server::AppState;
use crate::store::{next_seq, now_ms};
use crate::validate::js_len;

/// The shortest and the longest time one acquire may ask for.
pub const LEASE_MIN_MS: i64 = 60_000;
pub const LEASE_MAX_MS: i64 = 300_000;

#[derive(Deserialize)]
pub struct AcquireBody {
    device: String,
    #[serde(rename = "ttlMs")]
    ttl_ms: f64,
}

#[derive(Deserialize)]
pub struct ReleaseBody {
    device: String,
}

/// `^[a-z0-9-]{8,64}$`
fn valid_name(name: &str) -> bool {
    (8..=64).contains(&name.len())
        && name
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

/// One to 64 JavaScript characters, as the server counts them.
fn valid_device(device: &str) -> bool {
    (1..=64).contains(&js_len(device))
}

/// What an acquire answers, and the sequence it advanced when the holder
/// changed.
pub struct Acquired {
    pub held: bool,
    pub until: i64,
    pub seq: Option<i64>,
}

/// Gives the lease to `device` when it is free, over, or already this
/// device's. One statement decides, so two devices asking in the same
/// instant can never both hold it.
pub fn acquire(
    conn: &Connection,
    uid: i64,
    name: &str,
    device: &str,
    ttl_ms: f64,
    now: i64,
) -> rusqlite::Result<Acquired> {
    let ttl = ttl_ms
        .floor()
        .clamp(LEASE_MIN_MS as f64, LEASE_MAX_MS as f64) as i64;
    let until = now + ttl;
    let before: Option<String> = conn
        .query_row(
            "SELECT device FROM leases WHERE user_id = ?1 AND name = ?2",
            params![uid, name],
            |r| r.get(0),
        )
        .optional()?;
    let taken: Option<i64> = conn
        .query_row(
            "INSERT INTO leases (user_id, name, device, until_ms) VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT (user_id, name) DO UPDATE SET device = excluded.device, until_ms = excluded.until_ms
             WHERE leases.until_ms < ?5 OR leases.device = excluded.device
             RETURNING until_ms",
            params![uid, name, device, until, now],
            |r| r.get(0),
        )
        .optional()?;
    if taken.is_none() {
        let held: Option<i64> = conn
            .query_row(
                "SELECT until_ms FROM leases WHERE user_id = ?1 AND name = ?2",
                params![uid, name],
                |r| r.get(0),
            )
            .optional()?;
        return Ok(Acquired {
            held: false,
            until: held.unwrap_or(now),
            seq: None,
        });
    }
    let seq = if before.as_deref() != Some(device) {
        Some(next_seq(conn, uid)?)
    } else {
        None
    };
    Ok(Acquired {
        held: true,
        until,
        seq,
    })
}

/// Lets go of a lease this device holds; another device's lease is left
/// alone. Answers the sequence it advanced, when it let go of anything.
pub fn release(
    conn: &Connection,
    uid: i64,
    name: &str,
    device: &str,
) -> rusqlite::Result<Option<i64>> {
    let gone = conn.execute(
        "DELETE FROM leases WHERE user_id = ?1 AND name = ?2 AND device = ?3",
        params![uid, name, device],
    )?;
    if gone > 0 {
        Ok(Some(next_seq(conn, uid)?))
    } else {
        Ok(None)
    }
}

pub async fn post_acquire(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Path(name): Path<String>,
    JsonBody(body): JsonBody<AcquireBody>,
) -> Result<Json<Value>, ApiError> {
    if !valid_name(&name) || !valid_device(&body.device) || !body.ttl_ms.is_finite() {
        return Err(ApiError::invalid_request());
    }
    let now = now_ms();
    let acquired = blocking(&state, move |store| {
        store.tx(|tx| {
            Ok::<Acquired, ApiError>(acquire(
                tx,
                auth.uid,
                &name,
                &body.device,
                body.ttl_ms,
                now,
            )?)
        })
    })
    .await?;
    if let Some(seq) = acquired.seq {
        state.events.note(auth.uid, seq);
    }
    Ok(Json(
        json!({ "held": acquired.held, "until": acquired.until }),
    ))
}

pub async fn post_release(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Path(name): Path<String>,
    JsonBody(body): JsonBody<ReleaseBody>,
) -> Result<StatusCode, ApiError> {
    if !valid_name(&name) || !valid_device(&body.device) {
        return Err(ApiError::invalid_request());
    }
    let seq = blocking(&state, move |store| {
        store.tx(|tx| Ok::<Option<i64>, ApiError>(release(tx, auth.uid, &name, &body.device)?))
    })
    .await?;
    if let Some(seq) = seq {
        state.events.note(auth.uid, seq);
    }
    Ok(StatusCode::NO_CONTENT)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::{Store, DB_FILE};

    struct Vault {
        dir: std::path::PathBuf,
        store: Store,
        uid: i64,
    }

    impl Drop for Vault {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }

    fn vault() -> Vault {
        static NEXT: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
        let n = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "engram-local-leases-{}-{n}-{}",
            std::process::id(),
            now_ms()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let store = Store::open(&dir.join(DB_FILE)).unwrap();
        let uid = store
            .conn()
            .query_row(
                "INSERT INTO users (email, login_key_digest, key_attributes, created_at) VALUES ('a@example.com', 'd', '{}', 0) RETURNING id",
                [],
                |r| r.get(0),
            )
            .unwrap();
        Vault { dir, store, uid }
    }

    const T0: i64 = 1_800_000_000_000;

    #[test]
    fn a_lease_past_its_time_is_free_and_taking_it_over_advances_the_sequence() {
        let v = vault();
        let conn = v.store.conn();
        let first = acquire(&conn, v.uid, "mail-clock-0001", "mac", 60_000.0, T0).unwrap();
        assert!(first.held);
        assert_eq!(first.until, T0 + LEASE_MIN_MS);
        assert_eq!(first.seq, Some(1));
        // At its last millisecond it is still the Mac's.
        let early = acquire(
            &conn,
            v.uid,
            "mail-clock-0001",
            "phone",
            60_000.0,
            T0 + LEASE_MIN_MS,
        )
        .unwrap();
        assert!(!early.held);
        assert_eq!(early.until, T0 + LEASE_MIN_MS);
        assert_eq!(early.seq, None);
        let later = T0 + LEASE_MIN_MS + 1;
        let taken = acquire(&conn, v.uid, "mail-clock-0001", "phone", 60_000.0, later).unwrap();
        assert!(taken.held);
        assert_eq!(taken.until, later + LEASE_MIN_MS);
        assert_eq!(taken.seq, Some(2));
    }

    #[test]
    fn a_renewal_keeps_the_holder_and_advances_nothing() {
        let v = vault();
        let conn = v.store.conn();
        acquire(&conn, v.uid, "mail-clock-0002", "mac", 60_000.0, T0).unwrap();
        let again = acquire(&conn, v.uid, "mail-clock-0002", "mac", 120_000.0, T0 + 5).unwrap();
        assert!(again.held);
        assert_eq!(again.until, T0 + 5 + 120_000);
        assert_eq!(again.seq, None);
        // Also after its own time ran out.
        let late = acquire(
            &conn,
            v.uid,
            "mail-clock-0002",
            "mac",
            60_000.0,
            T0 + 3_600_000,
        )
        .unwrap();
        assert!(late.held);
        assert_eq!(late.seq, None);
    }

    #[test]
    fn the_time_asked_for_is_clamped() {
        let v = vault();
        let conn = v.store.conn();
        assert_eq!(
            acquire(&conn, v.uid, "mail-clock-0003", "mac", -5.0, T0)
                .unwrap()
                .until,
            T0 + LEASE_MIN_MS
        );
        assert_eq!(
            acquire(&conn, v.uid, "mail-clock-0003", "mac", 9e12, T0)
                .unwrap()
                .until,
            T0 + LEASE_MAX_MS
        );
        assert_eq!(
            acquire(&conn, v.uid, "mail-clock-0003", "mac", 90_000.7, T0)
                .unwrap()
                .until,
            T0 + 90_000
        );
    }

    #[test]
    fn release_frees_only_the_holders_lease() {
        let v = vault();
        let conn = v.store.conn();
        acquire(&conn, v.uid, "mail-clock-0004", "mac", 300_000.0, T0).unwrap();
        assert_eq!(
            release(&conn, v.uid, "mail-clock-0004", "phone").unwrap(),
            None
        );
        assert!(
            !acquire(&conn, v.uid, "mail-clock-0004", "phone", 60_000.0, T0 + 1)
                .unwrap()
                .held
        );
        assert_eq!(
            release(&conn, v.uid, "mail-clock-0004", "mac").unwrap(),
            Some(2)
        );
        assert!(
            acquire(&conn, v.uid, "mail-clock-0004", "phone", 60_000.0, T0 + 1)
                .unwrap()
                .held
        );
        // Nothing to let go of is no error.
        assert_eq!(
            release(&conn, v.uid, "mail-never-0001", "mac").unwrap(),
            None
        );
    }

    #[test]
    fn names_and_devices_are_checked_like_the_servers() {
        assert!(valid_name("mail-0123456789abcdef"));
        assert!(!valid_name("short"));
        assert!(!valid_name("Mail-UPPER-001"));
        assert!(!valid_name("mail_under_score"));
        assert!(!valid_name(&"x".repeat(65)));
        assert!(valid_device("mac"));
        assert!(!valid_device(""));
        assert!(!valid_device(&"x".repeat(65)));
    }
}
