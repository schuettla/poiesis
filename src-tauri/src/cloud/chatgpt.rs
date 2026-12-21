//! `CGP-5`, `CGP-6`, `CGP-7`: a turn on a person's ChatGPT plan, over OpenAI's Responses API
//! (`POST https://api.openai.com/v1/responses`, plans/CHATGPT_PLAN_PLAN.md 0.3).
//!
//! Built like [`super::anthropic`]: the OpenAI-shaped messages and tools the agent loop builds go
//! in, a [`TurnOutcome`] comes out. The plan route takes a narrower request than the API-key
//! route: `store: false`, `stream: true`, no `temperature`, no `max_output_tokens`, no
//! `previous_response_id`, and function tools only inside a namespace. See [`FORBIDDEN`].

use std::collections::VecDeque;
use std::future::Future;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde::Deserialize;
use serde_json::{json, Value};

use super::chatgpt_auth::{self, NOT_ELIGIBLE_LINE, NO_ROOM_LINE, SIGNED_OUT_LINE};
use super::{CloudModel, Effort};
use crate::runtime::proxy::{
    next_chunk, send_unchecked, until_cancelled, CancelFlag, Clocks, Delta, ProxyError, ToolCallReq, TurnOutcome,
    Usage, Waited,
};

const BASE: &str = "https://api.openai.com";
/// The one namespace every tool goes in (D7).
const NAMESPACE: &str = "poiesis";
/// How many tool-call ids keep their reasoning items.
const HELD_CALLS: usize = 512;

/// What the plan route refuses (0.3). A test checks no body of ours carries one.
#[cfg(test)]
const FORBIDDEN: [&str; 16] = [
    "background",
    "conversation",
    "max_output_tokens",
    "max_tool_calls",
    "metadata",
    "moderation",
    "multi_agent",
    "prompt",
    "previous_response_id",
    "prompt_cache_retention",
    "safety_identifier",
    "temperature",
    "top_logprobs",
    "top_p",
    "truncation",
    "user",
];

/// Stream one turn on the plan. `messages`/`tools` are OpenAI-shaped.
pub async fn stream_turn<F>(
    client: &reqwest::Client,
    model: &str,
    messages: &[Value],
    tools: &[Value],
    effort: Option<Effort>,
    cancel: &CancelFlag,
    on_token: F,
) -> Result<TurnOutcome, ProxyError>
where
    F: FnMut(Delta),
{
    let url = format!("{BASE}/v1/responses");
    let turn = Turn { url: &url, model, clocks: Clocks::TURN, backoff: &[Duration::from_secs(1), Duration::from_secs(3)] };
    let token = |fresh: bool| async move {
        if fresh {
            chatgpt_auth::fresh_access_token(client).await
        } else {
            chatgpt_auth::access_token(client).await
        }
    };
    let out = stream_turn_to(client, turn, token, messages, tools, effort, cancel, on_token).await;
    // A 401 here came after one fresh token, or with no token left: the sign-in is over. Forgetting
    // it turns the card back to Continue with ChatGPT instead of "Connected" with a problem.
    if matches!(&out, Err(e) if e.status() == Some(401)) {
        chatgpt_auth::sign_in_refused().await;
    }
    out
}

/// Where a turn goes and how long it waits: apart so a test can aim it at a local server.
struct Turn<'a> {
    url: &'a str,
    model: &'a str,
    clocks: Clocks,
    /// The waits before asking again when ChatGPT says it is busy (503).
    backoff: &'a [Duration],
}

/// One turn, with the two retries `CGP-6` names: a 401 asks for a fresh token once, a 503 waits.
/// Neither is tried once the person has seen words of this answer.
#[allow(clippy::too_many_arguments)]
async fn stream_turn_to<F, T, Fut>(
    client: &reqwest::Client,
    turn: Turn<'_>,
    token: T,
    messages: &[Value],
    tools: &[Value],
    effort: Option<Effort>,
    cancel: &CancelFlag,
    mut on_token: F,
) -> Result<TurnOutcome, ProxyError>
where
    F: FnMut(Delta),
    T: Fn(bool) -> Fut,
    Fut: Future<Output = Result<String, ProxyError>>,
{
    let body = request_body(turn.model, messages, tools, effort);
    let mut bearer = token(false).await?;
    let mut refreshed = false;
    let mut waits = turn.backoff.iter();
    loop {
        let mut shown = false;
        let mut on = |d: Delta| {
            shown = true;
            on_token(d);
        };
        let tried = attempt(client, &turn, &bearer, &body, cancel, &mut on).await;
        let Err(e) = tried else { return tried };
        if shown {
            return Err(e);
        }
        match e.status() {
            Some(401) if !refreshed => {
                refreshed = true;
                bearer = token(true).await?;
            }
            Some(401) => return Err(ProxyError::Api { status: 401, message: SIGNED_OUT_LINE.into() }),
            Some(503) => match waits.next() {
                Some(wait) => {
                    if until_cancelled(cancel, tokio::time::sleep(*wait)).await.is_none() {
                        return Ok(TurnOutcome::Cancelled);
                    }
                }
                None => return Err(busy()),
            },
            _ => return Err(e),
        }
    }
}

fn busy() -> ProxyError {
    ProxyError::Api { status: 503, message: "ChatGPT is busy. Try again in a minute.".into() }
}

