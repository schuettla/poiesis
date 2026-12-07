//! The Vault: website logins Poiesis signs in with, which the model never sees
//! (`BROWSER_VAULT_PLAN.md`, Part II).
//!
//! - `origin`: which page a login may be used on (`VLT-7`).
//! - `totp`: authenticator codes (`VLT-8`).
//! - `redact`: what keeps a value out of what the model reads (`VLT-9`).
//! - this file: the key, sealing, and the operations on saved logins (`VLT-6`).
//!
//! The key is 32 random bytes in the system's credential store (`secrets.rs`), not in
//! the database. Each password and authenticator key is sealed with AES-256-GCM, bound
//! to its row and field. When the key is missing or wrong the Vault is closed: logins
//! can be listed and deleted, and nothing is read, written or filled. A new key is
//! never made while logins exist.

pub mod import;
pub mod origin;
pub mod redact;
pub mod totp;

use std::sync::Mutex;

use aes_gcm::aead::{Aead, Payload};
use aes_gcm::{Aes256Gcm, KeyInit, Nonce};
use base64::Engine as _;
use hmac::{Hmac, Mac};
use rand::RngCore;
use sha2::Sha256;

use crate::db::vault::{VaultRow, VaultUse};
use crate::db::Db;
use crate::secrets;

pub const SERVICE_VAULT: &str = "poiesis-vault";
const KEY_ACCOUNT: &str = "key";
const CHECK_SETTING: &str = "vault.check";
const CHECK_TEXT: &[u8] = b"poiesis-vault|v1|check";

type Key = [u8; 32];

/// Where the key lives. The real one is the system's credential store; a test brings its own.
pub trait KeyStore: Send + Sync {
    fn get(&self) -> Result<Option<String>, String>;
    fn set(&self, key: &str) -> Result<(), String>;
}

pub struct SystemStore;

impl KeyStore for SystemStore {
    fn get(&self) -> Result<Option<String>, String> {
        secrets::get_secret(SERVICE_VAULT, KEY_ACCOUNT).map_err(|e| e.to_string())
    }
    fn set(&self, key: &str) -> Result<(), String> {
        secrets::set_secret(SERVICE_VAULT, KEY_ACCOUNT, key).map_err(|e| e.to_string())
    }
}

/// The Vault's state, as a person is told it.
#[derive(Debug, Clone, PartialEq, serde::Serialize)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum Health {
    /// No key and no logins yet. The key is made when the first login is saved.
    Empty,
    Open,
    /// `reason` names what is wrong in words, with the system's store.
    Closed { reason: String },
}

/// The name of the store on this system, for the sentence that says the key is gone.
pub fn store_name() -> &'static str {
    if cfg!(target_os = "windows") {
        "Windows Credential Manager"
    } else if cfg!(target_os = "macos") {
        "your Keychain"
    } else {
        "your system keyring (Secret Service)"
    }
}

fn missing_key() -> String {
    if cfg!(target_os = "linux") {
        "Poiesis can't reach your system keyring (Secret Service)".to_string()
    } else if cfg!(target_os = "macos") {
        "The Vault's key is missing from your Keychain".to_string()
    } else {
        format!("The Vault's key is missing from {}", store_name())
    }
}

fn aad(item_id: &str, field: &str) -> String {
    format!("poiesis-vault|v1|{item_id}|{field}")
}

/// `nonce || ciphertext`.
pub fn seal(key: &Key, aad: &str, plain: &[u8]) -> Vec<u8> {
    let cipher = Aes256Gcm::new(key.into());
    let mut nonce = [0u8; 12];
    rand::rngs::OsRng.fill_bytes(&mut nonce);
    let body = cipher
        .encrypt(Nonce::from_slice(&nonce), Payload { msg: plain, aad: aad.as_bytes() })
        .expect("AES-GCM sealing does not fail on in-memory input");
    let mut out = nonce.to_vec();
    out.extend(body);
    out
}

