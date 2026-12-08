//! Embedding engine setup + model library (Perception, EMB): the embedding
//! twin of `commands/imagegen.rs`. Reuses the same `llama-server` binary the
//! chat engine downloads — only the model and launch flags differ — so
//! installing is just "get a small embedding model", not a second engine
//! download.

use std::path::PathBuf;

use tauri::ipc::Channel;
use tauri::State;

use crate::agent::index::IndexManager;
use crate::cloud::embeddings::{self, CloudEmbedModel, Source, Wire};
use crate::cloud::Provider;
use crate::commands::index::CHARS_PER_TOKEN;
use crate::db::{Db, ModelEntry, NewModelEntry};
use crate::runtime::download::{download_with_resume, find_server_binary, DownloadProgress};
use crate::runtime::embedserver::{catalog_entry, embed_catalog, EmbedCatalogEntry, EmbedInput, EmbedManager, EmbedSpec};
use crate::runtime::hardware::detect_hardware_cached;
use crate::runtime::RuntimeManager;
use crate::PoiesisError;

type Cmd<T> = Result<T, PoiesisError>;

fn err<E: std::fmt::Display>(e: E) -> PoiesisError {
    PoiesisError::Message(e.to_string())
}

fn embed_models_dir(mgr: &RuntimeManager) -> PathBuf {
    mgr.models_dir().join("embed")
}

/// The shared llama-server binary path for this machine's active backend, if
/// already provisioned — never triggers a download (that only happens via
/// `install_embed_engine_cmd`, same as the chat engine's own install flow).
pub(crate) async fn engine_binary_path(mgr: &RuntimeManager, db: &Db) -> Cmd<Option<PathBuf>> {
    // Cached: Models and Runtime wait on this to draw, and a survey shells out.
    let profile = tauri::async_runtime::spawn_blocking(detect_hardware_cached)
        .await
        .map_err(err)?;
    let (selection, backend) = crate::commands::runtime::active_selection(&profile, db);
    let dir = mgr.runtimes_dir().join(&selection.build_tag).join(backend.kebab());
    Ok(find_server_binary(&dir))
}

/// Whether the embedding model is ready, and where its pieces live.
#[derive(serde::Serialize)]
pub struct EmbedSetupStatus {
    pub engine_installed: bool,
    pub model_installed: bool,
    pub model_name: Option<String>,
    pub model_path: Option<String>,
    /// True once the engine has actually spun up (lazy-started, EMB-2) — a
    /// separate fact from "installed", since it idles down after 5 minutes.
    pub running: bool,
    /// What embeds now (`EMR-6`): `local` (this computer's engine), `cloud`
    /// (OpenRouter or OpenAI) or `server` (one of the person's own servers).
    pub source_kind: String,
    /// The space vectors are made in now, e.g. `openai:text-embedding-3-small@768`.
    pub space_id: Option<String>,
    /// Why the last embedding failed, until one succeeds (`EMR-2a`).
    pub last_error: Option<String>,
    /// Who runs a remote model: "OpenRouter", "OpenAI" or the server's name.
    pub source_label: Option<String>,
    /// Where the running engine listens, on this computer only (`EMR-UI-3`).
    pub port: Option<u16>,
    /// The file the running engine holds.
    pub loaded_path: Option<String>,
    /// The downloaded model setting up would take instead of downloading one,
    /// so the offer names the one it uses (`EMR-UI-5`).
    pub on_disk: Option<String>,
}

fn file_exists(model: &ModelEntry) -> bool {
    PathBuf::from(&model.path).exists()
}

/// The downloaded model setting up takes before downloading one: the first
/// whose file is still there. The offer names it (`EMR-UI-5`).
fn model_on_disk(db: &Db) -> Result<Option<ModelEntry>, crate::db::DbError> {
    Ok(db.list_models_by_role("embed")?.into_iter().find(file_exists))
}

async fn status_snapshot(mgr: &RuntimeManager, embed_mgr: &EmbedManager, db: &Db) -> Cmd<EmbedSetupStatus> {
    let engine_path = engine_binary_path(mgr, db).await?;
    let model = db.default_model_by_role("embed").map_err(err)?;
    let engine = embed_mgr.status().await;
    Ok(EmbedSetupStatus {
        engine_installed: engine_path.is_some(),
        model_installed: model.as_ref().is_some_and(file_exists),
        on_disk: model_on_disk(db).map_err(err)?.map(|m| m.name),
        model_name: model.as_ref().map(|m| m.name.clone()),
        model_path: model.as_ref().map(|m| m.path.clone()),
        running: engine.running,
        source_label: chosen_remote(db).map(|s| host_label(db, &s)),
        port: engine.port,
        loaded_path: engine.model_path,
        source_kind: match chosen_remote(db) {
            None => "local",
            Some(s) if s.is_hosted() => "cloud",
            Some(_) => "server",
        }
        .into(),
        space_id: current_space_id(db),
        last_error: last_failure(),
    })
}

