//! Working-folder commands backing the Workbench panel.
//!
//! These serve the *user's* browsing, not the agent's tool calls, but they share
//! the same scope rules: the UI may only reach into the conversation's attached
//! folder, a persisted grant, or somewhere the user just picked in a native
//! dialog. Without that, the panel would be a hole around the consent system it
//! sits next to.

use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::Serialize;
use tauri::State;

use crate::agent::duplicates::{self, DuplicateGroup};
use crate::agent::filesystem::IGNORED_DIRS;
use crate::agent::trash;
use crate::db::{Db, TrashEntry};
use crate::permissions::{canonicalize_lenient, path_within_root, refuse_as_working_folder};
use crate::PoiesisError;

type Cmd<T> = Result<T, PoiesisError>;

fn err<E: std::fmt::Display>(e: E) -> PoiesisError {
    PoiesisError::Message(e.to_string())
}

/// Paths the user chose in a native dialog this session. A dialog *is* consent —
/// but only for what was actually picked, so we remember rather than trust any
/// path the frontend hands back.
#[derive(Default)]
pub struct DialogGrants(Mutex<Vec<PathBuf>>);

impl DialogGrants {
    pub fn new() -> Self {
        Self::default()
    }
    pub fn remember(&self, path: &Path) {
        let mut g = self.0.lock().unwrap();
        let canon = canonicalize_lenient(path);
        if !g.contains(&canon) {
            g.push(canon);
        }
    }
    /// Everything Poiesis itself produced — generated images, exports — is
    /// readable without asking; the user never picked it, but they did ask for it.
    pub fn allow_app_data(&self, dir: &Path) {
        self.remember(dir);
    }
    fn covers(&self, path: &Path) -> bool {
        self.0
            .lock()
            .unwrap()
            .iter()
            .any(|root| path == root || path_within_root(path, root))
    }
}

/// May the UI read this path? Allowed inside the conversation's working folder,
/// inside any persisted grant, or under something picked from a dialog.
pub fn assert_ui_readable(
    db: &Db,
    grants: &DialogGrants,
    conversation_id: Option<&str>,
    path: &Path,
) -> Result<(), PoiesisError> {
    assert_ui_readable_raw(db, grants, conversation_id, path, None)
}

/// As above, but also checks `raw` — the path exactly as the caller gave it —
/// against stored attachments, since rows written before paths were canonicalised
/// hold the picker's original spelling.
pub fn assert_ui_readable_raw(
    db: &Db,
    grants: &DialogGrants,
    conversation_id: Option<&str>,
    path: &Path,
    raw: Option<&str>,
) -> Result<(), PoiesisError> {
    if let Some(cid) = conversation_id {
        if let Ok((Some(folder), _)) = db.conversation_folder(cid) {
            if path_within_root(path, Path::new(&folder)) {
                return Ok(());
            }
        }
    }
    if let Ok(list) = db.list_permissions() {
        if list.iter().any(|g| path_within_root(path, Path::new(&g.path))) {
            return Ok(());
        }
    }
    if grants.covers(path) {
        return Ok(());
    }
    // A file the user once attached to a message stays readable across restarts —
    // otherwise reopening an old chat couldn't show its own images.
    let canonical = path.to_string_lossy().to_string();
    for candidate in [Some(canonical.as_str()), raw].into_iter().flatten() {
        if db.is_known_attachment(candidate).unwrap_or(false) {
            return Ok(());
        }
    }
    Err(PoiesisError::Message(format!(
        "{} isn't in a folder Poiesis has access to.",
        path.display()
    )))
}

/// May the UI *write* this path? Deliberately stricter than reading: the
/// conversation's working folder, a persisted grant, or something picked from
/// a dialog this session — and pointedly *not* "a file once attached to a
/// message". Attaching a file to a chat is showing it to the agent, not
/// handing over a pen, so the read allowance in `assert_ui_readable` must not
/// become an edit allowance by inheritance.
///
/// The conversation's trust level is not consulted. Trust grades what the
/// *agent* may do to the disk unattended (`permissions::gate`); a person
/// typing into their own file is the consent that system exists to obtain.
pub fn assert_ui_writable(
    db: &Db,
    grants: &DialogGrants,
    conversation_id: Option<&str>,
    path: &Path,
) -> Result<(), PoiesisError> {
    if let Some(cid) = conversation_id {
        if let Ok((Some(folder), _)) = db.conversation_folder(cid) {
            if path_within_root(path, Path::new(&folder)) {
                return Ok(());
            }
        }
    }
    if let Ok(list) = db.list_permissions() {
        if list.iter().any(|g| path_within_root(path, Path::new(&g.path))) {
            return Ok(());
        }
    }
    if grants.covers(path) {
        return Ok(());
    }
    Err(PoiesisError::Message(format!(
        "{} isn't in a folder Poiesis may write to.",
        path.display()
    )))
}