pub fn open(key: &Key, aad: &str, sealed: &[u8]) -> Result<Vec<u8>, String> {
    if sealed.len() < 12 + 16 {
        return Err("A saved value is damaged.".into());
    }
    let (nonce, body) = sealed.split_at(12);
    Aes256Gcm::new(key.into())
        .decrypt(Nonce::from_slice(nonce), Payload { msg: body, aad: aad.as_bytes() })
        .map_err(|_| "A saved value did not open with this key.".to_string())
}

fn check_value(key: &Key) -> String {
    let mut mac = <Hmac<Sha256> as Mac>::new_from_slice(key).expect("HMAC takes any key length");
    mac.update(CHECK_TEXT);
    data_encoding::HEXLOWER.encode(&mac.finalize().into_bytes())
}

fn decode_key(text: &str) -> Option<Key> {
    let bytes = base64::engine::general_purpose::STANDARD.decode(text.trim()).ok()?;
    bytes.try_into().ok()
}

/// A saved login as the window and the model see it: never a password.
#[derive(Debug, Clone, PartialEq, serde::Serialize)]
pub struct Login {
    pub id: String,
    pub name: String,
    pub origin: String,
    pub host: String,
    pub username: String,
    pub has_totp: bool,
    pub created_at: i64,
    pub updated_at: i64,
    pub last_used_at: Option<i64>,
}

fn login(r: &VaultRow) -> Login {
    Login {
        id: r.id.clone(),
        name: r.name.clone(),
        origin: r.origin.clone(),
        host: origin::host_of(&r.origin),
        username: r.username.clone(),
        has_totp: r.totp.is_some(),
        created_at: r.created_at,
        updated_at: r.updated_at,
        last_used_at: r.last_used_at,
    }
}

/// The username as the model may see it: the first two characters, then an ellipsis.
pub fn masked_username(username: &str) -> String {
    if username.is_empty() {
        return String::new();
    }
    let head: String = username.chars().take(2).collect();
    format!("{head}…")
}

/// What the person types into the form.
#[derive(Debug, Clone, Default, serde::Deserialize)]
pub struct LoginInput {
    pub name: String,
    pub website: String,
    #[serde(default)]
    pub username: String,
    /// On a new login the password; on an edit, empty keeps the old one.
    #[serde(default)]
    pub password: String,
    /// An `otpauth://` link or a setup key. On an edit: `None` keeps, `Some("")` removes.
    #[serde(default)]
    pub totp: Option<String>,
}

pub struct Vault {
    store: Box<dyn KeyStore>,
    key: Mutex<Option<Key>>,
}

impl Vault {
    pub fn new(store: Box<dyn KeyStore>) -> Vault {
        Vault { store, key: Mutex::new(None) }
    }

    /// The key, when it exists and matches the check. `Ok(None)`: no key and no logins yet.
    fn read_key(&self, db: &Db) -> Result<Option<Key>, String> {
        if let Some(k) = *self.key.lock().unwrap() {
            return Ok(Some(k));
        }
        let items = db.vault_item_count().map_err(|e| e.to_string())?;
        let check = db.get_setting(CHECK_SETTING).map_err(|e| e.to_string())?;
        let stored = self.store.get().map_err(|e| format!("Poiesis can't reach {}: {e}", store_name()))?;
        match (stored, check) {
            (Some(text), Some(check)) => {
                let key = decode_key(&text).ok_or_else(|| "The Vault's key in the system store is damaged".to_string())?;
                if check_value(&key) != check {
                    return Err("The Vault's key in the system store is not the one that sealed these logins".into());
                }
                *self.key.lock().unwrap() = Some(key);
                Ok(Some(key))
            }
            (Some(text), None) if items == 0 => {
                // A key made before the first login was written: finish the job.
                let key = decode_key(&text).ok_or_else(|| "The Vault's key in the system store is damaged".to_string())?;
                db.set_setting(CHECK_SETTING, &check_value(&key)).map_err(|e| e.to_string())?;
                *self.key.lock().unwrap() = Some(key);
                Ok(Some(key))
            }
            (None, _) if items == 0 => Ok(None),
            (None, _) => Err(missing_key()),
            (Some(_), None) => Err("The Vault's check value is missing".to_string()),
        }
    }

