//! Embedding through a provider or a person's own server (`EMR-2`, `EMR-2a`).
//!
//! One adapter for every OpenAI-compatible `/v1/embeddings`: OpenRouter, OpenAI,
//! and a "Your server" endpoint (D3), each found by its base URL. The local
//! engine stays in [`crate::runtime::embedserver`]; both are reached only through
//! `commands::embedgen::embed_with`.
//!
//! A source is named by one string, which is also the space id its vectors are
//! stored under: `openrouter:openai/text-embedding-3-small@768`,
//! `openai:text-embedding-3-large@3072`, `endpoint:<id>:nomic-embed-text@768`.
//! The size is part of the id because the same model at another size is another
//! space (`EMR-1`).

use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::{account_problem, record_outcome, Provider};
use crate::db::{now_ms, Db};
use crate::runtime::embedserver::normalize;

/// Texts per request, the same as the local engine (`EMB-3`). Well under
/// OpenAI's 2,048 inputs and 300,000 tokens a request.
pub const BATCH: usize = 32;
/// The size asked for when a model can be shortened (D2).
pub const PREFERRED_DIMS: u32 = 768;
/// Retries after a busy or failing provider (429, 5xx, a timeout).
const RETRIES: u32 = 3;
#[cfg(not(test))]
const BACKOFF_MS: u64 = 500;
#[cfg(test)]
const BACKOFF_MS: u64 = 5;
const DEADLINE: Duration = Duration::from_secs(60);
const CATALOG_KEY: &str = "embed.cloud.catalog";
const CATALOG_MAX_AGE_MS: i64 = 24 * 3_600_000;
const CATALOG_DEADLINE: Duration = Duration::from_secs(15);

// ---- the source ----

/// Where a source's model runs.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Host {
    /// A hosted provider: its text leaves this computer and it bills a key.
    Provider(Provider),
    /// A person's own OpenAI-compatible server (`local_endpoints` row id).
    Endpoint(String),
}

/// An embedding source other than the local engine, as `embed.source` names it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Source {
    pub host: Host,
    pub model: String,
    /// The vector size. `None` before the probe has said (a choice not yet made).
    pub dims: Option<u32>,
}

impl Source {
    /// Read `openrouter:<model>[@n]`, `openai:<model>[@n]` or
    /// `endpoint:<id>:<model>[@n]`. Anthropic has no embeddings.
    pub fn parse(raw: &str) -> Option<Source> {
        let (kind, rest) = raw.trim().split_once(':')?;
        let (body, dims) = match rest.rsplit_once('@') {
            Some((b, n)) => (b, Some(n.parse::<u32>().ok().filter(|n| *n > 0)?)),
            None => (rest, None),
        };
        let host = match kind {
            "openrouter" => Host::Provider(Provider::OpenRouter),
            "openai" => Host::Provider(Provider::OpenAi),
            "endpoint" => {
                let (id, model) = body.split_once(':')?;
                if id.is_empty() || model.is_empty() {
                    return None;
                }
                return Some(Source { host: Host::Endpoint(id.into()), model: model.into(), dims });
            }
            _ => return None,
        };
        (!body.is_empty()).then(|| Source { host, model: body.into(), dims })
    }

    /// The source without its size: what a catalog row and a choice name.
    pub fn id(&self) -> String {
        match &self.host {
            Host::Provider(p) => format!("{}:{}", p.id(), self.model),
            Host::Endpoint(id) => format!("endpoint:{id}:{}", self.model),
        }
    }

    /// The space id its vectors are stored under (`EMR-1`). Only meaningful
    /// once the size is known.
    pub fn space_id(&self) -> String {
        match self.dims {
            Some(n) => format!("{}@{n}", self.id()),
            None => self.id(),
        }
    }

    /// The provider whose key it bills, if it is a hosted one.
    pub fn provider(&self) -> Option<Provider> {
        match self.host {
            Host::Provider(p) => Some(p),
            Host::Endpoint(_) => None,
        }
    }

    /// Text sent to it leaves for a provider (S4): never read a folder unasked.
    pub fn is_hosted(&self) -> bool {
        self.provider().is_some()
    }

    /// Whether the model takes `dimensions` (`EMR-2a`). A short list checked
    /// against each model's card: OpenAI's text-embedding-3 ("only supported in
    /// text-embedding-3 and later models"). Anything else is asked for its
    /// native size.
    pub fn shortens(&self) -> bool {
        self.is_hosted() && self.model.trim_start_matches("openai/").starts_with("text-embedding-3-")
    }

