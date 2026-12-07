//! The Vault's commands (`VLT-6`, `VLT-UI-2`).
//!
//! Only three commands ever send a secret to the window: `vault_show_cmd`,
//! `vault_copy_cmd` and `vault_edit_load_cmd`, and each writes the login's log
//! (D3). The model, a log and the activity list never get one.

use tauri::State;

use crate::db::vault::VaultUse;
use crate::db::Db;
use crate::vault::{self, Health, Login, LoginInput};
use crate::PoiesisError;

type Cmd<T> = Result<T, PoiesisError>;

fn err<E: std::fmt::Display>(e: E) -> PoiesisError {
    PoiesisError::Message(e.to_string())
}

/// A login with whether it signs in without asking.
#[derive(serde::Serialize)]
pub struct LoginRow {
    #[serde(flatten)]
    login: Login,
    signs_in_without_asking: bool,
}

#[derive(serde::Serialize)]
pub struct VaultState {
    health: Health,
    logins: Vec<LoginRow>,
}

#[tauri::command]
pub fn vault_state_cmd(db: State<'_, Db>) -> Cmd<VaultState> {
    let v = vault::system();
    let logins = v
        .list(&db)
        .map_err(err)?
        .into_iter()
        .map(|login| {
            let signs_in_without_asking = db.has_capability_grant("vault-login", &login.id).unwrap_or(false);
            LoginRow { login, signs_in_without_asking }
        })
        .collect();
    Ok(VaultState { health: v.health(&db), logins })
}

#[tauri::command]
pub fn vault_add_cmd(db: State<'_, Db>, input: LoginInput) -> Cmd<Login> {
    let v = vault::system();
    let login = v.add(&db, &input).map_err(err)?;
    v.log_use(&db, &login.id, "save", "done", None, Some(&login.host));
    Ok(login)
}

#[tauri::command]
pub fn vault_update_cmd(db: State<'_, Db>, id: String, input: LoginInput) -> Cmd<Login> {
    let v = vault::system();
    let login = v.update(&db, &id, &input).map_err(err)?;
    v.log_use(&db, &id, "edit", "done", None, Some(&login.host));
    Ok(login)
}

#[tauri::command]
pub fn vault_delete_cmd(db: State<'_, Db>, id: String) -> Cmd<()> {
    vault::system().delete(&db, &id).map_err(err)
}

/// Show the password. Logged.
#[tauri::command]
pub fn vault_show_cmd(db: State<'_, Db>, id: String) -> Cmd<String> {
    let v = vault::system();
    let password = v.password(&db, &id).map_err(err)?;
    v.log_use(&db, &id, "show", "done", None, Some("password"));
    Ok(password)
}

/// The password, for the window to put on the clipboard. Logged.
#[tauri::command]
pub fn vault_copy_cmd(db: State<'_, Db>, id: String) -> Cmd<String> {
    let v = vault::system();
    let password = v.password(&db, &id).map_err(err)?;
    v.log_use(&db, &id, "copy", "done", None, Some("password"));
    Ok(password)
}

/// The authenticator code right now. Logged as shown, not as a sign-in.
#[tauri::command]
pub fn vault_code_cmd(db: State<'_, Db>, id: String) -> Cmd<Option<String>> {
    let v = vault::system();
    let code = v.code(&db, &id).map_err(err)?;
    if code.is_some() {
        v.log_use(&db, &id, "show", "done", None, Some("authenticator code"));
    }
    Ok(code)
}

/// What the edit form shows: the password and the authenticator key as saved. Logged.
#[derive(serde::Serialize)]
pub struct EditValues {
    password: String,
    totp: Option<String>,
}

#[tauri::command]
pub fn vault_edit_load_cmd(db: State<'_, Db>, id: String) -> Cmd<EditValues> {
    let v = vault::system();
    let password = v.password(&db, &id).map_err(err)?;
    let totp = v.totp_key(&db, &id).map_err(err)?;
    v.log_use(&db, &id, "show", "done", None, Some("opened to edit"));
    Ok(EditValues { password, totp })
}

#[derive(serde::Serialize)]
pub struct UseRow {
    #[serde(flatten)]
    row: VaultUse,
    chat_title: Option<String>,
}

/// The newest 20 uses of a login, each with the title of the chat it happened in.
#[tauri::command]
pub fn vault_uses_cmd(db: State<'_, Db>, id: String) -> Cmd<Vec<UseRow>> {
    let rows = vault::system().uses(&db, &id, 20).map_err(err)?;
    Ok(rows
        .into_iter()
        .map(|row| {
            let chat_title = row
                .conversation_id
                .as_deref()
                .and_then(|c| db.get_conversation(c).ok().flatten())
                .map(|c| c.title);
            UseRow { row, chat_title }
        })
        .collect())
}

/// "Signs in without asking" on the login's page.
#[tauri::command]
pub fn vault_set_auto_cmd(db: State<'_, Db>, id: String, on: bool) -> Cmd<()> {
    if on {
        db.add_capability_grant("vault-login", &id).map_err(err)?;
        vault::system().log_use(&db, &id, "grant", "done", None, None);
        Ok(())
    } else {
        db.remove_capability_grant("vault-login", &id).map_err(err)
    }
}

/// Largest export read. A password export is a few hundred kilobytes at most.
const IMPORT_MAX_BYTES: u64 = 20 * 1024 * 1024;

fn read_export(path: &str) -> Cmd<String> {
    let p = std::path::Path::new(path);
    if !p.extension().is_some_and(|e| e.eq_ignore_ascii_case("csv")) {
        return Err(err("Choose a .csv file exported from your password manager."));
    }
    if std::fs::metadata(p).map(|m| m.len()).unwrap_or(0) > IMPORT_MAX_BYTES {
        return Err(err("That file is too big to be a password export."));
    }
    std::fs::read_to_string(p).map_err(|_| err("I couldn't read that file."))
}

/// What importing this file would do. Counts and names, never a value.
#[tauri::command]
pub fn vault_import_preview_cmd(db: State<'_, Db>, path: String) -> Cmd<vault::import::Preview> {
    vault::system().import_preview(&db, &read_export(&path)?).map_err(err)
}

#[tauri::command]
pub fn vault_import_cmd(db: State<'_, Db>, path: String) -> Cmd<vault::import::Imported> {
    let (done, _) = vault::system().import(&db, &read_export(&path)?).map_err(err)?;
    Ok(done)
}

/// "Forget sign-ins": the browser forgets every site it was signed in to, in the carried cookies, in
/// every open browser and in each chat's own profile. Saved logins stay.
#[tauri::command]
pub async fn vault_forget_signins_cmd(
    db: State<'_, Db>,
    pool: State<'_, crate::agent::browser::BrowserPool>,
    mgr: State<'_, crate::runtime::RuntimeManager>,
) -> Cmd<()> {
    // Runs are handed this folder as their data folder; the profiles are in it.
    pool.forget_signins(&db, &mgr.generated_media_dir()).await.map_err(err)
}
