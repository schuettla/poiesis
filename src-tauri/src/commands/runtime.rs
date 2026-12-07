//! Runtime subsystem commands (Phase 1): hardware survey, runtime provisioning,
//! engine lifecycle, and streamed chat completions.

use std::path::{Path, PathBuf};

use tauri::ipc::Channel;
use tauri::State;

use crate::agent::fleet::Fleet;
use crate::db::Db;
use crate::runtime::download::{
    download_with_resume, find_server_binary, resolve_asset, unpack_archive, DownloadProgress,
};
use crate::runtime::hardware::{detect_hardware, detect_hardware_cached, HardwareProfile};
use crate::runtime::manifest::{select_runtime, Backend, RuntimeSelection, PINNED_BUILD_TAG};
use crate::runtime::process::{EngineConfig, EngineStatus};
use crate::runtime::proxy::{stream_completion, StreamEvent};
use crate::runtime::window::load_seeing;
use crate::runtime::{DecideManager, EmbedManager, RerankManager, RuntimeManager};
use crate::PoiesisError;

type Cmd<T> = Result<T, PoiesisError>;

fn err<E: std::fmt::Display>(e: E) -> PoiesisError {
    PoiesisError::Message(e.to_string())
}

/// Settings key holding the user's manual backend override (§7.3.3 step 5).
const BACKEND_OVERRIDE_KEY: &str = "runtime_backend_override";

/// Read a valid backend override from settings, if one is set and still
/// applicable to this machine's recommended selection.
fn backend_override(db: &Db, selection: &RuntimeSelection) -> Option<Backend> {
    db.get_setting(BACKEND_OVERRIDE_KEY)
        .ok()
        .flatten()
        .and_then(|s| Backend::from_kebab(&s))
        .filter(|b| *b == selection.backend || selection.alternates.contains(b))
}

/// The recommended selection for `profile` plus the backend actually in effect
/// (the override when valid, otherwise the recommendation).
pub(crate) fn active_selection(profile: &HardwareProfile, db: &Db) -> (RuntimeSelection, Backend) {
    let selection = select_runtime(profile);
    let active = backend_override(db, &selection).unwrap_or(selection.backend);
    (selection, active)
}

/// Provision a specific backend's `llama-server` into a per-backend directory
/// (`runtimes/<build>/<backend>`), idempotently. Downloads + unpacks the engine
/// (and the CUDA DLL package when applicable). Returns the server binary path.
async fn provision_backend(
    mgr: &RuntimeManager,
    backend: Backend,
    build_tag: &str,
    on_progress: &Channel<DownloadProgress>,
) -> Cmd<PathBuf> {
    let target_dir = mgr.runtimes_dir().join(build_tag).join(backend.kebab());
    if let Some(bin) = find_server_binary(&target_dir) {
        return Ok(bin);
    }

    let asset = resolve_asset(
        &mgr.client,
        build_tag,
        Backend::ENGINE_PREFIX,
        &backend.asset_keywords(),
    )
    .await
    .map_err(err)?;
    let archive_path = target_dir.join(&asset.name);
    download_with_resume(
        &mgr.client,
        &asset.url,
        &archive_path,
        "Getting the engine ready",
        |p| {
            let _ = on_progress.send(p);
        },
    )
    .await
    .map_err(err)?;
    unpack_archive(&archive_path, &target_dir).map_err(err)?;
    // The zip is dead weight once unpacked — a few hundred MB per backend, and
    // resuming a download that already finished is not a thing we need.
    let _ = std::fs::remove_file(&archive_path);

    // NVIDIA backends also need the separate CUDA runtime DLL package.
    if let Some(cudart_kw) = backend.cudart_keywords() {
        if let Ok(cudart) =
            resolve_asset(&mgr.client, build_tag, Backend::CUDART_PREFIX, &cudart_kw).await
        {
            let cudart_archive = target_dir.join(&cudart.name);
            download_with_resume(
                &mgr.client,
                &cudart.url,
                &cudart_archive,
                "Getting GPU support files",
                |p| {
                    let _ = on_progress.send(p);
                },
            )
            .await
            .map_err(err)?;
            unpack_archive(&cudart_archive, &target_dir).map_err(err)?;
            let _ = std::fs::remove_file(&cudart_archive);
        }
    }

    find_server_binary(&target_dir)
        .ok_or_else(|| PoiesisError::Message("engine binary not found after extraction".into()))
}

