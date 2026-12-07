//! The rows behind the Vault (`VLT-6`) and the carried sign-ins (`VLT-13`).
//!
//! Values arrive here already sealed. This file never sees a password in the clear.

use rusqlite::{params, OptionalExtension, Row};

use super::{new_id, now_ms, Db, DbError};

/// A saved login as stored: the secrets are still sealed.
#[derive(Debug, Clone)]
pub struct VaultRow {
    pub id: String,
    pub name: String,
    pub origin: String,
    pub username: String,
    pub password: Vec<u8>,
    pub totp: Option<Vec<u8>>,
    pub created_at: i64,
    pub updated_at: i64,
    pub last_used_at: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, serde::Serialize)]
pub struct VaultUse {
    pub id: String,
    pub item_id: String,
    pub at: i64,
    pub action: String,
    pub outcome: String,
    pub conversation_id: Option<String>,
    pub detail: Option<String>,
}

/// The newest uses kept for one login.
const KEPT_USES: i64 = 200;

const COLUMNS: &str = "id, name, origin, username, password, totp, created_at, updated_at, last_used_at";

fn row(r: &Row) -> rusqlite::Result<VaultRow> {
    Ok(VaultRow {
        id: r.get(0)?,
        name: r.get(1)?,
        origin: r.get(2)?,
        username: r.get(3)?,
        password: r.get(4)?,
        totp: r.get(5)?,
        created_at: r.get(6)?,
        updated_at: r.get(7)?,
        last_used_at: r.get(8)?,
    })
}

impl Db {
    pub fn vault_item_count(&self) -> Result<i64, DbError> {
        let conn = self.conn.lock().unwrap();
        Ok(conn.query_row("SELECT COUNT(*) FROM vault_items", [], |r| r.get(0))?)
    }

    /// Insert a login. The caller sealed the values with this `id`.
    pub fn insert_vault_item(
        &self,
        id: &str,
        name: &str,
        origin: &str,
        username: &str,
        password: &[u8],
        totp: Option<&[u8]>,
    ) -> Result<(), DbError> {
        let conn = self.conn.lock().unwrap();
        let now = now_ms();
        conn.execute(
            "INSERT INTO vault_items(id, kind, name, origin, username, password, totp, created_at, updated_at)
             VALUES(?1, 'login', ?2, ?3, ?4, ?5, ?6, ?7, ?7)",
            params![id, name, origin, username, password, totp, now],
        )?;
        Ok(())
    }

    /// Change a login. `password` and `totp` are the sealed new values, or `None` to keep the old.
    /// `clear_totp` removes the authenticator key.
    #[allow(clippy::too_many_arguments)]
    pub fn update_vault_item(
        &self,
        id: &str,
        name: &str,
        origin: &str,
        username: &str,
        password: Option<&[u8]>,
        totp: Option<&[u8]>,
        clear_totp: bool,
    ) -> Result<(), DbError> {
        let conn = self.conn.lock().unwrap();
        let now = now_ms();
        conn.execute(
            "UPDATE vault_items SET name = ?2, origin = ?3, username = ?4, updated_at = ?5 WHERE id = ?1",
            params![id, name, origin, username, now],
        )?;
        if let Some(p) = password {
            conn.execute("UPDATE vault_items SET password = ?2 WHERE id = ?1", params![id, p])?;
        }
        if let Some(t) = totp {
            conn.execute("UPDATE vault_items SET totp = ?2 WHERE id = ?1", params![id, t])?;
        } else if clear_totp {
            conn.execute("UPDATE vault_items SET totp = NULL WHERE id = ?1", params![id])?;
        }
        Ok(())
    }

    pub fn get_vault_item(&self, id: &str) -> Result<Option<VaultRow>, DbError> {
        let conn = self.conn.lock().unwrap();
        Ok(conn
            .query_row(&format!("SELECT {COLUMNS} FROM vault_items WHERE id = ?1"), [id], row)
            .optional()?)
    }