    /// The key, made when this is the first login.
    fn key_or_new(&self, db: &Db) -> Result<Key, String> {
        match self.read_key(db) {
            Ok(Some(k)) => Ok(k),
            Ok(None) => {
                let mut key = [0u8; 32];
                rand::rngs::OsRng.fill_bytes(&mut key);
                self.store
                    .set(&base64::engine::general_purpose::STANDARD.encode(key))
                    .map_err(|e| format!("Poiesis can't keep the Vault's key in {}: {e}", store_name()))?;
                db.set_setting(CHECK_SETTING, &check_value(&key)).map_err(|e| e.to_string())?;
                *self.key.lock().unwrap() = Some(key);
                Ok(key)
            }
            Err(reason) => Err(format!("{reason}, so saved logins can't be opened.")),
        }
    }

    pub fn health(&self, db: &Db) -> Health {
        match self.read_key(db) {
            Ok(Some(_)) => Health::Open,
            Ok(None) => Health::Empty,
            Err(reason) => Health::Closed { reason },
        }
    }

    /// Every login, by name. Works with the Vault closed.
    pub fn list(&self, db: &Db) -> Result<Vec<Login>, String> {
        Ok(db.list_vault_items().map_err(|e| e.to_string())?.iter().map(login).collect())
    }

    pub fn get(&self, db: &Db, id: &str) -> Result<Option<Login>, String> {
        Ok(db.get_vault_item(id).map_err(|e| e.to_string())?.as_ref().map(login))
    }

    /// Teach the redactor every saved password. Called when the app starts, and a no-op when closed.
    pub fn warm(&self, db: &Db) {
        let Ok(Some(key)) = self.read_key(db) else { return };
        for r in db.list_vault_items().unwrap_or_default() {
            if let Ok(plain) = open(&key, &aad(&r.id, "password"), &r.password) {
                redact::know(&r.id, &r.name, &String::from_utf8_lossy(&plain));
            }
        }
    }

    fn checked(input: &LoginInput) -> Result<(String, String, String), String> {
        let name = input.name.trim().to_string();
        let origin = origin::normalise(&input.website)?;
        let name = if name.is_empty() { origin::host_of(&origin) } else { name };
        Ok((name, origin, input.username.trim().to_string()))
    }

    pub fn add(&self, db: &Db, input: &LoginInput) -> Result<Login, String> {
        let (name, origin, username) = Self::checked(input)?;
        if input.password.is_empty() {
            return Err("Enter the password.".into());
        }
        let totp_text = input.totp.as_deref().map(str::trim).filter(|t| !t.is_empty());
        if let Some(t) = totp_text {
            totp::Totp::parse(t)?;
        }
        if db.find_vault_item(&origin, &username).map_err(|e| e.to_string())?.is_some() {
            return Err("There is already a login with this website and username.".into());
        }
        let key = self.key_or_new(db)?;
        let id = uuid::Uuid::new_v4().to_string();
        let password = seal(&key, &aad(&id, "password"), input.password.as_bytes());
        let totp = totp_text.map(|t| seal(&key, &aad(&id, "totp"), t.as_bytes()));
        db.insert_vault_item(&id, &name, &origin, &username, &password, totp.as_deref())
            .map_err(|e| e.to_string())?;
        redact::know(&id, &name, &input.password);
        self.get(db, &id)?.ok_or_else(|| "The login was not saved.".to_string())
    }

    pub fn update(&self, db: &Db, id: &str, input: &LoginInput) -> Result<Login, String> {
        db.get_vault_item(id).map_err(|e| e.to_string())?.ok_or("That login is gone.")?;
        let (name, origin, username) = Self::checked(input)?;
        if let Some(other) = db.find_vault_item(&origin, &username).map_err(|e| e.to_string())? {
            if other.id != id {
                return Err("There is already a login with this website and username.".into());
            }
        }
        let key = self.key_or_new(db)?;
        let password = (!input.password.is_empty()).then(|| seal(&key, &aad(id, "password"), input.password.as_bytes()));
        let (totp, clear) = match input.totp.as_deref().map(str::trim) {
            None => (None, false),
            Some("") => (None, true),
            Some(t) => {
                totp::Totp::parse(t)?;
                (Some(seal(&key, &aad(id, "totp"), t.as_bytes())), false)
            }
        };
        db.update_vault_item(id, &name, &origin, &username, password.as_deref(), totp.as_deref(), clear)
            .map_err(|e| e.to_string())?;
        redact::know(id, &name, &if input.password.is_empty() { self.password(db, id)? } else { input.password.clone() });
        self.get(db, id)?.ok_or_else(|| "That login is gone.".to_string())
    }

