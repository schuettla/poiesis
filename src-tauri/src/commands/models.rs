//! Marketplace + library commands (Phase 3, MKT-1..6).

use std::path::{Path, PathBuf};

use tauri::ipc::Channel;
use tauri::State;

use crate::db::{Db, ModelEntry, NewModelEntry};
use crate::marketplace::{
    catalog::{estimate_speed, CatalogModel},
    github, huggingface, recommended_catalog, retired_vision_file,
};
use crate::runtime::download::{download_with_resume, DownloadProgress};
use crate::agent::tier::{self, ModelTier};
use crate::runtime::gguf::{self, GgufMeta};
use crate::runtime::hardware::{classify_fit, detect_hardware, detect_hardware_cached, Fit, HardwareProfile};
use crate::runtime::window::{choose_window, Resident};
use crate::runtime::{DecideManager, EmbedManager, RerankManager, RuntimeManager};
use crate::PoiesisError;

type Cmd<T> = Result<T, PoiesisError>;

fn err<E: std::fmt::Display>(e: E) -> PoiesisError {
    PoiesisError::Message(e.to_string())
}

/// A catalog model paired with its fit verdict + speed estimate (MKT-2, MKT-4).
#[derive(serde::Serialize)]
pub struct CatalogEntry {
    #[serde(flatten)]
    model: CatalogModel,
    fit: Fit,
    speed: String,
}

async fn with_fit(models: Vec<CatalogModel>) -> Cmd<Vec<CatalogEntry>> {
    let hw = tauri::async_runtime::spawn_blocking(detect_hardware)
        .await
        .map_err(err)?;
    Ok(fit_on(models, &hw))
}

fn fit_on(models: Vec<CatalogModel>, hw: &HardwareProfile) -> Vec<CatalogEntry> {
    models
        .into_iter()
        .map(|m| {
            // `EYE-9`: the vision file sits in memory next to the weights.
            let fit = classify_fit(m.size_mb + m.mmproj_mb, hw);
            let speed = estimate_speed(m.size_mb, fit);
            CatalogEntry { model: m, fit, speed }
        })
        .collect()
}

/// Best for this machine first. What runs great keeps the catalog's order, strongest
/// first. Past that, smaller is better: it is less slow, or closer to fitting.
fn rank_for_machine(entries: &mut [CatalogEntry]) {
    entries.sort_by_key(|e| match e.fit {
        Fit::Great => (0, 0),
        Fit::Slow => (1, e.model.size_mb + e.model.mmproj_mb),
        Fit::WontFit => (2, e.model.size_mb + e.model.mmproj_mb),
    });
}

/// Curated "recommended" models with fit badges (D-5, §5.4.2), best for this
/// machine first. The first-run screens download the first one that fits.
#[tauri::command]
pub async fn recommended_catalog_cmd() -> Cmd<Vec<CatalogEntry>> {
    let mut entries = with_fit(recommended_catalog()).await?;
    rank_for_machine(&mut entries);
    Ok(entries)
}

/// Search Hugging Face for GGUF models (MKT-1).
#[tauri::command]
pub async fn search_huggingface_cmd(
    mgr: State<'_, RuntimeManager>,
    query: String,
) -> Cmd<Vec<huggingface::HfModelSummary>> {
    huggingface::search_models(&mgr.client, &query, 20)
        .await
        .map_err(err)
}

/// List a Hugging Face repo's GGUF files with sizes + fit (MKT-2, MKT-6).
#[tauri::command]
pub async fn list_repo_files_cmd(
    mgr: State<'_, RuntimeManager>,
    repo: String,
) -> Cmd<Vec<CatalogEntry>> {
    let models = huggingface::list_gguf_files(&mgr.client, &repo)
        .await
        .map_err(err)?;
    with_fit(models).await
}

/// List GGUF assets from a GitHub repo's releases with fit (MKT-1, both sources).
#[tauri::command]
pub async fn list_github_models_cmd(
    mgr: State<'_, RuntimeManager>,
    owner_repo: String,
) -> Cmd<Vec<CatalogEntry>> {
    let models = github::list_release_models(&mgr.client, &owner_repo)
        .await
        .map_err(err)?;
    with_fit(models).await
}

