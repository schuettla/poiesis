//! Folder indexing (Perception, IDX): turn a granted folder into searchable
//! chunks in the shared vector store, so `RET`'s `search_folder` tool has
//! something to search. Building is user-initiated (`IDX-UI-1`'s "Read it")
//! and runs on a background task — indexing must never block a chat turn
//! (`IDX-7`).
//!
//! Reuses `filesystem`'s ignore rules and binary sniff rather than forking
//! them (`IDX-2`): a folder should look the same to the indexer as it does to
//! `list_directory`/`search_files`.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::UNIX_EPOCH;

use serde::Serialize;

use crate::db::vectors::NewVector;
use crate::db::Db;
use crate::commands::embedgen;
use crate::runtime::embedserver::EmbedInput;
use crate::runtime::proxy::CancelFlag;
use crate::runtime::{EmbedManager, RuntimeManager};

use super::filesystem::{is_ignored, looks_binary};

// ---- caps (IDX-2) ----

const MAX_FILES: usize = 500;
const MAX_DEPTH: usize = 6;
const MAX_CHUNKS_PER_FILE: usize = 60;

// ---- chunking (IDX-4) ----

const CHUNK_CHARS: usize = 1200;
const CHUNK_OVERLAP: usize = 200;

// `COD-15`: code chunks follow symbols, so they get a larger budget than a
// prose window; a function is worth keeping whole. Only one bigger than
// `CODE_MAX_SYMBOL` is cut, on line boundaries.
const CODE_CHUNK_BYTES: usize = 2400;
const CODE_MAX_SYMBOL: usize = 4800;

/// Files past this are skipped as "too large" outright — indexing has no
/// windowed-read escape hatch the way `read_file` does, so there's no partial
/// path worth taking.
const MAX_INDEX_FILE_BYTES: u64 = 5 * 1024 * 1024;
/// Files that may fail one after another before a build stops (`EMR-2`).
const STOP_AFTER_FAILURES: usize = 3;

/// Why one file didn't make it into the index (IDX-3), surfaced verbatim by
/// `IDX-UI-2`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SkipReason {
    /// Image or scanned PDF — Part IV's job (`VIS`/`OCR`), deferred this phase.
    NeedsVision,
    TooLarge,
    NotText,
}

impl SkipReason {
    pub fn text(self) -> &'static str {
        match self {
            SkipReason::NeedsVision => "needs my eyes — no vision model loaded",
            SkipReason::TooLarge => "too large",
            SkipReason::NotText => "not text",
        }
    }
}

/// One skipped file, as stored in `index_roots.skipped` and rendered by
/// `IDX-UI-2`.
#[derive(Debug, Clone, Serialize, serde::Deserialize)]
pub struct SkippedFile {
    pub path: String,
    pub reason: String,
}

/// `IDX-7`'s progress event: a plain counting line, never a percentage or bar.
#[derive(Debug, Clone, Serialize)]
pub struct IndexProgress {
    pub files_done: usize,
    pub files_total: usize,
}

/// What one build produced, for the caller to persist via
/// `Db::set_index_root_result`.
pub struct BuildOutcome {
    pub model: String,
    pub dim: i64,
    pub file_count: i64,
    pub chunk_count: i64,
    pub skipped: Vec<SkippedFile>,
}

/// Registry of in-flight builds, keyed by canonical root path, so
/// `cancel_index_cmd` can reach a build started by an earlier command
/// invocation. One `CancelFlag` per root — building the same root twice at
/// once isn't meaningful, so a new build simply replaces the old flag's entry
/// (the old build keeps running until its own flag is checked, but nothing
/// currently drives two builds of one root concurrently).
#[derive(Default)]
pub struct IndexManager {
    active: Mutex<HashMap<String, (CancelFlag, IndexProgress)>>,
}

/// One build going now, for the status bar.
#[derive(Debug, Clone, Serialize)]
pub struct RunningRead {
    pub path: String,
    pub files_done: usize,
    pub files_total: usize,
}

impl IndexManager {
    pub fn new() -> Self {
        Self::default()
    }

    /// Register a fresh flag for `path` and return it for the build loop to
    /// poll.
    pub fn start(&self, path: &str) -> CancelFlag {
        let flag = CancelFlag::new();
        let none = IndexProgress { files_done: 0, files_total: 0 };
        self.active.lock().unwrap().insert(path.to_string(), (flag.clone(), none));
        flag
    }