    /// The size to ask for: the one named, else 768 where the model can shorten.
    pub fn requested_dims(&self) -> Option<u32> {
        if !self.shortens() {
            return None;
        }
        Some(self.dims.unwrap_or(PREFERRED_DIMS))
    }
}

// ---- the call ----

/// Everything one request needs, resolved from a [`Source`] by the caller
/// (keys and endpoint rows live outside this module).
#[derive(Debug, Clone)]
pub struct Wire {
    /// Without `/v1/...`.
    pub base_url: String,
    pub key: Option<String>,
    pub model: String,
    /// Sent only when set, which is only for a model that [`Source::shortens`].
    pub dimensions: Option<u32>,
    /// Told about a rejected key or missing credit (`PRV-4`).
    pub provider: Option<Provider>,
    /// For the words.
    pub label: String,
}

/// What came back.
#[derive(Debug, Clone, PartialEq)]
pub struct Embedded {
    /// One unit-length vector per input, in order.
    pub vectors: Vec<Vec<f32>>,
    pub prompt_tokens: u64,
}

#[derive(Deserialize)]
struct Row {
    embedding: Vec<f32>,
    index: usize,
}

#[derive(Deserialize, Default)]
struct Usage {
    #[serde(default)]
    prompt_tokens: u64,
}

#[derive(Deserialize)]
struct Reply {
    data: Vec<Row>,
    #[serde(default)]
    usage: Option<Usage>,
}

/// Embed `texts` (already cut and prefixed). Every vector is checked before
/// anything is returned (`EMR-2a`): one per input, all `expect_dim` long (or as
/// long as the first, when the size is not known yet), no NaN. A batch that
/// fails the check fails the whole call, so nothing half-made is stored.
pub async fn embed(client: &reqwest::Client, wire: &Wire, texts: &[String], expect_dim: Option<usize>) -> Result<Embedded, String> {
    let mut out = Embedded { vectors: Vec::with_capacity(texts.len()), prompt_tokens: 0 };
    let mut dim = expect_dim;
    for batch in texts.chunks(BATCH) {
        let reply = post(client, wire, batch).await?;
        if let Some(u) = &reply.usage {
            out.prompt_tokens += u.prompt_tokens;
        }
        let vectors = check(reply.data, batch.len(), &mut dim, &wire.label)?;
        out.vectors.extend(vectors);
    }
    if let Some(p) = wire.provider {
        record_outcome(p.id(), None);
    }
    Ok(out)
}

/// One batch's vectors in input order, normalised, or why they can't be used.
fn check(rows: Vec<Row>, want: usize, dim: &mut Option<usize>, label: &str) -> Result<Vec<Vec<f32>>, String> {
    if rows.len() != want {
        return Err(format!("{label} sent {} vectors for {want} texts. Nothing was stored.", rows.len()));
    }
    let mut slots: Vec<Option<Vec<f32>>> = vec![None; want];
    for row in rows {
        if row.index >= want || slots[row.index].is_some() {
            return Err(format!("{label} sent its vectors out of order. Nothing was stored."));
        }
        let expected = *dim.get_or_insert(row.embedding.len());
        if row.embedding.len() != expected {
            return Err(format!(
                "{label} sent vectors of {} numbers instead of {expected}. Nothing was stored.",
                row.embedding.len()
            ));
        }
        if row.embedding.is_empty() || row.embedding.iter().any(|x| !x.is_finite()) {
            return Err(format!("{label} sent a broken vector. Nothing was stored."));
        }
        let mut v = row.embedding;
        normalize(&mut v);
        slots[row.index] = Some(v);
    }
    Ok(slots.into_iter().flatten().collect())
}