fn filename_from_url(url: &str, fallback: &str) -> String {
    url.split('?')
        .next()
        .and_then(|u| u.rsplit('/').next())
        .filter(|n| n.to_ascii_lowercase().ends_with(".gguf"))
        .map(|s| s.to_string())
        .unwrap_or_else(|| format!("{fallback}.gguf"))
}

/// Download a GGUF (from the catalog or a user-supplied URL) into the local
/// library with resume support + progress, then register it (MKT-3, MKT-5, MKT-6).
/// `EYE-10`: a model that can see gets its vision file with it.
#[tauri::command]
pub async fn download_model_cmd(
    mgr: State<'_, RuntimeManager>,
    db: State<'_, Db>,
    url: String,
    name: String,
    quant: Option<String>,
    mmproj_url: Option<String>,
    on_progress: Channel<DownloadProgress>,
) -> Cmd<ModelEntry> {
    let filename = filename_from_url(&url, &name.replace(' ', "-"));
    let dest = mgr.models_dir().join(&filename);

    // Serialize concurrent requests for the same destination (e.g. the model
    // view is left mid-download, the user comes back and clicks "Download"
    // again) so two streams never write to the same file at once.
    let _guard = mgr.lock_download(&dest).await;

    let entry = fetch_model(&mgr, &db, &url, &dest, name, quant, &on_progress).await?;
    match mmproj_url {
        Some(eyes) if !entry.vision => Ok(add_eyes(&mgr, &db, entry, &eyes, &on_progress).await),
        _ => Ok(entry),
    }
}

async fn fetch_model(
    mgr: &RuntimeManager,
    db: &Db,
    url: &str,
    dest: &Path,
    name: String,
    quant: Option<String>,
    on_progress: &Channel<DownloadProgress>,
) -> Cmd<ModelEntry> {
    let dest_str = dest.to_string_lossy().to_string();

    // Already registered by an earlier call — the common case for a repeat
    // click once the first request finished in the background. Registering it
    // again would add a duplicate row for the same file.
    let existing = db.find_model_by_path(&dest_str).map_err(err)?;
    if let Some(entry) = &existing {
        let on_disk = std::fs::metadata(dest).map(|m| m.len() as i64).ok();
        match (on_disk, entry.size_bytes) {
            // Registered and the bytes match what was recorded — nothing to do.
            (Some(a), Some(b)) if a == b => return Ok(entry.clone()),
            // The file is there but its size was never recorded, so there is
            // nothing to contradict it. Deleting on a mere unknown would throw
            // away a good download.
            (Some(_), None) => return Ok(entry.clone()),
            // Recorded as a different size: half-written, or corrupted by the
            // very concurrent-download bug this guard exists to prevent.
            // Resuming would append onto bytes we can't vouch for.
            (Some(_), Some(_)) => {
                let _ = std::fs::remove_file(dest);
            }
            // Gone from disk entirely — just fetch it again.
            (None, _) => {}
        }
    }

    download_with_resume(&mgr.client, url, dest, "Getting your model ready", |p| {
        let _ = on_progress.send(p);
    })
    .await
    .map_err(err)?;

    let size_bytes = std::fs::metadata(dest).map(|m| m.len() as i64).ok();
    if let Some(entry) = existing {
        // Repairing a row that already names this file — update it in place
        // rather than adding a second one beside it.
        db.set_model_size(&entry.id, size_bytes).map_err(err)?;
        return Ok(ModelEntry { size_bytes, ..entry });
    }
    db.add_model(&NewModelEntry { name, path: dest_str, quant, size_bytes }).map_err(err)
}

/// The name a downloaded vision file is kept under. Many repos call theirs
/// `mmproj-F16.gguf`, so a Hugging Face one carries its repo's name.
fn vision_filename(url: &str) -> String {
    let file = filename_from_url(url, "mmproj");
    let repo = url
        .strip_prefix("https://huggingface.co/")
        .and_then(|rest| rest.split_once("/resolve/"))
        .map(|(repo, _)| repo.replace('/', "-"));
    match repo {
        Some(repo) => format!("{repo}-{file}"),
        None => file,
    }
}