/// Provision whichever backend is in effect for this machine (override-aware).
pub(crate) async fn provision_active(
    mgr: &RuntimeManager,
    db: &Db,
    on_progress: &Channel<DownloadProgress>,
) -> Cmd<PathBuf> {
    let profile = tauri::async_runtime::spawn_blocking(detect_hardware)
        .await
        .map_err(err)?;
    let (selection, backend) = active_selection(&profile, db);
    provision_backend(mgr, backend, &selection.build_tag, on_progress).await
}

/// Survey the machine (MKT-4 input, §7.3.3). Cheap; called on first run and on
/// demand from Settings.
#[tauri::command]
pub async fn detect_hardware_cmd() -> Cmd<HardwareProfile> {
    // Detection shells out to system tools; run it off the async reactor.
    tauri::async_runtime::spawn_blocking(detect_hardware)
        .await
        .map_err(err)
}

/// Recommend the backend for this machine (§7.3.2), with a plain-language reason.
#[tauri::command]
pub async fn recommend_runtime_cmd() -> Cmd<RuntimeSelection> {
    let profile = tauri::async_runtime::spawn_blocking(detect_hardware)
        .await
        .map_err(err)?;
    Ok(select_runtime(&profile))
}

/// Current engine status (used for readiness gating in the UI).
#[tauri::command]
pub async fn runtime_status_cmd(mgr: State<'_, RuntimeManager>) -> Cmd<EngineStatus> {
    Ok(mgr.status().await)
}

/// Ensure the in-effect `llama-server` runtime is provisioned; returns the path
/// to the server binary. Streams download progress to the UI (§5.4.1).
#[tauri::command]
pub async fn ensure_runtime_cmd(
    mgr: State<'_, RuntimeManager>,
    db: State<'_, Db>,
    on_progress: Channel<DownloadProgress>,
) -> Cmd<String> {
    let bin = provision_active(&mgr, &db, &on_progress).await?;
    Ok(bin.to_string_lossy().to_string())
}

/// Load `model_path` with the window it should have (`TIER-2`) and keep it alive.
///
/// An explicit `asked` window wins, as it always did. Otherwise the window is the
/// user's own choice for this model if they made one, else what the model was
/// trained for as far as this PC's memory allows. Unless the user chose it, a
/// start that dies is tried again with half the window before the error is shown;
/// the window that loaded is the one the manager remembers, so a watchdog restart
/// does not repeat the failure.
#[allow(clippy::too_many_arguments)]
async fn load_with_window(
    app: tauri::AppHandle,
    mgr: &RuntimeManager,
    db: &Db,
    others: &(&EmbedManager, &RerankManager, &DecideManager),
    server_binary: PathBuf,
    model_path: PathBuf,
    asked: Option<u32>,
    n_gpu_layers: u32,
) -> Cmd<EngineStatus> {
    let hw = tauri::async_runtime::spawn_blocking(detect_hardware_cached).await.map_err(err)?;
    let entry = db.find_model_by_path(&model_path.to_string_lossy()).map_err(err)?;
    // `EYE-9`: the model's vision file, if it has one that is still there.
    let eyes = entry.as_ref().filter(|e| e.vision).and_then(|e| e.mmproj_path.as_ref()).map(PathBuf::from);
    let (window, shrink) = match (asked, entry) {
        (Some(n), _) => (n, false),
        (None, Some(entry)) => {
            let resident = super::models::residents(others.0, others.1, others.2);
            let w = super::models::local_window(db, &hw, &entry, &resident);
            (w.window, w.set.is_none())
        }
        // Not in the library (loaded by path): nothing to read it against.
        (None, None) => (crate::runtime::window::DEFAULT_WINDOW, false),
    };
    let (status, without_eyes) = load_seeing(eyes, window, shrink, |ctx_size, mmproj| {
        let config = EngineConfig {
            server_binary: server_binary.clone(),
            model_path: model_path.clone(),
            ctx_size,
            n_gpu_layers,
            extra_args: Vec::new(),
            mmproj,
        };
        async move { mgr.load_model(config).await }
    })
    .await
    .map_err(err)?;
    mgr.note_vision_failed(&model_path, without_eyes);
    // From here the engine keeps itself alive (HEAL-1).
    crate::runtime::watchdog::spawn(app, mgr.generation());
    Ok(status)
}

