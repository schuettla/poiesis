//! Secret storage in the OS credential store (Windows Credential Manager via the
//! `keyring` crate). Per the privacy constraints (§6, NFR), tokens and API keys
//! are **never** written to SQLite or plaintext config — only here. SQLite holds
//! a boolean "has a secret" at most.
//!
//! Services namespace the secret kinds: `poiesis-mcp` for connector auth tokens
//! (Phase 6), `poiesis-cloud` for provider API keys (Phase 7). The `account` is the
//! connector/provider id.

use keyring::Entry;

pub const SERVICE_MCP: &str = "poiesis-mcp";
// Used by the BYOK cloud providers in Phase 7.
#[allow(dead_code)]
pub const SERVICE_CLOUD: &str = "poiesis-cloud";
/// Mail account passwords (`MAIL-1`). `account` is the `mail_accounts.id`.
pub const SERVICE_MAIL: &str = "poiesis-mail";
/// Media-only provider keys (Phase 13, `BKD-2`) — providers like fal.ai that
/// aren't a chat provider and so have no home in `poiesis-cloud`. `account` is
/// the media backend id (e.g. `"fal"`).
#[allow(dead_code)]
pub const SERVICE_MEDIA: &str = "poiesis-media";
/// API keys for a user's own connected model server (Ollama, LM Studio, or a
/// remote box) — most of these need no key at all, so this is separate from
/// `poiesis-cloud`. `account` is the `local_endpoints.id`.
pub const SERVICE_ENDPOINT: &str = "poiesis-endpoint";
/// The Composio project key (`CAP-2`). One per install; `account` is `"project"`.
/// The key never reaches the frontend, a prompt, a child process or a log.
pub const SERVICE_COMPOSIO: &str = "poiesis-composio";
/// An API key the user chose for an external agent app (`CLI-12`). `account`
/// is the `engines.id`. Injected into that agent's environment only.
pub const SERVICE_ENGINES: &str = "poiesis-engines";

/// The key that gives this desktop its identity on the phone link (`REM-10`). `account` is `"iroh-secret"`.
pub const SERVICE_REMOTE: &str = "poiesis-remote";

#[derive(Debug, thiserror::Error)]
pub enum SecretError {
    #[error("credential store error: {0}")]
    Keyring(#[from] keyring::Error),
}

/// Store (or replace) a secret for `service`/`account`.
pub fn set_secret(service: &str, account: &str, secret: &str) -> Result<(), SecretError> {
    Entry::new(service, account)?.set_password(secret)?;
    Ok(())
}

/// Fetch a secret, returning `None` if none is stored.
pub fn get_secret(service: &str, account: &str) -> Result<Option<String>, SecretError> {
    match Entry::new(service, account)?.get_password() {
        Ok(s) => Ok(Some(s)),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(e) => Err(e.into()),
    }
}

/// Remove a secret; succeeds even if there was nothing stored.
pub fn delete_secret(service: &str, account: &str) -> Result<(), SecretError> {
    match Entry::new(service, account)?.delete_password() {
        Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
        Err(e) => Err(e.into()),
    }
}

/// Whether a secret exists for `service`/`account`.
pub fn has_secret(service: &str, account: &str) -> bool {
    matches!(get_secret(service, account), Ok(Some(_)))
}

// ---- long secrets (`CGP-2`) ----

/// Longest piece written to one entry. Windows Credential Manager takes at most 2560 bytes
/// an entry and `keyring` stores the value as UTF-16, so 1280 characters is the ceiling.
const PIECE_CHARS: usize = 1000;

/// Piece `n` of the set written as `set`. Each write is a new set, so the pieces of a new value
/// never overwrite the pieces of the value still in use.
fn piece_account(account: &str, set: &str, n: usize) -> String {
    format!("{account}#{set}.{n}")
}

/// What the main entry says: `parts:{n}:{set}`, the number of pieces and the set they belong to.
fn read_marker(service: &str, account: &str) -> Result<Option<(usize, String)>, SecretError> {
    Ok(get_secret(service, account)?.and_then(|v| {
        let (n, set) = v.strip_prefix("parts:")?.split_once(':')?;
        Some((n.parse().ok()?, set.to_string()))
    }))
}

fn delete_pieces(service: &str, account: &str, n: usize, set: &str) -> Result<(), SecretError> {
    for i in 0..n {
        delete_secret(service, &piece_account(account, set, i))?;
    }
    Ok(())
}

/// Store a value too long for one entry. The new pieces go in first, then the main entry points
/// at them, then the old pieces go. So the main entry is never missing while a value is replaced,
/// and a write cut short leaves the old value whole.
pub fn set_long_secret(service: &str, account: &str, value: &str) -> Result<(), SecretError> {
    let old = read_marker(service, account)?;
    let set = uuid::Uuid::new_v4().simple().to_string()[..8].to_string();
    let chars: Vec<char> = value.chars().collect();
    let pieces: Vec<String> = chars.chunks(PIECE_CHARS).map(|c| c.iter().collect()).collect();
    for (n, piece) in pieces.iter().enumerate() {
        if let Err(e) = set_secret(service, &piece_account(account, &set, n), piece) {
            let _ = delete_pieces(service, account, n, &set);
            return Err(e);
        }
    }
    if let Err(e) = set_secret(service, account, &format!("parts:{}:{set}", pieces.len())) {
        let _ = delete_pieces(service, account, pieces.len(), &set);
        return Err(e);
    }
    if let Some((n, old_set)) = old {
        let _ = delete_pieces(service, account, n, &old_set);
    }
    Ok(())
}

/// Read a value stored by [`set_long_secret`]. A missing piece is `None`, not half a value.
pub fn get_long_secret(service: &str, account: &str) -> Result<Option<String>, SecretError> {
    let Some((n, set)) = read_marker(service, account)? else { return Ok(None) };
    let mut out = String::new();
    for i in 0..n {
        match get_secret(service, &piece_account(account, &set, i))? {
            Some(piece) => out.push_str(&piece),
            None => return Ok(None),
        }
    }
    Ok(Some(out))
}

/// Remove a value stored by [`set_long_secret`], pieces and main entry.
pub fn delete_long_secret(service: &str, account: &str) -> Result<(), SecretError> {
    if let Some((n, set)) = read_marker(service, account)? {
        delete_pieces(service, account, n, &set)?;
    }
    delete_secret(service, account)
}

/// Tests that use the real credential store take this first. Windows Credential Manager gives
/// nothing back for a moment after a write when many threads use it at once.
#[cfg(test)]
pub(crate) fn serial_keyring() -> std::sync::MutexGuard<'static, ()> {
    static LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
    LOCK.lock().unwrap_or_else(|e| e.into_inner())
}

