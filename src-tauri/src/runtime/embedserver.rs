//! The embedding engine (Perception, EMB): a second `llama-server` process,
//! CPU-only, dedicated to turning text into vectors for memory and
//! folder retrieval. It's the same `llama-server` binary the chat engine
//! uses — just launched with `--embeddings -ngl 0` and the model's own pooling
//! (`EMR-4`) against a small embedding model, on its own loopback port, so it
//! never competes with the chat engine for VRAM.

use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex as StdMutex;
use std::time::{Duration, Instant};

use tauri::Manager;
use tokio::sync::Mutex;

use super::process::{spawn_engine, wait_until_healthy, EngineConfig, EngineError, EngineStatus, RunningEngine};

/// Idle timeout before the engine is stopped to free RAM (EMB-2). A call to
/// `ensure_started` resets the clock, so indexing a large folder holds it
/// open the whole time.
pub const IDLE_STOP: Duration = Duration::from_secs(5 * 60);
/// The server's context, shared by its parallel slots (the pinned server runs
/// 4 slots on one unified cache). Never below this, so a small-window model
/// keeps the room it always had; a model's own window is enforced by
/// [`EmbedSpec::prepare`] and the batch size instead (`EMR-4`).
const EMBED_CTX_MIN: u32 = 2048;
/// How many texts go in one `/v1/embeddings` request (EMB-3).
const EMBED_BATCH: usize = 32;
/// Tokens kept free for a prefix and its title when an input is cut to fit
/// the model's window (`EMR-3`).
const PREFIX_ROOM: u32 = 24;
/// Characters a token is assumed to hold when cutting to fit. Prose runs
/// nearer 4, code and German nearer 3; 2.5 leaves room for both.
const CHARS_PER_TOKEN_X2: usize = 5;
/// A document title in a prefix is clipped to this many characters.
const TITLE_CHARS: usize = 80;

/// Which side of a search a text is on (`EMR-3`). Most embedding models are
/// trained with a different form for the question and for what it should
/// find, and are measurably worse fed bare text.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EmbedRole {
    Query,
    Document,
}

/// One text to embed, with the role and (for a document) the title its
/// prefix may name.
#[derive(Debug, Clone)]
pub struct EmbedInput {
    pub role: EmbedRole,
    pub title: Option<String>,
    pub text: String,
}

impl EmbedInput {
    pub fn query(text: impl Into<String>) -> Self {
        Self { role: EmbedRole::Query, title: None, text: text.into() }
    }

    pub fn document(title: Option<&str>, text: impl Into<String>) -> Self {
        Self { role: EmbedRole::Document, title: title.map(str::to_string), text: text.into() }
    }
}

/// How the server pools token vectors into one (`EMR-4`). `--pooling`
/// overrides what the GGUF says, so it has to be right per model.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Pooling {
    Mean,
    Last,
}

impl Pooling {
    fn flag(self) -> &'static str {
        match self {
            Pooling::Mean => "mean",
            Pooling::Last => "last",
        }
    }
}

/// How one embedding model is launched and fed (`EMR-3`, `EMR-4`, `EMR-5`).
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct EmbedSpec {
    /// The window used: every input is cut to fit it.
    pub max_tokens: u32,
    pub pooling: Pooling,
    pub query_prefix: &'static str,
    /// `{title}` stands for the document's title, or `none` without one.
    pub doc_prefix: &'static str,
    /// Appended to the model name to make its space id when the way it is
    /// fed changed after vectors were stored (`S5`): `#p1` for nomic, whose
    /// old vectors were made without its prefixes.
    #[serde(skip)]
    pub space_tag: &'static str,
}

impl Default for EmbedSpec {
    /// A model outside the catalog: no prefixes, mean pooling, and the
    /// smallest common window, so nothing it is fed can overrun it.
    fn default() -> Self {
        Self { max_tokens: 512, pooling: Pooling::Mean, query_prefix: "", doc_prefix: "", space_tag: "" }
    }
}