/// One row in the Workbench tree.
#[derive(Debug, Clone, Serialize)]
pub struct FileNode {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
    pub size: u64,
    pub modified: i64,
}

// ---- attaching a folder ----

/// Open the folder picker and validate the choice. Returns `None` if cancelled.
#[tauri::command]
pub async fn pick_folder_cmd(
    app: tauri::AppHandle,
    grants: State<'_, DialogGrants>,
) -> Cmd<Option<String>> {
    use tauri_plugin_dialog::DialogExt;

    let (tx, rx) = tokio::sync::oneshot::channel();
    app.dialog().file().pick_folder(move |picked| {
        let _ = tx.send(picked);
    });
    let Some(picked) = rx.await.map_err(err)? else {
        return Ok(None);
    };
    let path = picked
        .into_path()
        .map_err(|e| PoiesisError::Message(format!("that folder can't be used: {e}")))?;

    let app_data = app_data_dir(&app);
    if let Some(reason) = refuse_as_working_folder(&path, app_data.as_deref()) {
        return Err(PoiesisError::Message(format!(
            "Poiesis can't work in {} — {reason}.",
            path.display()
        )));
    }
    let canon = canonicalize_lenient(&path);
    grants.remember(&canon);
    Ok(Some(canon.to_string_lossy().to_string()))
}

/// Pick files to attach to a message. Routed through Rust (rather than the
/// frontend calling the dialog plugin directly) so the picked paths are recorded
/// as consent — otherwise reading them back would have to trust an arbitrary
/// path from the webview.
#[tauri::command]
pub async fn pick_files_cmd(
    app: tauri::AppHandle,
    grants: State<'_, DialogGrants>,
) -> Cmd<Vec<String>> {
    use tauri_plugin_dialog::DialogExt;

    let (tx, rx) = tokio::sync::oneshot::channel();
    app.dialog()
        .file()
        .add_filter("Images and PDFs", &["png", "jpg", "jpeg", "gif", "webp", "bmp", "pdf"])
        .pick_files(move |picked| {
            let _ = tx.send(picked);
        });
    let Some(picked) = rx.await.map_err(err)? else {
        return Ok(Vec::new());
    };
    let mut out = Vec::new();
    for p in picked {
        if let Ok(path) = p.into_path() {
            grants.remember(&path);
            out.push(canonicalize_lenient(&path).to_string_lossy().to_string());
        }
    }
    Ok(out)
}

/// Keep a file dropped on the composer. The window runs with native drag-drop
/// off (the model list reorders by HTML5 drag), so a dropped file arrives as
/// bytes with no path. They are written under the app's data folder, which is
/// where the dropped file's path then points, and that path becomes read-consent
/// like a picked one. The body is the file; its extension comes as a header.
#[tauri::command]
pub async fn stash_dropped_file_cmd(
    app: tauri::AppHandle,
    grants: State<'_, DialogGrants>,
    request: tauri::ipc::Request<'_>,
) -> Cmd<String> {
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err(PoiesisError::Message("expected the file's bytes".into()));
    };
    if bytes.len() as u64 > 20 * 1024 * 1024 {
        return Err(PoiesisError::Message(format!(
            "That file is too large to attach ({} MB).",
            bytes.len() / (1024 * 1024)
        )));
    }
    let ext: String = request
        .headers()
        .get("x-file-ext")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .take(8)
        .collect();
    let dir = app_data_dir(&app)
        .ok_or_else(|| PoiesisError::Message("no app data folder".into()))?
        .join("dropped");
    let name = format!("{}.{}", uuid::Uuid::new_v4().simple(), if ext.is_empty() { "bin" } else { &ext });
    let path = dir.join(name);
    let data = bytes.clone();
    let target = path.clone();
    tauri::async_runtime::spawn_blocking(move || {
        std::fs::create_dir_all(target.parent().unwrap_or(Path::new(".")))?;
        std::fs::write(&target, data)
    })
    .await
    .map_err(err)?
    .map_err(err)?;
    grants.remember(&path);
    Ok(canonicalize_lenient(&path).to_string_lossy().to_string())
}

/// Pick a single `.zip` archive (`Add from zip…`, `SKL-4`). Same routing
/// reasoning as `pick_files_cmd` — the picked path becomes read-consent.
#[tauri::command]
pub async fn pick_zip_file_cmd(
    app: tauri::AppHandle,
    grants: State<'_, DialogGrants>,
) -> Cmd<Option<String>> {
    use tauri_plugin_dialog::DialogExt;

    let (tx, rx) = tokio::sync::oneshot::channel();
    app.dialog()
        .file()
        .add_filter("Zip archives", &["zip"])
        .pick_file(move |picked| {
            let _ = tx.send(picked);
        });
    let Some(picked) = rx.await.map_err(err)? else {
        return Ok(None);
    };
    let path = picked
        .into_path()
        .map_err(|e| PoiesisError::Message(format!("that file can't be used: {e}")))?;
    grants.remember(&path);
    Ok(Some(canonicalize_lenient(&path).to_string_lossy().to_string()))
}