    /// How far the build of `path` has got.
    pub fn report(&self, path: &str, progress: &IndexProgress) {
        if let Some((_, last)) = self.active.lock().unwrap().get_mut(path) {
            *last = progress.clone();
        }
    }

    /// Every build going now. Kept here, not in a window, so it is still known
    /// after the page that started it has gone or the window was reloaded.
    pub fn running(&self) -> Vec<RunningRead> {
        let mut out: Vec<RunningRead> = self
            .active
            .lock()
            .unwrap()
            .iter()
            .map(|(path, (_, p))| RunningRead {
                path: path.clone(),
                files_done: p.files_done,
                files_total: p.files_total,
            })
            .collect();
        out.sort_by(|a, b| a.path.cmp(&b.path));
        out
    }

    /// Build finished (however it ended) — stop tracking it.
    pub fn finish(&self, path: &str) {
        self.active.lock().unwrap().remove(path);
    }

    /// Whether a build of `path` is going now.
    pub fn is_running(&self, path: &str) -> bool {
        self.active.lock().unwrap().contains_key(path)
    }

    /// Stop every running build: what they embed with is being replaced
    /// (`EMR-6b`).
    pub fn cancel_all(&self) {
        for (flag, _) in self.active.lock().unwrap().values() {
            flag.cancel();
        }
    }

    /// Signal a running build to stop. Returns whether one was actually
    /// running, so the caller can say so rather than claim a no-op succeeded.
    pub fn cancel(&self, path: &str) -> bool {
        match self.active.lock().unwrap().get(path) {
            Some((flag, _)) => {
                flag.cancel();
                true
            }
            None => false,
        }
    }
}

// ---- walking ----

fn walk_dir(root: &Path, dir: &Path, depth: usize, out: &mut Vec<PathBuf>) {
    if depth == 0 || out.len() >= MAX_FILES {
        return;
    }
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    for e in entries.flatten() {
        if out.len() >= MAX_FILES {
            return;
        }
        let name = e.file_name().to_string_lossy().to_string();
        if is_ignored(&name, false) {
            continue;
        }
        let p = e.path();
        if p.is_dir() {
            walk_dir(root, &p, depth - 1, out);
        } else {
            out.push(p);
        }
    }
}

/// Every file under `root` worth considering, capped at `MAX_FILES` (IDX-2).
/// Order is directory-walk order, not sorted — stable enough for progress
/// counting, not meant as a listing. `pub(crate)` so `agent::duplicates`
/// (`PHS`) can walk the same tree under the same ignore rules and cap,
/// rather than a second, independently-tuned walker.
pub(crate) fn walk_files(root: &Path) -> Vec<PathBuf> {
    let mut out = Vec::new();
    walk_dir(root, root, MAX_DEPTH, &mut out);
    out
}

/// Visible so `agent::retrieval` can show the same relative form for a hit's
/// source file that `IDX-UI-2` uses for a skipped one.
pub(crate) fn display_path(path: &Path, root: &Path) -> String {
    path.strip_prefix(root)
        .map(|rel| rel.to_string_lossy().replace('\\', "/"))
        .unwrap_or_else(|_| path.display().to_string())
}

fn file_mtime_secs(path: &Path) -> Option<i64> {
    let meta = std::fs::metadata(path).ok()?;
    let modified = meta.modified().ok()?;
    Some(modified.duration_since(UNIX_EPOCH).ok()?.as_secs() as i64)
}

/// How many files changed (added, edited, or removed) since the last read:
/// `IDX-UI-3`'s "N files changed since I read this". A walk and a stat per
/// file, no embedding, so it runs on every status check. A folder that isn't
/// there right now (an unplugged drive) has no changes to report.
pub fn count_changed(db: &Db, root: &Path, scope_key: &str) -> usize {
    if !root.is_dir() {
        return 0;
    }
    let existing = db.file_mtimes_for_scope(scope_key).unwrap_or_default();
    let read_at = db.get_index_root(scope_key).ok().flatten().map_or(0, |r| r.updated_at / 1000);
    let mut seen = HashSet::new();
    let mut changed = 0;
    for path in walk_files(root) {
        let ref_key = path.to_string_lossy().to_string();
        let differs = match existing.get(&ref_key) {
            Some(prev) => file_mtime_secs(&path) != Some(*prev),
            // No pieces: skipped when the folder was read, or new since.
            None => arrived_after(&path, read_at) && could_be_read(&path),
        };
        changed += usize::from(differs);
        seen.insert(ref_key);
    }
    changed + existing.keys().filter(|k| !seen.contains(k.as_str())).count()
}