#[tauri::command]
pub async fn embed_setup_status_cmd(
    mgr: State<'_, RuntimeManager>,
    embed_mgr: State<'_, EmbedManager>,
    db: State<'_, Db>,
) -> Cmd<EmbedSetupStatus> {
    status_snapshot(&mgr, &embed_mgr, &db).await
}

/// Install the local embedding model: ensure the shared llama-server binary is
/// present (reusing the chat engine's provisioning — a no-op if it's already
/// there), then download the default embedding model if none is installed.
/// Mirrors `setup_image_generation_cmd`'s one-click shape.
#[tauri::command]
pub async fn install_embed_engine_cmd(
    mgr: State<'_, RuntimeManager>,
    embed_mgr: State<'_, EmbedManager>,
    db: State<'_, Db>,
    on_progress: Channel<DownloadProgress>,
) -> Cmd<EmbedSetupStatus> {
    crate::commands::runtime::provision_active(&mgr, &db, &on_progress).await?;

    // A model already on disk is taken before anything is downloaded. A chosen
    // model whose file is gone counts as none.
    let chosen_on_disk = db.default_model_by_role("embed").map_err(err)?.is_some_and(|m| file_exists(&m));
    if !chosen_on_disk {
        if let Some(model) = model_on_disk(&db).map_err(err)? {
            db.set_default_model(&model.id).map_err(err)?;
        } else {
            let entry = embed_catalog().into_iter().next().expect("embed catalog is never empty");
            let dest = embed_models_dir(&mgr).join(&entry.filename);
            if !dest.exists() {
                download_with_resume(&mgr.client, &entry.url, &dest, "Downloading the embedding model", |p| {
                    let _ = on_progress.send(p);
                })
                .await
                .map_err(err)?;
            }
            let path = dest.to_string_lossy().to_string();
            // The file came back under a row that already names it: no second row.
            let known = db.list_models_by_role("embed").map_err(err)?.into_iter().find(|m| m.path == path);
            let id = match known {
                Some(model) => model.id,
                None => {
                    let size_bytes = std::fs::metadata(&dest).map(|m| m.len() as i64).ok();
                    let entry = NewModelEntry { name: entry.name.clone(), path, quant: Some(entry.quant.clone()), size_bytes };
                    db.add_model_with_role(&entry, "embed").map_err(err)?.id
                }
            };
            db.set_default_model(&id).map_err(err)?;
        }
    }
    let _ = db.log_activity(None, "embed", "Installed the embedding model");
    status_snapshot(&mgr, &embed_mgr, &db).await
}

/// "Stop" on Runtime → Embedding (`EMR-UI-3`). The next thing that needs the
/// engine starts it again.
#[tauri::command]
pub async fn stop_embed_server_cmd(embed_mgr: State<'_, EmbedManager>) -> Cmd<()> {
    embed_mgr.stop().await;
    Ok(())
}

/// The setting naming what embeds (`EMR-6`, S3): `local` (or nothing) for the
/// library's default model on this computer, otherwise a [`Source`] with its
/// size, which is also its space id.
pub(crate) const SOURCE_KEY: &str = "embed.source";

/// The chosen provider or own server, or `None` for this computer's engine.
pub(crate) fn chosen_remote(db: &Db) -> Option<Source> {
    db.get_setting(SOURCE_KEY).ok().flatten().and_then(|s| Source::parse(&s))
}

/// The space id vectors made now are stored under (`EMR-1`, `EMR-3`, `S5`):
/// a remote source's own id with its size, or the local model's name plus a
/// tag when the way it is fed changed. `None` without a model. Callers that
/// look for "not yet embedded" rows compare against this.
pub(crate) fn current_space_id(db: &Db) -> Option<String> {
    if let Some(source) = chosen_remote(db) {
        return Some(source.space_id());
    }
    let model = db.default_model_by_role("embed").ok()??;
    Some(EmbedSpec::for_model(&model.name).space_id(&model.name))
}