/// One request and its stream, no retry.
async fn attempt<F>(
    client: &reqwest::Client,
    turn: &Turn<'_>,
    bearer: &str,
    body: &Value,
    cancel: &CancelFlag,
    on_token: &mut F,
) -> Result<TurnOutcome, ProxyError>
where
    F: FnMut(Delta),
{
    let req = client
        .post(turn.url)
        .bearer_auth(bearer)
        .header("content-type", "application/json")
        .header("accept", "text/event-stream")
        .json(body);
    let asked = Instant::now();
    let Some(resp) = send_unchecked(req, cancel, turn.clocks).await? else {
        return Ok(TurnOutcome::Cancelled);
    };
    if !resp.status().is_success() {
        let status = resp.status().as_u16();
        let text = resp.text().await.unwrap_or_default();
        return Err(plan_error(status, &text));
    }

    let mut stream = resp.bytes_stream();
    let mut buf = String::new();
    let mut run = Run::default();
    let mut heard: Option<Instant> = None;
    let mut alive: Option<Instant> = None;
    loop {
        let chunk = match next_chunk(&mut stream, cancel, turn.clocks, asked, heard, alive).await? {
            Waited::Chunk(c) => c?,
            Waited::End => break,
            Waited::Cancelled => return Ok(TurnOutcome::Cancelled),
        };
        alive = Some(Instant::now());
        buf.push_str(&String::from_utf8_lossy(&chunk));
        while let Some(nl) = buf.find('\n') {
            let line = buf[..nl].trim().to_string();
            buf.drain(..=nl);
            // Comment lines (`:`), `event:` lines and blanks carry nothing: the JSON has its own type.
            let Some(payload) = line.strip_prefix("data:").map(str::trim) else { continue };
            if payload.is_empty() || payload == "[DONE]" {
                continue;
            }
            let Ok(event) = serde_json::from_str::<Value>(payload) else { continue };
            heard = Some(Instant::now());
            run.apply(&event, on_token)?;
            if run.completed {
                return Ok(run.finish());
            }
        }
    }
    Err(ProxyError::Api { status: 502, message: "ChatGPT stopped before the answer was complete.".into() })
}

// ---- the request ----

/// The body of one turn on the plan route.
fn request_body(model: &str, messages: &[Value], tools: &[Value], effort: Option<Effort>) -> Value {
    let mut instructions: Option<String> = None;
    let mut input: Vec<Value> = Vec::new();
    for m in messages {
        let role = m.get("role").and_then(Value::as_str).unwrap_or("user");
        let content = m.get("content").unwrap_or(&Value::Null);
        match role {
            "system" => {
                let text = text_of(content);
                if instructions.is_none() {
                    instructions = Some(text);
                } else if !text.is_empty() {
                    input.push(json!({ "type": "message", "role": "developer", "content": text }));
                }
            }
            "tool" => input.push(json!({
                "type": "function_call_output",
                "call_id": m.get("tool_call_id").and_then(Value::as_str).unwrap_or(""),
                "output": text_of(content),
            })),
            "assistant" => {
                let text = text_of(content);
                if !text.is_empty() {
                    input.push(json!({ "type": "message", "role": "assistant", "content": text }));
                }
                for call in m.get("tool_calls").and_then(Value::as_array).into_iter().flatten() {
                    let id = call.get("id").and_then(Value::as_str).unwrap_or("");
                    input.extend(held_reasoning(id));
                    let func = call.get("function");
                    let field = |name: &str| func.and_then(|f| f.get(name)).and_then(Value::as_str);
                    input.push(json!({
                        "type": "function_call",
                        "call_id": id,
                        "name": field("name").unwrap_or(""),
                        "namespace": NAMESPACE,
                        "arguments": field("arguments").unwrap_or("{}"),
                    }));
                }
            }
            _ => {
                let parts = user_parts(content);
                if !parts.is_empty() {
                    input.push(json!({ "type": "message", "role": "user", "content": parts }));
                }
            }
        }
    }

    let mut body = json!({ "model": model, "input": input, "store": false, "stream": true });
    if let Some(text) = instructions.filter(|t| !t.is_empty()) {
        body["instructions"] = json!(text);
    }
    let functions: Vec<Value> = tools
        .iter()
        .filter_map(|t| {
            let f = t.get("function")?;
            Some(json!({
                "type": "function",
                "name": f.get("name")?.as_str()?,
                "description": f.get("description").and_then(Value::as_str).unwrap_or(""),
                "parameters": f.get("parameters").cloned().unwrap_or_else(|| json!({ "type": "object" })),
            }))
        })
        .collect();
    if !functions.is_empty() {
        body["tools"] = json!([{ "type": "namespace", "name": NAMESPACE, "description": "Poiesis tools.", "tools": functions }]);
    }
    // `None` is the retry saying the last attempt was refused over this field; `Provider` is
    // the person asking for ChatGPT's own default.
    let level = match effort {
        None | Some(Effort::Provider) => None,
        Some(Effort::Off | Effort::Low) => Some("low"),
        Some(Effort::Medium) => Some("medium"),
        Some(Effort::High) => Some("high"),
    };
    if let Some(level) = level {
        body["reasoning"] = json!({ "effort": level, "summary": "auto" });
    }
    body
}

/// Message content as text: a string, or the text of OpenAI content parts.
fn text_of(content: &Value) -> String {
    match content {
        Value::String(s) => s.clone(),
        Value::Array(parts) => parts.iter().filter_map(|p| p.get("text").and_then(Value::as_str)).collect::<Vec<_>>().join(""),
        _ => String::new(),
    }
}

