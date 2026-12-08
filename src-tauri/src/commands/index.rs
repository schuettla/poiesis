//! Folder indexing commands (Perception, IDX-UI): build/cancel/forget an
//! index, and read its status for the Workbench header and Settings.
//!
//! An index root is always the conversation's attached working folder —
//! `FolderHeader.tsx` is the one surface that offers "Read it", so there is
//! no separate path parameter to build/cancel: the folder is re-resolved from
//! the conversation on every call (`IDX-1`'s "re-check on every build, not
//! just at start"), never trusted from a stale caller-supplied path.

use tauri::ipc::Channel;
use tauri::State;

use crate::agent::index::{self, IndexManager, IndexProgress, RunningRead, SkippedFile};
use crate::agent::toolsets::Toolset;
use crate::db::Db;
use crate::permissions::canonicalize_lenient;
use crate::runtime::{EmbedManager, RuntimeManager};
use crate::PoiesisError;

type Cmd<T> = Result<T, PoiesisError>;

fn err<E: std::fmt::Display>(e: E) -> PoiesisError {
    PoiesisError::Message(e.to_string())
}

/// One indexed root, shaped for the frontend (`IDX-UI-1`/`IDX-UI-4`).
#[derive(Debug, Clone, serde::Serialize)]
pub struct IndexRootView {
    pub path: String,
    /// idle | building | stale.
    pub state: String,
    pub file_count: i64,
    pub chunk_count: i64,
    pub skipped: Vec<SkippedFile>,
    pub size_bytes: i64,
    pub updated_at: i64,
    /// The space it was read in, so a list can name the model (`EMR-UI-4`).
    pub model: String,
    /// Why it is `stale` (`EMR-6b`): `model` (read with an earlier embedding
    /// model, so nothing in it can be searched by meaning), `unfinished` (a
    /// read after a switch was stopped partway) or `files`.
    pub stale_reason: Option<String>,
    /// `IDX-UI-3`'s "N files changed", when the files are the reason and some
    /// can be counted.
    pub changed_count: Option<i64>,
}

/// The stored state of a folder whose read after a model switch stopped
/// partway: some files are searchable by meaning, the rest are not yet.
const UNFINISHED: &str = "unfinished";

fn view_for(db: &Db, path: &str) -> Cmd<Option<IndexRootView>> {
    let Some(row) = db.get_index_root(path).map_err(err)? else {
        return Ok(None);
    };
    let skipped: Vec<SkippedFile> = row
        .skipped
        .as_deref()
        .and_then(|j| serde_json::from_str(j).ok())
        .unwrap_or_default();
    let size_bytes = db.scope_size_bytes("file", path).map_err(err)?;
    // Read under an earlier embedding space (a model switch, or nomic's
    // prefix fix, `S5`), or its vectors were dropped by one that was switched
    // back since: it can't answer a search, even though no file changed.
    let earlier_model = row.state != "building"
        && (crate::commands::embedgen::current_space_id(db).is_some_and(|space| row.model != space)
            || (row.file_count > 0 && size_bytes == 0));
    // Nothing records an edit as it happens: the files are compared with what
    // was read each time the folder is looked at.
    let changed = if earlier_model || row.state == "building" {
        0
    } else {
        index::count_changed(db, std::path::Path::new(path), path) as i64
    };
    let (state, stale_reason) = if earlier_model {
        ("stale".to_string(), Some("model"))
    } else if row.state == UNFINISHED {
        ("stale".to_string(), Some(UNFINISHED))
    } else if changed > 0 || row.state == "stale" {
        ("stale".to_string(), Some("files"))
    } else {
        (row.state, None)
    };
    let changed_count = (changed > 0).then_some(changed);
    Ok(Some(IndexRootView {
        path: row.path,
        state,
        file_count: row.file_count,
        chunk_count: row.chunk_count,
        skipped,
        size_bytes,
        updated_at: row.updated_at,
        model: row.model,
        stale_reason: stale_reason.map(str::to_string),
        changed_count,
    }))
}