/// What embeds right now (`EMR-1`), resolved once: the space its vectors live
/// in, how inputs are fed, and where they go. Folder reading resolves it once
/// per build; everything else goes through `embed_texts_or_none`. Both embed
/// with `embed_with`, the only call into an embedding backend.
pub(crate) struct EmbedTarget {
    pub space_id: String,
    pub spec: EmbedSpec,
    backend: Backend,
}

enum Backend {
    Local { server_binary: PathBuf, model_path: PathBuf },
    /// A provider or own server (`EMR-2`). `dims` is the space's size: every
    /// answer is held to it (`EMR-2a`).
    Remote { wire: Wire, dims: Option<usize>, hosted: bool },
}

/// How a remote model is fed: no prefixes (OpenAI's need none), and its own
/// window where the list says, never over OpenAI's 8,192.
fn remote_spec(db: &Db, source: &Source) -> EmbedSpec {
    let listed = embeddings::facts(db, source).map_or(0, |m| m.context);
    let max_tokens = match (listed, source.is_hosted()) {
        (0, true) => 2048,
        // An own server says nothing about its window: the smallest common one.
        (0, false) => EmbedSpec::default().max_tokens,
        (n, _) => n.min(8192),
    };
    EmbedSpec { max_tokens, ..EmbedSpec::default() }
}

/// The key, address and words a remote source needs, or what is missing.
fn resolve_wire(db: &Db, source: &Source) -> Result<Wire, String> {
    let (base_url, key, label) = match &source.host {
        embeddings::Host::Provider(p) => {
            let key = crate::cloud::get_key(*p).ok_or_else(|| format!("Add an {} key in Providers first.", p.name()))?;
            (p.base_url().to_string(), Some(key), p.name().to_string())
        }
        embeddings::Host::Endpoint(id) => {
            let row = db
                .get_local_endpoint(id)
                .map_err(|e| e.to_string())?
                .ok_or("That server is no longer set up. Choose another embedding model.")?;
            if !row.enabled {
                return Err(format!("{} is switched off in Settings.", row.label));
            }
            (row.base_url.clone(), crate::cloud::endpoints::get_key(id), row.label)
        }
    };
    Ok(Wire {
        base_url,
        key,
        model: source.model.clone(),
        dimensions: source.requested_dims(),
        provider: source.provider(),
        label,
    })
}

/// A chosen provider or own server that can't embed right now: its key or
/// address is missing, or the last call failed (`EMR-UI-4`, Checkup). `None`
/// for this computer's engine.
pub struct EmbedTrouble {
    pub host: String,
    /// A provider, so the fix is in Providers; otherwise it is an own server.
    pub hosted: bool,
    pub reason: String,
}

pub(crate) fn remote_trouble(db: &Db) -> Option<EmbedTrouble> {
    let source = chosen_remote(db)?;
    let reason = resolve_wire(db, &source).err().or_else(last_failure)?;
    Some(EmbedTrouble { host: host_label(db, &source), hosted: source.is_hosted(), reason })
}

/// Who runs a remote source, in the words the screens use.
fn host_label(db: &Db, source: &Source) -> String {
    match &source.host {
        embeddings::Host::Provider(p) => p.name().to_string(),
        embeddings::Host::Endpoint(id) => db
            .get_local_endpoint(id)
            .ok()
            .flatten()
            .map_or_else(|| "your server".to_string(), |row| row.label),
    }
}

/// One folder a switch would leave unsearchable.
#[derive(Debug, Clone, PartialEq, serde::Serialize)]
pub struct ImpactFolder {
    pub path: String,
    pub files: i64,
    pub chunks: i64,
}

/// What a switch throws away, counted before it happens (`EMR-6b`).
#[derive(Debug, Clone, PartialEq, serde::Serialize)]
pub struct EmbedSwitchImpact {
    /// The target is what is in use now: nothing is dropped, nothing to ask.
    pub same_space: bool,
    pub notes: i64,
    pub folders: Vec<ImpactFolder>,
    /// Every stored piece, past chats included. 0 is "nothing embedded yet".
    pub pieces: i64,
    pub approx_tokens: u64,
    /// For a provider whose list price is known; `None` is unknown, not free.
    pub approx_usd: Option<f64>,
    /// The part of `approx_usd` that reading the folders again costs.
    pub folders_usd: Option<f64>,
}