/// Written or put here after `secs`. A copied file keeps its old modified time,
/// so its creation time counts too, where the file system keeps one.
fn arrived_after(path: &Path, secs: i64) -> bool {
    let Ok(meta) = std::fs::metadata(path) else { return false };
    [meta.modified(), meta.created()]
        .into_iter()
        .filter_map(|t| t.ok()?.duration_since(UNIX_EPOCH).ok())
        .any(|t| t.as_secs() as i64 > secs)
}

/// Whether reading again would get text out of it: not what `extract` skips on
/// sight, so an image or a program that keeps changing is never "out of date".
fn could_be_read(path: &Path) -> bool {
    !has_ext(path, &IMAGE_EXTS)
        && std::fs::metadata(path).is_ok_and(|m| m.len() > 0 && m.len() <= MAX_INDEX_FILE_BYTES)
        && (has_ext(path, &["pdf"]) || !looks_binary(path))
}

// ---- extraction + chunking ----

/// Collapse runs of whitespace (including newlines) to one space, then cut
/// into overlapping windows (IDX-4). Collapsing first means a chunk boundary
/// never lands mid-sentence just because of how a file happened to be
/// line-wrapped.
fn chunk_text(text: &str) -> Vec<String> {
    let mut collapsed = String::with_capacity(text.len());
    let mut last_was_space = false;
    for c in text.chars() {
        if c.is_whitespace() {
            if !last_was_space {
                collapsed.push(' ');
            }
            last_was_space = true;
        } else {
            collapsed.push(c);
            last_was_space = false;
        }
    }
    let collapsed = collapsed.trim();
    if collapsed.is_empty() {
        return Vec::new();
    }

    let chars: Vec<char> = collapsed.chars().collect();
    let step = CHUNK_CHARS - CHUNK_OVERLAP;
    let mut chunks = Vec::new();
    let mut start = 0;
    loop {
        let end = (start + CHUNK_CHARS).min(chars.len());
        chunks.push(chars[start..end].iter().collect::<String>());
        if end == chars.len() || chunks.len() >= MAX_CHUNKS_PER_FILE {
            break;
        }
        start += step;
    }
    chunks
}

/// Cut every chunk longer than `max_chars` into pieces that fit the embedding
/// model's window (`EMR-5`), on line ends where there are any, so a long
/// symbol is still read whole instead of losing its tail. Chunks that fit
/// are untouched, and the file's chunk cap still holds.
fn fit_chunks(chunks: Vec<String>, max_chars: usize) -> Vec<String> {
    if max_chars == 0 || chunks.iter().all(|c| c.chars().count() <= max_chars) {
        return chunks;
    }
    let mut out = Vec::new();
    for chunk in chunks {
        if chunk.chars().count() <= max_chars {
            out.push(chunk);
            continue;
        }
        let mut piece = String::new();
        let mut piece_chars = 0;
        for line in chunk.split_inclusive('\n') {
            let mut line = line;
            loop {
                let line_chars = line.chars().count();
                if piece_chars + line_chars <= max_chars {
                    piece.push_str(line);
                    piece_chars += line_chars;
                    break;
                }
                if piece_chars > 0 {
                    out.push(std::mem::take(&mut piece));
                    piece_chars = 0;
                    continue;
                }
                // One line longer than the window: cut it.
                let at = line.char_indices().nth(max_chars).map(|(i, _)| i).unwrap_or(line.len());
                out.push(line[..at].to_string());
                line = &line[at..];
            }
        }
        if !piece.trim().is_empty() {
            out.push(piece);
        }
    }
    out.retain(|c| !c.trim().is_empty());
    out.truncate(MAX_CHUNKS_PER_FILE);
    out
}

enum Extracted {
    Chunks(Vec<String>),
    Skip(SkipReason),
}

/// Shared with `agent::duplicates` (`PHS-1`) — an image duplicate scan should
/// recognise exactly the files IDX itself would flag as `NeedsVision`.
pub(crate) const IMAGE_EXTS: [&str; 7] = ["png", "jpg", "jpeg", "gif", "webp", "bmp", "tiff"];