/// `EYE-10`: fetch the model's vision file and write it on the row. A failure here
/// leaves a model that works and cannot see, so it is not an error of the download.
async fn add_eyes(
    mgr: &RuntimeManager,
    db: &Db,
    entry: ModelEntry,
    url: &str,
    on_progress: &Channel<DownloadProgress>,
) -> ModelEntry {
    let dest = mgr.models_dir().join(vision_filename(url));
    let _guard = mgr.lock_download(&dest).await;
    // Fetched under another name first, so a file under `dest` is always a whole one:
    // asking the server to resume a finished file is an error.
    if !dest.is_file() {
        let part = dest.with_extension("gguf.part");
        let fetched = download_with_resume(&mgr.client, url, &part, "Getting its eyes ready", |p| {
            let _ = on_progress.send(p);
        })
        .await;
        if let Err(why) = fetched.map_err(|e| e.to_string()).and_then(|_| std::fs::rename(&part, &dest).map_err(|e| e.to_string())) {
            eprintln!("[models] the vision file of {} did not arrive: {why}", entry.name);
            return entry;
        }
    }
    if !gguf::is_vision_file(&dest) {
        eprintln!("[models] the vision file of {} is not one", entry.name);
        let _ = std::fs::remove_file(&dest);
        return entry;
    }
    if db.set_model_vision_file(&entry.id, Some(&dest.to_string_lossy())).is_err() {
        return entry;
    }
    db.get_model(&entry.id).ok().flatten().unwrap_or(entry)
}

/// The vision file that came with an imported model: the only `mmproj*.gguf` in its
/// folder, which is how LM Studio and others lay them out. Two or more is a guess,
/// so none is taken.
fn vision_file_beside(model: &Path) -> Option<PathBuf> {
    let mut found = std::fs::read_dir(model.parent()?)
        .ok()?
        .flatten()
        .map(|e| e.path())
        .filter(|p| {
            let name = p.file_name().and_then(|n| n.to_str()).unwrap_or("").to_ascii_lowercase();
            name.starts_with("mmproj") && name.ends_with(".gguf") && p != model
        });
    let first = found.next()?;
    (found.next().is_none() && gguf::is_vision_file(&first)).then_some(first)
}

/// Add a model already on disk by its file path (MKT-6 local import).
#[tauri::command]
pub fn add_local_model_cmd(
    db: State<'_, Db>,
    path: String,
    name: String,
    quant: Option<String>,
) -> Cmd<ModelEntry> {
    let size_bytes = std::fs::metadata(&path).map(|m| m.len() as i64).ok();
    let eyes = vision_file_beside(Path::new(&path));
    let entry = db.add_model(&NewModelEntry { name, path, quant, size_bytes }).map_err(err)?;
    let Some(eyes) = eyes else { return Ok(entry) };
    db.set_model_vision_file(&entry.id, Some(&eyes.to_string_lossy())).map_err(err)?;
    Ok(db.get_model(&entry.id).map_err(err)?.unwrap_or(entry))
}

/// `EYE-10`: give a library model a vision file the person picked, or unlink it
/// (`None`; the file stays). It takes effect the next time the model loads.
#[tauri::command]
pub fn set_model_vision_file_cmd(
    mgr: State<'_, RuntimeManager>,
    db: State<'_, Db>,
    id: String,
    path: Option<String>,
) -> Cmd<ModelEntry> {
    let gone = || PoiesisError::Message("That model is no longer in your library.".into());
    let entry = db.get_model(&id).map_err(err)?.ok_or_else(gone)?;
    if path.as_deref().is_some_and(|p| !gguf::is_vision_file(Path::new(p))) {
        return Err(PoiesisError::Message(
            "That isn't a vision file. Look for a .gguf with \"mmproj\" in its name.".into(),
        ));
    }
    db.set_model_vision_file(&id, path.as_deref()).map_err(err)?;
    mgr.note_vision_failed(Path::new(&entry.path), false);
    db.get_model(&id).map_err(err)?.ok_or_else(gone)
}

/// `EYE-10`: a curated model downloaded before vision files came with it gets its
/// own now, as a fresh download would. The window starts this by itself.
#[tauri::command]
pub async fn fetch_vision_file_cmd(
    mgr: State<'_, RuntimeManager>,
    db: State<'_, Db>,
    id: String,
    on_progress: Channel<DownloadProgress>,
) -> Cmd<ModelEntry> {
    let entry = db
        .get_model(&id)
        .map_err(err)?
        .ok_or_else(|| PoiesisError::Message("That model is no longer in your library.".into()))?;
    if entry.vision {
        return Ok(entry);
    }
    let (url, _) = curated_vision_file(&recommended_catalog(), &entry)
        .ok_or_else(|| PoiesisError::Message("I don't know a vision file for this model.".into()))?;
    let after = add_eyes(&mgr, &db, entry, &url, &on_progress).await;
    if !after.vision {
        return Err(PoiesisError::Message("Its vision file didn't download. I'll try again next time.".into()));
    }
    Ok(after)
}