/// Whether `target` names the space in use. `None` is "no model at all".
fn is_current(db: &Db, target: Option<&str>) -> Result<bool, String> {
    let current = current_space_id(db);
    let Some(target) = target else {
        return Ok(current.is_none());
    };
    let unknown = || "I don't know that embedding model.".to_string();
    if let Some(wanted) = target.strip_prefix("local:") {
        // A library id, or a catalog name for one not downloaded yet.
        let library = db.list_models_by_role("embed").map_err(|e| e.to_string())?;
        let name = match library.into_iter().find(|m| m.id == wanted || m.name == wanted) {
            Some(model) => model.name,
            None => catalog_entry(wanted).ok_or_else(unknown)?.name,
        };
        return Ok(chosen_remote(db).is_none() && current == Some(EmbedSpec::for_model(&name).space_id(&name)));
    }
    let mut source = Source::parse(target).ok_or_else(unknown)?;
    source.dims = source.dims.or(source.requested_dims());
    Ok(match source.dims {
        Some(_) => current == Some(source.space_id()),
        // A model with one size only: any size of it is it.
        None => chosen_remote(db).is_some_and(|s| s.id() == source.id()),
    })
}

fn switch_impact(db: &Db, target: Option<&str>) -> Result<EmbedSwitchImpact, String> {
    let mut impact = EmbedSwitchImpact {
        same_space: is_current(db, target)?,
        notes: 0,
        folders: Vec::new(),
        pieces: 0,
        approx_tokens: 0,
        approx_usd: None,
        folders_usd: None,
    };
    let (mut chars, mut folder_chars) = (0i64, 0i64);
    for scope in db.vector_counts().map_err(|e| e.to_string())? {
        impact.pieces += scope.chunks;
        chars += scope.chars;
        match scope.owner_kind.as_str() {
            "memory" => impact.notes += scope.refs,
            "file" => {
                folder_chars += scope.chars;
                impact.folders.push(ImpactFolder { path: scope.scope_key, files: scope.refs, chunks: scope.chunks });
            }
            _ => {}
        }
    }
    let tokens = |chars: i64| (chars as f64 / CHARS_PER_TOKEN).ceil() as u64;
    impact.approx_tokens = tokens(chars);
    let price = target
        .and_then(Source::parse)
        .and_then(|s| embeddings::facts(db, &s))
        .and_then(|m| m.price_per_mtok);
    let usd = |n: u64| price.map(|p| n as f64 * p / 1_000_000.0);
    impact.approx_usd = usd(impact.approx_tokens);
    impact.folders_usd = usd(tokens(folder_chars));
    Ok(impact)
}

/// What switching to `target` (`local:<library id or catalog name>`, or a
/// remote source) would cost, or removing the model in use when there is none.
/// Asked before anything switches, because switching drops the vectors.
#[tauri::command]
pub fn embed_switch_impact_cmd(db: State<'_, Db>, target: Option<String>) -> Cmd<EmbedSwitchImpact> {
    switch_impact(&db, target.as_deref()).map_err(err)
}

/// Throw away everything embedded in the space being left, and say how many
/// notes and folders that was. Running folder builds stop first: they embed
/// with the old target.
fn drop_embedded(db: &Db, index_mgr: &IndexManager) -> Cmd<Option<(i64, usize)>> {
    let left = switch_impact(db, None).map_err(err)?;
    index_mgr.cancel_all();
    db.invalidate_all_vectors().map_err(err)?;
    if let Ok(mut slot) = failure_slot().lock() {
        *slot = None;
    }
    Ok((left.pieces > 0).then(|| (left.notes, left.folders.len())))
}

fn counted(n: i64, noun: &str) -> String {
    format!("{n} {noun}{}", if n == 1 { "" } else { "s" })
}

/// Resolve the embedding target, or say in plain words what is missing.
pub(crate) async fn resolve_embed_target(mgr: &RuntimeManager, db: &Db) -> Result<EmbedTarget, String> {
    if let Some(source) = chosen_remote(db) {
        return Ok(EmbedTarget {
            space_id: source.space_id(),
            spec: remote_spec(db, &source),
            backend: Backend::Remote {
                wire: resolve_wire(db, &source)?,
                dims: source.dims.map(|n| n as usize),
                hosted: source.is_hosted(),
            },
        });
    }
    let model = db
        .default_model_by_role("embed")
        .map_err(|e| e.to_string())?
        .ok_or("No embedding model is set up yet. Choose one in Models → Embedding.")?;
    let model_path = PathBuf::from(&model.path);
    if !model_path.exists() {
        return Err(format!(
            "The embedding model's file ({}) is missing. Choose it again in Models → Embedding.",
            model.name
        ));
    }
    let server_binary = engine_binary_path(mgr, db)
        .await
        .map_err(|e| e.to_string())?
        .ok_or("The engine that runs the embedding model on this PC is missing. Repair it in Runtime → Embedding.")?;
    let spec = EmbedSpec::for_model(&model.name);
    Ok(EmbedTarget { space_id: spec.space_id(&model.name), spec, backend: Backend::Local { server_binary, model_path } })
}