/// A user message's content in the Responses shape. Text and pictures only: the plan route takes no
/// audio or video.
fn user_parts(content: &Value) -> Vec<Value> {
    match content {
        Value::String(s) if !s.is_empty() => vec![json!({ "type": "input_text", "text": s })],
        Value::Array(parts) => parts
            .iter()
            .filter_map(|p| match p.get("type").and_then(Value::as_str) {
                Some("text") => Some(json!({ "type": "input_text", "text": p.get("text").and_then(Value::as_str).unwrap_or("") })),
                Some("image_url") => {
                    let url = p.pointer("/image_url/url").and_then(Value::as_str)?;
                    Some(json!({ "type": "input_image", "image_url": url }))
                }
                _ => None,
            })
            .collect(),
        _ => Vec::new(),
    }
}

// ---- reasoning items across tool calls ----

/// With `store: false` the model loses its reasoning between a tool call and its result unless the
/// reasoning items go back with them. The loop keeps only `ToolCallReq`, so they are kept here, by
/// the id of the first call of the turn. A restart forgets them; the item is then left out.
type Held = Mutex<VecDeque<(String, Vec<Value>)>>;

fn held() -> &'static Held {
    static HELD: std::sync::OnceLock<Held> = std::sync::OnceLock::new();
    HELD.get_or_init(Default::default)
}

fn hold_reasoning(call_id: &str, items: Vec<Value>) {
    if items.is_empty() || call_id.is_empty() {
        return;
    }
    let mut held = held().lock().unwrap_or_else(|e| e.into_inner());
    held.retain(|(id, _)| id != call_id);
    held.push_back((call_id.to_string(), items));
    while held.len() > HELD_CALLS {
        held.pop_front();
    }
}

fn held_reasoning(call_id: &str) -> Vec<Value> {
    let held = held().lock().unwrap_or_else(|e| e.into_inner());
    held.iter().find(|(id, _)| id == call_id).map(|(_, items)| items.clone()).unwrap_or_default()
}

// ---- the stream ----

#[derive(Default)]
struct Call {
    item_id: String,
    call_id: String,
    name: String,
    arguments: String,
}

#[derive(Default)]
struct Run {
    content: String,
    reasoning: String,
    calls: Vec<Call>,
    /// Reasoning items of this turn, from `response.output_item.done`.
    thoughts: Vec<Value>,
    usage: Option<Usage>,
    completed: bool,
}

impl Run {
    /// Apply one event. An `Err` is the turn failing.
    fn apply<F: FnMut(Delta)>(&mut self, event: &Value, on_token: &mut F) -> Result<(), ProxyError> {
        let text = |name: &str| event.get(name).and_then(Value::as_str);
        match text("type") {
            Some("response.output_text.delta") => {
                if let Some(delta) = text("delta") {
                    self.content.push_str(delta);
                    on_token(Delta::Answer(delta));
                }
            }
            Some("response.reasoning_summary_text.delta") => {
                if let Some(delta) = text("delta") {
                    self.reasoning.push_str(delta);
                    on_token(Delta::Thinking(delta));
                }
            }
            Some("response.output_item.added") => {
                if let Some(item) = event.get("item").filter(|i| i["type"] == "function_call") {
                    self.call_for(item).name = item["name"].as_str().unwrap_or("").to_string();
                }
            }
            Some("response.function_call_arguments.delta") => {
                let (Some(item_id), Some(delta)) = (text("item_id"), text("delta")) else { return Ok(()) };
                if let Some(call) = self.calls.iter_mut().find(|c| c.item_id == item_id) {
                    call.arguments.push_str(delta);
                    on_token(Delta::Writing { tool: &call.name, args: &call.arguments });
                }
            }
            Some("response.output_item.done") => match event.get("item") {
                Some(item) if item["type"] == "function_call" => {
                    let call = self.call_for(item);
                    if let Some(name) = item["name"].as_str() {
                        call.name = name.to_string();
                    }
                    // The finished item is the whole call, whatever the pieces added up to.
                    if let Some(args) = item["arguments"].as_str() {
                        call.arguments = args.to_string();
                    }
                }
                Some(item) if item["type"] == "reasoning" => self.thoughts.push(item.clone()),
                _ => {}
            },
            Some("response.completed") => {
                self.usage = event.pointer("/response/usage").and_then(plan_usage);
                self.completed = true;
            }
            Some("response.failed") => {
                let error = event.pointer("/response/error").unwrap_or(&Value::Null);
                return Err(stream_error(error));
            }
            Some("response.incomplete") => {
                let why = event.pointer("/response/incomplete_details/reason").and_then(Value::as_str).unwrap_or("it ran out of room");
                return Err(ProxyError::Api {
                    status: 502,
                    message: format!("ChatGPT stopped before the answer was complete ({why})."),
                });
            }
            Some("error") => return Err(stream_error(event.get("error").unwrap_or(event))),
            _ => {}
        }
        Ok(())
    }

    /// The call an item belongs to, started if this is the first word of it.
    fn call_for(&mut self, item: &Value) -> &mut Call {
        let item_id = item["id"].as_str().unwrap_or("");
        let call_id = item["call_id"].as_str().unwrap_or("");
        let at = self
            .calls
            .iter()
            .position(|c| (!item_id.is_empty() && c.item_id == item_id) || (!call_id.is_empty() && c.call_id == call_id));
        let at = at.unwrap_or_else(|| {
            self.calls.push(Call { item_id: item_id.to_string(), call_id: call_id.to_string(), ..Call::default() });
            self.calls.len() - 1
        });
        let call = &mut self.calls[at];
        if call.call_id.is_empty() {
            call.call_id = call_id.to_string();
        }
        call
    }