/// The conversation's attached folder, canonicalised — the only path IDX ever
/// acts on. `None` (never an error) when nothing is attached, so callers can
/// treat "no folder" as an ordinary, expected state.
fn attached_folder(db: &Db, conversation_id: &str) -> Cmd<Option<String>> {
    let (folder, _trust) = db.conversation_folder(conversation_id).map_err(err)?;
    Ok(folder.map(|f| canonicalize_lenient(std::path::Path::new(&f)).to_string_lossy().to_string()))
}

/// `IDX-UI-1`'s state for the currently attached folder, or `None` if either
/// no folder is attached or it has never been built ("I haven't read this
/// folder yet").
#[tauri::command(async)]
pub fn index_status_cmd(db: State<'_, Db>, conversation_id: String) -> Cmd<Option<IndexRootView>> {
    let Some(path) = attached_folder(&db, &conversation_id)? else {
        return Ok(None);
    };
    view_for(&db, &path)
}

/// `SMP-4d`: a folder whose reading the user stopped is not read again on the
/// next attach — it goes back to offering `Read it`. Remembered per folder,
/// not per conversation, because the decision is about the folder.
fn stopped_key(path: &str) -> String {
    format!("index.stopped.{path}")
}

fn was_stopped(db: &Db, path: &str) -> bool {
    matches!(db.get_setting(&stopped_key(path)).ok().flatten().as_deref(), Some("true"))
}

/// `SMP-4a`: should attaching this folder start reading it straight away?
/// Only for a folder that has never been read and whose reading was never
/// stopped — a built, building or stale root is `IDX-UI-1`/`IDX-UI-3`'s
/// business, and a stale one is never rebuilt without the user's word.
/// Never with a cloud embedding model (S4): a folder's text only goes to a
/// provider after an explicit "Read it". And not without a model at all: the
/// Files foot says that, rather than a build failing on its own (`EMR-UI-4`).
#[tauri::command]
pub fn should_auto_index_cmd(db: State<'_, Db>, conversation_id: String) -> Cmd<bool> {
    Ok(crate::commands::embedgen::current_space_id(&db).is_some()
        && auto_index_allowed(&db)
        && never_read(&db, &conversation_id)?)
}

fn auto_index_allowed(db: &Db) -> bool {
    Toolset::Indexing.is_enabled(db)
        && !crate::commands::embedgen::chosen_remote(db).is_some_and(|s| s.is_hosted())
}

fn never_read(db: &Db, conversation_id: &str) -> Cmd<bool> {
    let Some(path) = attached_folder(db, conversation_id)? else {
        return Ok(false);
    };
    if was_stopped(db, &path) {
        return Ok(false);
    }
    Ok(db.get_index_root(&path).map_err(err)?.is_none())
}

/// What reading the attached folder would send (`EMR-6`), asked before a
/// cloud model reads it: files with text, tokens (characters / 3.5), and the
/// price where the model's list price is known.
#[derive(Debug, Clone, serde::Serialize)]
pub struct IndexEstimate {
    pub files: usize,
    pub approx_tokens: u64,
    pub approx_usd: Option<f64>,
}

/// Characters a token holds, for an estimate (`EMR-6b`).
pub(crate) const CHARS_PER_TOKEN: f64 = 3.5;

/// The folder an estimate is for: one already read, named by its path (the
/// list in Tools), or the one attached to the conversation. Like
/// `reread_index_cmd`, a path nobody ever attached is refused.
fn estimate_path(db: &Db, conversation_id: Option<&str>, path: Option<String>) -> Cmd<String> {
    if let Some(path) = path {
        if db.get_index_root(&path).map_err(err)?.is_none() {
            return Err(PoiesisError::Message("I haven't read that folder before.".into()));
        }
        return Ok(path);
    }
    match conversation_id {
        Some(id) => attached_folder(db, id)?,
        None => None,
    }
    .ok_or_else(|| PoiesisError::Message("No folder is attached to this conversation.".into()))
}