fn failure_slot() -> &'static std::sync::Mutex<Option<String>> {
    static LAST: std::sync::OnceLock<std::sync::Mutex<Option<String>>> = std::sync::OnceLock::new();
    LAST.get_or_init(Default::default)
}

/// Why the last embedding failed, until the next one succeeds. Callers fall
/// back to keywords without a word; this is where the reason is kept for the
/// screens that say it (`EMR-2a`, `EMR-UI-4`).
pub(crate) fn last_failure() -> Option<String> {
    failure_slot().lock().ok()?.clone()
}

fn remember(outcome: Result<Vec<Vec<f32>>, String>) -> Result<Vec<Vec<f32>>, String> {
    if let Ok(mut slot) = failure_slot().lock() {
        *slot = outcome.as_ref().err().cloned();
    }
    outcome
}

/// Embed `inputs` (each cut to the window and prefixed for its role, `EMR-3`)
/// on `target`. A provider's tokens go into Usage next to chat (`EMR-2`).
pub(crate) async fn embed_with(
    mgr: &RuntimeManager,
    embed_mgr: &EmbedManager,
    db: &Db,
    target: &EmbedTarget,
    inputs: &[EmbedInput],
) -> Result<Vec<Vec<f32>>, String> {
    let outcome = match &target.backend {
        Backend::Local { server_binary, model_path } => embed_mgr
            .embed_texts(&mgr.client, server_binary.clone(), model_path.clone(), &target.spec, inputs)
            .await
            .map_err(|e| e.to_string()),
        Backend::Remote { wire, dims, hosted } => {
            let texts = target.spec.prepare_all(inputs);
            embeddings::embed(&mgr.client, wire, &texts, *dims).await.map(|done| {
                if *hosted {
                    let run_id = format!("embed:{}", uuid::Uuid::new_v4());
                    let _ = db.record_run_usage(&run_id, "", &target.space_id, "cloud", done.prompt_tokens, 0, 1);
                }
                done.vectors
            })
        }
    };
    remember(outcome)
}

/// Best-effort embedding for any caller (`SEM`, later `RET`): embeds `inputs`
/// on the current target and returns the space id + dimension the embedding
/// actually happened under. Returns `None` on anything that isn't ready — no
/// model, no engine binary, no key, or a failed request — so every caller
/// degrades to keyword behaviour instead of erroring (EMB-5, S3).
pub(crate) async fn embed_texts_or_none(
    mgr: &RuntimeManager,
    embed_mgr: &EmbedManager,
    db: &Db,
    inputs: &[EmbedInput],
) -> Option<(Vec<Vec<f32>>, String, i64)> {
    if inputs.is_empty() {
        return None;
    }
    let target = resolve_embed_target(mgr, db).await.ok()?;
    let vectors = embed_with(mgr, embed_mgr, db, &target, inputs).await.ok()?;
    let dim = vectors.first()?.len() as i64;
    Some((vectors, target.space_id, dim))
}

/// `EMR-2a`'s probe: one short text, with the size asked for where the model
/// can shorten. Its answer's length is the space's size; a model that answers
/// another size than asked gets the one it answered.
async fn probe(client: &reqwest::Client, wire: &Wire) -> Result<u32, String> {
    let text = ["Poiesis is checking that this embedding model answers.".to_string()];
    let done = embeddings::embed(client, wire, &text, None).await?;
    let dims = done.vectors.first().map_or(0, |v| v.len());
    u32::try_from(dims).ok().filter(|n| *n > 0).ok_or_else(|| format!("{} sent an empty vector.", wire.label))
}

#[tauri::command]
pub fn embed_catalog_cmd() -> Vec<EmbedCatalogEntry> {
    embed_catalog()
}

#[tauri::command]
pub fn list_embed_models_cmd(db: State<'_, Db>) -> Cmd<Vec<ModelEntry>> {
    db.list_models_by_role("embed").map_err(err)
}

