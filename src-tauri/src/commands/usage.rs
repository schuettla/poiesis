//! `OBS-2`: what runs have cost, for Settings → Usage.
//!
//! The table itself is written by the agent loop when a run ends. This is only
//! the read side, plus the one thing the database cannot do: turn tokens into
//! money, which needs the price table and therefore lives here.

use serde::Serialize;
use tauri::State;

use crate::cloud::pricing;
use crate::db::{AgentAppBucket, Db, LiveBucket, UsageBucket, UsageSummary};
use crate::PoiesisError;

/// A bucket with money attached where we know the price.
#[derive(Debug, Serialize)]
pub struct PricedBucket {
    #[serde(flatten)]
    pub bucket: UsageBucket,
    /// `None` means the price is unknown, which is never the same as free. The
    /// UI shows the token count in that case.
    pub cost_usd: Option<f64>,
    /// `CGP-8`: a run on the person's ChatGPT plan. It has no price, and that is not a gap in
    /// the price table.
    pub on_plan: bool,
}

#[derive(Debug, Serialize)]
pub struct PricedUsage {
    pub total: PricedBucket,
    pub by_day: Vec<PricedBucket>,
    pub by_model: Vec<PricedBucket>,
    pub by_conversation: Vec<PricedBucket>,
    /// `CLI-UI-7`: jobs done by agent apps. Their cost, where they report one, is
    /// notional and is in none of the totals above.
    pub agent_apps: Vec<AgentAppBucket>,
    /// `VC-22`: the live voice model, in none of the totals above.
    pub live: LiveBucket,
    /// True when at least one bucket has no price, so the UI can say why the
    /// total is a floor rather than a figure.
    pub some_prices_unknown: bool,
}

/// Only a model bucket can be priced: a day or a conversation may mix models,
/// and adding a known price to an unknown one would read as a total when it is
/// a floor. Those keep `None` and show tokens.
fn price(db: &Db, bucket: UsageBucket, by_model: bool) -> PricedBucket {
    let on_plan = by_model && bucket.key.starts_with("chatgpt:");
    let cost_usd = if by_model && bucket.provenance != "local" && !on_plan {
        pricing::cost_usd(&bucket.key, bucket.prompt_tokens, bucket.output_tokens)
            .or_else(|| embedding_price(db, &bucket))
    } else {
        None
    };
    PricedBucket { bucket, cost_usd, on_plan }
}

/// Whether a model row has no price for a reason that is a gap: a local run costs nothing and a
/// run on the person's ChatGPT plan has no price by design (`CGP-8`), so neither is one.
fn some_prices_unknown(by_model: &[PricedBucket]) -> bool {
    by_model.iter().any(|b| b.cost_usd.is_none() && b.bucket.provenance != "local" && !b.on_plan)
}

/// An embedding model the price table doesn't know (`EMR-2`): its bucket is
/// keyed by its space id, and the provider's own list has its price.
fn embedding_price(db: &Db, bucket: &UsageBucket) -> Option<f64> {
    let source = crate::cloud::embeddings::Source::parse(&bucket.key)?;
    let per_mtok = crate::cloud::embeddings::facts(db, &source)?.price_per_mtok?;
    Some(bucket.prompt_tokens as f64 * per_mtok / 1_000_000.0)
}

/// `XA-10`: what each agent app last said about the plan, read as of now. The bucket is
/// keyed by the app's display name, so the engine row with that name is the one.
fn with_plans(db: &Db, mut apps: Vec<AgentAppBucket>) -> Vec<AgentAppBucket> {
    let rows = db.list_engines().unwrap_or_default();
    let now = crate::db::now_ms();
    for app in &mut apps {
        app.plan = rows
            .iter()
            .find(|r| r.display_name == app.name)
            .and_then(|r| crate::engines::limits::load(db, &r.id))
            .map(|u| u.view(now));
    }
    apps
}

