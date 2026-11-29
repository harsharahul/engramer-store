//! Secrets: small items an account keeps apart from its settings, such as
//! the password of a mailbox its devices fetch.
//!
//! Each one is sealed on the client with the account's key; the backend
//! stores it under a name, stamps it with its own clock and can read none
//! of it. A write pokes no device: a device reads an item when it needs
//! it. The stamp of a name always moves forward, also when the clock
//! stands still. The rules are the server's
//! (`apps/server/src/routes/secrets.ts`), statement for statement.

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
use crate::store::now_ms;
use crate::validate::js_len;

/// The longest sealed item, in JavaScript characters.
pub const SECRET_BLOB_MAX: usize = 4096;
/// How many items one account may hold.
pub const SECRETS_MAX: i64 = 16;

#[derive(Deserialize)]
pub struct PutBody {
    blob: String,
}

/// `^[a-z0-9-]{8,64}$`
fn valid_name(name: &str) -> bool {
    (8..=64).contains(&name.len())
        && name
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

/// What a put answers: the item's new stamp, or that the account is full.
#[derive(Debug, PartialEq, Eq)]
pub enum Stored {
    At(i64),
    Full,
}

/// Stores an item, or writes over the one of that name. A new name is
/// refused when the account holds `SECRETS_MAX` already.
pub fn put(
    conn: &Connection,
    uid: i64,
    name: &str,
    blob: &str,
    now: i64,
) -> rusqlite::Result<Stored> {
    let before: Option<i64> = conn
        .query_row(
            "SELECT updated_ms FROM secrets WHERE user_id = ?1 AND name = ?2",
            params![uid, name],
            |r| r.get(0),
        )
        .optional()?;
    if before.is_none() {
        let held: i64 = conn.query_row(
            "SELECT COUNT(*) FROM secrets WHERE user_id = ?1",
            params![uid],
            |r| r.get(0),
        )?;
        if held >= SECRETS_MAX {
            return Ok(Stored::Full);
        }
    }
    let updated = before.map_or(now, |stamp| now.max(stamp + 1));
    conn.execute(
        "INSERT INTO secrets (user_id, name, blob, updated_ms) VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT (user_id, name) DO UPDATE SET blob = excluded.blob, updated_ms = excluded.updated_ms",
        params![uid, name, blob, updated],
    )?;
    Ok(Stored::At(updated))
}

pub async fn list(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
) -> Result<Json<Value>, ApiError> {
    let items = blocking(&state, move |store| {
        let conn = store.conn();
        let mut statement =
            conn.prepare("SELECT name, updated_ms FROM secrets WHERE user_id = ?1 ORDER BY name")?;
        let rows = statement
            .query_map(params![auth.uid], |r| {
                Ok(json!({ "name": r.get::<_, String>(0)?, "updatedAt": r.get::<_, i64>(1)? }))
            })?
            .collect::<rusqlite::Result<Vec<Value>>>()?;
        Ok::<Vec<Value>, ApiError>(rows)
    })
    .await?;
    Ok(Json(json!({ "items": items })))
}

pub async fn get_one(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Path(name): Path<String>,
) -> Result<Json<Value>, ApiError> {
    if !valid_name(&name) {
        return Err(ApiError::invalid_request());
    }
    let row = blocking(&state, move |store| {
        Ok::<Option<(String, i64)>, ApiError>(
            store
                .conn()
                .query_row(
                    "SELECT blob, updated_ms FROM secrets WHERE user_id = ?1 AND name = ?2",
                    params![auth.uid, name],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .optional()?,
        )
    })
    .await?;
    Ok(Json(match row {
        Some((blob, updated)) => json!({ "blob": blob, "updatedAt": updated }),
        None => json!({ "blob": null, "updatedAt": 0 }),
    }))
}

pub async fn put_one(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Path(name): Path<String>,
    JsonBody(body): JsonBody<PutBody>,
) -> Result<Json<Value>, ApiError> {
    let size = js_len(&body.blob);
    if !valid_name(&name) || size == 0 || size > SECRET_BLOB_MAX {
        return Err(ApiError::invalid_request());
    }
    let now = now_ms();
    let stored = blocking(&state, move |store| {
        store.tx(|tx| Ok::<Stored, ApiError>(put(tx, auth.uid, &name, &body.blob, now)?))
    })
    .await?;
    match stored {
        Stored::At(updated) => Ok(Json(json!({ "updatedAt": updated }))),
        Stored::Full => Err(ApiError::new(
            StatusCode::CONFLICT,
            format!("an account holds at most {SECRETS_MAX} secrets"),
        )),
    }
}

pub async fn delete_one(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Path(name): Path<String>,
) -> Result<Json<Value>, ApiError> {
    if !valid_name(&name) {
        return Err(ApiError::invalid_request());
    }
    let gone = blocking(&state, move |store| {
        Ok::<usize, ApiError>(store.conn().execute(
            "DELETE FROM secrets WHERE user_id = ?1 AND name = ?2",
            params![auth.uid, name],
        )?)
    })
    .await?;
    Ok(Json(json!({ "deleted": gone > 0 })))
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
            "engram-local-secrets-{}-{n}-{}",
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
    fn the_stamp_moves_forward_when_the_clock_stands_still() {
        let v = vault();
        let conn = v.store.conn();
        assert_eq!(
            put(&conn, v.uid, "mail-clock-0001", "one", T0).unwrap(),
            Stored::At(T0)
        );
        assert_eq!(
            put(&conn, v.uid, "mail-clock-0001", "two", T0).unwrap(),
            Stored::At(T0 + 1)
        );
        assert_eq!(
            put(&conn, v.uid, "mail-clock-0001", "three", T0 - 5_000).unwrap(),
            Stored::At(T0 + 2)
        );
        assert_eq!(
            put(&conn, v.uid, "mail-clock-0001", "four", T0 + 10).unwrap(),
            Stored::At(T0 + 10)
        );
        let blob: String = conn
            .query_row(
                "SELECT blob FROM secrets WHERE user_id = ?1 AND name = 'mail-clock-0001'",
                params![v.uid],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(blob, "four");
    }

    #[test]
    fn a_new_name_past_sixteen_is_refused() {
        let v = vault();
        let conn = v.store.conn();
        for i in 0..SECRETS_MAX {
            assert_eq!(
                put(&conn, v.uid, &format!("mail-cap-{i:05}"), "sealed", T0).unwrap(),
                Stored::At(T0)
            );
        }
        assert_eq!(
            put(&conn, v.uid, "mail-cap-99999", "sealed", T0).unwrap(),
            Stored::Full
        );
        // Writing over one of the sixteen is not a new one.
        assert_eq!(
            put(&conn, v.uid, "mail-cap-00000", "again", T0).unwrap(),
            Stored::At(T0 + 1)
        );
    }

    #[test]
    fn a_name_out_of_pattern_is_refused() {
        assert!(valid_name("mail-0123456789abcdef"));
        assert!(!valid_name("short"));
        assert!(!valid_name("Mail-Upper-01"));
        assert!(!valid_name("mail_under_score"));
        assert!(!valid_name(&"x".repeat(65)));
    }
}