/// Download a specific embedding model (catalog entry or custom URL).
#[tauri::command]
pub async fn download_embed_model_cmd(
    mgr: State<'_, RuntimeManager>,
    db: State<'_, Db>,
    url: String,
    name: String,
    filename: String,
    on_progress: Channel<DownloadProgress>,
) -> Cmd<ModelEntry> {
    // The model runs in the shared llama.cpp engine. A first choice made in
    // Models may be the first thing that needs it; a no-op when it is there.
    crate::commands::runtime::provision_active(&mgr, &db, &on_progress).await?;
    let safe = filename
        .split(['/', '\\'])
        .last()
        .filter(|s| !s.is_empty())
        .unwrap_or("embed-model.gguf");
    let dest = embed_models_dir(&mgr).join(safe);
    if !dest.exists() {
        download_with_resume(&mgr.client, &url, &dest, "Downloading the embedding model", |p| {
            let _ = on_progress.send(p);
        })
        .await
        .map_err(err)?;
    }
    let size_bytes = std::fs::metadata(&dest).map(|m| m.len() as i64).ok();
    let quant = catalog_entry(&name).map(|e| e.quant);
    db.add_model_with_role(
        &NewModelEntry { name, path: dest.to_string_lossy().to_string(), quant, size_bytes },
        "embed",
    )
    .map_err(err)
}

/// Switch what embeds (`EMR-6`, replaces `set_default_embed_model_cmd`):
/// `local:<library id>` for a model on this computer, or a remote source such
/// as `openrouter:openai/text-embedding-3-small@768`. A remote one needs its key
/// and is probed first (`EMR-2a`): a failed probe switches nothing and says why.
/// Everything embedded in the old space is dropped, because the two are not
/// comparable (VEC-4); memory comes back on its own (SEM-2), folders wait for
/// "Read again" (IDX-UI-3). Returns the new space id, with its real size.
#[tauri::command]
pub async fn set_embed_source_cmd(
    mgr: State<'_, RuntimeManager>,
    embed_mgr: State<'_, EmbedManager>,
    index_mgr: State<'_, IndexManager>,
    db: State<'_, Db>,
    source: String,
) -> Cmd<String> {
    let before = current_space_id(&db);
    let label = if let Some(id) = source.strip_prefix("local:") {
        let model = db
            .list_models_by_role("embed")
            .map_err(err)?
            .into_iter()
            .find(|m| m.id == id)
            .ok_or_else(|| err("I don't know that embedding model."))?;
        db.set_default_model(&model.id).map_err(err)?;
        db.set_setting(SOURCE_KEY, "local").map_err(err)?;
        model.name
    } else {
        let mut chosen = Source::parse(&source).ok_or_else(|| err("I don't know that embedding model."))?;
        let wire = resolve_wire(&db, &chosen).map_err(err)?;
        chosen.dims = Some(probe(&mgr.client, &wire).await.map_err(err)?);
        db.set_setting(SOURCE_KEY, &chosen.space_id()).map_err(err)?;
        format!("{} at {}", chosen.model, wire.label)
    };
    let after = current_space_id(&db);
    if after != before {
        // The running engine holds the old model, or is not used any more.
        embed_mgr.stop().await;
        if let (Some((notes, folders)), Some(_)) = (drop_embedded(&db, &index_mgr)?, before) {
            let _ = db.log_activity(
                None,
                "embed",
                &format!(
                    "Switched the embedding model to {label}; {} and {} to embed again",
                    counted(notes, "note"),
                    counted(folders as i64, "folder")
                ),
            );
        }
    }
    Ok(after.unwrap_or_default())
}

/// The embedding models OpenRouter and OpenAI offer (`EMR-5`), for Models.
#[derive(serde::Serialize)]
pub struct EmbedCloudCatalog {
    /// OpenRouter's list (from a day-old cache unless refreshed), then OpenAI's two.
    pub models: Vec<CloudEmbedModel>,
    pub openrouter_key: bool,
    pub openai_key: bool,
    /// Epoch ms of OpenRouter's list. `None` when there is none.
    pub fetched_at: Option<i64>,
    /// Why OpenRouter's list could not be refreshed, if it could not.
    pub error: Option<String>,
    /// The remote source in use, with its size, if one is.
    pub selected: Option<String>,
    /// The person's own servers that are switched on (D3).
    pub servers: Vec<EmbedServer>,
}