/// The other local servers' models that are in memory right now, which a chat
/// model has to share the card or the RAM with (`TIER-2`).
pub(crate) fn residents(embed: &EmbedManager, rerank: &RerankManager, decide: &DecideManager) -> Vec<Resident> {
    let size = |p: &std::path::Path| std::fs::metadata(p).map(|m| m.len()).unwrap_or(0);
    let mut out = Vec::new();
    // The embedding and rerank engines are CPU-only by design.
    for path in [embed.running_model(), rerank.running_model()].into_iter().flatten() {
        out.push(Resident { bytes: size(&path), on_gpu: false });
    }
    if let Some((path, on_gpu)) = decide.running_model() {
        out.push(Resident { bytes: size(&path), on_gpu });
    }
    out
}

/// What the file says about itself and the window it would load with.
pub(crate) struct LocalWindow {
    pub meta: Option<GgufMeta>,
    /// What `choose_window` gives with no choice made by the user.
    pub auto: u32,
    /// The user's own choice for this model, if they made one.
    pub set: Option<u32>,
    /// What it loads with: the user's choice, else `auto`.
    pub window: u32,
}

pub(crate) fn local_window(
    db: &Db,
    hw: &HardwareProfile,
    entry: &ModelEntry,
    others: &[Resident],
) -> LocalWindow {
    let path = std::path::Path::new(&entry.path);
    let meta = gguf::read_header(path);
    let bytes = std::fs::metadata(path).map(|m| m.len()).ok().or(entry.size_bytes.map(|n| n.max(0) as u64)).unwrap_or(0);
    // `EYE-9`: the vision file takes memory like more weights.
    let eyes = entry.mmproj_path.as_deref().and_then(|p| std::fs::metadata(p).ok()).map_or(0, |m| m.len());
    let bytes = bytes + eyes;
    let auto = choose_window(meta.as_ref(), hw, bytes, others, None);
    let set = tier::ctx_override(db, &entry.id);
    let window = set.map_or(auto, |_| choose_window(meta.as_ref(), hw, bytes, others, set));
    LocalWindow { meta, auto, set, window }
}

/// A library model with what the window needs to show it: how much it was
/// trained for, what it will load with, and the tier a turn on it runs at
/// (`TIER-2b`, `TIER-3`). Worked out on the way out; nothing is stored.
#[derive(serde::Serialize)]
pub struct ModelListing {
    #[serde(flatten)]
    entry: ModelEntry,
    trained_ctx: Option<u32>,
    /// Whether its chat template has a place for tools. A model without one is
    /// Chat only unless the user says otherwise.
    tools: bool,
    /// What it loads with next time.
    window: u32,
    /// What it would load with if the user made no choice, and the choice itself.
    auto_window: u32,
    window_set: Option<u32>,
    /// The tier a turn runs at; what the rule says with no choice; the choice.
    tier: ModelTier,
    auto_tier: ModelTier,
    tier_set: Option<ModelTier>,
    /// `EYE-9`: the engine could not start with its vision file, so it runs without.
    vision_failed: bool,
    /// `EYE-10`: a model downloaded before vision files came with it, whose vision file
    /// can be fetched now: its size in MB.
    vision_download_mb: Option<u64>,
}

/// `EYE-10`: the vision file of the curated model this library file was downloaded as,
/// and its size. A model from before vision files came with the download is known by
/// its file name, which is the curated download's own. Models no longer recommended count.
fn curated_vision_file(catalog: &[CatalogModel], entry: &ModelEntry) -> Option<(String, u64)> {
    let file = Path::new(&entry.path).file_name()?.to_str()?;
    catalog.iter().find_map(|m| {
        let url = m.mmproj_url.clone()?;
        (filename_from_url(&m.url, "") == file).then_some((url, m.mmproj_mb))
    })
    .or_else(|| retired_vision_file(file))
}