impl EmbedSpec {
    /// The spec of a library model, found by its name in the catalog (every
    /// entry, including one the pinned build cannot load yet). Unknown names
    /// get [`EmbedSpec::default`].
    pub fn for_model(name: &str) -> Self {
        catalog_entry(name).map(|e| e.spec).unwrap_or_default()
    }

    /// What goes into `vectors.model` for vectors made by `name` under this
    /// spec. Two ids differ exactly when their vectors cannot be compared.
    pub fn space_id(&self, name: &str) -> String {
        format!("{name}{}", self.space_tag)
    }

    /// The longest text, in characters, that fits the window with room for
    /// the prefix. Folder chunks are cut to this before embedding (`EMR-5`).
    pub fn max_chars(&self) -> usize {
        (self.max_tokens.saturating_sub(PREFIX_ROOM) as usize) * CHARS_PER_TOKEN_X2 / 2
    }

    /// The text as this model expects it: cut to fit, then prefixed for its
    /// role. What is stored next to the vector stays the bare text.
    pub fn prepare(&self, input: &EmbedInput) -> String {
        let text = clip_chars(&input.text, self.max_chars());
        match input.role {
            EmbedRole::Query => format!("{}{text}", self.query_prefix),
            EmbedRole::Document if self.doc_prefix.contains("{title}") => {
                let title = input
                    .title
                    .as_deref()
                    .map(|t| clip_chars(&t.split_whitespace().collect::<Vec<_>>().join(" "), TITLE_CHARS))
                    .filter(|t| !t.is_empty())
                    .unwrap_or_else(|| "none".to_string());
                format!("{}{text}", self.doc_prefix.replace("{title}", &title))
            }
            EmbedRole::Document => format!("{}{text}", self.doc_prefix),
        }
    }

    pub fn prepare_all(&self, inputs: &[EmbedInput]) -> Vec<String> {
        inputs.iter().map(|i| self.prepare(i)).collect()
    }

    fn ctx_size(&self) -> u32 {
        self.max_tokens.max(EMBED_CTX_MIN)
    }

    /// Pooling, and a batch exactly the window: one input always goes in one
    /// batch, and the server itself refuses anything longer than the model
    /// was trained on instead of reading past it (`EMR-4`).
    fn extra_args(&self) -> Vec<String> {
        let batch = self.max_tokens.to_string();
        vec![
            "--embeddings".into(),
            "--pooling".into(),
            self.pooling.flag().into(),
            "--batch-size".into(),
            batch.clone(),
            "--ubatch-size".into(),
            batch,
        ]
    }
}

/// The first `max` characters of `s`, cut on a character boundary.
fn clip_chars(s: &str, max: usize) -> String {
    match s.char_indices().nth(max) {
        Some((at, _)) => s[..at].to_string(),
        None => s.to_string(),
    }
}

/// A curated embedding model (EMB-4, `EMR-5`). Precision is per entry:
/// EmbeddingGemma 2 is never F16 (its card says fp16 breaks it).
#[derive(Debug, Clone, serde::Serialize)]
pub struct EmbedCatalogEntry {
    pub name: String,
    pub note: String,
    pub size_label: String,
    pub url: String,
    pub filename: String,
    pub dim: u32,
    pub quant: String,
    /// "English" or "Many languages".
    pub languages: String,
    #[serde(flatten)]
    pub spec: EmbedSpec,
    /// The first llama.cpp build that loads it; hidden from the catalog while
    /// the pinned build is older (`EMR-5`).
    #[serde(skip)]
    pub min_build: Option<u32>,
}