/// One of the person's own servers and the embedding models it offers.
#[derive(serde::Serialize)]
pub struct EmbedServer {
    pub id: String,
    pub label: String,
    pub models: Vec<String>,
    /// False when it didn't answer just now.
    pub reachable: bool,
}

#[tauri::command]
pub async fn embed_cloud_catalog_cmd(
    mgr: State<'_, RuntimeManager>,
    db: State<'_, Db>,
    refresh: Option<bool>,
) -> Cmd<EmbedCloudCatalog> {
    let key = crate::cloud::get_key(Provider::OpenRouter);
    let (cache, error) = embeddings::load_catalog(&mgr.client, &db, key.as_deref(), refresh.unwrap_or(false)).await;
    let mut models = cache.as_ref().map(|c| c.models.clone()).unwrap_or_default();
    models.extend(embeddings::openai_models());
    let rows = db.list_local_endpoints().map_err(err)?;
    let client = &mgr.client;
    // At once, so several sleeping servers cost one timeout.
    let servers = futures_util::future::join_all(rows.into_iter().filter(|ep| ep.enabled).map(|ep| async move {
        let found = crate::cloud::endpoints::discover_embedding(client, &ep).await;
        EmbedServer { reachable: found.is_ok(), models: found.unwrap_or_default(), id: ep.id, label: ep.label }
    }))
    .await;
    Ok(EmbedCloudCatalog {
        servers,
        models,
        openrouter_key: key.is_some(),
        openai_key: crate::cloud::has_key(Provider::OpenAi),
        fetched_at: cache.map(|c| c.fetched_at),
        error,
        selected: chosen_remote(&db).map(|s| s.space_id()),
    })
}