#[tauri::command]
pub fn usage_summary_cmd(db: State<'_, Db>, days: Option<i64>) -> Result<PricedUsage, PoiesisError> {
    let days = days.unwrap_or(30).clamp(1, 365);
    let since = crate::db::now_ms() - days * 86_400_000;
    let UsageSummary { total, by_day, by_model, by_conversation, agent_apps, live } = db
        .usage_summary(since)
        .map_err(|e| PoiesisError::Message(e.to_string()))?;

    let by_model: Vec<PricedBucket> = by_model.into_iter().map(|b| price(&db, b, true)).collect();
    let some_prices_unknown = some_prices_unknown(&by_model);
    // The total is the sum of the model rows we could price. Saying so is the
    // point: a run on a model we have no price for is real spend that this
    // number does not contain.
    let priced_total: f64 = by_model.iter().filter_map(|b| b.cost_usd).sum();

    Ok(PricedUsage {
        total: PricedBucket {
            bucket: total,
            cost_usd: (priced_total > 0.0).then_some(priced_total),
            on_plan: false,
        },
        by_day: by_day.into_iter().map(|b| price(&db, b, false)).collect(),
        by_model,
        by_conversation: by_conversation.into_iter().map(|b| price(&db, b, false)).collect(),
        agent_apps: with_plans(&db, agent_apps),
        live,
        some_prices_unknown,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::engines::EngineRow;
    use crate::engines::limits::{self, PlanUsage};

    /// `EMR-2`: an OpenRouter embedding model the price table doesn't know is
    /// priced from OpenRouter's own list; one missing from both stays unknown.
    #[test]
    fn an_openrouter_embedding_model_is_priced_from_its_list() {
        use crate::cloud::embeddings::{CatalogCache, CloudEmbedModel};
        let db = Db::open_in_memory().unwrap();
        let listed = CloudEmbedModel {
            source: "openrouter:qwen/qwen3-embedding-8b".into(),
            provider: "openrouter".into(),
            model: "qwen/qwen3-embedding-8b".into(),
            name: "Qwen3 Embedding 8B".into(),
            context: 32000,
            price_per_mtok: Some(0.01),
            shortens: false,
            native_dims: None,
        };
        let cache = CatalogCache { fetched_at: crate::db::now_ms(), models: vec![listed] };
        db.set_setting("embed.cloud.catalog", &serde_json::to_string(&cache).unwrap()).unwrap();
        let row = |key: &str| UsageBucket {
            key: key.into(),
            provenance: "cloud".into(),
            prompt_tokens: 2_000_000,
            ..Default::default()
        };
        let usd = price(&db, row("openrouter:qwen/qwen3-embedding-8b@4096"), true).cost_usd.unwrap();
        assert!((usd - 0.02).abs() < 1e-9, "got {usd}");
        assert!(price(&db, row("openrouter:someone/unlisted-embed@768"), true).cost_usd.is_none());
    }

    /// `CGP-8`: a plan run has tokens and no price, and it is not a hole in the price table.
    #[test]
    fn a_plan_row_is_on_plan_and_not_an_unknown_price() {
        let db = Db::open_in_memory().unwrap();
        let row = |key: &str| UsageBucket {
            key: key.into(),
            provenance: "cloud".into(),
            prompt_tokens: 1_000_000,
            ..Default::default()
        };
        // The model it runs has a price on an API key; on the plan it has none.
        let plan = price(&db, row("chatgpt:gpt-4o"), true);
        assert!(plan.on_plan && plan.cost_usd.is_none());
        let paid = price(&db, row("gpt-4o"), true);
        assert!(!paid.on_plan && paid.cost_usd.is_some());

        let rows = vec![plan, paid];
        assert!(!some_prices_unknown(&rows));
        let total: f64 = rows.iter().filter_map(|b| b.cost_usd).sum();
        assert_eq!(Some(total), rows[1].cost_usd, "the total is the priced row alone");
        // An unpriced API model still is a gap.
        let unknown = price(&db, row("no-such-model-xyz"), true);
        assert!(some_prices_unknown(&[unknown]));
        // A day or a conversation is never on the plan: it may mix models.
        assert!(!price(&db, row("chatgpt:gpt-4o"), false).on_plan);
    }

    fn bucket(name: &str) -> AgentAppBucket {
        AgentAppBucket { name: name.into(), runs: 1, ..Default::default() }
    }

    /// `XA-10`: the bucket of an agent app carries what that app last said about the
    /// plan, found by its display name; a reached record whose time has passed reads as not reached.
    #[test]
    fn an_agent_app_row_carries_its_plan_read_as_of_now() {
        let db = Db::open_in_memory().unwrap();
        db.insert_engine_if_absent(&EngineRow::new("claude-code", "claude-code", "Claude Code")).unwrap();
        db.insert_engine_if_absent(&EngineRow::new("codex", "codex", "Codex")).unwrap();
        let now = crate::db::now_ms();
        let w = vec![limits::Window { name: "5 hours".into(), used: 0.5, resets_at_ms: Some(now + 1000) }];
        limits::save(&db, "claude-code", &PlanUsage { at_ms: now, windows: w, reached: false, resets_at_ms: Some(now + 1000) });
        limits::save(&db, "codex", &PlanUsage { at_ms: now - 10_000, windows: vec![], reached: true, resets_at_ms: Some(now - 1) });

        let apps = with_plans(&db, vec![bucket("Claude Code"), bucket("Codex"), bucket("Unknown app")]);
        assert_eq!(apps[0].plan.as_ref().unwrap().windows[0].used, 0.5);
        assert!(!apps[1].plan.as_ref().unwrap().reached, "its time has passed, so it is back");
        assert!(apps[2].plan.is_none(), "nothing was said");
    }
}