/// Every curated model, whether or not the pinned build can load it.
fn all_entries() -> Vec<EmbedCatalogEntry> {
    vec![
        EmbedCatalogEntry {
            name: "embeddinggemma-2".into(),
            note: "Reads more than 100 languages, German included. Small for what it does.".into(),
            size_label: "~310 MB".into(),
            url: "https://huggingface.co/ggml-org/embeddinggemma-2-GGUF/resolve/main/embeddinggemma-2-Q8_0.gguf".into(),
            filename: "embeddinggemma-2-Q8_0.gguf".into(),
            dim: 768,
            quant: "Q8_0".into(),
            languages: "Many languages".into(),
            spec: EmbedSpec {
                // The model reads 8,192 tokens; folder pieces never need more than this.
                max_tokens: 2048,
                pooling: Pooling::Mean,
                query_prefix: "task: search result | query: ",
                doc_prefix: "title: {title} | text: ",
                space_tag: "",
            },
            // `gemma-embedding2` (#30054) plus the pooled-embedding fix (#30445).
            min_build: Some(11597),
        },
        EmbedCatalogEntry {
            name: "qwen3-embedding-0.6b".into(),
            note: "Reads many languages, German included. The largest here, and the slowest to start."
                .into(),
            size_label: "~640 MB".into(),
            url: "https://huggingface.co/Qwen/Qwen3-Embedding-0.6B-GGUF/resolve/main/Qwen3-Embedding-0.6B-Q8_0.gguf".into(),
            filename: "Qwen3-Embedding-0.6B-Q8_0.gguf".into(),
            dim: 1024,
            quant: "Q8_0".into(),
            languages: "Many languages".into(),
            spec: EmbedSpec {
                max_tokens: 2048,
                pooling: Pooling::Last,
                query_prefix: "Instruct: Given a question, retrieve passages that answer it\nQuery:",
                doc_prefix: "",
                space_tag: "",
            },
            min_build: None,
        },
        EmbedCatalogEntry {
            name: "bge-small-en-v1.5".into(),
            note: "The smallest and quickest. English only.".into(),
            size_label: "~130 MB".into(),
            url: "https://huggingface.co/CompendiumLabs/bge-small-en-v1.5-gguf/resolve/main/bge-small-en-v1.5-f16.gguf".into(),
            filename: "bge-small-en-v1.5-f16.gguf".into(),
            dim: 384,
            quant: "F16".into(),
            languages: "English".into(),
            spec: EmbedSpec {
                max_tokens: 512,
                pooling: Pooling::Mean,
                // Query side only, so vectors stored before this stay valid.
                query_prefix: "Represent this sentence for searching relevant passages: ",
                doc_prefix: "",
                space_tag: "",
            },
            min_build: None,
        },
        EmbedCatalogEntry {
            name: "nomic-embed-text-v1.5".into(),
            note: "English. A little better than the smallest on long passages.".into(),
            size_label: "~275 MB".into(),
            url: "https://huggingface.co/nomic-ai/nomic-embed-text-v1.5-GGUF/resolve/main/nomic-embed-text-v1.5.f16.gguf".into(),
            filename: "nomic-embed-text-v1.5.f16.gguf".into(),
            dim: 768,
            quant: "F16".into(),
            languages: "English".into(),
            spec: EmbedSpec {
                max_tokens: 2048,
                pooling: Pooling::Mean,
                query_prefix: "search_query: ",
                doc_prefix: "search_document: ",
                // Stored without its prefixes until `EMR-3`: a new space.
                space_tag: "#p1",
            },
            min_build: None,
        },
    ]
}

/// The curated entry for a library model's name, if it is one.
pub fn catalog_entry(name: &str) -> Option<EmbedCatalogEntry> {
    all_entries().into_iter().find(|e| e.name == name)
}

/// The pinned llama.cpp build as a number (`b11418` → 11418).
fn pinned_build() -> u32 {
    super::manifest::PINNED_BUILD_TAG.trim_start_matches('b').parse().unwrap_or(0)
}

/// The models offered for download, best default first (D1): EmbeddingGemma 2
/// once the pinned build loads it, Qwen3 until then. `install_embed_engine_cmd`
/// fetches the first.
pub fn embed_catalog() -> Vec<EmbedCatalogEntry> {
    let pin = pinned_build();
    all_entries().into_iter().filter(|e| e.min_build.map_or(true, |b| pin >= b)).collect()
}