    fn finish(self) -> TurnOutcome {
        let calls: Vec<ToolCallReq> = self
            .calls
            .into_iter()
            .map(|c| ToolCallReq {
                id: c.call_id,
                name: c.name,
                arguments: if c.arguments.trim().is_empty() { "{}".to_string() } else { c.arguments },
            })
            .collect();
        match calls.first() {
            Some(first) => {
                hold_reasoning(&first.id, self.thoughts);
                TurnOutcome::ToolCalls { calls, usage: self.usage }
            }
            None => TurnOutcome::Final { content: self.content, usage: self.usage, reasoning: self.reasoning },
        }
    }
}

fn plan_usage(u: &Value) -> Option<Usage> {
    let input = u.get("input_tokens").and_then(Value::as_u64)?;
    Some(Usage {
        prompt_tokens: input,
        output_tokens: u.get("output_tokens").and_then(Value::as_u64).unwrap_or(0),
        cached_tokens: u.pointer("/input_tokens_details/cached_tokens").and_then(Value::as_u64),
    })
}

// ---- errors (`CGP-6`) ----

/// An error before the stream opens: `{"error": {"code", "param", "message"}}`, or only
/// `{"detail": "..."}` with a 401, 403 or 503.
fn plan_error(status: u16, body: &str) -> ProxyError {
    let v: Value = serde_json::from_str(body).unwrap_or_default();
    let error = v.get("error").filter(|e| e.is_object());
    match error {
        Some(e) => {
            let mut mapped = coded_error(e["code"].as_str().unwrap_or(""), e["param"].as_str());
            if mapped.is_none() {
                mapped = by_status(status);
            }
            mapped.unwrap_or_else(|| ProxyError::Api {
                status,
                message: format!("{status} - {}", e["message"].as_str().unwrap_or("ChatGPT gave no reason")),
            })
        }
        None => by_status(status).unwrap_or_else(|| ProxyError::Api {
            status,
            message: format!("{status} - {}", v["detail"].as_str().unwrap_or("ChatGPT gave no reason")),
        }),
    }
}

/// An error after the stream opened: the same table, with the status the code stands for.
fn stream_error(error: &Value) -> ProxyError {
    let code = error["code"].as_str().unwrap_or("");
    coded_error(code, error["param"].as_str()).unwrap_or_else(|| ProxyError::Api {
        status: 502,
        message: format!("ChatGPT stopped with an error: {}", error["message"].as_str().unwrap_or("no reason given")),
    })
}

/// The rows of the table in 0.3.
fn coded_error(code: &str, param: Option<&str>) -> Option<ProxyError> {
    let api = |status: u16, message: String| Some(ProxyError::Api { status, message });
    match code {
        "subscription_sharing_usage_limit_exceeded" => api(
            429,
            format!("{NO_ROOM_LINE} See or change it at chatgpt.com/settings/usage."),
        ),
        "subscription_sharing_usage_unavailable" | "subscription_sharing_user_unavailable" => {
            api(503, "ChatGPT can't tell what your plan has left right now.".into())
        }
        "subscription_sharing_user_not_eligible" => api(403, NOT_ELIGIBLE_LINE.into()),
        "subscription_sharing_invalid_user" => api(401, SIGNED_OUT_LINE.into()),
        "subscription_sharing_unsupported_capability" => api(
            400,
            format!("ChatGPT can't do this with your plan: {}.", param.filter(|p| !p.is_empty()).unwrap_or("this request")),
        ),
        "subscription_sharing_route_not_supported"
        | "chatpass_v2_scope_not_authorized"
        | "chatpass_v2_invalid_authorization_context" => api(
            // OpenAI answers these with 403, but they are Poiesis's own mistake, not the person's
            // plan: a 403 would put "can't be used in other apps" on the card (`account_problem`).
            400,
            format!("Poiesis sent ChatGPT something it doesn't take ({code}). This is a bug in Poiesis."),
        ),
        _ => None,
    }
}

/// What a status alone says, for an answer with no code.
fn by_status(status: u16) -> Option<ProxyError> {
    match status {
        401 => Some(ProxyError::Api { status, message: SIGNED_OUT_LINE.into() }),
        403 => Some(ProxyError::Api { status, message: NOT_ELIGIBLE_LINE.into() }),
        503 => Some(ProxyError::Api { status, message: "ChatGPT can't tell what your plan has left right now.".into() }),
        _ => None,
    }
}

// ---- models (`CGP-7`) ----

#[derive(Deserialize)]
struct PlanModelList {
    #[serde(default)]
    models: Vec<PlanModel>,
}

#[derive(Deserialize)]
struct PlanModel {
    slug: String,
    #[serde(default)]
    display_name: Option<String>,
    #[serde(default)]
    visibility: Option<String>,
}

/// The models the signed-in plan lists. Signed out gives none, and the card says why; it does not
/// fail the other providers.
pub async fn discover(client: &reqwest::Client) -> Result<Vec<CloudModel>, String> {
    let token = |fresh: bool| async move {
        if fresh {
            chatgpt_auth::fresh_access_token(client).await
        } else {
            chatgpt_auth::access_token(client).await
        }
    };
    match discover_at(client, &format!("{BASE}/v1/models"), token).await? {
        Some(models) => Ok(models),
        None => {
            chatgpt_auth::sign_in_refused().await;
            super::record_outcome("chatgpt", Some(SIGNED_OUT_LINE.to_string()));
            Ok(Vec::new())
        }
    }
}