/// Post one batch, asking again after a busy or failing answer.
async fn post(client: &reqwest::Client, wire: &Wire, batch: &[String]) -> Result<Reply, String> {
    let mut body = serde_json::json!({ "model": wire.model, "input": batch, "encoding_format": "float" });
    if let Some(n) = wire.dimensions {
        body["dimensions"] = n.into();
    }
    let url = format!("{}/v1/embeddings", wire.base_url.trim_end_matches('/'));
    let mut last = String::new();
    for attempt in 0..=RETRIES {
        if attempt > 0 {
            tokio::time::sleep(Duration::from_millis(BACKOFF_MS << (attempt - 1))).await;
        }
        let mut req = client.post(&url).timeout(DEADLINE).json(&body);
        if let Some(key) = &wire.key {
            req = req.bearer_auth(key);
        }
        let resp = match req.send().await {
            Ok(r) => r,
            Err(e) if e.is_timeout() => {
                last = format!("{} didn't answer in time.", wire.label);
                continue;
            }
            Err(_) => return Err(format!("Couldn't reach {}. Are you online?", wire.label)),
        };
        let status = resp.status().as_u16();
        if (200..300).contains(&status) {
            return resp.json::<Reply>().await.map_err(|_| format!("{}'s answer was not a list of vectors.", wire.label));
        }
        let text = resp.text().await.unwrap_or_default();
        if let Some(p) = wire.provider {
            if let Some(words) = account_problem(p, status) {
                record_outcome(p.id(), Some(words.clone()));
                return Err(words);
            }
        }
        if status == 408 || status == 429 || status >= 500 {
            last = format!("{} is busy ({status}).", wire.label);
            continue;
        }
        return Err(match error_message(&text) {
            Some(m) => format!("{} refused it ({status}): {m}", wire.label),
            None => format!("{} refused it ({status}).", wire.label),
        });
    }
    Err(format!("{last} I tried {} times.", RETRIES + 1))
}

/// `error.message` from an OpenAI-shaped error body.
fn error_message(body: &str) -> Option<String> {
    let v: Value = serde_json::from_str(body).ok()?;
    let m = v.pointer("/error/message")?.as_str()?.trim();
    (!m.is_empty()).then(|| m.chars().take(200).collect())
}

// ---- the catalog (`EMR-5`) ----

/// One embedding model a provider offers.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CloudEmbedModel {
    /// [`Source::id`]: what choosing it passes on.
    pub source: String,
    /// `openrouter` | `openai`
    pub provider: String,
    pub model: String,
    pub name: String,
    /// Tokens one text may hold; 0 when not said.
    pub context: u32,
    /// USD per million tokens. `None` is unknown, never free.
    pub price_per_mtok: Option<f64>,
    /// Takes `dimensions`, so its row offers sizes (`EMR-UI-1`).
    pub shortens: bool,
    /// Its full size, when known.
    pub native_dims: Option<u32>,
}

/// OpenRouter's list, without aliases (`~…`, they move) and without Gemini
/// Embedding (D5).
pub fn parse_openrouter(list: &Value) -> Vec<CloudEmbedModel> {
    let mut out: Vec<CloudEmbedModel> = list
        .get("data")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|m| {
            let id = m.get("id").and_then(Value::as_str)?;
            if id.starts_with('~') || id.starts_with("google/gemini-embedding") {
                return None;
            }
            let name = m.get("name").and_then(Value::as_str).unwrap_or(id);
            let source = Source { host: Host::Provider(Provider::OpenRouter), model: id.into(), dims: None };
            Some(CloudEmbedModel {
                source: source.id(),
                provider: Provider::OpenRouter.id().into(),
                model: id.into(),
                // "OpenAI: Text Embedding 3 Small" is shown as "Text Embedding 3 Small".
                name: name.split_once(": ").map_or(name, |(_, n)| n).into(),
                context: m.get("context_length").and_then(Value::as_u64).unwrap_or(0).min(u32::MAX as u64) as u32,
                price_per_mtok: m
                    .pointer("/pricing/prompt")
                    .and_then(Value::as_str)
                    .and_then(|s| s.trim().parse::<f64>().ok())
                    .filter(|p| *p >= 0.0)
                    .map(|p| p * 1_000_000.0),
                shortens: source.shortens(),
                native_dims: native_dims(id),
            })
        })
        .collect();
    out.sort_by(|a, b| a.name.cmp(&b.name));
    out
}

/// OpenAI's two current embedding models. Its `/v1/models` lists them without
/// prices, so they are named here (developers.openai.com, 2026-12-07).
pub fn openai_models() -> Vec<CloudEmbedModel> {
    [("text-embedding-3-small", "Text Embedding 3 Small"), ("text-embedding-3-large", "Text Embedding 3 Large")]
        .into_iter()
        .map(|(model, name)| CloudEmbedModel {
            source: format!("openai:{model}"),
            provider: Provider::OpenAi.id().into(),
            model: model.into(),
            name: name.into(),
            context: 8192,
            price_per_mtok: super::pricing::facts_for(model).map(|f| f.prompt_per_mtok),
            shortens: true,
            native_dims: native_dims(model),
        })
        .collect()
}