#[tauri::command]
pub async fn estimate_index_cmd(
    db: State<'_, Db>,
    conversation_id: Option<String>,
    path: Option<String>,
) -> Cmd<IndexEstimate> {
    let path = estimate_path(&db, conversation_id.as_deref(), path)?;
    let root = std::path::PathBuf::from(&path);
    let (files, chars) = tauri::async_runtime::spawn_blocking(move || index::estimate(&root)).await.map_err(err)?;
    let approx_tokens = (chars as f64 / CHARS_PER_TOKEN).ceil() as u64;
    let price = crate::commands::embedgen::chosen_remote(&db)
        .and_then(|s| crate::cloud::embeddings::facts(&db, &s))
        .and_then(|m| m.price_per_mtok);
    Ok(IndexEstimate { files, approx_tokens, approx_usd: price.map(|p| approx_tokens as f64 * p / 1_000_000.0) })
}

/// Build (first time) or rebuild the attached folder's index, streaming
/// `IDX-7` progress as it goes. Runs to completion within this call — the
/// caller stays responsive because Tauri commands are already async, the same
/// way a model download is (`start_engine_cmd`, `install_embed_engine_cmd`).
#[tauri::command]
pub async fn build_index_cmd(
    mgr: State<'_, RuntimeManager>,
    embed_mgr: State<'_, EmbedManager>,
    index_mgr: State<'_, IndexManager>,
    db: State<'_, Db>,
    conversation_id: String,
    on_progress: Channel<IndexProgress>,
) -> Cmd<IndexRootView> {
    if !Toolset::Indexing.is_enabled(&db) {
        return Err(PoiesisError::Message(
            "Folder reading is off — turn it on in Settings → Tools first.".into(),
        ));
    }
    let Some(path) = attached_folder(&db, &conversation_id)? else {
        return Err(PoiesisError::Message("No folder is attached to this conversation.".into()));
    };
    run_build(&mgr, &embed_mgr, &index_mgr, &db, path, Some(&conversation_id), on_progress).await
}

/// "Read my folders again" in the switch dialog (`EMR-6b`): re-read a folder
/// that was read before, named by its path. Only a path already in the list is
/// accepted, so this can't be used to read a folder nobody ever attached.
#[tauri::command]
pub async fn reread_index_cmd(
    mgr: State<'_, RuntimeManager>,
    embed_mgr: State<'_, EmbedManager>,
    index_mgr: State<'_, IndexManager>,
    db: State<'_, Db>,
    path: String,
    on_progress: Channel<IndexProgress>,
) -> Cmd<IndexRootView> {
    if !Toolset::Indexing.is_enabled(&db) {
        return Err(PoiesisError::Message(
            "Folder reading is off — turn it on in Settings → Tools first.".into(),
        ));
    }
    if db.get_index_root(&path).map_err(err)?.is_none() {
        return Err(PoiesisError::Message("I haven't read that folder before.".into()));
    }
    if index_mgr.is_running(&path) {
        return Err(PoiesisError::Message("I'm already reading that folder.".into()));
    }
    run_build(&mgr, &embed_mgr, &index_mgr, &db, path, None, on_progress).await
}

/// Whether a read of `row` starts from nothing: a model switch dropped what it
/// was read in, or it was read in another space. Stopped partway, such a read
/// leaves the folder part read, not as it was (`EMR-6b`).
fn starts_over(row: &crate::db::index_roots::IndexRoot, current: Option<&str>) -> bool {
    matches!(row.state.as_str(), "stale" | UNFINISHED) || Some(row.model.as_str()) != current
}