#[tauri::command]
pub async fn list_models_cmd(
    mgr: State<'_, RuntimeManager>,
    db: State<'_, Db>,
    embed: State<'_, EmbedManager>,
    rerank: State<'_, RerankManager>,
    decide: State<'_, DecideManager>,
) -> Cmd<Vec<ModelListing>> {
    let entries = db.list_models().map_err(err)?;
    let others = residents(&embed, &rerank, &decide);
    // The loaded model's tier comes from the window it is running at, as a turn's
    // does (`tier_of`), not from the one it would load with next time.
    let loaded = mgr.engine_model_path().await.map(|p| p.to_string_lossy().into_owned());
    let running = mgr.engine_ctx_size().await;
    // The first survey shells out, so it is taken off the reactor. Reading a
    // header is a small read, and is cached by file time.
    let hw = tauri::async_runtime::spawn_blocking(detect_hardware_cached).await.map_err(err)?;
    let catalog = recommended_catalog();
    Ok(entries
        .into_iter()
        .map(|mut entry| {
            let vision_failed = mgr.vision_failed(Path::new(&entry.path));
            // A vision file the engine turned down is not fetched again.
            let vision_download_mb = (entry.role == "chat" && !entry.vision && !vision_failed)
                .then(|| curated_vision_file(&catalog, &entry).map(|(_, mb)| mb))
                .flatten();
            entry.vision &= !vision_failed;
            let w = local_window(&db, &hw, &entry, &others);
            let tools = gguf::takes_tools(w.meta.as_ref());
            let tier_set = tier::tier_override(&db, &entry.id);
            let (tier_window, auto_tier_window) = match running {
                Some(n) if loaded.as_deref() == Some(entry.path.as_str()) => (n, n),
                _ => (w.window, w.auto),
            };
            ModelListing {
                trained_ctx: w.meta.as_ref().map(|m| m.trained_ctx),
                tools,
                window: w.window,
                auto_window: w.auto,
                window_set: w.set,
                tier: tier::tier_for(tools, Some(tier_window as usize), tier_set),
                auto_tier: tier::tier_for(tools, Some(auto_tier_window as usize), None),
                tier_set,
                vision_failed,
                vision_download_mb,
                entry,
            }
        })
        .collect())
}

/// Remove a model from the library and delete its file to reclaim space (MKT-5).
#[tauri::command]
pub fn delete_model_cmd(mgr: State<'_, RuntimeManager>, db: State<'_, Db>, id: String) -> Cmd<()> {
    let eyes = db.get_model(&id).map_err(err)?.and_then(|m| m.mmproj_path);
    if let Some(path) = db.delete_model(&id).map_err(err)? {
        let _ = std::fs::remove_file(PathBuf::from(path));
    }
    // A vision file we fetched goes with the last model that uses it. One the person
    // pointed us to, somewhere else, is theirs.
    if let Some(eyes) = eyes {
        if Path::new(&eyes).starts_with(mgr.models_dir()) && !db.vision_file_in_use(&eyes).map_err(err)? {
            let _ = std::fs::remove_file(eyes);
        }
    }
    Ok(())
}