/// The full size of the models whose card says it.
fn native_dims(model: &str) -> Option<u32> {
    match model.trim_start_matches("openai/") {
        "text-embedding-3-small" => Some(1536),
        "text-embedding-3-large" => Some(3072),
        _ => None,
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CatalogCache {
    pub fetched_at: i64,
    pub models: Vec<CloudEmbedModel>,
}

pub fn cached_catalog(db: &Db) -> Option<CatalogCache> {
    serde_json::from_str(&db.get_setting(CATALOG_KEY).ok().flatten()?).ok()
}

/// OpenRouter's embedding models: from the cache when under a day old,
/// otherwise fetched. A failed fetch keeps what was cached and says why.
pub async fn load_catalog(client: &reqwest::Client, db: &Db, key: Option<&str>, force: bool) -> (Option<CatalogCache>, Option<String>) {
    let cache = cached_catalog(db);
    if !force && cache.as_ref().is_some_and(|c| now_ms() - c.fetched_at < CATALOG_MAX_AGE_MS) {
        return (cache, None);
    }
    let mut req = client.get(format!("{}/v1/embeddings/models", Provider::OpenRouter.base_url())).timeout(CATALOG_DEADLINE);
    if let Some(k) = key {
        req = req.bearer_auth(k);
    }
    let fetched = async {
        let resp = req.send().await.map_err(|_| "Couldn't reach OpenRouter. Are you online?".to_string())?;
        if !resp.status().is_success() {
            return Err(format!("OpenRouter answered HTTP {} for its embedding models.", resp.status().as_u16()));
        }
        let list = resp.json::<Value>().await.map_err(|_| "OpenRouter's list of embedding models was not readable.".to_string())?;
        Ok(parse_openrouter(&list))
    }
    .await;
    match fetched {
        Ok(models) if !models.is_empty() => {
            let fresh = CatalogCache { fetched_at: now_ms(), models };
            if let Ok(json) = serde_json::to_string(&fresh) {
                let _ = db.set_setting(CATALOG_KEY, &json);
            }
            (Some(fresh), None)
        }
        Ok(_) => (cache, Some("OpenRouter listed no embedding models.".into())),
        Err(e) => (cache, Some(e)),
    }
}

/// A source's price per million tokens and window, from the cached list or
/// OpenAI's own two.
pub fn facts(db: &Db, source: &Source) -> Option<CloudEmbedModel> {
    let id = source.id();
    match source.provider()? {
        Provider::OpenAi => openai_models().into_iter().find(|m| m.source == id),
        Provider::OpenRouter => cached_catalog(db)?.models.into_iter().find(|m| m.source == id),
        Provider::Anthropic | Provider::ChatGpt => None,
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    fn wire(base: &str, dimensions: Option<u32>, provider: Option<Provider>) -> Wire {
        Wire { base_url: base.into(), key: Some("sk-test".into()), model: "openai/text-embedding-3-small".into(), dimensions, provider, label: "OpenRouter".into() }
    }

    /// Answer each connection with the next `(status, body)`, and hand back
    /// every request as it was received.
    pub(crate) async fn serve(replies: Vec<(u16, String)>) -> (String, tokio::task::JoinHandle<Vec<String>>) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let handle = tokio::spawn(async move {
            let mut seen = Vec::new();
            for (status, body) in replies {
                let (mut sock, _) = listener.accept().await.unwrap();
                let mut got = Vec::new();
                let mut buf = [0u8; 16384];
                loop {
                    let n = sock.read(&mut buf).await.unwrap();
                    if n == 0 {
                        break;
                    }
                    got.extend_from_slice(&buf[..n]);
                    let text = String::from_utf8_lossy(&got).to_string();
                    if let Some(split) = text.find("\r\n\r\n") {
                        let len = text[..split]
                            .lines()
                            .find_map(|l| l.to_ascii_lowercase().strip_prefix("content-length:").map(|v| v.trim().parse::<usize>().unwrap_or(0)))
                            .unwrap_or(0);
                        if got.len() >= split + 4 + len {
                            break;
                        }
                    }
                }
                let reply = format!(
                    "HTTP/1.1 {status} X\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                sock.write_all(reply.as_bytes()).await.unwrap();
                seen.push(String::from_utf8_lossy(&got).to_string());
            }
            seen
        });
        (base, handle)
    }

    /// A reply with `n` vectors of `dim` numbers, listed in reverse order.
    pub(crate) fn vectors(n: usize, dim: usize) -> String {
        let data: Vec<Value> = (0..n)
            .rev()
            .map(|i| serde_json::json!({ "object": "embedding", "index": i, "embedding": vec![(i + 1) as f32; dim] }))
            .collect();
        serde_json::json!({ "object": "list", "data": data, "usage": { "prompt_tokens": 7 * n, "total_tokens": 7 * n, "cost": 0.001 } }).to_string()
    }

    fn body_of(request: &str) -> Value {
        serde_json::from_str(request.split("\r\n\r\n").nth(1).unwrap()).unwrap()
    }

    fn texts(n: usize) -> Vec<String> {
        (0..n).map(|i| format!("text {i}")).collect()
    }

    #[test]
    fn sources_read_and_write_back_the_same() {
        for raw in [
            "openrouter:openai/text-embedding-3-small@768",
            "openai:text-embedding-3-large@3072",
            "endpoint:ep-1:nomic-embed-text:latest@768",
            "openrouter:qwen/qwen3-embedding-8b",
        ] {
            assert_eq!(Source::parse(raw).unwrap().space_id(), raw);
        }
        let s = Source::parse("endpoint:ep-1:nomic-embed-text:latest@768").unwrap();
        assert_eq!(s.host, Host::Endpoint("ep-1".into()));
        assert_eq!(s.model, "nomic-embed-text:latest");
        assert!(!s.is_hosted());
        for bad in ["anthropic:x", "openrouter:", "openai:m@0", "openai:m@big", "endpoint::m", "bge-small-en-v1.5", "local"] {
            assert!(Source::parse(bad).is_none(), "{bad}");
        }
    }

    #[test]
    fn only_text_embedding_3_is_asked_for_a_size() {
        let small = Source::parse("openrouter:openai/text-embedding-3-small").unwrap();
        assert_eq!(small.requested_dims(), Some(768));
        assert_eq!(Source::parse("openai:text-embedding-3-large@1536").unwrap().requested_dims(), Some(1536));
        assert_eq!(Source::parse("openrouter:qwen/qwen3-embedding-8b").unwrap().requested_dims(), None);
        assert_eq!(Source::parse("endpoint:e:text-embedding-3-small").unwrap().requested_dims(), None);
    }

    #[tokio::test]
    async fn texts_go_in_batches_of_32_and_come_back_in_order_and_normalised() {
        let (base, seen) = serve(vec![(200, vectors(32, 4)), (200, vectors(8, 4))]).await;
        let got = embed(&reqwest::Client::new(), &wire(&base, None, None), &texts(40), Some(4)).await.unwrap();
        let seen = seen.await.unwrap();
        assert_eq!(seen.len(), 2);
        assert_eq!(body_of(&seen[0])["input"].as_array().unwrap().len(), 32);
        assert_eq!(body_of(&seen[1])["input"].as_array().unwrap().len(), 8);
        assert!(seen[0].to_ascii_lowercase().contains("authorization: bearer sk-test"));
        assert_eq!(got.vectors.len(), 40);
        // Index 0 of each batch carried 1.0s: order is by index, not by listing.
        assert_eq!(got.vectors[0], vec![0.5; 4]);
        assert!(got.vectors.iter().all(|v| (v.iter().map(|x| x * x).sum::<f32>() - 1.0).abs() < 1e-5));
        assert_eq!(got.prompt_tokens, 7 * 40);
    }

    #[tokio::test]
    async fn dimensions_are_sent_only_when_set() {
        let (base, seen) = serve(vec![(200, vectors(1, 3)), (200, vectors(1, 3))]).await;
        let client = reqwest::Client::new();
        embed(&client, &wire(&base, Some(768), None), &texts(1), None).await.unwrap();
        embed(&client, &wire(&base, None, None), &texts(1), None).await.unwrap();
        let seen = seen.await.unwrap();
        assert_eq!(body_of(&seen[0])["dimensions"], 768);
        assert!(body_of(&seen[1]).get("dimensions").is_none());
    }

    #[tokio::test]
    async fn a_busy_provider_is_asked_again() {
        let (base, seen) = serve(vec![(429, "{}".into()), (503, "{}".into()), (200, vectors(2, 3))]).await;
        let got = embed(&reqwest::Client::new(), &wire(&base, None, None), &texts(2), None).await.unwrap();
        assert_eq!(got.vectors.len(), 2);
        assert_eq!(seen.await.unwrap().len(), 3);
    }

    #[tokio::test]
    async fn a_provider_busy_four_times_is_given_up_on() {
        let (base, _seen) = serve(vec![(429, "{}".into()); 4]).await;
        let e = embed(&reqwest::Client::new(), &wire(&base, None, None), &texts(1), None).await.unwrap_err();
        assert!(e.contains("busy") && e.contains("4 times"), "{e}");
    }

    #[tokio::test]
    async fn a_rejected_key_is_told_to_the_providers_page_and_not_retried() {
        record_outcome("openai", None);
        let (base, seen) = serve(vec![(401, r#"{"error":{"message":"bad key"}}"#.into())]).await;
        let e = embed(&reqwest::Client::new(), &wire(&base, None, Some(Provider::OpenAi)), &texts(1), None).await.unwrap_err();
        assert_eq!(seen.await.unwrap().len(), 1);
        assert!(e.contains("rejected the key"), "{e}");
        assert_eq!(super::super::last_error("openai").as_deref(), Some(e.as_str()));
        record_outcome("openai", None);
    }

    #[tokio::test]
    async fn a_vector_of_the_wrong_size_fails_the_whole_call() {
        let (base, _seen) = serve(vec![(200, vectors(2, 512))]).await;
        let e = embed(&reqwest::Client::new(), &wire(&base, None, None), &texts(2), Some(768)).await.unwrap_err();
        assert!(e.contains("512 numbers instead of 768"), "{e}");
    }

    #[tokio::test]
    async fn sizes_that_disagree_across_batches_fail_too() {
        let (base, _seen) = serve(vec![(200, vectors(32, 4)), (200, vectors(1, 5))]).await;
        assert!(embed(&reqwest::Client::new(), &wire(&base, None, None), &texts(33), None).await.is_err());
    }

    #[test]
    fn a_nan_or_a_missing_vector_is_refused() {
        let row = |index, embedding| Row { index, embedding };
        assert!(check(vec![row(0, vec![1.0, f32::NAN])], 1, &mut None, "X").is_err());
        assert!(check(vec![row(0, vec![1.0])], 2, &mut None, "X").is_err());
        assert!(check(vec![row(0, vec![1.0]), row(0, vec![1.0])], 2, &mut None, "X").is_err());
        assert!(check(vec![row(0, vec![])], 1, &mut None, "X").is_err());
    }

    #[test]
    fn the_openrouter_list_is_read_without_aliases_or_gemini() {
        let list = serde_json::json!({ "data": [
            { "id": "openai/text-embedding-3-small", "name": "OpenAI: Text Embedding 3 Small", "context_length": 8192,
              "pricing": { "prompt": "0.00000002", "completion": "0" } },
            { "id": "google/gemini-embedding-2", "name": "Google: Gemini Embedding 2", "pricing": { "prompt": "0.00000015" } },
            { "id": "~openai/embedding-latest", "name": "alias", "pricing": { "prompt": "0" } },
            { "id": "qwen/qwen3-embedding-8b", "name": "Qwen: Qwen3 Embedding 8B", "pricing": { "prompt": "x" } }
        ], "total_count": 4, "links": { "next": null } });
        let models = parse_openrouter(&list);
        assert_eq!(models.len(), 2);
        let small = models.iter().find(|m| m.model == "openai/text-embedding-3-small").unwrap();
        assert_eq!(small.source, "openrouter:openai/text-embedding-3-small");
        assert_eq!(small.name, "Text Embedding 3 Small");
        assert!((small.price_per_mtok.unwrap() - 0.02).abs() < 1e-9);
        assert!(small.shortens);
        assert_eq!(small.native_dims, Some(1536));
        let qwen = models.iter().find(|m| m.model.starts_with("qwen/")).unwrap();
        assert_eq!(qwen.price_per_mtok, None);
        assert!(!qwen.shortens);
    }

    #[test]
    fn openai_rows_carry_their_list_price() {
        let rows = openai_models();
        assert_eq!(rows[0].price_per_mtok, Some(0.02));
        assert_eq!(rows[1].price_per_mtok, Some(0.13));
        assert_eq!(rows[1].native_dims, Some(3072));
    }
}