/// `PAR-4`: may the engine be given `wanted` now (`None`: be stopped)? Never under a live run
/// that works on it. `Ok(true)`: that run has what is wanted already, so leave the engine as it
/// is. `Ok(false)`: nothing works on it, so go ahead. `Err` is for the person.
fn swap_check(fleet: &Fleet, db: &Db, loaded: Option<&Path>, wanted: Option<&Path>) -> Result<bool, String> {
    let Some(run) = fleet.local_run() else { return Ok(false) };
    if wanted.is_some() && wanted == loaded {
        return Ok(true);
    }
    let chat = db.get_conversation(&run.chat).ok().flatten().map_or_else(|| "another chat".to_string(), |c| c.title);
    let then = match wanted {
        Some(_) => "Your message is kept: send it when that one is done, or pick a cloud model.",
        None => "Stop that chat first, or wait until it is done.",
    };
    Err(format!("The local model is working in \"{chat}\". {then}"))
}

/// Load a model into the engine and block until ready (§7.4). Spawns the engine
/// (provisioning the runtime first if necessary).
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn load_model_cmd(
    app: tauri::AppHandle,
    mgr: State<'_, RuntimeManager>,
    db: State<'_, Db>,
    embed: State<'_, EmbedManager>,
    rerank: State<'_, RerankManager>,
    decide: State<'_, DecideManager>,
    fleet: State<'_, Fleet>,
    model_path: String,
    ctx_size: Option<u32>,
    n_gpu_layers: Option<u32>,
    on_progress: Channel<DownloadProgress>,
) -> Cmd<EngineStatus> {
    let server_binary = provision_active(&mgr, &db, &on_progress).await?;
    // Asked right before the swap, so a run that started during a download counts too.
    let loaded = mgr.engine_model_path().await;
    if swap_check(&fleet, &db, loaded.as_deref(), Some(Path::new(&model_path))).map_err(err)? {
        return Ok(mgr.status().await);
    }
    load_with_window(
        app,
        &mgr,
        &db,
        &(&*embed, &*rerank, &*decide),
        server_binary,
        PathBuf::from(model_path),
        ctx_size,
        n_gpu_layers.unwrap_or(999), // offload all by default; engine clamps
    )
    .await
}

/// One selectable backend in the engine view, with its install + recommend state.
#[derive(serde::Serialize)]
pub struct BackendOption {
    backend: Backend,
    label: String,
    recommended: bool,
    installed: bool,
}

/// Everything the Engine view needs: hardware, the recommended + active backend,
/// install state, the running engine, and the selectable backend options.
#[derive(serde::Serialize)]
pub struct RuntimeOverview {
    hardware: HardwareProfile,
    recommended: RuntimeSelection,
    active_backend: Backend,
    override_backend: Option<Backend>,
    installed: bool,
    install_path: Option<String>,
    engine: EngineStatus,
    options: Vec<BackendOption>,
}