/// The plan's models, or `None` when ChatGPT refused the sign-in (also after one fresh token).
async fn discover_at<T, Fut>(client: &reqwest::Client, url: &str, token: T) -> Result<Option<Vec<CloudModel>>, String>
where
    T: Fn(bool) -> Fut,
    Fut: Future<Output = Result<String, ProxyError>>,
{
    let mut fresh = false;
    loop {
        let token = match token(fresh).await {
            Ok(t) => t,
            Err(e) if e.status() == Some(401) => return Ok(None),
            Err(e) => return Err(e.to_string()),
        };
        let resp = client
            .get(url)
            .bearer_auth(token)
            .timeout(Duration::from_secs(20))
            .send()
            .await
            .map_err(|e| e.to_string())?;
        match resp.status().as_u16() {
            401 if !fresh => fresh = true,
            401 => return Ok(None),
            200..=299 => {
                let list: PlanModelList = resp.json().await.map_err(|e| e.to_string())?;
                return Ok(Some(plan_models(list)));
            }
            status => return Err(format!("ChatGPT answered with an error ({status}).")),
        }
    }
}

/// Models marked `list` are the ones to offer; the others are for ChatGPT's own use.
fn plan_models(list: PlanModelList) -> Vec<CloudModel> {
    let mut models: Vec<CloudModel> = list
        .models
        .into_iter()
        .filter(|m| m.visibility.as_deref() == Some("list"))
        .map(|m| CloudModel {
            id: format!("chatgpt:{}", m.slug),
            name: m.display_name.filter(|n| !n.is_empty()).unwrap_or_else(|| m.slug.clone()),
            provider: "chatgpt".to_string(),
            vision: super::sees_by_name("openai", &m.slug).unwrap_or(true),
            model: m.slug,
            tools: true,
            // A plan run has no price (D5): never `.priced()`.
            prompt_per_mtok: None,
            output_per_mtok: None,
            window: None,
            score: None,
        })
        .collect();
    models.sort_by(|a, b| a.name.cmp(&b.name));
    models
}

#[cfg(test)]
mod tests {
    use super::super::mock_http::{serve, Resp};
    use super::*;
    use crate::runtime::proxy::clock_tests::SHORT;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;

    const TEXT: &str = include_str!("../../tests/fixtures/chatgpt/text_answer.sse");
    const THINKING: &str = include_str!("../../tests/fixtures/chatgpt/thinking_answer.sse");
    const ONE_CALL: &str = include_str!("../../tests/fixtures/chatgpt/one_tool_call.sse");
    const TWO_CALLS: &str = include_str!("../../tests/fixtures/chatgpt/two_tool_calls.sse");
    const WITH_REASONING: &str = include_str!("../../tests/fixtures/chatgpt/tool_call_with_reasoning.sse");
    const FAILED_LIMIT: &str = include_str!("../../tests/fixtures/chatgpt/failed_limit.sse");
    const FAILED_AFTER_TEXT: &str = include_str!("../../tests/fixtures/chatgpt/failed_after_text.sse");
    const CUT: &str = include_str!("../../tests/fixtures/chatgpt/cut.sse");
    const MODELS: &str = include_str!("../../tests/fixtures/chatgpt/models.json");

    fn api(status: u16, message: &str) -> ProxyError {
        ProxyError::Api { status, message: message.into() }
    }

    fn hi() -> Vec<Value> {
        vec![json!({ "role": "user", "content": "Hi" })]
    }

    /// What a run saw: how the turn ended, the words shown, and how many tokens were asked for.
    struct Seen {
        out: Result<TurnOutcome, ProxyError>,
        words: Vec<String>,
        writes: Vec<usize>,
        asked: Arc<AtomicUsize>,
        fresh: Arc<AtomicUsize>,
    }

    async fn run_with(base: &str, messages: &[Value], tools: &[Value], effort: Option<Effort>, cancel: &CancelFlag) -> Seen {
        let url = format!("{base}/v1/responses");
        let turn = Turn {
            url: &url,
            model: "gpt-test",
            clocks: SHORT,
            backoff: &[Duration::from_millis(10), Duration::from_millis(10)],
        };
        let (asked, fresh) = (Arc::new(AtomicUsize::new(0)), Arc::new(AtomicUsize::new(0)));
        let (a, f) = (asked.clone(), fresh.clone());
        let token = move |renewed: bool| {
            let n = if renewed { f.fetch_add(1, Ordering::SeqCst) + 1 } else { a.fetch_add(1, Ordering::SeqCst) + 1 };
            let name = if renewed { format!("renewed{n}") } else { format!("tok{n}") };
            async move { Ok::<String, ProxyError>(name) }
        };
        let mut words = Vec::new();
        let mut writes = Vec::new();
        let on_token = |d: Delta| match d {
            Delta::Answer(t) => words.push(format!("a:{t}")),
            Delta::Thinking(t) => words.push(format!("t:{t}")),
            Delta::Writing { args, .. } => writes.push(args.len()),
        };
        let client = reqwest::Client::new();
        let out = tokio::time::timeout(
            Duration::from_secs(8),
            stream_turn_to(&client, turn, token, messages, tools, effort, cancel, on_token),
        )
        .await
        .expect("the turn ended by itself");
        Seen { out, words, writes, asked, fresh }
    }

    async fn run(base: &str) -> Seen {
        run_with(base, &hi(), &[], Some(Effort::Low), &CancelFlag::new()).await
    }

    fn sse_server(body: &'static str) -> impl Fn(&super::super::mock_http::Req) -> Resp {
        move |_| Resp::sse(body)
    }