/// One build of one folder, however it was asked for.
async fn run_build(
    mgr: &RuntimeManager,
    embed_mgr: &EmbedManager,
    index_mgr: &IndexManager,
    db: &Db,
    path: String,
    conversation_id: Option<&str>,
    on_progress: Channel<IndexProgress>,
) -> Cmd<IndexRootView> {
    if !std::path::Path::new(&path).is_dir() {
        return Err(PoiesisError::Message("That folder no longer exists.".into()));
    }
    // Asking for it explicitly undoes an earlier stop (SMP-4d).
    let _ = db.set_setting(&stopped_key(&path), "false");

    // Whether this is a genuine first build (⇒ "never built" on failure) or a
    // rebuild of something that already succeeded once (⇒ keep the old result
    // on failure rather than lose it).
    let prior = db.get_index_root(&path).map_err(err)?;
    let had_prior = prior.as_ref().is_some_and(|r| r.file_count > 0);
    let starts_over =
        prior.as_ref().is_some_and(|r| starts_over(r, crate::commands::embedgen::current_space_id(db).as_deref()));

    db.set_index_root_building(&path).map_err(err)?;
    let cancel = index_mgr.start(&path);
    let root = std::path::PathBuf::from(&path);
    let outcome = index::build_index(mgr, embed_mgr, db, &root, &cancel, |p| {
        index_mgr.report(&path, &p);
        let _ = on_progress.send(p);
    })
    .await;
    index_mgr.finish(&path);

    match outcome {
        Ok(built) => {
            let skipped_json = if built.skipped.is_empty() {
                None
            } else {
                Some(serde_json::to_string(&built.skipped).map_err(err)?)
            };
            db.set_index_root_result(
                &path,
                &built.model,
                built.dim,
                built.file_count,
                built.chunk_count,
                skipped_json.as_deref(),
                "idle",
            )
            .map_err(err)?;
            let _ = db.log_activity(
                conversation_id,
                "index",
                &format!("read {} files in {path}", built.file_count),
            );
        }
        Err(message) => {
            // Revert `building` rather than leave it stuck: back to "never
            // built" for a first attempt, or back to the last good result for
            // a rebuild. A user-cancelled build isn't a failure — say so
            // quietly and stop, no error banner.
            if had_prior {
                db.set_index_root_state(&path, if starts_over { UNFINISHED } else { "idle" }).map_err(err)?;
            } else {
                db.forget_index_root(&path).map_err(err)?;
            }
            if message != "cancelled" {
                return Err(PoiesisError::Message(message));
            }
        }
    }

    Ok(view_for(db, &path)?.unwrap_or(IndexRootView {
        path,
        state: "idle".into(),
        file_count: 0,
        chunk_count: 0,
        skipped: Vec::new(),
        size_bytes: 0,
        updated_at: 0,
        model: String::new(),
        stale_reason: None,
        changed_count: None,
    }))
}

/// The folders being read right now, however the read was started.
#[tauri::command]
pub fn running_index_cmd(index_mgr: State<'_, IndexManager>) -> Vec<RunningRead> {
    index_mgr.running()
}

/// Stop a running build (`IDX-UI-1`'s "Stop"). `Ok(false)` if nothing was
/// building — not an error, just a no-op the button can ignore.
#[tauri::command]
pub fn cancel_index_cmd(index_mgr: State<'_, IndexManager>, db: State<'_, Db>, conversation_id: String) -> Cmd<bool> {
    let Some(path) = attached_folder(&db, &conversation_id)? else {
        return Ok(false);
    };
    // SMP-4d: remember the stop, so re-attaching this folder later offers
    // `Read it` rather than quietly starting over.
    let _ = db.set_setting(&stopped_key(&path), "true");
    Ok(index_mgr.cancel(&path))
}

/// `IDX-UI-4`'s "Forget this folder": drop its row and every vector it
/// produced. Takes an explicit path, since Settings lists every indexed root
/// across conversations, not just the currently attached one.
#[tauri::command]
pub fn forget_index_cmd(db: State<'_, Db>, path: String) -> Cmd<()> {
    db.forget_index_root(&path).map_err(err)
}