/// Snapshot of runtime + engine state for the Engine view.
#[tauri::command]
pub async fn runtime_overview_cmd(
    mgr: State<'_, RuntimeManager>,
    db: State<'_, Db>,
) -> Cmd<RuntimeOverview> {
    let profile = tauri::async_runtime::spawn_blocking(detect_hardware)
        .await
        .map_err(err)?;
    let selection = select_runtime(&profile);
    let override_backend = backend_override(&db, &selection);
    let active = override_backend.unwrap_or(selection.backend);

    let installed_dir = |b: Backend| mgr.runtimes_dir().join(&selection.build_tag).join(b.kebab());
    let active_bin = find_server_binary(&installed_dir(active));

    // The recommendation first, then its alternates (de-duplicated).
    let mut order = vec![selection.backend];
    for a in &selection.alternates {
        if !order.contains(a) {
            order.push(*a);
        }
    }
    let options = order
        .iter()
        .map(|b| BackendOption {
            backend: *b,
            label: b.label().to_string(),
            recommended: *b == selection.backend,
            installed: find_server_binary(&installed_dir(*b)).is_some(),
        })
        .collect();

    Ok(RuntimeOverview {
        hardware: profile,
        recommended: selection,
        active_backend: active,
        override_backend,
        installed: active_bin.is_some(),
        install_path: active_bin.map(|p| p.to_string_lossy().to_string()),
        engine: mgr.status().await,
        options,
    })
}

/// Set (or clear, when `backend` is `None`) the manual backend override
/// (§7.3.3 step 5). Takes effect on the next engine start.
#[tauri::command]
pub async fn set_backend_override_cmd(db: State<'_, Db>, backend: Option<String>) -> Cmd<()> {
    match backend {
        Some(s) => {
            let b = Backend::from_kebab(&s)
                .ok_or_else(|| PoiesisError::Message(format!("Unknown backend '{s}'.")))?;
            db.set_setting(BACKEND_OVERRIDE_KEY, b.kebab()).map_err(err)
        }
        None => db.set_setting(BACKEND_OVERRIDE_KEY, "").map_err(err),
    }
}

/// Start the engine on the default (or first available) library model, from the
/// Engine view. Provisions the runtime first if needed.
#[tauri::command]
pub async fn start_engine_cmd(
    app: tauri::AppHandle,
    mgr: State<'_, RuntimeManager>,
    db: State<'_, Db>,
    embed: State<'_, EmbedManager>,
    rerank: State<'_, RerankManager>,
    decide: State<'_, DecideManager>,
    fleet: State<'_, Fleet>,
    on_progress: Channel<DownloadProgress>,
) -> Cmd<EngineStatus> {
    let model = db
        .default_model()
        .map_err(err)?
        .or_else(|| db.list_models().ok().and_then(|m| m.into_iter().next()))
        .ok_or_else(|| {
            PoiesisError::Message("No model in your library yet. Download one from Models first.".into())
        })?;
    let server_binary = provision_active(&mgr, &db, &on_progress).await?;
    let loaded = mgr.engine_model_path().await;
    if swap_check(&fleet, &db, loaded.as_deref(), Some(Path::new(&model.path))).map_err(err)? {
        return Ok(mgr.status().await);
    }
    load_with_window(
        app,
        &mgr,
        &db,
        &(&*embed, &*rerank, &*decide),
        server_binary,
        PathBuf::from(model.path),
        None,
        999,
    )
    .await
}

/// Information about an available upstream engine update (§7.3, D-4: pinned
/// build, surfaced as an *available* update rather than auto-applied).
#[derive(serde::Serialize)]
pub struct UpdateInfo {
    current: String,
    latest: String,
    update_available: bool,
}

/// Check whether a newer upstream llama.cpp build exists than our pinned one.
#[tauri::command]
pub async fn check_runtime_update_cmd(mgr: State<'_, RuntimeManager>) -> Cmd<UpdateInfo> {
    #[derive(serde::Deserialize)]
    struct Release {
        tag_name: String,
    }
    let release: Release = mgr
        .client
        .get("https://api.github.com/repos/ggml-org/llama.cpp/releases/latest")
        .header("Accept", "application/vnd.github+json")
        .send()
        .await
        .map_err(err)?
        .error_for_status()
        .map_err(err)?
        .json()
        .await
        .map_err(err)?;
    Ok(UpdateInfo {
        update_available: release.tag_name != PINNED_BUILD_TAG,
        current: PINNED_BUILD_TAG.to_string(),
        latest: release.tag_name,
    })
}