pub(crate) fn app_data_dir(app: &tauri::AppHandle) -> Option<PathBuf> {
    use tauri::Manager;
    app.path().app_data_dir().ok()
}

/// Attach (or detach, with `None`) the conversation's working folder.
#[tauri::command]
pub fn set_conversation_folder_cmd(
    app: tauri::AppHandle,
    db: State<'_, Db>,
    grants: State<'_, DialogGrants>,
    id: String,
    path: Option<String>,
) -> Cmd<()> {
    let Some(path) = path else {
        // Detaching touches nothing on disk — it only forgets the path.
        return db.set_conversation_folder(&id, None).map_err(err);
    };
    let p = canonicalize_lenient(Path::new(&path));
    if let Some(reason) = refuse_as_working_folder(&p, app_data_dir(&app).as_deref()) {
        return Err(PoiesisError::Message(format!(
            "Poiesis can't work in {} — {reason}.",
            p.display()
        )));
    }
    grants.remember(&p);
    db.set_conversation_folder(&id, Some(&p.to_string_lossy())).map_err(err)
}

/// Set how much the agent may change inside the attached folder.
#[tauri::command]
pub fn set_conversation_trust_cmd(db: State<'_, Db>, id: String, trust: String) -> Cmd<()> {
    // Round-trip through the enum so an unknown string can't land in the DB and
    // silently read back as something more permissive than intended.
    let trust = crate::permissions::Trust::parse(&trust);
    db.set_conversation_trust(&id, trust.as_str()).map_err(err)
}

// ---- browsing ----

/// List one directory: every entry, files included, minus build noise.
///
/// Split out from the command so it can be tested directly — a listing that
/// silently drops files is the kind of bug that looks like a filter and isn't.
pub fn list_dir_nodes(dir: &Path, show_hidden: bool) -> std::io::Result<Vec<FileNode>> {
    let mut out = Vec::new();
    for e in std::fs::read_dir(dir)?.flatten() {
        let name = e.file_name().to_string_lossy().to_string();
        // `file_type` is cheap (it comes off the directory entry) and, unlike
        // `metadata`, doesn't follow symlinks or fail on locked files — a
        // failure there must never silently reclassify a file as a folder.
        let is_dir = e.file_type().map(|t| t.is_dir()).unwrap_or(false);
        if is_dir && IGNORED_DIRS.contains(&name.as_str()) {
            continue;
        }
        if !show_hidden && name.starts_with('.') {
            continue;
        }
        let meta = e.metadata().ok();
        out.push(FileNode {
            name,
            path: e.path().to_string_lossy().to_string(),
            is_dir,
            size: meta.as_ref().filter(|m| m.is_file()).map(|m| m.len()).unwrap_or(0),
            modified: meta
                .and_then(|m| m.modified().ok())
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as i64)
                .unwrap_or(0),
        });
    }
    // Folders first, then files, each alphabetical — how people scan a tree.
    out.sort_by(|a, b| {
        b.is_dir
            .cmp(&a.is_dir)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });
    Ok(out)
}

// ---- app-data overview (Settings -> Working dir) ----

/// One top-level item under the app-data folder, with its recursive size.
#[derive(serde::Serialize)]
pub struct DataDirEntry {
    pub name: String,
    pub is_dir: bool,
    pub size_bytes: u64,
}

/// Poiesis's own working/data folder, for the Working dir settings pane.
#[derive(serde::Serialize)]
pub struct DataDirOverview {
    pub path: String,
    pub total_bytes: u64,
    pub entries: Vec<DataDirEntry>,
}

fn dir_size(path: &Path) -> u64 {
    let mut total = 0u64;
    let Ok(entries) = std::fs::read_dir(path) else {
        return 0;
    };
    for e in entries.flatten() {
        let Ok(ft) = e.file_type() else { continue };
        if ft.is_dir() {
            total += dir_size(&e.path());
        } else if let Ok(meta) = e.metadata() {
            total += meta.len();
        }
    }
    total
}

/// Size and contents of the app-data folder (models, memory, skills, the
/// database, …) — everything Poiesis itself keeps on disk. Best-effort: a
/// locked or vanished entry is just skipped rather than failing the whole
/// overview.
#[tauri::command]
pub fn data_dir_overview_cmd(mgr: State<'_, crate::runtime::RuntimeManager>) -> DataDirOverview {
    let base = mgr.app_data_dir();
    let mut entries = Vec::new();
    let mut total = 0u64;
    if let Ok(read) = std::fs::read_dir(base) {
        for e in read.flatten() {
            let name = e.file_name().to_string_lossy().to_string();
            let is_dir = e.file_type().map(|t| t.is_dir()).unwrap_or(false);
            let size_bytes = if is_dir {
                dir_size(&e.path())
            } else {
                e.metadata().map(|m| m.len()).unwrap_or(0)
            };
            total += size_bytes;
            entries.push(DataDirEntry { name, is_dir, size_bytes });
        }
    }
    entries.sort_by(|a, b| b.size_bytes.cmp(&a.size_bytes));
    DataDirOverview { path: base.to_string_lossy().to_string(), total_bytes: total, entries }
}

