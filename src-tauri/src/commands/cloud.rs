//! BYOK cloud-provider commands (Phase 7, CLD-2/3/4): list providers, manage
//! keys (in the OS credential store), and discover each provider's models.
//! `PRV-2/3`: the list also carries media-only backends, and a key is checked
//! against the provider before it is saved.

use tauri::State;

use crate::agent::tier::{self, ModelTier};
use crate::cloud::{self, CloudModel, Provider, ProviderInfo};
use crate::db::Db;
use crate::media::{self, Registry};
use crate::runtime::RuntimeManager;
use crate::PoiesisError;

type Cmd<T> = Result<T, PoiesisError>;

fn parse_provider(id: &str) -> Cmd<Provider> {
    Provider::from_id(id).ok_or_else(|| PoiesisError::Message(format!("Unknown provider '{id}'.")))
}

fn clean_key(key: &str) -> Cmd<&str> {
    let key = key.trim();
    if key.is_empty() {
        return Err(PoiesisError::Message("The key can't be empty.".into()));
    }
    Ok(key)
}

/// Every Providers card (`PRV-2`): chat providers and media-only backends,
/// with whether a key is stored and what it unlocks.
#[tauri::command]
pub fn list_providers_cmd() -> Cmd<Vec<ProviderInfo>> {
    Ok(Registry::new().provider_cards())
}

/// Store a provider API key in the OS credential store (never SQLite),
/// without checking it. The Providers page uses `verify_provider_key_cmd`.
#[tauri::command]
pub fn set_provider_key_cmd(provider: String, key: String) -> Cmd<()> {
    let key = clean_key(&key)?;
    save_key(&provider, key)
}

fn save_key(id: &str, key: &str) -> Cmd<()> {
    if Provider::from_id(id).is_some_and(|p| p.signs_in()) {
        return Err(PoiesisError::Message(cloud::NO_KEY_FOR_PLAN.into()));
    }
    let out = if let Some(p) = Provider::from_id(id) {
        cloud::set_key(p, key)
    } else if Registry::new().media_keyed(id).is_some() {
        media::set_media_key(id, key)
    } else {
        return Err(PoiesisError::Message(format!("Unknown provider '{id}'.")));
    };
    cloud::record_outcome(id, None);
    out.map_err(|e| PoiesisError::Message(e.to_string()))
}

/// `PRV-3`: make one cheap authenticated call with the key and save it only
/// if that works. The error is the sentence the card shows.
#[tauri::command]
pub async fn verify_provider_key_cmd(
    mgr: State<'_, RuntimeManager>,
    provider: String,
    key: String,
) -> Cmd<()> {
    let key = clean_key(&key)?;
    let checked = if let Some(p) = Provider::from_id(&provider) {
        cloud::verify_key(&mgr.client, p, key).await
    } else {
        let registry = Registry::new();
        let backend = registry
            .media_keyed(&provider)
            .ok_or_else(|| PoiesisError::Message(format!("Unknown provider '{provider}'.")))?;
        backend.verify_key(&mgr.client, key).await
    };
    checked.map_err(PoiesisError::Message)?;
    save_key(&provider, key)
}

/// `CGP-3`: Continue with ChatGPT. Opens the browser on OpenAI's sign-in and waits for the answer.
/// Gives the email of the account; the window refreshes the cards after.
#[tauri::command]
pub async fn chatgpt_sign_in_cmd(
    app: tauri::AppHandle,
    mgr: State<'_, RuntimeManager>,
    db: State<'_, Db>,
) -> Cmd<String> {
    use tauri_plugin_opener::OpenerExt;
    let open = |url: &str| app.opener().open_url(url, None::<&str>).map_err(|e| e.to_string());
    let account = cloud::chatgpt_auth::sign_in(&mgr.client, &db, open).await.map_err(PoiesisError::Message)?;
    Ok(account.email)
}

/// Stop waiting for the sign-in the Cancel button was pressed on.
#[tauri::command]
pub fn chatgpt_sign_in_cancel_cmd() {
    cloud::chatgpt_auth::cancel_sign_in();
}

/// `CGP-3`: revoke the sign-in at OpenAI and forget it here. An `Err` is a sentence for the card:
/// it did sign out here, but OpenAI did not confirm it.
#[tauri::command]
pub async fn chatgpt_sign_out_cmd(mgr: State<'_, RuntimeManager>, db: State<'_, Db>) -> Cmd<()> {
    cloud::chatgpt_auth::sign_out(&mgr.client, &db).await.map_err(PoiesisError::Message)
}

/// Remove a stored provider key.
#[tauri::command]
pub fn clear_provider_key_cmd(provider: String) -> Cmd<()> {
    let out = if Registry::new().media_keyed(&provider).is_some() {
        media::clear_media_key(&provider)
    } else {
        cloud::clear_key(parse_provider(&provider)?)
    };
    cloud::record_outcome(&provider, None);
    out.map_err(|e| PoiesisError::Message(e.to_string()))
}

/// A cloud model with the tier a turn on it runs at (`TIER-3`).
#[derive(serde::Serialize)]
pub struct CloudModelListing {
    #[serde(flatten)]
    model: CloudModel,
    tier: ModelTier,
    /// What the rule says with no choice from the user, and the choice itself.
    auto_tier: ModelTier,
    tier_set: Option<ModelTier>,
}

/// Discover models across every provider that has a key (CLD-3, CLD-4).
/// Best-effort: a provider that fails discovery is skipped, not fatal.
#[tauri::command]
pub async fn list_cloud_models_cmd(
    mgr: State<'_, RuntimeManager>,
    db: State<'_, Db>,
) -> Cmd<Vec<CloudModelListing>> {
    let mut out = Vec::new();
    for provider in Provider::ALL {
        if !cloud::has_key(provider) {
            continue;
        }
        if let Ok(models) = cloud::discover_models(&mgr.client, provider).await {
            out.extend(models);
        }
    }
    cloud::remember_tier_facts(&out);
    Ok(out
        .into_iter()
        .map(|model| {
            let id = tier::cloud_model_id(&model.provider, &model.model);
            let window = model.window.map(|w| w as usize);
            let tier_set = tier::tier_override(&db, &id);
            CloudModelListing {
                tier: tier::tier_for(model.tools, window, tier_set),
                auto_tier: tier::tier_for(model.tools, window, None),
                tier_set,
                model,
            }
        })
        .collect())
}