pub(crate) fn has_ext(path: &Path, exts: &[&str]) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .map(|e| exts.iter().any(|want| e.eq_ignore_ascii_case(want)))
        .unwrap_or(false)
}

/// Text sniffing + PDF text layer (IDX-3). Images and text-less (scanned)
/// PDFs are always `NeedsVision` this phase — `VIS`/`OCR` are deferred, and
/// this is the one branch that changes when they land.
fn extract(path: &Path, display: &str) -> Extracted {
    let Ok(meta) = std::fs::metadata(path) else {
        return Extracted::Skip(SkipReason::NotText);
    };
    if meta.len() > MAX_INDEX_FILE_BYTES {
        return Extracted::Skip(SkipReason::TooLarge);
    }
    if has_ext(path, &IMAGE_EXTS) {
        return Extracted::Skip(SkipReason::NeedsVision);
    }
    if has_ext(path, &["pdf"]) {
        let text = pdf_extract::extract_text(path.to_string_lossy().to_string()).unwrap_or_default();
        return if text.trim().is_empty() {
            Extracted::Skip(SkipReason::NeedsVision)
        } else {
            Extracted::Chunks(chunk_text(&text))
        };
    }
    if looks_binary(path) {
        return Extracted::Skip(SkipReason::NotText);
    }
    match std::fs::read_to_string(path) {
        Ok(text) => {
            let chunks = super::symbols::code_chunks(display, path, &text, CODE_CHUNK_BYTES, CODE_MAX_SYMBOL, MAX_CHUNKS_PER_FILE)
                .unwrap_or_else(|| chunk_text(&text));
            if chunks.is_empty() {
                Extracted::Skip(SkipReason::NotText)
            } else {
                Extracted::Chunks(chunks)
            }
        }
        Err(_) => Extracted::Skip(SkipReason::NotText),
    }
}

// ---- build ----

