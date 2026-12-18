//! `CU-3`, `CU-5`: getting the desktop driver, and the chat's desktop switch.

use std::path::{Path, PathBuf};

use tauri::ipc::Channel;
use tauri::State;

use crate::agent::desktop;
use crate::db::Db;
use crate::mac_permissions::{self, Permission};
use crate::runtime::download::{download_with_resume, unpack_archive, verify_sha256, DownloadProgress};
use crate::runtime::RuntimeManager;
use crate::PoiesisError;

type Cmd<T> = Result<T, PoiesisError>;

fn err<E: std::fmt::Display>(e: E) -> PoiesisError {
    PoiesisError::Message(e.to_string())
}

#[derive(serde::Serialize)]
pub struct DesktopStatus {
    pub installed: bool,
    pub version: Option<String>,
    pub size_mb: u32,
}

#[tauri::command]
pub fn desktop_status_cmd(db: State<'_, Db>) -> DesktopStatus {
    status(&db)
}

fn status(db: &Db) -> DesktopStatus {
    let installed = desktop::installed_exe(db).is_some();
    let size_mb = desktop::archive().map_or(0, |a| a.size_mb);
    DesktopStatus { installed, version: installed.then(|| desktop::CUA_VERSION.to_string()), size_mb }
}

/// The file of that name nearest the top. The Mac archive holds a second `cua-driver`, inside
/// an app folder we don't use.
fn nearest(dir: &Path, name: &str) -> Option<PathBuf> {
    let mut folders = vec![dir.to_path_buf()];
    while !folders.is_empty() {
        let mut deeper = Vec::new();
        for folder in folders {
            for entry in std::fs::read_dir(folder).ok()?.flatten() {
                let path = entry.path();
                if path.is_dir() {
                    deeper.push(path);
                } else if entry.file_name().to_str().is_some_and(|n| n.eq_ignore_ascii_case(name)) {
                    return Some(path);
                }
            }
        }
        folders = deeper;
    }
    None
}

/// Download the pinned archive, check it, and keep the files the driver needs. Returns the
/// driver's program. Nothing is run from the download folder.
pub(crate) async fn fetch(
    client: &reqwest::Client,
    runtimes: &Path,
    mut on_progress: impl FnMut(DownloadProgress),
) -> Cmd<PathBuf> {
    let pinned = desktop::archive().ok_or_else(|| err(desktop::NO_DRIVER))?;
    let dir = desktop::driver_dir(runtimes);
    let tmp = dir.join(".download");
    let _ = std::fs::remove_dir_all(&tmp);
    std::fs::create_dir_all(&tmp).map_err(err)?;
    let url = format!("https://github.com/trycua/cua/releases/download/{}/{}", desktop::CUA_TAG, pinned.file);
    let archive = tmp.join(pinned.file);
    download_with_resume(client, &url, &archive, "Getting desktop control ready", &mut on_progress)
        .await
        .map_err(err)?;
    if verify_sha256(&archive, Some(pinned.sha256)).is_err() {
        let _ = std::fs::remove_dir_all(&tmp);
        return Err(err("The download did not match. Nothing was installed."));
    }
    let unpacked = tmp.join("x");
    unpack_archive(&archive, &unpacked).map_err(err)?;
    for name in pinned.keep {
        let found = nearest(&unpacked, name).ok_or_else(|| err(format!("The download was missing {name}.")))?;
        std::fs::rename(found, dir.join(name)).map_err(err)?;
    }
    std::fs::remove_dir_all(&tmp).map_err(err)?;
    Ok(dir.join(pinned.keep[0]))
}

#[tauri::command]
pub async fn install_desktop_driver_cmd(
    mgr: State<'_, RuntimeManager>,
    db: State<'_, Db>,
    on_progress: Channel<DownloadProgress>,
) -> Cmd<DesktopStatus> {
    let runtimes = mgr.runtimes_dir();
    let exe = fetch(&mgr.client, &runtimes, |p| {
        let _ = on_progress.send(p);
    })
    .await?;
    let tools = desktop::probe_tools(&runtimes, &exe).await.map_err(err)?;
    db.set_setting(desktop::TOOLS_KEY, &serde_json::to_string(&tools).map_err(err)?).map_err(err)?;
    db.set_setting(desktop::EXE_KEY, &exe.to_string_lossy()).map_err(err)?;
    // Last, so a stop in between leaves it "not installed".
    db.set_setting(desktop::VERSION_KEY, desktop::CUA_VERSION).map_err(err)?;
    let _ = db.log_activity(None, "desktop", &format!("did: installed Cua Driver {}", desktop::CUA_VERSION));
    Ok(status(&db))
}

/// `CU-18`: let macOS ask for one permission and open its settings page. `which` is
/// `accessibility` or `screen`.
#[tauri::command]
pub fn ask_mac_permission_cmd(which: String) -> Cmd<()> {
    let permission = Permission::from_word(&which).ok_or_else(|| err(format!("There is no permission \"{which}\".")))?;
    mac_permissions::ask(permission).map_err(err)
}

/// `CU-5`: let me use the desktop in this chat, or stop.
#[tauri::command]
pub fn set_conversation_desktop_on_cmd(db: State<'_, Db>, id: String, on: bool) -> Cmd<()> {
    db.set_conversation_desktop_on(&id, on).map_err(err)
}

/// `CU-UI-4`: what the Desktop panel shows for a chat.
#[tauri::command]
pub fn desktop_state_cmd(conversation_id: String) -> Option<desktop::DesktopPanelState> {
    desktop::panel_of(&conversation_id)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_top_level_program_wins_over_the_one_in_the_app() {
        let dir = tempfile::tempdir().unwrap();
        let archive = dir.path().join("driver.tar.gz");
        {
            let gz = flate2::write::GzEncoder::new(std::fs::File::create(&archive).unwrap(), flate2::Compression::fast());
            let mut tar = tar::Builder::new(gz);
            // The copy inside the app comes first, as it may in a real archive.
            for (path, body) in [("x/CuaDriver.app/Contents/MacOS/cua-driver", "app"), ("x/cua-driver", "top")] {
                let mut header = tar::Header::new_gnu();
                header.set_size(body.len() as u64);
                header.set_mode(0o755);
                header.set_cksum();
                tar.append_data(&mut header, path, body.as_bytes()).unwrap();
            }
            tar.into_inner().unwrap().finish().unwrap();
        }
        let out = dir.path().join("out");
        unpack_archive(&archive, &out).unwrap();
        let found = nearest(&out, "cua-driver").unwrap();
        assert_eq!(std::fs::read_to_string(found).unwrap(), "top");
        assert_eq!(nearest(&out, "missing"), None);
    }
}