/// One level of the tree. The panel expands lazily, so this is always one level.
#[tauri::command]
pub fn read_dir_tree_cmd(
    db: State<'_, Db>,
    grants: State<'_, DialogGrants>,
    conversation_id: Option<String>,
    path: String,
    show_hidden: Option<bool>,
) -> Cmd<Vec<FileNode>> {
    let dir = canonicalize_lenient(Path::new(&path));
    assert_ui_readable(&db, &grants, conversation_id.as_deref(), &dir)?;
    list_dir_nodes(&dir, show_hidden.unwrap_or(false)).map_err(err)
}

/// `@` in the composer searches by name, so this walks deeper and wider than the
/// indexer does (500 files would hide most of a real project).
const MENTION_MAX_FILES: usize = 5000;
const MENTION_MAX_DEPTH: usize = 10;

fn collect_mention_files(root: &Path, dir: &Path, depth: usize, out: &mut Vec<String>) {
    if depth == 0 || out.len() >= MENTION_MAX_FILES {
        return;
    }
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    for e in entries.flatten() {
        if out.len() >= MENTION_MAX_FILES {
            return;
        }
        let name = e.file_name().to_string_lossy().to_string();
        if crate::agent::filesystem::is_ignored(&name, false) {
            continue;
        }
        // `file_type` does not follow links, so a link back up the tree is
        // neither a file nor a folder here and cannot loop the walk.
        let Ok(kind) = e.file_type() else { continue };
        if kind.is_dir() {
            collect_mention_files(root, &e.path(), depth - 1, out);
        } else if kind.is_file() {
            if let Ok(rel) = e.path().strip_prefix(root) {
                out.push(rel.to_string_lossy().replace('\\', "/"));
            }
        }
    }
}

/// Every file under the working folder, as paths relative to it, for the
/// composer's `@` menu. Shallow files first, so an empty query lists the top of
/// the project; the window ranks the rest by what is typed.
pub fn list_mention_files(root: &Path) -> Vec<String> {
    let mut out = Vec::new();
    collect_mention_files(root, root, MENTION_MAX_DEPTH, &mut out);
    out.sort_by_cached_key(|p| (p.matches('/').count(), p.to_lowercase()));
    out
}

/// The files `@` can point at: the conversation's working folder (or its
/// project's), nothing when it has none.
#[tauri::command]
pub async fn list_folder_files_cmd(
    db: State<'_, Db>,
    grants: State<'_, DialogGrants>,
    conversation_id: String,
) -> Cmd<Vec<String>> {
    let (folder, _) = db.conversation_folder(&conversation_id).map_err(err)?;
    let Some(folder) = folder else { return Ok(Vec::new()) };
    let root = canonicalize_lenient(Path::new(&folder));
    assert_ui_readable(&db, &grants, Some(&conversation_id), &root)?;
    tauri::async_runtime::spawn_blocking(move || list_mention_files(&root))
        .await
        .map_err(err)
}

/// Read a file for the Workbench viewer. Bounded, because the viewer is a
/// preview — anything genuinely huge should be opened in a real editor.
#[tauri::command]
pub fn read_text_file_cmd(
    db: State<'_, Db>,
    grants: State<'_, DialogGrants>,
    conversation_id: Option<String>,
    path: String,
    max_bytes: Option<u64>,
) -> Cmd<String> {
    let p = canonicalize_lenient(Path::new(&path));
    assert_ui_readable(&db, &grants, conversation_id.as_deref(), &p)?;

    let cap = max_bytes.unwrap_or(512 * 1024);
    let meta = std::fs::metadata(&p).map_err(err)?;
    let text = std::fs::read_to_string(&p)
        .map_err(|_| PoiesisError::Message("that file isn't readable as text".into()))?;
    if meta.len() > cap {
        let clipped: String = text.chars().take(cap as usize).collect();
        return Ok(format!("{clipped}\n\n… truncated — open the file to see the rest"));
    }
    Ok(text)
}

// ---- editing a file in a tab ----

/// How big a file may be and still be opened for *editing*. Well above the
/// viewer's preview cap: a preview may be clipped, an editable buffer may not.
const MAX_EDIT_BYTES: u64 = 4 * 1024 * 1024;