/// Normalise to unit length in place (EMB-3). A zero vector (degenerate
/// input) is left as-is rather than dividing by zero.
pub fn normalize(v: &mut [f32]) {
    let norm = v.iter().map(|x| x * x).sum::<f32>().sqrt();
    if norm > 0.0 {
        for x in v.iter_mut() {
            *x /= norm;
        }
    }
}

#[derive(Debug, thiserror::Error)]
pub enum EmbedError {
    #[error(transparent)]
    Engine(#[from] EngineError),
    #[error("embedding request failed: {0}")]
    Request(#[from] reqwest::Error),
    #[error("embedding engine returned an unexpected response: {0}")]
    BadResponse(String),
}

/// Post `texts` to the running engine's `/v1/embeddings`, in batches of
/// [`EMBED_BATCH`], returning one unit-normalised vector per input, in the
/// same order (EMB-3).
///
/// `on_batch` runs after each batch completes. [`EmbedManager::embed_texts`]
/// uses it to keep the idle timer alive across a long indexing run — without
/// it, embedding a big folder in one call could outlive [`IDLE_STOP`] and have
/// the engine stopped from under it.
///
/// Every vector is validated on the way out: the response is matched to the
/// request by its `index` field, and a batch that leaves any slot unfilled or
/// disagrees with itself about dimension is an error rather than a silently
/// empty vector (which would dot-product to zero against everything).
pub async fn embed(
    client: &reqwest::Client,
    base_url: &str,
    token: &str,
    texts: &[String],
    on_batch: impl Fn(),
) -> Result<Vec<Vec<f32>>, EmbedError> {
    #[derive(serde::Deserialize)]
    struct EmbeddingRow {
        embedding: Vec<f32>,
        index: usize,
    }
    #[derive(serde::Deserialize)]
    struct EmbeddingResponse {
        data: Vec<EmbeddingRow>,
    }

    let mut out: Vec<Option<Vec<f32>>> = vec![None; texts.len()];
    for (chunk_ix, chunk) in texts.chunks(EMBED_BATCH).enumerate() {
        let resp: EmbeddingResponse = client
            .post(format!("{base_url}/v1/embeddings"))
            .bearer_auth(token)
            .json(&serde_json::json!({ "input": chunk }))
            .send()
            .await?
            .error_for_status()?
            .json()
            .await?;
        if resp.data.len() != chunk.len() {
            return Err(EmbedError::BadResponse(format!(
                "expected {} embeddings, got {}",
                chunk.len(),
                resp.data.len()
            )));
        }
        let offset = chunk_ix * EMBED_BATCH;
        for row in resp.data {
            if row.index >= chunk.len() {
                return Err(EmbedError::BadResponse(format!(
                    "embedding index {} is outside a batch of {}",
                    row.index,
                    chunk.len()
                )));
            }
            if row.embedding.is_empty() {
                return Err(EmbedError::BadResponse("an embedding came back empty".into()));
            }
            let mut v = row.embedding;
            normalize(&mut v);
            out[offset + row.index] = Some(v);
        }
        on_batch();
    }

    let mut vectors = Vec::with_capacity(out.len());
    for (i, slot) in out.into_iter().enumerate() {
        // Only reachable if the engine repeated an index and skipped another.
        let v = slot.ok_or_else(|| EmbedError::BadResponse(format!("no embedding for input {i}")))?;
        vectors.push(v);
    }
    if let Some(dim) = vectors.first().map(|v| v.len()) {
        if vectors.iter().any(|v| v.len() != dim) {
            return Err(EmbedError::BadResponse(
                "the engine returned vectors of differing dimension".into(),
            ));
        }
    }
    Ok(vectors)
}

/// Lifecycle for the embedding engine: lazy start, idle stop, one instance
/// for the whole app (EMB-2). Mirrors `RuntimeManager` but far simpler — no
/// watchdog/self-heal, since every caller already treats "unavailable" as a
/// normal, silently-degraded outcome (EMB-5) rather than a hard error.
pub struct EmbedManager {
    engine: Mutex<Option<RunningEngine>>,
    last_used: StdMutex<Instant>,
    /// Mirrors whether `engine` holds a live process. `ensure_started` keeps
    /// the engine lock for the whole cold start (up to a minute) so two
    /// callers can't race into two processes; this lets `status()` answer the
    /// Engine view during that window instead of blocking on it.
    running: AtomicBool,
}

impl EmbedManager {
    pub fn new() -> Self {
        Self {
            engine: Mutex::new(None),
            last_used: StdMutex::new(Instant::now()),
            running: AtomicBool::new(false),
        }
    }

    /// Never blocks: a start in flight reports from the `running` flag rather
    /// than waiting for the lock the cold start is holding.
    pub async fn status(&self) -> EngineStatus {
        match self.engine.try_lock() {
            Ok(guard) => EngineStatus::from_engine(guard.as_ref()),
            Err(_) => {
                let mut status = EngineStatus::from_engine(None);
                status.running = self.running.load(Ordering::Relaxed);
                status
            }
        }
    }

    /// The model file the engine holds in memory right now. Never blocks: a
    /// start in flight is not counted.
    pub fn running_model(&self) -> Option<PathBuf> {
        self.engine.try_lock().ok()?.as_ref().map(|e| e.model_path.clone())
    }

    /// Start the engine if it isn't already running against this exact
    /// model, and return its connection details. Any failure here means
    /// "embedding model unavailable" to the caller (EMB-5) — never a hard
    /// error surfaced to chat.
    /// `spec` decides the launch flags; it follows from the model, so one
    /// model path never runs under two specs.
    pub async fn ensure_started(
        &self,
        client: &reqwest::Client,
        server_binary: PathBuf,
        model_path: PathBuf,
        spec: &EmbedSpec,
    ) -> Result<(String, String), EngineError> {
        self.touch();
        let mut guard = self.engine.lock().await;
        if let Some(e) = guard.as_mut() {
            if e.still_running() && e.model_path == model_path {
                return Ok((e.base_url(), e.token.clone()));
            }
            *guard = None; // stale or dead — fall through and respawn
            self.running.store(false, Ordering::Relaxed);
        }
        let config = EngineConfig {
            server_binary,
            model_path,
            ctx_size: spec.ctx_size(),
            n_gpu_layers: 0, // CPU-only, deliberate (EMB-1): never touches VRAM
            extra_args: spec.extra_args(),
            mmproj: None,
        };
        let mut engine = spawn_engine(&config)?;
        wait_until_healthy(client, &mut engine, Duration::from_secs(60)).await?;
        let result = (engine.base_url(), engine.token.clone());
        *guard = Some(engine);
        self.running.store(true, Ordering::Relaxed);
        Ok(result)
    }

    /// Start the engine if needed and embed `texts` (EMB-3), keeping the idle
    /// timer alive for the whole run. **This is what callers should use** —
    /// the bare [`embed`] function doesn't know about the idle timer, so a
    /// long indexing pass driven through it can have the engine stopped
    /// mid-flight (EMB-2 promises the opposite).
    ///
    /// Each input is cut to the model's window and prefixed for its role
    /// ([`EmbedSpec::prepare`]) on the way in.
    pub async fn embed_texts(
        &self,
        client: &reqwest::Client,
        server_binary: PathBuf,
        model_path: PathBuf,
        spec: &EmbedSpec,
        inputs: &[EmbedInput],
    ) -> Result<Vec<Vec<f32>>, EmbedError> {
        let (base_url, token) = self.ensure_started(client, server_binary, model_path, spec).await?;
        let texts = spec.prepare_all(inputs);
        let result = embed(client, &base_url, &token, &texts, || self.touch()).await;
        self.touch();
        result
    }

    pub async fn stop(&self) {
        *self.engine.lock().await = None;
        self.running.store(false, Ordering::Relaxed);
    }

    /// Reset the idle clock. Called around every use, not just at start, so
    /// work in progress always counts as activity.
    fn touch(&self) {
        if let Ok(mut last) = self.last_used.lock() {
            *last = Instant::now();
        }
    }

    fn idle_for(&self) -> Duration {
        self.last_used
            .lock()
            .map(|last| last.elapsed())
            .unwrap_or(Duration::ZERO)
    }
}

impl Default for EmbedManager {
    fn default() -> Self {
        Self::new()
    }
}

/// Background idle-stop loop (EMB-2): checked every 30s for the app's
/// lifetime. There is only ever one embedding engine, so this needs none of
/// the chat watchdog's generation-fencing or self-heal — an idle engine is
/// just stopped, and the next request starts it again.
///
/// It also reaps a child that exited on its own, so `running` can't sit true
/// for a process that is already gone.
pub fn spawn_idle_stop(app: tauri::AppHandle) {
    tauri::async_runtime::spawn(async move {
        loop {
            tokio::time::sleep(Duration::from_secs(30)).await;
            let Some(mgr) = app.try_state::<EmbedManager>() else {
                return;
            };
            let idle = mgr.idle_for() >= IDLE_STOP;
            let mut guard = mgr.engine.lock().await;
            let died = guard.as_mut().map(|e| !e.still_running()).unwrap_or(false);
            let stopping = guard.is_some() && (idle || died);
            if stopping {
                *guard = None; // Drop kills the child and reaps it
                mgr.running.store(false, Ordering::Relaxed);
            }
            drop(guard);
            if stopping {
                if let Some(db) = app.try_state::<crate::db::Db>() {
                    let note = if died {
                        "the embedding server exited on its own"
                    } else {
                        "stopped the embedding server (idle)"
                    };
                    let _ = db.log_activity(None, "embed", note);
                }
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalize_scales_to_unit_length() {
        let mut v = vec![3.0_f32, 4.0];
        normalize(&mut v);
        let norm: f32 = v.iter().map(|x| x * x).sum::<f32>().sqrt();
        assert!((norm - 1.0).abs() < 1e-6);
        assert!((v[0] - 0.6).abs() < 1e-6);
        assert!((v[1] - 0.8).abs() < 1e-6);
    }

    #[test]
    fn normalize_leaves_a_zero_vector_alone() {
        let mut v = vec![0.0_f32, 0.0];
        normalize(&mut v);
        assert_eq!(v, vec![0.0, 0.0]);
    }

    #[test]
    fn the_catalog_hides_what_the_pinned_build_cannot_load() {
        let catalog = embed_catalog();
        let gemma_loads = pinned_build() >= 11597;
        assert_eq!(catalog.iter().any(|e| e.name == "embeddinggemma-2"), gemma_loads);
        // D1: EmbeddingGemma 2 is the default once it loads, Qwen3 until then.
        let first = if gemma_loads { "embeddinggemma-2" } else { "qwen3-embedding-0.6b" };
        assert_eq!(catalog[0].name, first);
        assert!(catalog.iter().any(|e| e.name == "bge-small-en-v1.5"));
        assert!(catalog.iter().any(|e| e.name == "nomic-embed-text-v1.5"));
    }

    #[test]
    fn embeddinggemma_2_is_never_f16() {
        let gemma = all_entries().into_iter().find(|e| e.name == "embeddinggemma-2").unwrap();
        assert_ne!(gemma.quant, "F16");
        assert!(gemma.filename.contains("Q8_0"));
    }

    #[test]
    fn pooling_follows_the_model() {
        assert_eq!(EmbedSpec::for_model("qwen3-embedding-0.6b").pooling, Pooling::Last);
        for name in ["bge-small-en-v1.5", "nomic-embed-text-v1.5", "embeddinggemma-2", "my-own.gguf"] {
            assert_eq!(EmbedSpec::for_model(name).pooling, Pooling::Mean, "{name}");
        }
        let args = EmbedSpec::for_model("qwen3-embedding-0.6b").extra_args();
        assert!(args.windows(2).any(|w| w[0] == "--pooling" && w[1] == "last"));
    }

    #[test]
    fn the_batch_is_the_window_and_the_context_never_shrinks() {
        let bge = EmbedSpec::for_model("bge-small-en-v1.5");
        let args = bge.extra_args();
        assert!(args.windows(2).any(|w| w[0] == "--ubatch-size" && w[1] == "512"));
        assert!(args.windows(2).any(|w| w[0] == "--batch-size" && w[1] == "512"));
        assert_eq!(bge.ctx_size(), 2048);
    }

    #[test]
    fn prefixes_follow_the_role() {
        let nomic = EmbedSpec::for_model("nomic-embed-text-v1.5");
        assert_eq!(nomic.prepare(&EmbedInput::query("cats")), "search_query: cats");
        assert_eq!(nomic.prepare(&EmbedInput::document(None, "cats")), "search_document: cats");

        let bge = EmbedSpec::for_model("bge-small-en-v1.5");
        assert_eq!(
            bge.prepare(&EmbedInput::query("cats")),
            "Represent this sentence for searching relevant passages: cats"
        );
        assert_eq!(bge.prepare(&EmbedInput::document(Some("a.md"), "cats")), "cats");

        let qwen = EmbedSpec::for_model("qwen3-embedding-0.6b");
        assert!(qwen.prepare(&EmbedInput::query("cats")).starts_with("Instruct: "));
        assert!(qwen.prepare(&EmbedInput::query("cats")).ends_with("\nQuery:cats"));
        assert_eq!(qwen.prepare(&EmbedInput::document(None, "cats")), "cats");

        let unknown = EmbedSpec::for_model("my-own.gguf");
        assert_eq!(unknown.prepare(&EmbedInput::query("cats")), "cats");
    }

    #[test]
    fn the_gemma_document_prefix_names_the_title_or_none() {
        let gemma = EmbedSpec::for_model("embeddinggemma-2");
        assert_eq!(gemma.prepare(&EmbedInput::query("Katzen")), "task: search result | query: Katzen");
        assert_eq!(
            gemma.prepare(&EmbedInput::document(Some("notes\n2026.md"), "Katzen")),
            "title: notes 2026.md | text: Katzen"
        );
        assert_eq!(gemma.prepare(&EmbedInput::document(None, "Katzen")), "title: none | text: Katzen");
    }

    #[test]
    fn inputs_are_cut_to_the_window_on_a_char_boundary() {
        let bge = EmbedSpec::for_model("bge-small-en-v1.5");
        let long = "ä".repeat(5000);
        let prepared = bge.prepare(&EmbedInput::document(None, long));
        assert_eq!(prepared.chars().count(), bge.max_chars());
        // Prose chunks (1200 chars) still fit the smallest window whole.
        assert!(bge.max_chars() >= 1200);
        // Code chunks (up to 4800 bytes) fit the larger windows whole.
        assert!(EmbedSpec::for_model("qwen3-embedding-0.6b").max_chars() >= 4800);
    }

    #[test]
    fn only_nomic_changes_its_space() {
        assert_eq!(EmbedSpec::for_model("nomic-embed-text-v1.5").space_id("nomic-embed-text-v1.5"), "nomic-embed-text-v1.5#p1");
        assert_eq!(EmbedSpec::for_model("bge-small-en-v1.5").space_id("bge-small-en-v1.5"), "bge-small-en-v1.5");
        assert_eq!(EmbedSpec::for_model("my-own.gguf").space_id("my-own.gguf"), "my-own.gguf");
    }
}