    #[tokio::test]
    async fn a_text_answer_streams_and_counts() {
        let mock = serve(sse_server(TEXT)).await;
        let seen = run(&mock.base).await;
        assert_eq!(seen.words, ["a:Hel", "a:lo"]);
        match seen.out {
            Ok(TurnOutcome::Final { content, usage, reasoning }) => {
                assert_eq!(content, "Hello");
                assert!(reasoning.is_empty());
                let u = usage.expect("usage");
                assert_eq!((u.prompt_tokens, u.output_tokens, u.cached_tokens), (12, 3, Some(4)));
            }
            other => panic!("{other:?}"),
        }
        let req = &mock.requests()[0];
        assert_eq!(req.path, "/v1/responses");
        assert_eq!(req.header("authorization"), Some("Bearer tok1"));
        let body = req.json();
        assert_eq!((body["stream"].clone(), body["store"].clone()), (json!(true), json!(false)));
        assert_eq!(body["input"][0], json!({ "type": "message", "role": "user", "content": [{ "type": "input_text", "text": "Hi" }] }));
        assert_eq!(body["reasoning"], json!({ "effort": "low", "summary": "auto" }));
    }

    /// Thinking and the answer arrive on one stream and must never merge.
    #[tokio::test]
    async fn thinking_is_shown_and_never_becomes_the_answer() {
        let mock = serve(sse_server(THINKING)).await;
        let seen = run(&mock.base).await;
        assert_eq!(seen.words, ["t:Let me ", "t:think.", "a:42"]);
        assert!(matches!(&seen.out, Ok(TurnOutcome::Final { content, reasoning, .. }) if content == "42" && reasoning == "Let me think."), "{:?}", seen.out);
    }