    /// Save the login a person typed during a hand-over (`VLT-11`):
    ///
    /// - a login for that website with the same username: its password is updated, its name kept;
    /// - only a password was typed, and the website has exactly one login: that login is updated;
    /// - otherwise a new login, named after the host.
    ///
    /// Returns the login and whether it was new.
    pub fn save_typed(&self, db: &Db, website: &str, username: &str, password: &str) -> Result<(Login, bool), String> {
        let origin = origin::normalise(website)?;
        let username = username.trim();
        let same_site: Vec<VaultRow> = db
            .list_vault_items()
            .map_err(|e| e.to_string())?
            .into_iter()
            .filter(|r| r.origin == origin)
            .collect();
        let existing = if username.is_empty() {
            (same_site.len() == 1).then(|| same_site[0].clone())
        } else {
            same_site.iter().find(|r| r.username == username).cloned()
        };
        match existing {
            Some(row) => {
                let input = LoginInput {
                    name: row.name.clone(),
                    website: row.origin.clone(),
                    username: row.username.clone(),
                    password: password.to_string(),
                    totp: None,
                };
                Ok((self.update(db, &row.id, &input)?, false))
            }
            None => {
                let input = LoginInput {
                    name: origin::host_of(&origin),
                    website: origin,
                    username: username.to_string(),
                    password: password.to_string(),
                    totp: None,
                };
                Ok((self.add(db, &input)?, true))
            }
        }
    }

    pub fn delete(&self, db: &Db, id: &str) -> Result<(), String> {
        db.delete_vault_item(id).map_err(|e| e.to_string())?;
        redact::forget(id);
        Ok(())
    }

    /// The password, in the clear. Only the window's Show and Copy, and the sign-in, call this.
    pub fn password(&self, db: &Db, id: &str) -> Result<String, String> {
        let key = self.read_key(db)?.ok_or("The Vault is empty.")?;
        let row = db.get_vault_item(id).map_err(|e| e.to_string())?.ok_or("That login is gone.")?;
        let plain = open(&key, &aad(id, "password"), &row.password)?;
        String::from_utf8(plain).map_err(|_| "A saved value is damaged.".to_string())
    }

    /// The authenticator key as saved, for the edit form.
    pub fn totp_key(&self, db: &Db, id: &str) -> Result<Option<String>, String> {
        let key = self.read_key(db)?.ok_or("The Vault is empty.")?;
        let row = db.get_vault_item(id).map_err(|e| e.to_string())?.ok_or("That login is gone.")?;
        let Some(sealed) = row.totp else { return Ok(None) };
        let plain = open(&key, &aad(id, "totp"), &sealed)?;
        Ok(Some(String::from_utf8(plain).map_err(|_| "A saved value is damaged.".to_string())?))
    }

    /// The current authenticator code, or `None` when the login has no key.
    pub fn code(&self, db: &Db, id: &str) -> Result<Option<String>, String> {
        let Some(text) = self.totp_key(db, id)? else { return Ok(None) };
        Ok(Some(totp::Totp::parse(&text)?.now()))
    }

    /// Logins whose origin allows `page`, newest used first.
    pub fn matching(&self, db: &Db, page: &str) -> Result<Vec<Login>, String> {
        let mut found: Vec<Login> = self.list(db)?.into_iter().filter(|l| origin::matches(&l.origin, page)).collect();
        found.sort_by_key(|l| std::cmp::Reverse(l.last_used_at.unwrap_or(0)));
        Ok(found)
    }