#[tauri::command]
pub fn set_default_model_cmd(db: State<'_, Db>, id: String) -> Cmd<()> {
    db.set_default_model(&id).map_err(err)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::runtime::gguf::fixture;

    /// `EYE-10`: an imported model takes the one vision file next to it, and none when
    /// there is a choice to make.
    #[test]
    fn an_imported_model_takes_the_vision_file_beside_it() {
        let tmp = tempfile::tempdir().unwrap();
        let model = tmp.path().join("gemma-Q4.gguf");
        std::fs::write(&model, b"weights").unwrap();
        assert_eq!(vision_file_beside(&model), None);

        let eyes = tmp.path().join("mmproj-gemma-f16.gguf");
        std::fs::write(&eyes, fixture::vision_file()).unwrap();
        assert_eq!(vision_file_beside(&model), Some(eyes));

        std::fs::write(tmp.path().join("mmproj-other.gguf"), fixture::vision_file()).unwrap();
        assert_eq!(vision_file_beside(&model), None, "two: not ours to pick");
    }

    /// `EYE-10`: a curated model downloaded before vision files came with it is known by
    /// its file name, wherever it is kept; a text model or a file of another name is not.
    #[test]
    fn an_older_download_finds_its_vision_file() {
        let catalog = recommended_catalog();
        let entry = |path: &str| ModelEntry {
            id: "m".into(),
            name: "m".into(),
            path: path.into(),
            quant: None,
            size_bytes: None,
            vision: false,
            mmproj_path: None,
            role: "chat".into(),
            is_default: false,
            added_at: 0,
        };
        let gemma = catalog.iter().find(|m| m.id.contains("gemma-4-26b")).expect("Gemma 4 26B is curated");
        let file = filename_from_url(&gemma.url, "");
        let found = curated_vision_file(&catalog, &entry(&format!("/models/{file}")));
        assert_eq!(found, Some((gemma.mmproj_url.clone().unwrap(), gemma.mmproj_mb)));

        // Recommended once, not any more: people still have it.
        let retired = curated_vision_file(&catalog, &entry("/models/google_gemma-3-4b-it-Q4_K_M.gguf"));
        assert!(retired.is_some_and(|(url, mb)| url.contains("mmproj-google_gemma-3-4b") && mb == 811));

        let qwen = catalog.iter().find(|m| m.mmproj_url.is_none()).unwrap();
        assert_eq!(curated_vision_file(&catalog, &entry(&filename_from_url(&qwen.url, ""))), None);
        assert_eq!(curated_vision_file(&catalog, &entry("/models/my-own.gguf")), None);
    }

    /// The list leads with what suits the machine: the strongest that runs great, then the
    /// smallest of what runs slowly. These are the machines people have.
    #[test]
    fn the_list_is_ranked_for_the_machine() {
        use crate::runtime::hardware::{CpuInfo, GpuInfo, GpuVendor};
        let ranked = |vram_gb: u64, ram_gb: u64| {
            let gpu = |mb| GpuInfo { vendor: GpuVendor::Nvidia, name: "GPU".into(), vram_mb: Some(mb), driver_version: None };
            let hw = HardwareProfile {
                cpu: CpuInfo { brand: String::new(), physical_cores: 8, avx2: true, avx512: false },
                ram_mb: ram_gb * 1024,
                gpus: (vram_gb > 0).then(|| gpu(vram_gb * 1024)).into_iter().collect(),
            };
            let mut list = fit_on(recommended_catalog(), &hw);
            rank_for_machine(&mut list);
            list.into_iter().map(|e| (e.model.name, e.fit)).collect::<Vec<_>>()
        };
        let best = |vram, ram| ranked(vram, ram)[0].clone();
        assert_eq!(best(0, 8), ("Qwen3.5 4B".into(), Fit::Slow), "a laptop without a card");
        assert_eq!(best(6, 16), ("Qwen3.5 4B".into(), Fit::Great));
        assert_eq!(best(8, 16), ("Qwen3.5 9B".into(), Fit::Great));
        assert_eq!(best(12, 32), ("Ministral 3 14B".into(), Fit::Great));
        assert_eq!(best(16, 32), ("GPT-OSS 20B".into(), Fit::Great));
        assert_eq!(best(24, 64), ("Qwen3.8 27B".into(), Fit::Great));
        // Macs give two thirds of their memory to the GPU.
        assert_eq!(best(64 * 2 / 3, 64), ("Qwen4 35B-A3B".into(), Fit::Great));
        let big_mac = ranked(128 * 2 / 3, 128);
        assert!(big_mac.contains(&("GPT-OSS 120B".into(), Fit::Great)), "{big_mac:?}");

        let small = ranked(6, 16);
        assert!(small.iter().skip_while(|(_, f)| *f != Fit::WontFit).all(|(_, f)| *f == Fit::WontFit), "{small:?}");
        assert_eq!(small[1], ("Gemma 4 E4B Instruct".into(), Fit::Slow));
    }

    #[test]
    fn two_repos_vision_files_do_not_share_a_name() {
        let url = |repo: &str| format!("https://huggingface.co/{repo}/resolve/main/mmproj-F16.gguf?download=true");
        assert_eq!(vision_filename(&url("a/one-GGUF")), "a-one-GGUF-mmproj-F16.gguf");
        assert_ne!(vision_filename(&url("a/one-GGUF")), vision_filename(&url("b/one-GGUF")));
        assert_eq!(vision_filename("https://example.com/x/mmproj.gguf"), "mmproj.gguf");
    }
}