/// Stop the running engine and release VRAM.
#[tauri::command]
pub async fn stop_engine_cmd(mgr: State<'_, RuntimeManager>, db: State<'_, Db>, fleet: State<'_, Fleet>) -> Cmd<()> {
    swap_check(&fleet, &db, None, None).map_err(err)?;
    mgr.stop().await;
    Ok(())
}

/// Context window of the loaded local engine, or `null` when none is loaded
/// (CTX-1). The frontend budgets turns against this so llama.cpp never has to
/// truncate from the front — which would eat the system prompt.
#[tauri::command]
pub async fn get_context_budget_cmd(mgr: State<'_, RuntimeManager>) -> Cmd<Option<u32>> {
    Ok(mgr.engine_ctx_size().await)
}

/// A single chat message in the OpenAI-compatible shape.
#[derive(serde::Deserialize)]
pub struct ChatMessage {
    pub role: String,
    pub content: String,
}

/// Stream a completion from the loaded local engine to the UI via `on_event`
/// (CHT-2). Cancellable via `stop_chat_cmd`.
#[tauri::command]
pub async fn chat_cmd(
    mgr: State<'_, RuntimeManager>,
    messages: Vec<ChatMessage>,
    temperature: Option<f32>,
    on_event: Channel<StreamEvent>,
) -> Cmd<()> {
    let Some((base_url, token)) = mgr.engine_endpoint().await else {
        return Err(PoiesisError::Message(
            "No model is loaded yet. Pick a model to get started.".into(),
        ));
    };

    let body = serde_json::json!({
        "messages": messages
            .iter()
            .map(|m| serde_json::json!({ "role": m.role, "content": m.content }))
            .collect::<Vec<_>>(),
        "temperature": temperature.unwrap_or(0.7),
        "stream": true,
    });

    let cancel = mgr.new_cancel();
    stream_completion(&mgr.client, &base_url, Some(&token), body, cancel, |evt| {
        let _ = on_event.send(evt);
    })
    .await
    .map_err(err)
}

/// The Stop control of one chat.
///
/// `PAR-1`: that chat's run and the helpers it waits for. Other chats carry on.
/// `cancel_active` stays for the plain-chat stream, which never registers a run.
#[tauri::command]
pub fn stop_chat_cmd(mgr: State<'_, RuntimeManager>, fleet: State<'_, Fleet>, conversation_id: String) {
    mgr.cancel_active();
    fleet.stop_chat(&conversation_id);
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::runtime::proxy::CancelFlag;

    /// `PAR-4`: the engine is never swapped or stopped under a live run on it. Asking for the
    /// model it has already is nothing to do.
    #[test]
    fn the_engine_is_not_swapped_under_a_live_local_run() {
        let db = Db::open_in_memory().unwrap();
        let chat = db.create_conversation("Fix the login", None, false).unwrap().id;
        let fleet = Fleet::new();
        let (loaded, other) = (Path::new("a.gguf"), Path::new("b.gguf"));
        // A run in the cloud holds nothing up.
        fleet.open(&chat, CancelFlag::new(), None, 0, false);
        assert_eq!(swap_check(&fleet, &db, Some(loaded), Some(other)), Ok(false));
        assert_eq!(swap_check(&fleet, &db, Some(loaded), None), Ok(false));

        let run = fleet.open(&chat, CancelFlag::new(), None, 0, true);
        assert_eq!(
            swap_check(&fleet, &db, Some(loaded), Some(other)),
            Err("The local model is working in \"Fix the login\". Your message is kept: send it when that one is done, or pick a cloud model.".to_string())
        );
        assert_eq!(
            swap_check(&fleet, &db, Some(loaded), None),
            Err("The local model is working in \"Fix the login\". Stop that chat first, or wait until it is done.".to_string())
        );
        assert_eq!(swap_check(&fleet, &db, Some(loaded), Some(loaded)), Ok(true), "already loaded: left alone");
        // An engine that is gone is not "already loaded".
        assert!(swap_check(&fleet, &db, None, Some(loaded)).is_err());

        fleet.close(&run.id);
        assert_eq!(swap_check(&fleet, &db, Some(loaded), Some(other)), Ok(false));
    }
}