    /// A login by name, case ignored.
    pub fn by_name(&self, db: &Db, name: &str) -> Result<Vec<Login>, String> {
        let want = name.trim().to_lowercase();
        Ok(self.list(db)?.into_iter().filter(|l| l.name.to_lowercase() == want).collect())
    }

    pub fn log_use(&self, db: &Db, id: &str, action: &str, outcome: &str, conversation: Option<&str>, detail: Option<&str>) {
        let _ = db.add_vault_use(id, action, outcome, conversation, detail);
        if outcome == "done" && matches!(action, "sign-in" | "code") {
            let _ = db.touch_vault_item(id);
        }
    }

    pub fn uses(&self, db: &Db, id: &str, limit: i64) -> Result<Vec<VaultUse>, String> {
        db.list_vault_uses(id, limit).map_err(|e| e.to_string())
    }

    /// Seal a value for another table (the carried sign-ins, `VLT-13`). The key is made if there is none
    /// yet and no login either; `None` when the Vault is closed.
    pub fn seal_for(&self, db: &Db, aad_text: &str, plain: &[u8]) -> Option<Vec<u8>> {
        let key = self.key_or_new(db).ok()?;
        Some(seal(&key, aad_text, plain))
    }

    pub fn open_for(&self, db: &Db, aad_text: &str, sealed: &[u8]) -> Option<Vec<u8>> {
        let key = self.read_key(db).ok()??;
        open(&key, aad_text, sealed).ok()
    }
}

/// A Vault on a key kept in memory, for the tests of what sits on top of it.
#[cfg(test)]
pub(crate) mod testing {
    use super::*;

    #[derive(Default)]
    struct Memory(Mutex<Option<String>>);
    impl KeyStore for Memory {
        fn get(&self) -> Result<Option<String>, String> {
            Ok(self.0.lock().unwrap().clone())
        }
        fn set(&self, key: &str) -> Result<(), String> {
            *self.0.lock().unwrap() = Some(key.to_string());
            Ok(())
        }
    }

    pub fn vault() -> Vault {
        Vault::new(Box::new(Memory::default()))
    }
}

static SYSTEM: std::sync::OnceLock<Vault> = std::sync::OnceLock::new();