/// Every indexed root, for the Settings → Tools → Folder reading list.
#[tauri::command(async)]
pub fn list_index_roots_cmd(db: State<'_, Db>) -> Cmd<Vec<IndexRootView>> {
    db.list_index_roots()
        .map_err(err)?
        .into_iter()
        .map(|r| {
            view_for(&db, &r.path).map(|v| {
                v.unwrap_or(IndexRootView {
                    path: r.path,
                    state: r.state,
                    file_count: r.file_count,
                    chunk_count: r.chunk_count,
                    skipped: Vec::new(),
                    size_bytes: 0,
                    updated_at: r.updated_at,
                    model: r.model,
                    stale_reason: None,
                    changed_count: None,
                })
            })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn read_root(db: &Db, model: &str) {
        db.set_index_root_result("/docs", model, 2, 1, 1, None, "idle").unwrap();
        db.insert_vectors(&[crate::db::vectors::NewVector {
            owner_kind: "file".into(),
            scope_key: "/docs".into(),
            ref_key: "/docs/a.md".into(),
            chunk_ix: 0,
            text: "hello".into(),
            model: model.into(),
            dim: 2,
            vec: vec![1.0, 0.0],
            mtime: Some(1),
        }])
        .unwrap();
    }

    #[test]
    fn a_folder_says_why_it_needs_reading_again() {
        let db = Db::open_in_memory().unwrap();
        let reason = |db: &Db| view_for(db, "/docs").unwrap().unwrap().stale_reason;
        db.set_setting(crate::commands::embedgen::SOURCE_KEY, "openai:text-embedding-3-small@768").unwrap();
        read_root(&db, "openai:text-embedding-3-small@768");
        assert_eq!(reason(&db), None);
        // Out of date with the same model and its vectors still there: the files.
        db.set_index_root_state("/docs", "stale").unwrap();
        assert_eq!(reason(&db).as_deref(), Some("files"));
        // Another model is in use.
        db.set_setting(crate::commands::embedgen::SOURCE_KEY, "openai:text-embedding-3-large@768").unwrap();
        db.invalidate_all_vectors().unwrap();
        assert_eq!(reason(&db).as_deref(), Some("model"));
        // Switched back: the vectors are gone all the same.
        db.set_setting(crate::commands::embedgen::SOURCE_KEY, "openai:text-embedding-3-small@768").unwrap();
        assert_eq!(reason(&db).as_deref(), Some("model"));
        assert_eq!(view_for(&db, "/docs").unwrap().unwrap().state, "stale");
    }

    /// Switched away and back: what the folder was read in is gone, so a read
    /// stopped partway leaves it unfinished, never "searchable".
    #[test]
    fn a_read_stopped_after_a_switch_back_is_unfinished() {
        let db = Db::open_in_memory().unwrap();
        let space = "openai:text-embedding-3-small@768";
        db.set_setting(crate::commands::embedgen::SOURCE_KEY, space).unwrap();
        read_root(&db, space);
        let row = |db: &Db| db.get_index_root("/docs").unwrap().unwrap();
        assert!(!starts_over(&row(&db), Some(space)), "a plain re-read keeps what it has");
        assert!(starts_over(&row(&db), Some("bge-small-en-v1.5")), "another space starts over");
        db.invalidate_all_vectors().unwrap();
        assert!(starts_over(&row(&db), Some(space)), "the switch dropped what it had");
        // Part of it read again, then stopped.
        db.insert_vectors(&[crate::db::vectors::NewVector {
            owner_kind: "file".into(),
            scope_key: "/docs".into(),
            ref_key: "/docs/a.md".into(),
            chunk_ix: 0,
            text: "hello".into(),
            model: space.into(),
            dim: 2,
            vec: vec![1.0, 0.0],
            mtime: Some(1),
        }])
        .unwrap();
        db.set_index_root_state("/docs", UNFINISHED).unwrap();
        let view = view_for(&db, "/docs").unwrap().unwrap();
        assert_eq!((view.state.as_str(), view.stale_reason.as_deref()), ("stale", Some(UNFINISHED)));
    }

    /// A folder on disk, read as a build would have left it: pieces for
    /// `notes.md`, none for the image that was there too.
    fn read_folder(db: &Db) -> (tempfile::TempDir, String) {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().to_string_lossy().to_string();
        let notes = dir.path().join("notes.md");
        std::fs::write(&notes, "hello").unwrap();
        std::fs::write(dir.path().join("photo.png"), [0x89u8, 0x50]).unwrap();
        let mtime = std::fs::metadata(&notes).unwrap().modified().unwrap();
        let mtime = mtime.duration_since(std::time::UNIX_EPOCH).unwrap().as_secs() as i64;
        db.set_index_root_result(&root, "openai:text-embedding-3-small@768", 2, 1, 1, None, "idle").unwrap();
        db.insert_vectors(&[crate::db::vectors::NewVector {
            owner_kind: "file".into(),
            scope_key: root.clone(),
            ref_key: notes.to_string_lossy().to_string(),
            chunk_ix: 0,
            text: "hello".into(),
            model: "openai:text-embedding-3-small@768".into(),
            dim: 2,
            vec: vec![1.0, 0.0],
            mtime: Some(mtime),
        }])
        .unwrap();
        (dir, root)
    }

    /// Give a file a modified time clearly after the read, whatever the clock's
    /// resolution.
    fn touch_later(path: &std::path::Path) {
        let later = std::time::SystemTime::now() + std::time::Duration::from_secs(60);
        std::fs::File::options().write(true).open(path).unwrap().set_modified(later).unwrap();
    }

    #[test]
    fn a_folder_whose_files_changed_says_how_many() {
        let db = Db::open_in_memory().unwrap();
        db.set_setting(crate::commands::embedgen::SOURCE_KEY, "openai:text-embedding-3-small@768").unwrap();
        let (dir, root) = read_folder(&db);
        let seen = |db: &Db| {
            let view = view_for(db, &root).unwrap().unwrap();
            (view.state, view.stale_reason, view.changed_count)
        };
        let stale = |n: i64| ("stale".to_string(), Some("files".to_string()), Some(n));
        // Just read: the image that has no pieces is not a change.
        assert_eq!(seen(&db), ("idle".to_string(), None, None));
        // Nor is it one when it is saved again, because reading skips it anyway.
        touch_later(&dir.path().join("photo.png"));
        assert_eq!(seen(&db), ("idle".to_string(), None, None));
        // An edit.
        touch_later(&dir.path().join("notes.md"));
        assert_eq!(seen(&db), stale(1));
        // A new file.
        std::fs::write(dir.path().join("more.txt"), "more").unwrap();
        touch_later(&dir.path().join("more.txt"));
        assert_eq!(seen(&db), stale(2));
        // A cancelled re-read keeps the time the folder was last read.
        let read_at = db.get_index_root(&root).unwrap().unwrap().updated_at;
        std::thread::sleep(std::time::Duration::from_millis(5));
        db.set_index_root_building(&root).unwrap();
        db.set_index_root_state(&root, "idle").unwrap();
        assert_eq!(db.get_index_root(&root).unwrap().unwrap().updated_at, read_at);
        // A file taken away counts too.
        std::fs::remove_file(dir.path().join("more.txt")).unwrap();
        std::fs::remove_file(dir.path().join("notes.md")).unwrap();
        assert_eq!(seen(&db), stale(1));
        // The whole folder gone (an unplugged drive) is not "every file changed".
        drop(dir);
        assert_eq!(seen(&db), ("idle".to_string(), None, None));
    }

    #[test]
    fn only_a_folder_that_was_read_can_be_estimated_by_path() {
        let db = Db::open_in_memory().unwrap();
        read_root(&db, "bge-small-en-v1.5");
        assert_eq!(estimate_path(&db, None, Some("/docs".into())).unwrap(), "/docs");
        assert!(estimate_path(&db, None, Some("/elsewhere".into())).is_err());
        assert!(estimate_path(&db, None, None).is_err());
    }

    #[test]
    fn a_cloud_embedding_model_never_reads_a_folder_on_its_own() {
        let db = Db::open_in_memory().unwrap();
        assert!(auto_index_allowed(&db));
        db.set_setting(crate::commands::embedgen::SOURCE_KEY, "openrouter:openai/text-embedding-3-small@768").unwrap();
        assert!(!auto_index_allowed(&db));
        // An own server is not a provider: reading stays automatic.
        db.set_setting(crate::commands::embedgen::SOURCE_KEY, "endpoint:ep-1:nomic-embed-text@768").unwrap();
        assert!(auto_index_allowed(&db));
        db.set_setting(crate::commands::embedgen::SOURCE_KEY, "local").unwrap();
        assert!(auto_index_allowed(&db));
    }
}