    pub fn find_vault_item(&self, origin: &str, username: &str) -> Result<Option<VaultRow>, DbError> {
        let conn = self.conn.lock().unwrap();
        Ok(conn
            .query_row(
                &format!("SELECT {COLUMNS} FROM vault_items WHERE origin = ?1 AND username = ?2"),
                params![origin, username],
                row,
            )
            .optional()?)
    }

    pub fn list_vault_items(&self) -> Result<Vec<VaultRow>, DbError> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(&format!("SELECT {COLUMNS} FROM vault_items ORDER BY name COLLATE NOCASE, origin"))?;
        let rows = stmt.query_map([], row)?.collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    /// Delete a login with its uses and its "signs in without asking" grant.
    pub fn delete_vault_item(&self, id: &str) -> Result<(), DbError> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        tx.execute("DELETE FROM vault_uses WHERE item_id = ?1", [id])?;
        tx.execute("DELETE FROM capability_grants WHERE kind = 'vault-login' AND value = ?1", [id])?;
        tx.execute("DELETE FROM vault_items WHERE id = ?1", [id])?;
        tx.commit()?;
        Ok(())
    }

    pub fn touch_vault_item(&self, id: &str) -> Result<(), DbError> {
        let conn = self.conn.lock().unwrap();
        conn.execute("UPDATE vault_items SET last_used_at = ?2 WHERE id = ?1", params![id, now_ms()])?;
        Ok(())
    }

    /// Write one use. `detail` is a host, never a value.
    pub fn add_vault_use(
        &self,
        item_id: &str,
        action: &str,
        outcome: &str,
        conversation_id: Option<&str>,
        detail: Option<&str>,
    ) -> Result<(), DbError> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO vault_uses(id, item_id, at, action, outcome, conversation_id, detail)
             VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            params![new_id(), item_id, now_ms(), action, outcome, conversation_id, detail],
        )?;
        conn.execute(
            "DELETE FROM vault_uses WHERE item_id = ?1 AND id NOT IN
               (SELECT id FROM vault_uses WHERE item_id = ?1 ORDER BY at DESC, rowid DESC LIMIT ?2)",
            params![item_id, KEPT_USES],
        )?;
        Ok(())
    }

    pub fn list_vault_uses(&self, item_id: &str, limit: i64) -> Result<Vec<VaultUse>, DbError> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT id, item_id, at, action, outcome, conversation_id, detail FROM vault_uses
             WHERE item_id = ?1 ORDER BY at DESC, rowid DESC LIMIT ?2",
        )?;
        let rows = stmt
            .query_map(params![item_id, limit], |r| {
                Ok(VaultUse {
                    id: r.get(0)?,
                    item_id: r.get(1)?,
                    at: r.get(2)?,
                    action: r.get(3)?,
                    outcome: r.get(4)?,
                    conversation_id: r.get(5)?,
                    detail: r.get(6)?,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    // ---- carried sign-ins (`VLT-13`) ----

    pub fn put_browser_cookies(&self, site: &str, sealed: &[u8]) -> Result<(), DbError> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO browser_cookies(site, cookies, updated_at) VALUES(?1, ?2, ?3)
             ON CONFLICT(site) DO UPDATE SET cookies = excluded.cookies, updated_at = excluded.updated_at",
            params![site, sealed, now_ms()],
        )?;
        Ok(())
    }

    pub fn list_browser_cookies(&self) -> Result<Vec<(String, Vec<u8>)>, DbError> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare("SELECT site, cookies FROM browser_cookies ORDER BY site")?;
        let rows = stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?.collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    pub fn delete_browser_cookies(&self) -> Result<(), DbError> {
        let conn = self.conn.lock().unwrap();
        conn.execute("DELETE FROM browser_cookies", [])?;
        Ok(())
    }
}

impl Db {
    /// Take back a standing yes. A no-op when there is none.
    pub fn remove_capability_grant(&self, kind: &str, value: &str) -> Result<(), DbError> {
        let conn = self.conn.lock().unwrap();
        conn.execute("DELETE FROM capability_grants WHERE kind = ?1 AND value = ?2", params![kind, value])?;
        Ok(())
    }
}