/// A file opened for editing, with everything a save needs to be safe.
#[derive(Debug, Clone, Serialize)]
pub struct EditableFile {
    pub content: String,
    /// Modification time in epoch millis, the same unit `FileNode` uses. The
    /// editor hands this back on save so a write can tell whether the agent
    /// (or anything else) touched the file underneath the buffer.
    pub modified: i64,
    /// Why this can be read but not saved, or `None` when it is editable.
    /// Carried rather than thrown so the tab can still *show* an enormous or
    /// read-only file — it just shows it read-only.
    pub read_only: Option<String>,
}

fn modified_millis(meta: &std::fs::Metadata) -> i64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// Read a file for an editable tab.
///
/// Distinct from `read_text_file_cmd`, which clips at 512 KB and appends a
/// "… truncated" line. That is fine for a preview and catastrophic for an
/// editor: saving the buffer back would write the clip over the file. So this
/// never truncates — past `MAX_EDIT_BYTES` it refuses outright, and anything
/// it *does* return is the whole file.
#[tauri::command]
pub fn read_file_for_edit_cmd(
    db: State<'_, Db>,
    grants: State<'_, DialogGrants>,
    conversation_id: Option<String>,
    path: String,
) -> Cmd<EditableFile> {
    let p = canonicalize_lenient(Path::new(&path));
    assert_ui_readable(&db, &grants, conversation_id.as_deref(), &p)?;

    let meta = std::fs::metadata(&p).map_err(err)?;
    if meta.len() > MAX_EDIT_BYTES {
        return Err(PoiesisError::Message(format!(
            "that file is {} MB — too big to open here; use the default app",
            meta.len() / (1024 * 1024)
        )));
    }
    let content = std::fs::read_to_string(&p)
        .map_err(|_| PoiesisError::Message("that file isn't readable as text".into()))?;

    // Everything else is a genuine editable buffer; only the scope check can
    // still hold it back, and the reason belongs in the tab, not in an error.
    let read_only = match assert_ui_writable(&db, &grants, conversation_id.as_deref(), &p) {
        Ok(()) if meta.permissions().readonly() => Some("this file is read-only on disk".to_string()),
        Ok(()) => None,
        Err(e) => Some(e.to_string()),
    };

    Ok(EditableFile { content, modified: modified_millis(&meta), read_only })
}

/// Save an edited file back to disk.
///
/// `expected_modified` is the mtime the buffer was read at. A mismatch means
/// something changed the file while it was open — almost always the agent —
/// and the write is refused rather than resolved: the tab has both versions
/// and the user does not, so the choice is theirs to make.
///
/// Snapshots into the trash first, so a hand edit is undoable from Recent
/// changes exactly like one of the agent's writes.
#[tauri::command]
pub fn write_text_file_cmd(
    app: tauri::AppHandle,
    db: State<'_, Db>,
    grants: State<'_, DialogGrants>,
    conversation_id: Option<String>,
    path: String,
    content: String,
    expected_modified: Option<i64>,
) -> Cmd<EditableFile> {
    let p = canonicalize_lenient(Path::new(&path));
    assert_ui_writable(&db, &grants, conversation_id.as_deref(), &p)?;

    if let Some(expected) = expected_modified {
        let current = std::fs::metadata(&p).as_ref().map(modified_millis).unwrap_or(0);
        // A zero on either side means we never had a reliable stamp; refusing
        // then would block saving on filesystems that don't report mtime.
        if expected != 0 && current != 0 && current != expected {
            return Err(PoiesisError::Message(
                "this file changed on disk since you opened it".into(),
            ));
        }
    }

    if let Some(cid) = conversation_id.as_deref() {
        let data_dir = app_data_dir(&app).unwrap_or_else(|| p.parent().unwrap_or(&p).to_path_buf());
        let _ = trash::record(&db, &data_dir, cid, "edit", &p, None);
    }

    std::fs::write(&p, content.as_bytes()).map_err(err)?;
    let meta = std::fs::metadata(&p).map_err(err)?;
    if let Some(cid) = conversation_id.as_deref() {
        let _ = db.log_activity(Some(cid), "file", &format!("edited {}", p.display()));
    }
    Ok(EditableFile { content: String::new(), modified: modified_millis(&meta), read_only: None })
}

/// Open a file with the system default application.
#[tauri::command]
pub fn open_path_cmd(
    app: tauri::AppHandle,
    db: State<'_, Db>,
    grants: State<'_, DialogGrants>,
    conversation_id: Option<String>,
    path: String,
) -> Cmd<()> {
    use tauri_plugin_opener::OpenerExt;
    let p = canonicalize_lenient(Path::new(&path));
    assert_ui_readable(&db, &grants, conversation_id.as_deref(), &p)?;
    app.opener()
        .open_path(p.to_string_lossy().to_string(), None::<&str>)
        .map_err(err)
}