/// Build (or rebuild) the index for `root`. Reused rows are left untouched;
/// changed or new files are (re-)embedded; files that vanished from disk lose
/// their rows. A model change from the root's last build forces a full
/// rebuild rather than an incremental one (`IDX-6`) — chunks embedded under a
/// different model aren't comparable to what's kept.
///
/// `on_progress` fires once per file, after that file is settled (embedded,
/// skipped, or reused). Checked for cancellation between files, never mid-file
/// — a file's chunks are embedded as one request, so there's no smaller unit
/// to cancel inside.
pub async fn build_index<F: FnMut(IndexProgress)>(
    mgr: &RuntimeManager,
    embed_mgr: &EmbedManager,
    db: &Db,
    root: &Path,
    cancel: &CancelFlag,
    mut on_progress: F,
) -> Result<BuildOutcome, String> {
    // `EMR-1`: the same target every other caller embeds on, resolved once
    // for the whole build — how inputs are fed and the space vectors live in.
    let target = embedgen::resolve_embed_target(mgr, db).await?;
    let space_id = target.space_id.clone();

    let scope_key = root.to_string_lossy().to_string();

    // IDX-6: a stored root under a different space can't be updated in
    // place — the vectors it already has mean nothing next to a fresh one.
    let stored = db.get_index_root(&scope_key).map_err(|e| e.to_string())?;
    let full_rebuild = stored.map(|r| r.model != space_id).unwrap_or(true);
    if full_rebuild {
        db.delete_vectors_for_scope("file", &scope_key).map_err(|e| e.to_string())?;
    }
    let existing_mtimes: HashMap<String, i64> = if full_rebuild {
        HashMap::new()
    } else {
        db.file_mtimes_for_scope(&scope_key).map_err(|e| e.to_string())?
    };

    let files = walk_files(root);
    let files_total = files.len();
    let mut seen_refs: HashSet<String> = HashSet::new();
    let mut skipped = Vec::new();
    let mut file_count: i64 = 0;
    let mut chunk_count: i64 = 0;
    let mut dim: i64 = stored_dim(db, &scope_key).unwrap_or(0);
    // Files that failed one after another, even in small pieces. A few in a
    // row is the embedder, not the files (a key, the credit, the network, a
    // dead engine): stop there instead of asking about every file left.
    let mut failed_in_a_row = 0;

    for (i, path) in files.iter().enumerate() {
        if cancel.is_cancelled() {
            return Err("cancelled".into());
        }
        let ref_key = path.to_string_lossy().to_string();
        let display = display_path(path, root);
        seen_refs.insert(ref_key.clone());

        let mtime = file_mtime_secs(path);
        if !full_rebuild {
            if let (Some(m), Some(prev)) = (mtime, existing_mtimes.get(&ref_key)) {
                if *prev == m {
                    // IDX-5: unchanged since the last build — reuse it.
                    file_count += 1;
                    on_progress(IndexProgress { files_done: i + 1, files_total });
                    continue;
                }
            }
            let _ = db.delete_vectors_for_ref("file", &scope_key, &ref_key);
        }

        match extract(path, &display) {
            Extracted::Skip(reason) => {
                skipped.push(SkippedFile { path: display, reason: reason.text().to_string() });
            }
            Extracted::Chunks(raw) => {
                let title = path.file_name().map(|n| n.to_string_lossy().to_string());
                // The cut assumes 2.5 characters a token. Dense text (Chinese,
                // data files, IDs, minified code) holds fewer, so the model can
                // refuse a piece as too long. A refused file is tried once more
                // in quarter-size pieces before it counts as a failure.
                let mut chunks = Vec::new();
                let mut outcome = Err(String::new());
                for max_chars in [target.spec.max_chars(), target.spec.max_chars() / 4] {
                    chunks = fit_chunks(raw.clone(), max_chars);
                    let inputs: Vec<EmbedInput> =
                        chunks.iter().map(|c| EmbedInput::document(title.as_deref(), c.clone())).collect();
                    outcome = embedgen::embed_with(mgr, embed_mgr, db, &target, &inputs).await;
                    if outcome.is_ok() || cancel.is_cancelled() {
                        break;
                    }
                }
                match outcome {
                    Ok(vectors) => {
                        failed_in_a_row = 0;
                        dim = vectors.first().map(|v| v.len() as i64).unwrap_or(dim);
                        let rows: Vec<NewVector> = chunks
                            .iter()
                            .zip(vectors.iter())
                            .enumerate()
                            .map(|(ix, (text, v))| NewVector {
                                owner_kind: "file".into(),
                                scope_key: scope_key.clone(),
                                ref_key: ref_key.clone(),
                                chunk_ix: ix as i64,
                                text: text.clone(),
                                model: space_id.clone(),
                                dim,
                                vec: v.clone(),
                                mtime,
                            })
                            .collect();
                        chunk_count += rows.len() as i64;
                        let _ = db.insert_vectors(&rows);
                        file_count += 1;
                    }
                    Err(e) => {
                        failed_in_a_row += 1;
                        if failed_in_a_row >= STOP_AFTER_FAILURES {
                            return Err(format!("I stopped reading this folder: {e}"));
                        }
                        skipped.push(SkippedFile {
                            path: display,
                            reason: "the embedding model couldn't read it".to_string(),
                        });
                    }
                }
            }
        }
        on_progress(IndexProgress { files_done: i + 1, files_total });
    }

    // IDX-5: a file that vanished from disk loses its rows too.
    if !full_rebuild {
        for old_ref in existing_mtimes.keys() {
            if !seen_refs.contains(old_ref) {
                let _ = db.delete_vectors_for_ref("file", &scope_key, old_ref);
            }
        }
    }

    Ok(BuildOutcome { model: space_id, dim, file_count, chunk_count, skipped })
}

/// `EMR-6`: what reading `root` would send, without embedding anything: how
/// many files have text, and how many characters their pieces hold (overlap
/// included, since it is sent too). A walk plus text extraction, so a caller
/// runs it off the async threads.
pub fn estimate(root: &Path) -> (usize, usize) {
    let mut files = 0;
    let mut chars = 0;
    for path in walk_files(root) {
        let display = display_path(&path, root);
        if let Extracted::Chunks(chunks) = extract(&path, &display) {
            files += 1;
            chars += chunks.iter().map(|c| c.chars().count()).sum::<usize>();
        }
    }
    (files, chars)
}