#[cfg(test)]
mod tests {
    use super::*;

    const SERVICE: &str = "poiesis-secrets-test";

    /// `CGP-2`: a value far over one entry comes back whole, and deleting leaves no piece.
    #[test]
    fn a_long_secret_round_trips_and_leaves_nothing() {
        let _serial = serial_keyring();
        let account = format!("long-{}", uuid::Uuid::new_v4().simple());
        let value: String = (0..5000).map(|i| char::from(b'a' + (i % 26) as u8)).collect();
        set_long_secret(SERVICE, &account, &value).unwrap();
        assert_eq!(get_long_secret(SERVICE, &account).unwrap().as_deref(), Some(value.as_str()));
        let (n, first) = read_marker(SERVICE, &account).unwrap().unwrap();
        assert_eq!(n, 5);

        // A shorter value replaces it in a set of its own, and the old pieces go.
        set_long_secret(SERVICE, &account, "short").unwrap();
        assert_eq!(get_long_secret(SERVICE, &account).unwrap().as_deref(), Some("short"));
        let (_, second) = read_marker(SERVICE, &account).unwrap().unwrap();
        assert_ne!(first, second, "the new pieces never overwrite the ones in use");
        for i in 0..5 {
            assert!(get_secret(SERVICE, &piece_account(&account, &first, i)).unwrap().is_none(), "old piece {i}");
        }

        set_long_secret(SERVICE, &account, &value).unwrap();
        let (_, third) = read_marker(SERVICE, &account).unwrap().unwrap();
        delete_long_secret(SERVICE, &account).unwrap();
        assert!(get_long_secret(SERVICE, &account).unwrap().is_none());
        assert!(get_secret(SERVICE, &account).unwrap().is_none());
        for i in 0..5 {
            assert!(get_secret(SERVICE, &piece_account(&account, &third, i)).unwrap().is_none(), "piece {i}");
        }
    }

    /// A set with a piece missing reads as nothing, never as a short token.
    #[test]
    fn a_set_missing_a_piece_is_not_read_as_whole() {
        let _serial = serial_keyring();
        let account = format!("cut-{}", uuid::Uuid::new_v4().simple());
        set_long_secret(SERVICE, &account, &"x".repeat(2500)).unwrap();
        let (_, set) = read_marker(SERVICE, &account).unwrap().unwrap();
        delete_secret(SERVICE, &piece_account(&account, &set, 1)).unwrap();
        assert!(get_long_secret(SERVICE, &account).unwrap().is_none());
        delete_long_secret(SERVICE, &account).unwrap();
        assert!(get_secret(SERVICE, &piece_account(&account, &set, 2)).unwrap().is_none());
    }
}