/// The Vault on the system's credential store.
pub fn system() -> &'static Vault {
    SYSTEM.get_or_init(|| Vault::new(Box::new(SystemStore)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    #[derive(Default)]
    struct Memory(Mutex<Option<String>>);
    impl KeyStore for Arc<Memory> {
        fn get(&self) -> Result<Option<String>, String> {
            Ok(self.0.lock().unwrap().clone())
        }
        fn set(&self, key: &str) -> Result<(), String> {
            *self.0.lock().unwrap() = Some(key.to_string());
            Ok(())
        }
    }

    fn db() -> Db {
        let dir = tempfile::tempdir().unwrap();
        let db = Db::open(&dir.path().join("p.db")).unwrap();
        std::mem::forget(dir);
        db
    }

    fn fresh() -> (Vault, Arc<Memory>, Db) {
        let mem = Arc::new(Memory::default());
        (Vault::new(Box::new(mem.clone())), mem, db())
    }

    fn input(name: &str, site: &str, user: &str, pw: &str) -> LoginInput {
        LoginInput { name: name.into(), website: site.into(), username: user.into(), password: pw.into(), totp: None }
    }

    #[test]
    fn a_sealed_value_opens_with_its_row_and_field_only() {
        let key = [7u8; 32];
        let sealed = seal(&key, &aad("item-1", "password"), b"hunter2");
        assert_eq!(open(&key, &aad("item-1", "password"), &sealed).unwrap(), b"hunter2");
        assert!(open(&key, &aad("item-2", "password"), &sealed).is_err(), "another row");
        assert!(open(&key, &aad("item-1", "totp"), &sealed).is_err(), "another field");
        assert!(open(&[8u8; 32], &aad("item-1", "password"), &sealed).is_err(), "another key");
        let mut torn = sealed.clone();
        *torn.last_mut().unwrap() ^= 1;
        assert!(open(&key, &aad("item-1", "password"), &torn).is_err(), "a changed byte");
    }

    #[test]
    fn each_seal_uses_a_new_nonce() {
        let key = [7u8; 32];
        assert_ne!(seal(&key, "a", b"x"), seal(&key, "a", b"x"));
    }

    #[test]
    fn an_empty_vault_has_no_key_until_the_first_login() {
        let (vault, mem, db) = fresh();
        assert_eq!(vault.health(&db), Health::Empty);
        assert!(mem.0.lock().unwrap().is_none());
        vault.add(&db, &input("Billing portal", "billing.example.com", "demo@example.com", "hunter2!Pass")).unwrap();
        assert!(mem.0.lock().unwrap().is_some());
        assert_eq!(vault.health(&db), Health::Open);
    }

    #[test]
    fn a_login_is_saved_listed_and_its_password_comes_back_only_by_asking() {
        let (vault, _m, db) = fresh();
        let l = vault.add(&db, &input("Billing portal", "https://billing.example.com/login", "demo@example.com", "hunter2!Pass")).unwrap();
        assert_eq!(l.origin, "https://billing.example.com");
        assert_eq!(l.host, "billing.example.com");
        assert!(!l.has_totp);
        let listed = vault.list(&db).unwrap();
        assert_eq!(listed.len(), 1);
        assert!(!format!("{listed:?}").contains("hunter2"), "a listing holds no password");
        assert_eq!(vault.password(&db, &l.id).unwrap(), "hunter2!Pass");
    }

    #[test]
    fn the_database_holds_no_password_in_the_clear() {
        let (vault, _m, db) = fresh();
        let l = vault.add(&db, &input("Billing", "example.com", "me", "hunter2!Pass")).unwrap();
        let row = db.get_vault_item(&l.id).unwrap().unwrap();
        assert!(!String::from_utf8_lossy(&row.password).contains("hunter2"));
    }

    #[test]
    fn a_wrong_key_closes_the_vault_and_nothing_is_written() {
        let (vault, mem, db) = fresh();
        let l = vault.add(&db, &input("Billing", "example.com", "me", "hunter2!Pass")).unwrap();
        // A new process with another key in the store.
        *mem.0.lock().unwrap() = Some(base64::engine::general_purpose::STANDARD.encode([9u8; 32]));
        let second = Vault::new(Box::new(mem.clone()));
        assert!(matches!(second.health(&db), Health::Closed { .. }));
        assert!(second.password(&db, &l.id).is_err());
        assert!(second.add(&db, &input("Other", "other.example", "me", "pw-123456")).is_err());
        assert!(second.update(&db, &l.id, &input("Billing", "example.com", "me", "new-pass-1")).is_err());
        assert_eq!(db.vault_item_count().unwrap(), 1, "nothing new was written");
        assert_eq!(second.list(&db).unwrap().len(), 1, "the names can still be listed");
        second.delete(&db, &l.id).unwrap();
        assert_eq!(db.vault_item_count().unwrap(), 0, "and deleted");
    }

    #[test]
    fn a_missing_key_never_makes_a_new_one_while_logins_exist() {
        let (vault, mem, db) = fresh();
        vault.add(&db, &input("Billing", "example.com", "me", "hunter2!Pass")).unwrap();
        *mem.0.lock().unwrap() = None;
        let second = Vault::new(Box::new(mem.clone()));
        match second.health(&db) {
            Health::Closed { reason } => assert!(reason.contains("missing") || reason.contains("reach"), "{reason}"),
            other => panic!("{other:?}"),
        }
        assert!(second.add(&db, &input("Other", "other.example", "me", "pw-123456")).is_err());
        assert!(mem.0.lock().unwrap().is_none(), "no new key was made");
    }

    #[test]
    fn a_login_for_the_same_site_and_user_is_refused() {
        let (vault, _m, db) = fresh();
        vault.add(&db, &input("A", "example.com", "me", "hunter2!Pass")).unwrap();
        assert!(vault.add(&db, &input("B", "https://example.com/x", "me", "pw-1234567")).is_err());
        assert!(vault.add(&db, &input("C", "example.com", "you", "pw-1234567")).is_ok());
    }

    #[test]
    fn an_edit_keeps_the_password_when_none_is_given_and_checks_the_website() {
        let (vault, _m, db) = fresh();
        let l = vault.add(&db, &input("A", "example.com", "me", "hunter2!Pass")).unwrap();
        let mut edit = input("Renamed", "example.com", "me", "");
        let l2 = vault.update(&db, &l.id, &edit).unwrap();
        assert_eq!(l2.name, "Renamed");
        assert_eq!(vault.password(&db, &l.id).unwrap(), "hunter2!Pass");
        edit.password = "new-pass-99".into();
        vault.update(&db, &l.id, &edit).unwrap();
        assert_eq!(vault.password(&db, &l.id).unwrap(), "new-pass-99");
        edit.website = "http://example.com".into();
        assert_eq!(vault.update(&db, &l.id, &edit).unwrap_err(), "Saved logins need https, except on this computer.");
    }

    #[test]
    fn an_authenticator_key_is_sealed_and_gives_a_code() {
        let (vault, _m, db) = fresh();
        let mut i = input("A", "example.com", "me", "hunter2!Pass");
        i.totp = Some("JBSWY3DPEHPK3PXP".into());
        let l = vault.add(&db, &i).unwrap();
        assert!(l.has_totp);
        assert_eq!(vault.code(&db, &l.id).unwrap().unwrap().len(), 6);
        // Removing it: Some("") on an edit.
        let mut edit = input("A", "example.com", "me", "");
        edit.totp = Some(String::new());
        assert!(!vault.update(&db, &l.id, &edit).unwrap().has_totp);
        assert_eq!(vault.code(&db, &l.id).unwrap(), None);
        // A bad key is refused in words.
        let mut bad = input("B", "other.example", "me", "pw-1234567");
        bad.totp = Some("not a key !!".into());
        assert!(vault.add(&db, &bad).is_err());
    }

    #[test]
    fn matching_lists_only_logins_that_may_be_used_on_the_page() {
        let (vault, _m, db) = fresh();
        vault.add(&db, &input("Billing", "billing.example.com", "me", "hunter2!Pass")).unwrap();
        vault.add(&db, &input("Shop", "shop.example.com", "me", "pw-1234567")).unwrap();
        let names: Vec<String> = vault.matching(&db, "https://billing.example.com/pay").unwrap().into_iter().map(|l| l.name).collect();
        assert_eq!(names, ["Billing"]);
        assert!(vault.matching(&db, "https://evil.example.net/").unwrap().is_empty());
        assert_eq!(vault.by_name(&db, "  shop ").unwrap().len(), 1);
    }

    #[test]
    fn a_typed_login_updates_the_same_user_keeps_a_lone_login_or_makes_a_new_one() {
        let (vault, _m, db) = fresh();
        // New: named after the host.
        let (a, new) = vault.save_typed(&db, "https://discord.com", "sam", "first-pass-1").unwrap();
        assert!(new);
        assert_eq!(a.name, "discord.com");
        // The same user again: the password changes, the name stays.
        vault.update(&db, &a.id, &input("My Discord", "discord.com", "sam", "")).unwrap();
        let (b, new) = vault.save_typed(&db, "https://discord.com/login", "sam", "second-pass-2").unwrap();
        assert!(!new);
        assert_eq!((b.id.as_str(), b.name.as_str()), (a.id.as_str(), "My Discord"));
        assert_eq!(vault.password(&db, &a.id).unwrap(), "second-pass-2");
        // Only a password, and the site has exactly one login: that one.
        let (c, new) = vault.save_typed(&db, "https://discord.com", "", "third-pass-3").unwrap();
        assert!(!new && c.id == a.id);
        assert_eq!(vault.password(&db, &a.id).unwrap(), "third-pass-3");
        // Another user on the same site is a new login; then a bare password is ambiguous and makes one more.
        let (d, new) = vault.save_typed(&db, "https://discord.com", "kim", "kim-pass-44").unwrap();
        assert!(new && d.id != a.id);
        let (_e, new) = vault.save_typed(&db, "https://discord.com", "", "who-knows-55").unwrap();
        assert!(new, "two logins fit, so it is not guessed");
        assert_eq!(db.vault_item_count().unwrap(), 3);
        // A site that is not https is refused.
        assert!(vault.save_typed(&db, "http://example.com", "x", "pw-1234567").is_err());
    }

    #[test]
    fn an_import_adds_new_logins_keeps_saved_ones_and_only_fills_a_missing_key() {
        let (vault, _m, db) = fresh();
        vault.add(&db, &input("Mine", "shop.example.com", "sam", "my-own-pass-1")).unwrap();
        let csv = "title,url,username,password,otpauth,archived\n\
            Shop,https://shop.example.com,sam,from-file-pass,otpauth://totp/Shop?secret=JBSWY3DPEHPK3PXP,false\n\
            Billing,https://billing.example.com,demo,billing-pass-1,,false\n\
            Nothing,,,,,false\n";
        let preview = vault.import_preview(&db, csv).unwrap();
        assert_eq!((preview.count, preview.skipped, preview.already), (2, 1, 1));
        assert!(!format!("{preview:?}").contains("pass"), "a preview holds no password");
        let (done, _) = vault.import(&db, csv).unwrap();
        assert_eq!((done.added, done.keys_added, done.already, done.skipped), (1, 1, 1, 1));
        let shop = vault.by_name(&db, "Mine").unwrap().remove(0);
        assert_eq!(vault.password(&db, &shop.id).unwrap(), "my-own-pass-1", "the saved password stays");
        assert!(shop.has_totp);
        assert_eq!(db.vault_item_count().unwrap(), 2);
    }

    #[test]
    fn delete_takes_the_uses_and_the_grant_with_it() {
        let (vault, _m, db) = fresh();
        let l = vault.add(&db, &input("A", "example.com", "me", "hunter2!Pass")).unwrap();
        vault.log_use(&db, &l.id, "sign-in", "done", Some("c1"), Some("example.com"));
        db.add_capability_grant("vault-login", &l.id).unwrap();
        vault.delete(&db, &l.id).unwrap();
        assert!(vault.uses(&db, &l.id, 10).unwrap().is_empty());
        assert!(!db.has_capability_grant("vault-login", &l.id).unwrap());
    }

    #[test]
    fn the_newest_200_uses_are_kept() {
        let (vault, _m, db) = fresh();
        let l = vault.add(&db, &input("A", "example.com", "me", "hunter2!Pass")).unwrap();
        for _ in 0..210 {
            vault.log_use(&db, &l.id, "show", "done", None, None);
        }
        assert_eq!(vault.uses(&db, &l.id, 1000).unwrap().len(), 200);
    }

    #[test]
    fn the_model_sees_two_characters_of_a_username() {
        assert_eq!(masked_username("demo@example.com"), "de…");
        assert_eq!(masked_username(""), "");
    }

    #[test]
    fn a_saved_password_is_known_to_the_redactor() {
        let (vault, _m, db) = fresh();
        let l = vault.add(&db, &input("Mail login", "example.com", "me", "Xk7-redact-me-42")).unwrap();
        assert_eq!(redact::clean("p=Xk7-redact-me-42"), "p=[Vault: Mail login]");
        vault.delete(&db, &l.id).unwrap();
        assert_eq!(redact::clean("p=Xk7-redact-me-42"), "p=Xk7-redact-me-42");
    }

    /// The real credential store, under a name of its own so a real Vault's key is never touched.
    /// Ignored: a CI runner has no unlocked keyring.
    #[test]
    #[ignore]
    fn the_system_store_keeps_a_value_between_reads() {
        secrets::set_secret("poiesis-vault-test", "key", "test-value").unwrap();
        assert_eq!(secrets::get_secret("poiesis-vault-test", "key").unwrap().as_deref(), Some("test-value"));
        secrets::delete_secret("poiesis-vault-test", "key").unwrap();
    }
}