fn stored_dim(db: &Db, scope_key: &str) -> Option<i64> {
    db.get_index_root(scope_key).ok().flatten().map(|r| r.dim)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A piece the model refuses as too long is tried again smaller, and does
    /// not count toward stopping the read: three such files in a row used to
    /// end it.
    #[tokio::test]
    async fn refused_files_are_tried_again_smaller_and_do_not_stop_the_read() {
        use crate::cloud::embeddings::tests::{serve, vectors};
        let too_long = r#"{"error":{"message":"input is too large to process"}}"#.to_string();
        let mut replies = Vec::new();
        for _ in 0..3 {
            replies.push((400, too_long.clone()));
            replies.push((200, vectors(1, 4)));
        }
        let (base_url, seen) = serve(replies).await;
        let db = Db::open_in_memory().unwrap();
        let ep = db.insert_local_endpoint("Test server", &base_url, 2048).unwrap();
        db.set_setting(embedgen::SOURCE_KEY, &format!("endpoint:{}:test-embed@4", ep.id)).unwrap();
        let dir = tempfile::tempdir().unwrap();
        for name in ["a.txt", "b.txt", "c.txt"] {
            std::fs::write(dir.path().join(name), "hello world").unwrap();
        }
        let tmp = tempfile::tempdir().unwrap();
        let mgr = RuntimeManager::new(tmp.path().to_path_buf());
        let built = build_index(&mgr, &EmbedManager::new(), &db, dir.path(), &CancelFlag::new(), |_| {})
            .await
            .unwrap();
        assert_eq!((built.file_count, built.skipped.len()), (3, 0));
        assert_eq!(seen.await.unwrap().len(), 6);
    }

    #[test]
    fn an_estimate_counts_the_text_files_and_their_characters() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("a.txt"), "x".repeat(100)).unwrap();
        std::fs::write(dir.path().join("b.md"), "hello world").unwrap();
        std::fs::write(dir.path().join("c.png"), [0x89u8, 0x50, 0x4e, 0x47]).unwrap();
        assert_eq!(estimate(dir.path()), (2, 111));
    }

    #[test]
    fn whitespace_collapses_before_chunking() {
        let chunks = chunk_text("line one\n\n\tline   two");
        assert_eq!(chunks, vec!["line one line two".to_string()]);
    }

    #[test]
    fn empty_or_whitespace_only_text_yields_no_chunks() {
        assert!(chunk_text("   \n\t  ").is_empty());
        assert!(chunk_text("").is_empty());
    }

    #[test]
    fn chunks_overlap_by_200_chars() {
        let text: String = ('a'..='z').cycle().take(3000).collect();
        let chunks = chunk_text(&text);
        assert!(chunks.len() >= 2);
        assert_eq!(chunks[0].chars().count(), CHUNK_CHARS);
        // The tail of chunk 0 and the head of chunk 1 should be the same 200
        // characters — that's what "overlap" means operationally.
        let tail: String = chunks[0].chars().skip(CHUNK_CHARS - CHUNK_OVERLAP).collect();
        let head: String = chunks[1].chars().take(CHUNK_OVERLAP).collect();
        assert_eq!(tail, head);
    }

    #[test]
    fn a_file_cannot_produce_more_than_the_chunk_cap() {
        let text: String = ('a'..='z').cycle().take(200_000).collect();
        let chunks = chunk_text(&text);
        assert_eq!(chunks.len(), MAX_CHUNKS_PER_FILE);
    }

    #[test]
    fn chunks_that_fit_the_window_are_left_alone() {
        let chunks = vec!["a".repeat(1200), "b".repeat(300)];
        assert_eq!(fit_chunks(chunks.clone(), 1220), chunks);
    }

    #[test]
    fn a_long_code_chunk_is_cut_on_line_ends_to_fit_a_small_window() {
        let line = format!("{}\n", "x".repeat(99)); // 100 chars a line
        let symbol = line.repeat(48); // 4800 chars, the largest code chunk
        let pieces = fit_chunks(vec![symbol.clone()], 1220);
        assert!(pieces.len() >= 4);
        assert!(pieces.iter().all(|p| p.chars().count() <= 1220));
        assert!(pieces.iter().all(|p| p.ends_with('\n')), "cut on line ends");
        assert_eq!(pieces.concat(), symbol, "nothing is lost");
    }

    #[test]
    fn one_line_longer_than_the_window_is_cut_on_a_char_boundary() {
        let line = "ü".repeat(3000);
        let pieces = fit_chunks(vec![line.clone()], 1220);
        assert!(pieces.iter().all(|p| p.chars().count() <= 1220));
        assert_eq!(pieces.concat(), line);
    }

    #[test]
    fn fitting_never_passes_the_chunk_cap() {
        let chunks = vec!["y".repeat(5000); MAX_CHUNKS_PER_FILE];
        assert_eq!(fit_chunks(chunks, 1220).len(), MAX_CHUNKS_PER_FILE);
    }

    #[test]
    fn image_extensions_need_vision_regardless_of_content() {
        let f = std::env::temp_dir().join(format!("poiesis_idx_{}.png", uuid::Uuid::new_v4()));
        std::fs::write(&f, b"not actually a png").unwrap();
        assert!(matches!(extract(&f, "f"), Extracted::Skip(SkipReason::NeedsVision)));
        std::fs::remove_file(&f).ok();
    }

    #[test]
    fn a_text_file_extracts_its_own_content_as_one_chunk() {
        let f = std::env::temp_dir().join(format!("poiesis_idx_{}.md", uuid::Uuid::new_v4()));
        std::fs::write(&f, "hello world").unwrap();
        match extract(&f, "f") {
            Extracted::Chunks(chunks) => assert_eq!(chunks, vec!["hello world".to_string()]),
            Extracted::Skip(r) => panic!("expected chunks, got skip: {r:?}"),
        }
        std::fs::remove_file(&f).ok();
    }

    #[test]
    fn binary_files_are_skipped_as_not_text() {
        let f = std::env::temp_dir().join(format!("poiesis_idx_{}.dat", uuid::Uuid::new_v4()));
        std::fs::write(&f, [0x00, 0x01, 0x02, 0x00]).unwrap();
        assert!(matches!(extract(&f, "f"), Extracted::Skip(SkipReason::NotText)));
        std::fs::remove_file(&f).ok();
    }

    #[test]
    fn oversized_files_are_skipped_as_too_large() {
        let f = std::env::temp_dir().join(format!("poiesis_idx_{}.txt", uuid::Uuid::new_v4()));
        // Sparse-ish write: just needs metadata().len() past the cap, so write
        // real bytes in a small loop rather than seeking (portable, still fast).
        let chunk = "x".repeat(1024 * 1024);
        std::fs::write(&f, chunk.repeat(6)).unwrap();
        assert!(matches!(extract(&f, "f"), Extracted::Skip(SkipReason::TooLarge)));
        std::fs::remove_file(&f).ok();
    }

    #[test]
    fn walking_honours_the_shared_ignore_list_and_file_cap() {
        let dir = std::env::temp_dir().join(format!("poiesis_idx_walk_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(dir.join("node_modules")).unwrap();
        std::fs::write(dir.join("node_modules").join("junk.js"), "x").unwrap();
        std::fs::write(dir.join("a.md"), "x").unwrap();
        std::fs::create_dir_all(dir.join("sub")).unwrap();
        std::fs::write(dir.join("sub").join("b.md"), "x").unwrap();

        let files = walk_files(&dir);
        assert_eq!(files.len(), 2, "node_modules must be skipped like it is everywhere else");
        assert!(files.iter().any(|p| p.ends_with("a.md")));
        assert!(files.iter().any(|p| p.ends_with("b.md")));
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn a_cancel_registered_by_path_is_visible_to_a_second_lookup() {
        let mgr = IndexManager::new();
        let flag = mgr.start("/docs");
        assert!(!flag.is_cancelled());
        assert!(mgr.cancel("/docs"), "a running build should be found and cancelled");
        assert!(flag.is_cancelled());
        // The registry entry only clears on `finish` (the build loop noticing
        // it was cancelled and exiting) — cancelling again before that is a
        // harmless no-op on an already-cancelled flag, not "nothing found".
        assert!(mgr.cancel("/docs"));
        mgr.finish("/docs");
        assert!(!mgr.cancel("/docs"), "finished — nothing left to cancel");
    }

    #[test]
    fn cancelling_an_unknown_root_reports_nothing_to_cancel() {
        let mgr = IndexManager::new();
        assert!(!mgr.cancel("/never/built"));
    }

    #[test]
    fn finish_stops_a_later_cancel_from_finding_it() {
        let mgr = IndexManager::new();
        mgr.start("/docs");
        mgr.finish("/docs");
        assert!(!mgr.cancel("/docs"));
    }

    #[test]
    fn display_path_is_relative_and_forward_slashed() {
        let root = std::env::temp_dir();
        let p = root.join("a").join("b.md");
        assert_eq!(display_path(&p, &root), "a/b.md");
    }
}