/// Show a file in the OS file manager.
#[tauri::command]
pub fn reveal_path_cmd(
    app: tauri::AppHandle,
    db: State<'_, Db>,
    grants: State<'_, DialogGrants>,
    conversation_id: Option<String>,
    path: String,
) -> Cmd<()> {
    use tauri_plugin_opener::OpenerExt;
    let p = canonicalize_lenient(Path::new(&path));
    assert_ui_readable(&db, &grants, conversation_id.as_deref(), &p)?;
    app.opener().reveal_item_in_dir(&p).map_err(err)
}

/// The app the OS opens this file with, by name, for the file menu's label.
#[tauri::command]
pub async fn default_app_cmd(
    db: State<'_, Db>,
    grants: State<'_, DialogGrants>,
    conversation_id: Option<String>,
    path: String,
) -> Cmd<Option<String>> {
    let p = canonicalize_lenient(Path::new(&path));
    assert_ui_readable(&db, &grants, conversation_id.as_deref(), &p)?;
    // Off the main thread: on macOS and Linux this starts a process.
    tauri::async_runtime::spawn_blocking(move || crate::default_app::name_for(&p))
        .await
        .map_err(err)
}

/// Save a copy of a file ("Download"). `dest` comes from the native save dialog,
/// which is the consent, as in `save_artifact_cmd`.
#[tauri::command]
pub async fn copy_file_cmd(
    db: State<'_, Db>,
    grants: State<'_, DialogGrants>,
    conversation_id: Option<String>,
    path: String,
    dest: String,
) -> Cmd<()> {
    let p = canonicalize_lenient(Path::new(&path));
    assert_ui_readable(&db, &grants, conversation_id.as_deref(), &p)?;
    let target = canonicalize_lenient(Path::new(&dest));
    // Copying a file onto itself empties it on Unix.
    if target == p {
        return Ok(());
    }
    grants.remember(&target);
    tauri::async_runtime::spawn_blocking(move || std::fs::copy(&p, &target).map(|_| ()))
        .await
        .map_err(err)?
        .map_err(err)
}

// ---- artifact promotion ----

/// Materialise an artifact into the working folder: the moment something the
/// agent made becomes something the user keeps. `dest` may be relative to the
/// folder. Records a trash entry so the write is undoable like any other.
#[tauri::command]
pub fn save_artifact_to_folder_cmd(
    app: tauri::AppHandle,
    db: State<'_, Db>,
    grants: State<'_, DialogGrants>,
    conversation_id: String,
    artifact_id: String,
    dest: String,
) -> Cmd<String> {
    let artifact = db
        .get_artifact(&artifact_id)
        .map_err(err)?
        .ok_or_else(|| PoiesisError::Message("that artifact no longer exists".into()))?;

    let (folder, _) = db.conversation_folder(&conversation_id).map_err(err)?;
    let folder = folder
        .ok_or_else(|| PoiesisError::Message("attach a folder first to save this into it".into()))?;
    let root = canonicalize_lenient(Path::new(&folder));

    let dest_path = Path::new(&dest);
    let target = canonicalize_lenient(&if dest_path.is_relative() {
        root.join(dest_path)
    } else {
        dest_path.to_path_buf()
    });
    if !path_within_root(&target, &root) {
        return Err(PoiesisError::Message(
            "pick a location inside the working folder".into(),
        ));
    }

    if let Some(parent) = target.parent() {
        std::fs::create_dir_all(parent).map_err(err)?;
    }
    let data_dir = app_data_dir(&app).unwrap_or_else(|| root.clone());
    let entry = trash::record(&db, &data_dir, &conversation_id, "save", &target, None);

    if artifact.kind == "image" {
        // Image artifacts hold a path to the generated file, not its bytes.
        std::fs::copy(&artifact.content, &target).map_err(err)?;
    } else {
        std::fs::write(&target, &artifact.content).map_err(err)?;
    }

    let shown = target.to_string_lossy().to_string();
    db.set_artifact_saved_path(&artifact_id, &shown).map_err(err)?;
    grants.remember(&target);
    let _ = db.log_activity(
        Some(&conversation_id),
        "file",
        &format!("saved artifact to {shown}"),
    );
    let _ = entry;
    Ok(shown)
}

// ---- recent changes / undo ----

#[tauri::command]
pub fn list_trash_cmd(
    db: State<'_, Db>,
    conversation_id: String,
    limit: Option<i64>,
) -> Cmd<Vec<TrashEntry>> {
    db.list_trash(&conversation_id, limit.unwrap_or(20)).map_err(err)
}

/// Reverse one recorded file operation.
#[tauri::command]
pub fn undo_file_op_cmd(db: State<'_, Db>, id: String) -> Cmd<()> {
    let entry = db
        .get_trash_entry(&id)
        .map_err(err)?
        .ok_or_else(|| PoiesisError::Message("that change is no longer undoable".into()))?;
    crate::agent::subagents::may_undo(&db, &entry.conversation_id).map_err(PoiesisError::Message)?;
    trash::undo(&db, &entry).map_err(PoiesisError::Message)?;
    let _ = db.log_activity(
        Some(&entry.conversation_id),
        "file",
        &format!("undid {} on {}", entry.op, entry.path),
    );
    Ok(())
}