/// Delete a downloaded embedding model. Deleting the one in use leaves no
/// model chosen (nothing takes over unasked), and what it embedded goes with it
/// (VEC-4). With a provider or own server in use, its vectors stay.
#[tauri::command]
pub async fn delete_embed_model_cmd(
    embed_mgr: State<'_, EmbedManager>,
    index_mgr: State<'_, IndexManager>,
    db: State<'_, Db>,
    id: String,
) -> Cmd<()> {
    let Some(model) = db.list_models_by_role("embed").map_err(err)?.into_iter().find(|m| m.id == id) else {
        return Ok(());
    };
    // Stop first: on Windows the running engine holds the .gguf open.
    if model.is_default {
        embed_mgr.stop().await;
    }
    let before = current_space_id(&db);
    let failed = std::fs::remove_file(&model.path).is_err_and(|e| e.kind() != std::io::ErrorKind::NotFound);
    db.delete_model(&model.id).map_err(err)?;
    if model.is_default {
        db.clear_default_model("embed").map_err(err)?;
    }
    if current_space_id(&db) != before {
        drop_embedded(&db, &index_mgr)?;
    }
    let _ = db.log_activity(None, "embed", &format!("Removed the embedding model {}", model.name));
    if failed {
        // The row is gone either way; say so rather than leaving a file behind
        // silently (HEAL-3's rule: set aside, then tell the user).
        return Err(PoiesisError::Message(format!(
            "Removed the embedding model, but couldn't delete {} — you can delete it by hand.",
            model.path
        )));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::vectors::NewVector;

    fn piece(kind: &str, scope: &str, key: &str, ix: i64, chars: usize) -> NewVector {
        NewVector {
            owner_kind: kind.into(),
            scope_key: scope.into(),
            ref_key: key.into(),
            chunk_ix: ix,
            text: "x".repeat(chars),
            model: "openai:text-embedding-3-small@768".into(),
            dim: 2,
            vec: vec![1.0, 0.0],
            mtime: None,
        }
    }

    #[test]
    fn a_switch_is_counted_before_it_happens() {
        let db = Db::open_in_memory().unwrap();
        db.set_setting(SOURCE_KEY, "openai:text-embedding-3-small@768").unwrap();
        let empty = switch_impact(&db, Some("openai:text-embedding-3-large")).unwrap();
        assert_eq!((empty.pieces, empty.same_space), (0, false));

        db.insert_vectors(&[
            piece("memory", "global", "a", 0, 35),
            piece("memory", "global", "b", 0, 35),
            piece("episode", "episode", "c1", 0, 35),
            piece("file", "/docs", "/docs/a.md", 0, 350),
            piece("file", "/docs", "/docs/a.md", 1, 350),
            piece("file", "/docs", "/docs/b.md", 0, 350),
        ])
        .unwrap();
        let impact = switch_impact(&db, Some("openai:text-embedding-3-large")).unwrap();
        assert_eq!((impact.notes, impact.pieces, impact.approx_tokens), (2, 6, 330));
        assert_eq!(impact.folders, vec![ImpactFolder { path: "/docs".into(), files: 2, chunks: 3 }]);
        let price = embeddings::openai_models()[1].price_per_mtok.unwrap();
        assert!((impact.approx_usd.unwrap() - 330.0 * price / 1e6).abs() < 1e-12);
        assert!((impact.folders_usd.unwrap() - 300.0 * price / 1e6).abs() < 1e-12);
        // A catalog model that isn't downloaded yet can be asked about; it costs nothing.
        let local = switch_impact(&db, Some("local:bge-small-en-v1.5")).unwrap();
        assert_eq!((local.same_space, local.approx_usd), (false, None));
        assert!(switch_impact(&db, Some("local:no-such-model")).is_err());
    }

    /// `EMR-2`: a provider's tokens appear in Usage; an own server costs nothing
    /// and gets no row.
    #[tokio::test]
    async fn a_provider_call_writes_a_usage_row_and_an_own_server_none() {
        use crate::cloud::embeddings::tests::{serve, vectors};
        let dir = tempfile::tempdir().unwrap();
        let mgr = RuntimeManager::new(dir.path().to_path_buf());
        let embed_mgr = EmbedManager::new();
        let db = Db::open_in_memory().unwrap();
        for (hosted, rows) in [(false, 0), (true, 1)] {
            let (base_url, seen) = serve(vec![(200, vectors(2, 4))]).await;
            let target = EmbedTarget {
                space_id: "openai:text-embedding-3-small@4".into(),
                spec: EmbedSpec::default(),
                backend: Backend::Remote {
                    wire: Wire {
                        base_url,
                        key: None,
                        model: "text-embedding-3-small".into(),
                        dimensions: Some(4),
                        provider: None,
                        label: "OpenAI".into(),
                    },
                    dims: Some(4),
                    hosted,
                },
            };
            let inputs = [EmbedInput::query("one"), EmbedInput::query("two")];
            embed_with(&mgr, &embed_mgr, &db, &target, &inputs).await.unwrap();
            seen.await.unwrap();
            assert_eq!(db.usage_rows_in("").unwrap().len(), rows);
        }
        let row = db.usage_rows_in("").unwrap().remove(0);
        assert!(row.run_id.starts_with("embed:"), "{}", row.run_id);
        assert_eq!(
            (row.model_name.as_str(), row.provenance.as_str(), row.prompt_tokens),
            ("openai:text-embedding-3-small@4", "cloud", 14)
        );
    }

    /// `EMR-UI-5`: the offer names the model setting up takes, which is the
    /// first one whose file is still there, not merely the first listed.
    #[test]
    fn the_model_on_disk_is_one_whose_file_is_there() {
        let db = Db::open_in_memory().unwrap();
        let dir = tempfile::tempdir().unwrap();
        let there = dir.path().join("bge.gguf");
        std::fs::write(&there, b"gguf").unwrap();
        for (name, path) in [("gone", dir.path().join("gone.gguf")), ("bge-small-en-v1.5", there)] {
            let entry = NewModelEntry { name: name.into(), path: path.to_string_lossy().into(), quant: None, size_bytes: None };
            db.add_model_with_role(&entry, "embed").unwrap();
        }
        assert_eq!(model_on_disk(&db).unwrap().map(|m| m.name).as_deref(), Some("bge-small-en-v1.5"));
    }

    #[test]
    fn choosing_what_is_in_use_is_the_same_space() {
        let db = Db::open_in_memory().unwrap();
        db.set_setting(SOURCE_KEY, "openai:text-embedding-3-small@768").unwrap();
        // 768 is what would be asked for when no size is named (D2).
        assert!(is_current(&db, Some("openai:text-embedding-3-small")).unwrap());
        assert!(!is_current(&db, Some("openai:text-embedding-3-small@1536")).unwrap());
        db.set_setting(SOURCE_KEY, "endpoint:ep-1:nomic-embed-text@768").unwrap();
        assert!(is_current(&db, Some("endpoint:ep-1:nomic-embed-text")).unwrap());
        assert!(!is_current(&db, Some("endpoint:ep-1:bge-m3")).unwrap());
        assert!(!is_current(&db, None).unwrap());
    }
}