    #[tokio::test]
    async fn one_tool_call_streamed_in_three_pieces() {
        let mock = serve(sse_server(ONE_CALL)).await;
        let tools = [json!({ "type": "function", "function": { "name": "list_files", "description": "d", "parameters": { "type": "object" } } })];
        let seen = run_with(&mock.base, &hi(), &tools, None, &CancelFlag::new()).await;
        assert_eq!(seen.writes, [4, 9, 12], "the arguments so far, after each piece");
        match seen.out {
            Ok(TurnOutcome::ToolCalls { calls, .. }) => {
                assert_eq!(calls.len(), 1);
                assert_eq!((calls[0].id.as_str(), calls[0].name.as_str()), ("call_one", "list_files"));
                assert_eq!(calls[0].arguments, r#"{"path":"."}"#);
            }
            other => panic!("{other:?}"),
        }
        let body = mock.requests()[0].json();
        assert_eq!(body["tools"][0]["type"], "namespace");
        assert_eq!(body["tools"][0]["name"], "poiesis");
        assert_eq!(body["tools"][0]["tools"][0]["name"], "list_files");
        assert!(body.get("reasoning").is_none(), "no effort, no field");
    }

    #[tokio::test]
    async fn two_tool_calls_in_one_turn() {
        let mock = serve(sse_server(TWO_CALLS)).await;
        let seen = run(&mock.base).await;
        match seen.out {
            Ok(TurnOutcome::ToolCalls { calls, .. }) => {
                let got: Vec<_> = calls.iter().map(|c| (c.id.as_str(), c.name.as_str(), c.arguments.as_str())).collect();
                assert_eq!(got, [("call_two_a", "read_file", r#"{"path":"a.txt"}"#), ("call_two_b", "list_files", r#"{"path":"."}"#)]);
            }
            other => panic!("{other:?}"),
        }
    }

    /// With `store: false` the model needs its reasoning back with the call it made.
    #[tokio::test]
    async fn the_next_request_carries_the_reasoning_item_and_the_namespaced_call() {
        let mock = serve(sse_server(WITH_REASONING)).await;
        let seen = run(&mock.base).await;
        assert!(matches!(seen.out, Ok(TurnOutcome::ToolCalls { .. })));
        let messages = [
            json!({ "role": "user", "content": "files?" }),
            json!({ "role": "assistant", "content": "", "tool_calls": [
                { "id": "call_keep_1", "type": "function", "function": { "name": "list_files", "arguments": "{}" } }
            ] }),
            json!({ "role": "tool", "tool_call_id": "call_keep_1", "content": "a.txt" }),
        ];
        let input = request_body("m", &messages, &[], None)["input"].clone();
        assert_eq!(input[1]["type"], "reasoning");
        assert_eq!(input[1]["encrypted_content"], "ENC-KEEP");
        assert_eq!(
            input[2],
            json!({ "type": "function_call", "call_id": "call_keep_1", "name": "list_files", "namespace": "poiesis", "arguments": "{}" })
        );
        assert_eq!(input[3], json!({ "type": "function_call_output", "call_id": "call_keep_1", "output": "a.txt" }));
        // A call from before a restart has no item to give, and that is fine.
        let old = [json!({ "role": "assistant", "tool_calls": [{ "id": "call_unknown", "function": { "name": "n", "arguments": "{}" } }] })];
        assert_eq!(request_body("m", &old, &[], None)["input"][0]["type"], "function_call");
    }

    #[test]
    fn held_reasoning_is_bounded_and_the_oldest_goes_first() {
        for n in 0..(HELD_CALLS + 5) {
            hold_reasoning(&format!("bound_{n}"), vec![json!({ "type": "reasoning" })]);
        }
        assert!(held_reasoning("bound_0").is_empty());
        assert!(!held_reasoning(&format!("bound_{}", HELD_CALLS + 4)).is_empty());
        assert!(held().lock().unwrap().len() <= HELD_CALLS);
    }

    #[test]
    fn a_picture_goes_in_as_an_input_image() {
        let messages = [json!({ "role": "user", "content": [
            { "type": "text", "text": "What is this?" },
            { "type": "image_url", "image_url": { "url": "data:image/png;base64,AAAA" } },
        ] })];
        let parts = request_body("m", &messages, &[], None)["input"][0]["content"].clone();
        assert_eq!(parts, json!([
            { "type": "input_text", "text": "What is this?" },
            { "type": "input_image", "image_url": "data:image/png;base64,AAAA" },
        ]));
    }

    /// The route rejects a `system` item, so the first one is the instructions and a later one is a
    /// developer message at its place.
    #[test]
    fn a_second_system_message_becomes_a_developer_message() {
        let messages = [
            json!({ "role": "system", "content": "You are Poiesis." }),
            json!({ "role": "user", "content": "Hi" }),
            json!({ "role": "system", "content": "Be brief." }),
        ];
        let body = request_body("m", &messages, &[], None);
        assert_eq!(body["instructions"], "You are Poiesis.");
        assert_eq!(body["input"][1], json!({ "type": "message", "role": "developer", "content": "Be brief." }));
        assert!(body["input"].as_array().unwrap().iter().all(|i| i["role"] != "system"));
    }

    /// The route answers 400 to any of these, so none may ever be sent.
    #[test]
    fn no_field_the_route_refuses_is_ever_sent() {
        let tools = [json!({ "type": "function", "function": { "name": "t", "parameters": {} } })];
        let messages = [
            json!({ "role": "system", "content": "s" }),
            json!({ "role": "user", "content": "u" }),
            json!({ "role": "system", "content": "later" }),
        ];
        for effort in [None, Some(Effort::Off), Some(Effort::Low), Some(Effort::Medium), Some(Effort::High), Some(Effort::Provider)] {
            let body = request_body("m", &messages, &tools, effort);
            let keys: Vec<&String> = body.as_object().unwrap().keys().collect();
            for banned in FORBIDDEN {
                assert!(!keys.iter().any(|k| *k == banned), "{banned} was sent");
            }
        }
        assert_eq!(request_body("m", &messages, &tools, Some(Effort::Off))["reasoning"]["effort"], "low");
        assert_eq!(request_body("m", &messages, &tools, Some(Effort::Medium))["reasoning"]["effort"], "medium");
        assert_eq!(request_body("m", &messages, &tools, Some(Effort::High))["reasoning"]["effort"], "high");
        assert!(request_body("m", &messages, &tools, Some(Effort::Provider)).get("reasoning").is_none());
    }

    #[tokio::test]
    async fn a_failed_stream_says_the_plan_has_no_room() {
        let mock = serve(sse_server(FAILED_LIMIT)).await;
        let seen = run(&mock.base).await;
        let e = seen.out.unwrap_err();
        assert_eq!(e.status(), Some(429));
        assert!(e.to_string().contains("no room left") && e.to_string().contains("chatgpt.com/settings/usage"), "{e}");
        assert_eq!(mock.requests().len(), 1, "a limit is not asked again");
    }

    #[tokio::test]
    async fn a_stream_that_ends_before_completed_is_a_failure() {
        let mock = serve(sse_server(CUT)).await;
        let seen = run(&mock.base).await;
        let e = seen.out.unwrap_err();
        assert_eq!(e.status(), Some(502));
        assert!(e.to_string().contains("stopped before the answer was complete"), "{e}");
    }

    #[tokio::test]
    async fn stop_ends_the_turn_mid_stream() {
        let mut slow = Resp::sse(": hand-written\n\n");
        slow.chunks.push((0, "data: {\"type\":\"response.output_text.delta\",\"delta\":\"Hi\"}\n\n".into()));
        slow.hold = true;
        let slow = Arc::new(std::sync::Mutex::new(Some(slow)));
        let mock = serve(move |_| slow.lock().unwrap().take().expect("one request")).await;
        let cancel = CancelFlag::new();
        let stopper = cancel.clone();
        let url = format!("{}/v1/responses", mock.base);
        let turn = Turn { url: &url, model: "m", clocks: SHORT, backoff: &[] };
        let client = reqwest::Client::new();
        let out = tokio::time::timeout(
            Duration::from_secs(5),
            stream_turn_to(&client, turn, |_| async { Ok::<_, ProxyError>("t".to_string()) }, &hi(), &[], None, &cancel, |_| stopper.cancel()),
        )
        .await
        .expect("Stop ended it");
        assert!(matches!(out, Ok(TurnOutcome::Cancelled)), "{out:?}");
    }

    // ---- errors ----

    /// Every row of the table in 0.3, before the stream opens.
    #[test]
    fn each_error_code_maps_to_its_line() {
        let body = |code: &str, param: &str| format!(r#"{{"error":{{"code":"{code}","param":{param},"message":"m"}}}}"#);
        let said = |status: u16, code: &str, param: &str| plan_error(status, &body(code, param));

        let e = said(429, "subscription_sharing_usage_limit_exceeded", "null");
        assert_eq!(e.status(), Some(429));
        assert_eq!(
            e.to_string(),
            "Your ChatGPT plan has no room left for Poiesis right now. See or change it at chatgpt.com/settings/usage."
        );
        for code in ["subscription_sharing_usage_unavailable", "subscription_sharing_user_unavailable"] {
            assert_eq!(said(503, code, "null").status(), Some(503), "{code}");
        }
        let e = said(403, "subscription_sharing_user_not_eligible", "null");
        assert_eq!((e.status(), e.to_string().as_str()), (Some(403), NOT_ELIGIBLE_LINE));
        let e = said(401, "subscription_sharing_invalid_user", "null");
        assert_eq!((e.status(), e.to_string().as_str()), (Some(401), SIGNED_OUT_LINE));
        assert_eq!(said(400, "subscription_sharing_unsupported_capability", "\"tools\"").to_string(), "ChatGPT can't do this with your plan: tools.");
        assert_eq!(said(400, "subscription_sharing_unsupported_capability", "null").to_string(), "ChatGPT can't do this with your plan: this request.");
        for code in ["subscription_sharing_route_not_supported", "chatpass_v2_scope_not_authorized", "chatpass_v2_invalid_authorization_context"] {
            let e = said(403, code, "null");
            assert_eq!(e.status(), Some(400), "a bug in Poiesis is not the plan's fault");
            assert_eq!(super::super::account_problem(super::super::Provider::ChatGpt, 400), None, "so the card stays quiet");
            assert!(e.to_string().contains(code) && e.to_string().contains("bug in Poiesis"), "{e}");
        }
        // No error object: only a detail, with 401, 403 or 503.
        for (status, line) in [(401, SIGNED_OUT_LINE), (403, NOT_ELIGIBLE_LINE)] {
            let e = plan_error(status, r#"{"detail":"nope"}"#);
            assert_eq!((e.status(), e.to_string().as_str()), (Some(status), line));
        }
        assert_eq!(plan_error(503, r#"{"detail":"later"}"#).status(), Some(503));
        // Anything else keeps what ChatGPT said.
        assert!(plan_error(400, &body("other", "null")).to_string().contains("m"));
        assert!(plan_error(500, "<html>").to_string().starts_with("500"));
    }

    #[tokio::test]
    async fn a_401_asks_for_a_fresh_token_once_and_sends_again() {
        let calls = Arc::new(AtomicUsize::new(0));
        let n = calls.clone();
        let mock = serve(move |_| {
            if n.fetch_add(1, Ordering::SeqCst) == 0 {
                Resp::json(401, r#"{"error":{"code":"subscription_sharing_invalid_user"}}"#)
            } else {
                Resp::sse(TEXT)
            }
        })
        .await;
        let seen = run(&mock.base).await;
        assert!(matches!(seen.out, Ok(TurnOutcome::Final { .. })), "{:?}", seen.out);
        assert_eq!((seen.asked.load(Ordering::SeqCst), seen.fresh.load(Ordering::SeqCst)), (1, 1));
        let sent: Vec<_> = mock.requests().iter().map(|r| r.header("authorization").unwrap().to_string()).collect();
        assert_eq!(sent, ["Bearer tok1", "Bearer renewed1"]);
    }

    #[tokio::test]
    async fn a_second_401_is_the_signed_out_line() {
        let mock = serve(|_| Resp::json(401, r#"{"detail":"no"}"#)).await;
        let seen = run(&mock.base).await;
        let e = seen.out.unwrap_err();
        assert_eq!((e.status(), e.to_string().as_str()), (Some(401), SIGNED_OUT_LINE));
        assert_eq!(mock.requests().len(), 2, "one fresh token, no more");
    }

    #[tokio::test]
    async fn a_503_waits_and_asks_again_then_gives_up() {
        let calls = Arc::new(AtomicUsize::new(0));
        let n = calls.clone();
        let mock = serve(move |_| {
            if n.fetch_add(1, Ordering::SeqCst) < 2 {
                Resp::json(503, r#"{"error":{"code":"subscription_sharing_usage_unavailable"}}"#)
            } else {
                Resp::sse(TEXT)
            }
        })
        .await;
        assert!(matches!(run(&mock.base).await.out, Ok(TurnOutcome::Final { .. })));
        assert_eq!(mock.requests().len(), 3);

        let down = serve(|_| Resp::json(503, r#"{"detail":"later"}"#)).await;
        let e = run(&down.base).await.out.unwrap_err();
        assert_eq!((e.status(), e.to_string().as_str()), (Some(503), "ChatGPT is busy. Try again in a minute."));
        assert_eq!(down.requests().len(), 3, "the first ask and two waits");
    }

    /// Once words were shown, asking again would show them twice.
    #[tokio::test]
    async fn a_failure_after_words_is_not_asked_again() {
        let mock = serve(sse_server(FAILED_AFTER_TEXT)).await;
        let seen = run(&mock.base).await;
        assert_eq!(seen.words, ["a:Some words"]);
        assert_eq!(seen.out.unwrap_err().status(), Some(503));
        assert_eq!(mock.requests().len(), 1);
    }

    // ---- models ----

    #[tokio::test]
    async fn the_plan_lists_only_what_it_marks_for_listing_and_prices_nothing() {
        let mock = serve(|req| {
            assert_eq!(req.path, "/v1/models");
            Resp::json(200, MODELS)
        })
        .await;
        let client = reqwest::Client::new();
        let models = discover_at(&client, &format!("{}/v1/models", mock.base), |_| async { Ok("t".to_string()) }).await.unwrap().unwrap();
        assert_eq!(models.len(), 1);
        let m = &models[0];
        assert_eq!((m.id.as_str(), m.name.as_str(), m.provider.as_str(), m.model.as_str()), ("chatgpt:gpt-5.2", "GPT-5.2", "chatgpt", "gpt-5.2"));
        assert!(m.tools && m.vision);
        assert_eq!((m.prompt_per_mtok, m.output_per_mtok, m.window), (None, None, None));
    }

    #[tokio::test]
    async fn signed_out_gives_no_models_instead_of_an_error() {
        let mock = serve(|_| Resp::json(401, "{}")).await;
        let client = reqwest::Client::new();
        let url = format!("{}/v1/models", mock.base);
        let out = discover_at(&client, &url, |_| async { Ok("t".to_string()) }).await;
        assert!(out.unwrap().is_none(), "refused, so the caller forgets the sign-in");
        assert_eq!(mock.requests().len(), 2, "one fresh token, no more");
        let refused = discover_at(&client, &url, |_| async { Err(api(401, SIGNED_OUT_LINE)) }).await;
        assert!(refused.unwrap().is_none());
    }
}