// ---- duplicate detection (Perception, PHS-UI-1) ----

/// `Tree.tsx`'s folder-level "Find duplicates": images by pixel distance
/// (works on any folder, indexed or not), documents by centroid cosine over
/// whatever `IDX` has already embedded for the conversation's attached root
/// (silently contributes nothing if that root was never read — an ordinary
/// state, not an error). Never deletes anything itself.
///
/// `(async)` because the body is not: decoding and hashing every image under a
/// folder is seconds of CPU, and a plain sync command would spend them on the
/// main thread with the window frozen. Same reasoning as `build_index_cmd`.
#[tauri::command(async)]
pub fn find_duplicates_cmd(
    db: State<'_, Db>,
    grants: State<'_, DialogGrants>,
    conversation_id: String,
    path: String,
) -> Cmd<Vec<DuplicateGroup>> {
    let dir = canonicalize_lenient(Path::new(&path));
    assert_ui_readable(&db, &grants, Some(&conversation_id), &dir)?;
    if !dir.is_dir() {
        return Err(PoiesisError::Message("that folder no longer exists".into()));
    }

    let mut groups = duplicates::image_groups(&db, &dir);

    if let Ok((Some(folder), _)) = db.conversation_folder(&conversation_id) {
        let root = canonicalize_lenient(Path::new(&folder));
        let scope_key = root.to_string_lossy().to_string();
        if dir == root || path_within_root(&dir, &root) {
            groups.extend(duplicates::document_groups(&db, &scope_key, &dir));
        }
    }

    Ok(groups)
}

/// One file from a duplicate group, sent to the trash the same way the
/// agent's own `delete_file` tool does — so `RecentChanges.tsx` can undo it
/// like any other change (`PHS-UI-1`).
#[tauri::command]
pub fn trash_file_cmd(
    app: tauri::AppHandle,
    db: State<'_, Db>,
    grants: State<'_, DialogGrants>,
    conversation_id: String,
    path: String,
) -> Cmd<()> {
    let p = canonicalize_lenient(Path::new(&path));
    assert_ui_readable(&db, &grants, Some(&conversation_id), &p)?;
    if !p.is_file() {
        return Err(PoiesisError::Message("that file no longer exists".into()));
    }
    let data_dir = app_data_dir(&app).unwrap_or_else(|| p.clone());
    trash::record(&db, &data_dir, &conversation_id, "delete", &p, None);
    std::fs::remove_file(&p).map_err(err)?;
    let _ = db.log_activity(
        Some(&conversation_id),
        "file",
        &format!("removed a duplicate: {}", p.display()),
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The exact flow the Workbench performs: attach a folder, then ask to list
    /// it. If the scope check rejects the folder's own root, the panel shows an
    /// empty tree and the whole feature is dead.
    #[test]
    fn the_attached_folder_is_readable_including_its_own_root() {
        let dir = std::env::temp_dir().join(format!("poiesis_scope_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(dir.join("src")).unwrap();
        std::fs::write(dir.join("README.md"), "hi").unwrap();
        let dir = canonicalize_lenient(&dir);

        let db = Db::open_in_memory().unwrap();
        let c = db.create_conversation("Scope", None, false).unwrap();
        db.set_conversation_folder(&c.id, Some(&dir.to_string_lossy())).unwrap();
        let grants = DialogGrants::new();

        assert!(
            assert_ui_readable(&db, &grants, Some(&c.id), &dir).is_ok(),
            "the folder's own root must be readable"
        );
        assert!(
            assert_ui_readable(&db, &grants, Some(&c.id), &dir.join("README.md")).is_ok(),
            "files inside it must be readable"
        );
        assert!(
            assert_ui_readable(&db, &grants, Some(&c.id), &dir.join("src")).is_ok(),
            "subfolders must be readable"
        );
        assert!(
            assert_ui_readable(
                &db,
                &grants,
                Some(&c.id),
                Path::new(if cfg!(windows) { r"C:\Windows\notepad.exe" } else { "/etc/hostname" })
            )
            .is_err(),
            "…and nothing outside it"
        );

        std::fs::remove_dir_all(&dir).ok();
    }

    /// `@` lists project files by relative path, skips build noise and hidden
    /// entries, and puts the shallow ones first.
    #[test]
    fn mention_files_are_relative_shallow_first_and_skip_noise() {
        let dir = std::env::temp_dir().join(format!("poiesis_mention_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(dir.join("src").join("deep")).unwrap();
        std::fs::create_dir_all(dir.join("node_modules").join("x")).unwrap();
        std::fs::create_dir_all(dir.join(".git")).unwrap();
        std::fs::write(dir.join("README.md"), "").unwrap();
        std::fs::write(dir.join("src").join("main.rs"), "").unwrap();
        std::fs::write(dir.join("src").join("deep").join("a.rs"), "").unwrap();
        std::fs::write(dir.join("node_modules").join("x").join("junk.js"), "").unwrap();
        std::fs::write(dir.join(".git").join("HEAD"), "").unwrap();
        std::fs::write(dir.join(".hidden"), "").unwrap();

        let got = list_mention_files(&dir);
        assert_eq!(got, ["README.md", "src/main.rs", "src/deep/a.rs"]);

        std::fs::remove_dir_all(&dir).ok();
    }

    /// `EDT-1`: the editable tab's scope rule, and the one asymmetry in it.
    ///
    /// Reading a file the user once attached to a message is allowed, so an old
    /// chat can still show its own images. Writing to it is not: an attachment
    /// is a file shown to the agent, usually from somewhere the user never
    /// granted anything — the Desktop, a Downloads folder — and letting a read
    /// allowance widen into an edit allowance by inheritance would put a save
    /// button over paths nobody consented to changing.
    #[test]
    fn attaching_a_file_lets_the_ui_read_it_but_never_write_it() {
        let dir = std::env::temp_dir().join(format!("poiesis_write_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let dir = canonicalize_lenient(&dir);
        let outside = dir.join("elsewhere.txt");
        let inside_dir = dir.join("folder");
        std::fs::create_dir_all(&inside_dir).unwrap();
        std::fs::write(&outside, "attached").unwrap();
        std::fs::write(inside_dir.join("main.rs"), "fn main() {}").unwrap();

        let db = Db::open_in_memory().unwrap();
        let c = db.create_conversation("Edit", None, false).unwrap();
        db.set_conversation_folder(&c.id, Some(&inside_dir.to_string_lossy())).unwrap();
        let m = db
            .append_message(
                &c.id,
                &crate::db::NewMessage {
                    role: "user".into(),
                    content: "look at this".into(),
                    model_name: None,
                    model_provenance: None,
                    steps_json: None,
                    attachments: vec![],
                },
            )
            .unwrap();
        db.add_attachment(&m.id, "file", "elsewhere.txt", &outside.to_string_lossy(), None)
            .unwrap();
        let grants = DialogGrants::new();

        let editable = inside_dir.join("main.rs");
        assert!(assert_ui_writable(&db, &grants, Some(&c.id), &editable).is_ok());

        assert!(
            assert_ui_readable(&db, &grants, Some(&c.id), &outside).is_ok(),
            "an attached file stays readable"
        );
        assert!(
            assert_ui_writable(&db, &grants, Some(&c.id), &outside).is_err(),
            "…but attaching it is not consent to edit it"
        );
        assert!(
            assert_ui_writable(&db, &grants, None, &editable).is_err(),
            "without a conversation there is no folder to be inside of"
        );

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn listing_returns_files_not_just_folders() {
        let dir = std::env::temp_dir().join(format!("poiesis_nodes_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(dir.join("src")).unwrap();
        std::fs::create_dir_all(dir.join("node_modules")).unwrap();
        std::fs::write(dir.join("package.json"), "{}").unwrap();
        std::fs::write(dir.join("README.md"), "hi").unwrap();
        std::fs::write(dir.join(".env"), "SECRET=1").unwrap();
        // A *file* sharing a name with an ignored build folder must still list —
        // the ignore list is about directories, not names.
        std::fs::write(dir.join("build"), "#!/bin/sh").unwrap();

        let nodes = list_dir_nodes(&dir, false).unwrap();
        let names: Vec<&str> = nodes.iter().map(|n| n.name.as_str()).collect();

        assert!(names.contains(&"package.json"), "files must list: {names:?}");
        assert!(names.contains(&"README.md"), "files must list: {names:?}");
        assert!(names.contains(&"build"), "a file named like a build dir still lists");
        assert!(names.contains(&"src"));
        assert!(!names.contains(&"node_modules"), "build folders stay out");
        assert!(!names.contains(&".env"), "dotfiles are hidden by default");

        // Folders first, then files, each alphabetical.
        assert_eq!(names.first(), Some(&"src"));
        assert!(nodes.iter().filter(|n| !n.is_dir).count() == 3);

        let with_hidden = list_dir_nodes(&dir, true).unwrap();
        assert!(with_hidden.iter().any(|n| n.name == ".env"), "show_hidden reveals them");

        // Sizes and timestamps come through, so the UI can show them.
        let readme = nodes.iter().find(|n| n.name == "README.md").unwrap();
        assert_eq!(readme.size, 2);
        assert!(readme.modified > 0);

        std::fs::remove_dir_all(&dir).ok();
    }
}
