//! Agents on a server, spoken to over AG-UI 1.0 (`plans/AGUI_AGENTS_PLAN.md`,
//! `AGU-2` to `AGU-9`).
//!
//! Poiesis is only the client. One job is one thread on the server and one or
//! more runs: a `POST` with one `RunAgentInput`, answered by a stream of events.
//! The events are read as `serde_json::Value`, as the ACP driver reads its lines:
//! the community Rust crates speak AG-UI 0.x and are not used.
//!
//! Rules this driver keeps, all from the spec (0.3 of the plan):
//! - A stream starts with `RUN_STARTED` and ends with `RUN_FINISHED` or `RUN_ERROR`.
//!   A stream that ends without either is a cut-off run: no finish is made up.
//! - There is no cancel from the client. Stop drops the connection, and the
//!   timeline says the server may finish on its own.
//! - Tool arguments are not acted on before `TOOL_CALL_END`.
//! - The token goes to the saved address only. Redirects are never followed.
//! - What the server says is outside content: nothing here is trusted.

use std::collections::{HashSet, VecDeque};
use std::time::{Duration, Instant};

use async_trait::async_trait;
use serde_json::{json, Value};

use crate::agent::{AgentEvent, QuestionOption};
use crate::agent::fleet::Answer;
use crate::runtime::proxy::{until_cancelled, CancelFlag, Usage};

use super::driver::{Approvals, Capabilities, DriverError, Endpoint, EngineDriver, ExternalOutcome, ExternalTurn, Job};
use super::approve::{ask_question, Asked, ToolKind, Verdict};
use super::play::{clip, play, steers_of, Ev};
use super::tools::{self, Tools};
use super::EngineKind;

/// The protocol version this client states.
pub const PROTOCOL: &str = "1.0";
/// How long **is it there** waits for any answer.
pub const REACH_TIMEOUT: Duration = Duration::from_secs(5);
/// How long a connection may take to open.
pub const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
/// An event larger than this is dropped and counted.
pub const MAX_EVENT_BYTES: usize = 1024 * 1024;
/// The most runs one job may make (interrupts, tool answers and steers each make one).
pub const MAX_ROUNDS: usize = 40;

/// What is kept of the arguments of a tool call of the server's own.
const ARGS_CAP: usize = 4_000;
/// A call of ours is run from its arguments, so they are kept whole up to the
/// largest thing `present` takes (`SURFACE_CAP_BYTES`).
const OUR_ARGS_CAP: usize = 65_536;
/// What is shown of a tool result.
const RESULT_CAP: usize = 600;

const NO_ADDRESS: &str = "No address is saved for it. Add it under External agents.";
const NOT_AG_UI: &str = "It didn't answer as an AG-UI agent.";

// ---- the address ----

/// The address as it will be saved, or why it cannot be (`D1`): `https://`, or
/// `http://` only to this computer, and no login in the address itself.
pub fn check_url(url: &str) -> Result<String, String> {
    let parsed = reqwest::Url::parse(url.trim()).map_err(|_| "That isn't a web address.".to_string())?;
    let Some(host) = parsed.host_str() else { return Err("That isn't a web address.".into()) };
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("Put the token in the Token field, not in the address.".into());
    }
    match parsed.scheme() {
        "https" => {}
        "http" if crate::agent::mail::is_loopback(host) => {}
        "http" => return Err("Use an https:// address. Plain http:// is only for an agent on this computer.".into()),
        _ => return Err("That isn't a web address.".into()),
    }
    Ok(parsed.to_string())
}

/// The one client every request of this module goes through. A redirect is
/// never followed, so the token cannot be handed to another address. There is
/// no overall timeout: the job's own limit and Stop govern.
fn client() -> Result<reqwest::Client, reqwest::Error> {
    reqwest::Client::builder().redirect(reqwest::redirect::Policy::none()).connect_timeout(CONNECT_TIMEOUT).build()
}

/// Why a request failed, in a few words, without the address.
fn short_reason(e: &reqwest::Error) -> String {
    if e.is_timeout() {
        return "it took too long to answer".into();
    }
    if e.is_connect() {
        return "nothing answers there".into();
    }
    let mut text = e.to_string();
    if let Some(u) = e.url() {
        text = text.replace(u.as_str(), "the address");
    }
    clip(&text, 120)
}

/// `text` with the token taken out of it.
fn redact(text: &str, token: Option<&str>) -> String {
    match token.filter(|t| !t.is_empty()) {
        Some(t) => text.replace(t, "[token]"),
        None => text.to_string(),
    }
}

/// Is something there? A `GET` with a short wait. Any HTTP answer counts: the
/// spec only defines `POST`, so a `405` is normal. A refused token is said.
pub async fn reach(url: &str, token: Option<&str>) -> Result<(), String> {
    let client = client().map_err(|e| format!("I can't reach it: {}.", short_reason(&e)))?;
    let mut req = client.get(url).timeout(REACH_TIMEOUT);
    if let Some(t) = token.filter(|t| !t.is_empty()) {
        req = req.bearer_auth(t);
    }
    match req.send().await {
        Ok(r) if matches!(r.status().as_u16(), 401 | 403) => Err("It answers, but it refused the token.".into()),
        Ok(_) => Ok(()),
        Err(e) => Err(format!("I can't reach it: {}.", short_reason(&e))),
    }
}

// ---- the request ----

/// The first bytes of a body, for an error text.
async fn head_of(mut resp: reqwest::Response, max: usize) -> String {
    let mut out: Vec<u8> = Vec::new();
    let read = async {
        while out.len() < max {
            match resp.chunk().await {
                Ok(Some(c)) => out.extend_from_slice(&c),
                _ => break,
            }
        }
    };
    let _ = tokio::time::timeout(Duration::from_secs(5), read).await;
    String::from_utf8_lossy(&out).to_string()
}

/// `POST` one run and return the open stream, or say why not (`AGU-4`).
async fn post(
    client: &reqwest::Client,
    ep: &Endpoint,
    input: &Value,
    cancel: &CancelFlag,
    deadline: Instant,
) -> Result<reqwest::Response, DriverError> {
    let mut req = client.post(&ep.url).header("Accept", "text/event-stream").json(input);
    if let Some(t) = ep.token.as_deref().filter(|t| !t.is_empty()) {
        req = req.bearer_auth(t);
    }
    let sent = until_cancelled(cancel, tokio::time::timeout_at(tokio::time::Instant::from_std(deadline), req.send())).await;
    let resp = match sent {
        None => return Err(DriverError::Cancelled),
        Some(Err(_)) => return Err(DriverError::TimedOut),
        Some(Ok(Err(e))) => return Err(DriverError::Start(format!("I can't reach it: {}.", short_reason(&e)))),
        Some(Ok(Ok(r))) => r,
    };
    let status = resp.status();
    if status.is_success() {
        let is_stream = resp
            .headers()
            .get("content-type")
            .and_then(|v| v.to_str().ok())
            .is_some_and(|v| v.to_ascii_lowercase().contains("text/event-stream"));
        return if is_stream { Ok(resp) } else { Err(DriverError::Protocol(NOT_AG_UI.into())) };
    }
    Err(match status.as_u16() {
        401 | 403 => DriverError::NeedsSignIn("the server refused the token. Check it under External agents.".into()),
        404 => DriverError::Start("Nothing answers at that address.".into()),
        300..=399 => DriverError::Start("The address sends me somewhere else. Put the final address under External agents.".into()),
        code => {
            let body = head_of(resp, 400).await;
            let body = redact(&body, ep.token.as_deref());
            DriverError::Start(format!("The server said {code}: {}", clip(&super::run::defang(&body), 200)))
        }
    })
}

// ---- the stream ----

/// Server-sent events cut out of the bytes as they come: lines on `\n`, a
/// trailing `\r` dropped, `data:` lines joined by `\n` until an empty line ends
/// the event. `event:`, `id:`, `retry:` and comment lines are skipped.
#[derive(Default)]
struct Frames {
    buf: Vec<u8>,
    data: String,
    has_data: bool,
    /// The event in progress is over the limit: it is dropped when it ends.
    oversize: bool,
    /// The rest of a line that was over the limit is thrown away.
    skipping: bool,
    ready: VecDeque<Value>,
    /// Events that were too big, or were not JSON.
    dropped: u32,
}

impl Frames {
    fn feed(&mut self, mut bytes: &[u8]) {
        if self.skipping {
            match bytes.iter().position(|b| *b == b'\n') {
                Some(i) => {
                    bytes = &bytes[i + 1..];
                    self.skipping = false;
                }
                None => return,
            }
        }
        self.buf.extend_from_slice(bytes);
        while let Some(nl) = self.buf.iter().position(|b| *b == b'\n') {
            let mut line: Vec<u8> = self.buf.drain(..=nl).collect();
            line.pop();
            if line.last() == Some(&b'\r') {
                line.pop();
            }
            self.line(&line);
        }
        if self.buf.len() > MAX_EVENT_BYTES {
            self.buf.clear();
            self.oversize = true;
            self.skipping = true;
        }
    }

    fn line(&mut self, line: &[u8]) {
        if line.is_empty() {
            self.dispatch();
            return;
        }
        let text = String::from_utf8_lossy(line);
        let Some(rest) = text.strip_prefix("data:") else { return };
        let rest = rest.strip_prefix(' ').unwrap_or(rest);
        if self.oversize {
            return;
        }
        if self.data.len() + rest.len() + 1 > MAX_EVENT_BYTES {
            self.oversize = true;
            self.data.clear();
            return;
        }
        if self.has_data {
            self.data.push('\n');
        }
        self.data.push_str(rest);
        self.has_data = true;
    }

    fn dispatch(&mut self) {
        if self.has_data || self.oversize {
            if self.oversize {
                self.dropped += 1;
            } else {
                match serde_json::from_str::<Value>(&self.data) {
                    Ok(v) => self.ready.push_back(v),
                    Err(_) => self.dropped += 1,
                }
            }
        }
        self.data.clear();
        self.has_data = false;
        self.oversize = false;
    }

    /// The stream ended: what is left is the last line and the last event.
    fn finish(&mut self) {
        if !self.buf.is_empty() && !self.skipping {
            let mut line = std::mem::take(&mut self.buf);
            if line.last() == Some(&b'\r') {
                line.pop();
            }
            self.line(&line);
        }
        self.dispatch();
    }
}

/// An open response, read event by event.
struct Sse {
    resp: reqwest::Response,
    frames: Frames,
    done: bool,
}

impl Sse {
    fn new(resp: reqwest::Response) -> Sse {
        Sse { resp, frames: Frames::default(), done: false }
    }

    /// The next event, or `None` when the stream ended.
    async fn next(&mut self) -> Result<Option<Value>, reqwest::Error> {
        loop {
            if let Some(v) = self.frames.ready.pop_front() {
                return Ok(Some(v));
            }
            if self.done {
                return Ok(None);
            }
            match self.resp.chunk().await? {
                Some(c) => self.frames.feed(&c),
                None => {
                    self.done = true;
                    self.frames.finish();
                }
            }
        }
    }
}

/// The next event, with Stop and the job's time limit watched.
async fn next_event(sse: &mut Sse, cancel: &CancelFlag, deadline: Instant) -> Result<Option<Value>, DriverError> {
    match until_cancelled(cancel, tokio::time::timeout_at(tokio::time::Instant::from_std(deadline), sse.next())).await {
        None => Err(DriverError::Cancelled),
        Some(Err(_)) => Err(DriverError::TimedOut),
        // A cut connection is a stream that ended early.
        Some(Ok(Err(_))) => Ok(None),
        Some(Ok(Ok(v))) => Ok(v),
    }
}

// ---- what a run has seen ----

/// One message of the assistant, as the server told it.
struct Msg {
    id: String,
    text: String,
    calls: Vec<String>,
}

/// One tool call, as the server told it.
struct Call {
    id: String,
    name: String,
    args: String,
    ended: bool,
    /// A tool Poiesis offered in this job (`AGU-9`). A call by any other name is
    /// the server's own, even one named like a tool of ours that was not offered.
    ours: bool,
    /// The server sent the result itself.
    resulted: bool,
}

/// Everything one job knows: the thread on the server and the run in progress.
struct Thread {
    id: String,
    /// The names of the tools Poiesis sent in `tools`.
    offered: HashSet<String>,
    /// What goes again in every run of the thread.
    messages: Vec<Value>,
    state: Value,
    // ---- the run in progress
    run_id: String,
    started: bool,
    msgs: Vec<Msg>,
    fresh: bool,
    calls: Vec<Call>,
    /// `tool` messages the server sent in this run.
    results: Vec<Value>,
    chunk_call: Option<String>,
    skip_msgs: HashSet<String>,
    // ---- the whole job
    /// Steps shown and not yet closed: tool calls, sub-agents.
    open: Vec<String>,
    usage: Option<Usage>,
    model: Option<String>,
    unknown: u32,
    bad_patches: u32,
    last_text: String,
    texts: Vec<String>,
    denials: Vec<String>,
    /// Try it: the agent wanted to ask, and nobody answers.
    asked_try_it: bool,
    /// LangGraph's old `on_interrupt` event of this run: what it asked (`ASK-4`).
    on_interrupt: Option<Value>,
}

/// What a finished run said about how it ended.
enum Ended {
    /// No outcome, or `success`: the ids of the calls waiting for an answer.
    Success { pending: Vec<String> },
    Interrupt(Vec<Value>),
    Cancelled,
}

impl Thread {
    fn new() -> Thread {
        Thread {
            id: uuid::Uuid::new_v4().to_string(),
            offered: HashSet::new(),
            messages: Vec::new(),
            state: json!({}),
            run_id: String::new(),
            started: false,
            msgs: Vec::new(),
            fresh: true,
            calls: Vec::new(),
            results: Vec::new(),
            chunk_call: None,
            skip_msgs: HashSet::new(),
            open: Vec::new(),
            usage: None,
            model: None,
            unknown: 0,
            bad_patches: 0,
            last_text: String::new(),
            texts: Vec::new(),
            denials: Vec::new(),
            asked_try_it: false,
            on_interrupt: None,
        }
    }

    fn begin_round(&mut self) {
        self.run_id = uuid::Uuid::new_v4().to_string();
        self.started = false;
        self.msgs.clear();
        self.fresh = true;
        self.calls.clear();
        self.results.clear();
        self.chunk_call = None;
        self.skip_msgs.clear();
        self.on_interrupt = None;
    }

    /// A question the person never saw or never answered, as one step that failed.
    fn refused_step(&mut self, words: &str) -> Vec<Ev> {
        let id = format!("ask_{}", uuid::Uuid::new_v4().simple());
        let start = self.step_start(&id, "asked".into(), "you something".into());
        self.step_end(&id);
        vec![start, Ev::StepError { id, error: words.into() }]
    }

    fn step_start(&mut self, id: &str, verb: String, target: String) -> Ev {
        if !self.open.iter().any(|o| o == id) {
            self.open.push(id.to_string());
        }
        Ev::StepStart { id: id.to_string(), verb, target }
    }

    /// A step that was open is closed. `false` when it was not shown.
    fn step_end(&mut self, id: &str) -> bool {
        let before = self.open.len();
        self.open.retain(|o| o != id);
        self.open.len() != before
    }

    /// Steps that began and never ended when the job did: shown as stopped.
    fn close_open_steps(&mut self) -> Vec<Ev> {
        std::mem::take(&mut self.open)
            .into_iter()
            .map(|id| Ev::StepError { id, error: "it stopped before this finished".into() })
            .collect()
    }

    fn text_start(&mut self, id: &str, role: Option<&str>) {
        if role.is_some_and(|r| r != "assistant") {
            self.skip_msgs.insert(id.to_string());
            return;
        }
        if !self.msgs.iter().any(|m| m.id == id) {
            self.msgs.push(Msg { id: id.to_string(), text: String::new(), calls: Vec::new() });
        }
        self.fresh = true;
    }

    fn text_content(&mut self, id: &str, delta: &str) -> Vec<Ev> {
        if self.skip_msgs.contains(id) || delta.is_empty() {
            return Vec::new();
        }
        if !self.msgs.iter().any(|m| m.id == id) {
            self.text_start(id, None);
        }
        if let Some(m) = self.msgs.iter_mut().find(|m| m.id == id) {
            m.text.push_str(delta);
        }
        let fresh = std::mem::take(&mut self.fresh);
        vec![Ev::Delta { text: delta.to_string(), fresh }]
    }

    /// A tool call belongs to the message it names, or else to the last one.
    fn attach(&mut self, call_id: &str, parent: Option<&str>) {
        let at = match parent {
            Some(p) => self.msgs.iter().position(|m| m.id == p),
            None => self.msgs.len().checked_sub(1),
        };
        let at = match at {
            Some(i) => i,
            None => {
                let id = parent.map(String::from).unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
                self.msgs.push(Msg { id, text: String::new(), calls: Vec::new() });
                self.msgs.len() - 1
            }
        };
        self.msgs[at].calls.push(call_id.to_string());
    }

    fn call_start(&mut self, id: &str, name: &str, parent: Option<&str>) -> Vec<Ev> {
        if self.calls.iter().any(|c| c.id == id) {
            return Vec::new();
        }
        let ours = self.offered.contains(name);
        self.calls.push(Call { id: id.to_string(), name: name.to_string(), args: String::new(), ended: false, ours, resulted: false });
        self.attach(id, parent);
        if ours {
            return Vec::new();
        }
        self.fresh = true;
        vec![self.step_start(id, "used".into(), name.to_string())]
    }

    fn call_args(&mut self, id: &str, delta: &str) {
        let Some(c) = self.calls.iter_mut().find(|c| c.id == id) else { return };
        let cap = if c.ours { OUR_ARGS_CAP } else { ARGS_CAP };
        for ch in delta.chars() {
            if c.args.len() + ch.len_utf8() > cap {
                break;
            }
            c.args.push(ch);
        }
    }

    /// `TOOL_CALL_END`: a call of ours is shown now, and run after the run.
    fn call_end(&mut self, id: &str) -> Vec<Ev> {
        if self.chunk_call.as_deref() == Some(id) {
            self.chunk_call = None;
        }
        let Some(i) = self.calls.iter().position(|c| c.id == id) else { return Vec::new() };
        if self.calls[i].ended {
            return Vec::new();
        }
        self.calls[i].ended = true;
        if !self.calls[i].ours {
            return Vec::new();
        }
        let args = serde_json::from_str::<Value>(&self.calls[i].args).unwrap_or_else(|_| json!({}));
        let (verb, target) = tools::describe(&self.calls[i].name, &args);
        self.fresh = true;
        vec![self.step_start(id, verb, target)]
    }

    /// A chunked tool call has no end of its own: a new one, or the end of the run, closes it.
    fn close_chunks(&mut self) -> Vec<Ev> {
        match self.chunk_call.take() {
            Some(id) => self.call_end(&id),
            None => Vec::new(),
        }
    }

    fn add_usage(&mut self, u: &Value) {
        let items: Vec<&Value> = match u {
            Value::Array(a) => a.iter().collect(),
            Value::Null => Vec::new(),
            other => vec![other],
        };
        for it in items {
            let n = |k: &str| it.get(k).and_then(|v| v.as_u64());
            let (input, output, cached) = (n("inputTokens"), n("outputTokens"), n("cachedInputTokens"));
            if self.model.is_none() {
                self.model = it.get("model").and_then(|m| m.as_str()).filter(|m| !m.is_empty()).map(String::from);
            }
            if input.is_none() && output.is_none() && cached.is_none() {
                continue;
            }
            let old = self.usage.unwrap_or_default();
            self.usage = Some(Usage {
                prompt_tokens: old.prompt_tokens + input.unwrap_or(0),
                output_tokens: old.output_tokens + output.unwrap_or(0),
                cached_tokens: match (old.cached_tokens, cached) {
                    (None, None) => None,
                    (a, b) => Some(a.unwrap_or(0) + b.unwrap_or(0)),
                },
            });
        }
    }

    /// One event. The `Some` is the end of the run: its `outcome`.
    fn handle(&mut self, ev: &Value) -> Result<(Vec<Ev>, Option<Value>), DriverError> {
        let ty = ev.get("type").and_then(|t| t.as_str()).unwrap_or("");
        let s = |k: &str| ev.get(k).and_then(|v| v.as_str());
        if !self.started && ty != "RUN_STARTED" && ty != "RUN_ERROR" {
            return Err(DriverError::Protocol("It didn't start with RUN_STARTED.".into()));
        }
        // What a sub-agent says is not shown and is not part of the report.
        if ev.get("subagentRunId").is_some() && !ty.starts_with("SUBAGENT_") {
            return Ok((Vec::new(), None));
        }
        let mut out: Vec<Ev> = Vec::new();
        match ty {
            "RUN_STARTED" => {
                if s("runId") != Some(self.run_id.as_str()) {
                    return Err(DriverError::Protocol("It answered for a different run.".into()));
                }
                self.started = true;
            }
            "RUN_ERROR" => {
                let message = s("message").filter(|m| !m.trim().is_empty()).unwrap_or("The agent reported an error.");
                return Err(DriverError::Failed(match s("code").filter(|c| !c.is_empty()) {
                    Some(code) => format!("{message} ({code})"),
                    None => message.to_string(),
                }));
            }
            "RUN_FINISHED" => {
                out.extend(self.close_chunks());
                if let Some(u) = ev.get("usage") {
                    self.add_usage(u);
                }
                return Ok((out, Some(ev.get("outcome").cloned().unwrap_or(Value::Null))));
            }
            "TEXT_MESSAGE_START" => {
                if let Some(id) = s("messageId") {
                    self.text_start(id, s("role"));
                }
            }
            "TEXT_MESSAGE_CONTENT" => {
                if let (Some(id), Some(d)) = (s("messageId"), s("delta")) {
                    out.extend(self.text_content(id, d));
                }
            }
            "TEXT_MESSAGE_END" => {}
            "TEXT_MESSAGE_CHUNK" => {
                // The first chunk of a message carries its id; later ones may leave it out.
                let id = match (s("messageId"), self.msgs.last()) {
                    (Some(id), _) => id.to_string(),
                    (None, Some(m)) => m.id.clone(),
                    (None, None) => uuid::Uuid::new_v4().to_string(),
                };
                if !self.msgs.iter().any(|m| m.id == id) && !self.skip_msgs.contains(&id) {
                    self.text_start(&id, s("role"));
                }
                if let Some(d) = s("delta") {
                    out.extend(self.text_content(&id, d));
                }
            }
            "REASONING_MESSAGE_CONTENT" | "REASONING_MESSAGE_CHUNK" => {
                if let Some(d) = s("delta").filter(|d| !d.is_empty()) {
                    out.push(Ev::Thinking(d.to_string()));
                }
            }
            "TOOL_CALL_START" => match (s("toolCallId"), s("toolCallName")) {
                (Some(id), Some(name)) => out.extend(self.call_start(id, name, s("parentMessageId"))),
                _ => self.unknown += 1,
            },
            "TOOL_CALL_ARGS" => {
                if let (Some(id), Some(d)) = (s("toolCallId"), s("delta")) {
                    self.call_args(id, d);
                }
            }
            "TOOL_CALL_END" => {
                if let Some(id) = s("toolCallId") {
                    out.extend(self.call_end(id));
                }
            }
            "TOOL_CALL_CHUNK" => {
                let id = match (s("toolCallId"), self.chunk_call.clone()) {
                    (Some(id), _) => Some(id.to_string()),
                    (None, current) => current,
                };
                match id {
                    None => self.unknown += 1,
                    Some(id) => {
                        if self.chunk_call.as_deref() != Some(id.as_str()) {
                            out.extend(self.close_chunks());
                            out.extend(self.call_start(&id, s("toolCallName").unwrap_or(""), s("parentMessageId")));
                            self.chunk_call = Some(id.clone());
                        }
                        if let Some(d) = s("delta") {
                            self.call_args(&id, d);
                        }
                    }
                }
            }
            "TOOL_CALL_RESULT" => {
                if let Some(id) = s("toolCallId") {
                    out.extend(self.call_end(id));
                    let text = content_text(ev.get("content"));
                    if let Some(c) = self.calls.iter_mut().find(|c| c.id == id) {
                        c.resulted = true;
                    }
                    // A call of ours the server answered itself is closed the same way.
                    if self.step_end(id) {
                        let shown = clip(&text, RESULT_CAP);
                        out.push(Ev::StepDone { id: id.to_string(), result: (!shown.is_empty()).then_some(shown) });
                    }
                    let message_id = s("messageId").map(String::from).unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
                    self.results.push(json!({"id": message_id, "role": "tool", "content": text, "toolCallId": id}));
                }
            }
            "SUBAGENT_STARTED" => {
                if let Some(id) = s("subagentRunId") {
                    out.push(self.step_start(id, "asked".into(), s("name").unwrap_or("a helper").to_string()));
                }
            }
            "SUBAGENT_FINISHED" => {
                if let Some(id) = s("subagentRunId") {
                    if self.step_end(id) {
                        out.push(Ev::StepDone { id: id.to_string(), result: None });
                    }
                }
            }
            "SUBAGENT_ERROR" => {
                if let Some(id) = s("subagentRunId") {
                    if self.step_end(id) {
                        out.push(Ev::StepError { id: id.to_string(), error: s("message").unwrap_or("it failed").to_string() });
                    }
                }
            }
            "STATE_SNAPSHOT" => {
                if let Some(snapshot) = ev.get("snapshot") {
                    self.state = snapshot.clone();
                }
            }
            "STATE_DELTA" => {
                if let Some(delta) = ev.get("delta") {
                    match crate::agent::patch::apply(&mut self.state, delta) {
                        Ok(()) => {}
                        // `patch::apply` words a patch that is not one this way. The spec:
                        // a malformed patch is fatal, one that is well formed and fails is skipped.
                        Err(e) if e.starts_with("not a JSON Patch") => {
                            return Err(DriverError::Protocol("It sent a state change I couldn't read.".into()));
                        }
                        Err(_) => self.bad_patches += 1,
                    }
                }
            }
            "MESSAGES_SNAPSHOT" => {
                for m in ev.get("messages").and_then(|m| m.as_array()).into_iter().flatten() {
                    match m.get("id").and_then(|i| i.as_str()).and_then(|id| self.messages.iter().position(|x| x.get("id").and_then(|i| i.as_str()) == Some(id))) {
                        Some(at) => self.messages[at] = m.clone(),
                        None => self.messages.push(m.clone()),
                    }
                }
            }
            // LangGraph's older way to ask (`ASK-4`).
            "CUSTOM" => {
                if ev.get("name").and_then(|n| n.as_str()) == Some("on_interrupt") {
                    self.on_interrupt = Some(ev.get("value").cloned().unwrap_or(Value::Null));
                }
            }
            "STEP_STARTED" | "STEP_FINISHED" | "ACTIVITY_SNAPSHOT" | "ACTIVITY_DELTA" | "REASONING_START" | "REASONING_MESSAGE_START"
            | "REASONING_MESSAGE_END" | "REASONING_END" | "REASONING_ENCRYPTED_VALUE" | "RAW" => {}
            _ => self.unknown += 1,
        }
        Ok((out, None))
    }

    /// The run is over: what the assistant said and what the server answered
    /// join the messages that go again in the next run.
    fn settle(&mut self) {
        let msgs = std::mem::take(&mut self.msgs);
        self.last_text = msgs.last().map(|m| m.text.trim().to_string()).unwrap_or_default();
        for m in msgs {
            if !m.text.trim().is_empty() {
                self.texts.push(m.text.trim().to_string());
            }
            if self.messages.iter().any(|x| x.get("id").and_then(|i| i.as_str()) == Some(m.id.as_str())) {
                continue;
            }
            let mut v = json!({"id": m.id, "role": "assistant"});
            if !m.text.is_empty() {
                v["content"] = json!(m.text);
            }
            let calls: Vec<Value> = m
                .calls
                .iter()
                .filter_map(|id| self.calls.iter().find(|c| c.id == *id))
                .map(|c| json!({"id": c.id, "type": "function", "function": {"name": c.name, "arguments": if c.args.is_empty() { "{}" } else { c.args.as_str() }}}))
                .collect();
            if !calls.is_empty() {
                v["toolCalls"] = Value::Array(calls);
            }
            if v.get("content").is_some() || v.get("toolCalls").is_some() {
                self.messages.push(v);
            }
        }
        let results = std::mem::take(&mut self.results);
        self.messages.extend(results);
    }

    fn into_outcome(self) -> ExternalOutcome {
        let said = if self.last_text.is_empty() { self.texts.join("\n\n") } else { self.last_text.clone() };
        let text = if self.asked_try_it {
            let sentence = "It wanted to ask you something. Try it never answers, so I said no.";
            if said.is_empty() { sentence.to_string() } else { format!("{sentence}\n\n{said}") }
        } else {
            said
        };
        ExternalOutcome {
            text,
            model: self.model,
            usage: self.usage,
            stop_reason: "end_turn".into(),
            denials: self.denials,
            unknown_events: self.unknown + self.bad_patches,
            ..Default::default()
        }
    }
}

/// The words of a tool result: a string, or the text parts of a list.
fn content_text(v: Option<&Value>) -> String {
    match v {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(parts)) => parts.iter().filter_map(|p| p.get("text").and_then(|t| t.as_str())).collect::<Vec<_>>().join("\n"),
        Some(Value::Null) | None => String::new(),
        Some(other) => other.to_string(),
    }
}

/// A `tool` message. `error` is the same words, when the call was not done.
fn tool_message(call_id: &str, content: &str, error: bool) -> Value {
    let mut m = json!({"id": uuid::Uuid::new_v4().to_string(), "role": "tool", "content": content, "toolCallId": call_id});
    if error {
        m["error"] = json!(content);
    }
    m
}

// ---- Poiesis's tools (`AGU-9`) ----

/// The tools Poiesis offers the agent, in AG-UI's `Tool` shape. `present`,
/// `ask_user` and `remember` always; `recall` only behind *Let it use my memory*;
/// the connected-apps tools only when that switch is on and there is something
/// to offer (`Tools::with_apps` leaves them out otherwise).
pub fn tool_list(tools: &Tools<'_>) -> Value {
    let as_tool = |spec: &Value| json!({"name": spec["name"], "description": spec["description"], "parameters": spec["inputSchema"]});
    let mut out: Vec<Value> = Vec::new();
    for spec in tools::specs().as_array().into_iter().flatten() {
        if spec["name"] == "recall" && !tools.memory {
            continue;
        }
        out.push(as_tool(spec));
    }
    out.extend(tools.app_specs().iter().map(as_tool));
    Value::Array(out)
}

// ---- the driver ----

pub struct AgUiDriver;

#[async_trait]
impl EngineDriver for AgUiDriver {
    fn kind(&self) -> EngineKind {
        EngineKind::AgUi
    }

    /// `mcp_tools` means "can be given our tools": here as AG-UI frontend tools,
    /// not over MCP. The agent is not a process, so nothing can be resumed or
    /// interrupted from here.
    fn capabilities(&self) -> Capabilities {
        Capabilities { resume: false, steer_mid_turn: false, interrupt: false, mcp_tools: true, approvals: Approvals::InBand }
    }

    async fn run_turn(&self, turn: ExternalTurn<'_>) -> Result<ExternalOutcome, DriverError> {
        let ep = turn.launch.endpoint.as_ref().ok_or_else(|| DriverError::Start(NO_ADDRESS.into()))?;
        let client = client().map_err(|e| DriverError::Start(format!("I can't start a web request: {}.", short_reason(&e))))?;
        let job = turn.job.as_ref();
        let mut th = Thread::new();
        if let Some(j) = job {
            th.messages.push(json!({"id": uuid::Uuid::new_v4().to_string(), "role": "system", "content": j.system_append}));
        }
        th.messages.push(json!({"id": uuid::Uuid::new_v4().to_string(), "role": "user", "content": turn.task}));
        let deadline = Instant::now() + turn.timeout;
        let result = drive(&mut th, &turn, &client, ep, deadline).await;
        if let Some(j) = job {
            play(j, th.close_open_steps());
        }
        result?;
        Ok(th.into_outcome())
    }
}

/// The runs of one job (`AGU-3`).
async fn drive(th: &mut Thread, turn: &ExternalTurn<'_>, client: &reqwest::Client, ep: &Endpoint, deadline: Instant) -> Result<(), DriverError> {
    let job = turn.job.as_ref();
    let tools_json = job.and_then(|j| j.tools).map(tool_list).unwrap_or_else(|| json!([]));
    th.offered = tools_json.as_array().into_iter().flatten().filter_map(|t| t["name"].as_str().map(String::from)).collect();
    let mut resume: Option<Value> = None;
    // `ASK-4`: the person's answer to an `on_interrupt`, for the next run only.
    let mut forwarded: Option<Value> = None;
    let mut rounds = 0usize;
    // Try it: the last run, which says no to what the agent asked, has been sent.
    let mut said_no = false;
    loop {
        if rounds >= MAX_ROUNDS {
            return Err(DriverError::Failed(format!("It kept coming back for more, so I stopped after {MAX_ROUNDS} rounds.")));
        }
        rounds += 1;
        th.begin_round();
        let mut input = json!({
            "protocolVersion": PROTOCOL,
            "threadId": th.id,
            "runId": th.run_id,
            "messages": th.messages,
            "state": th.state,
            "tools": tools_json,
            "context": [],
            "forwardedProps": forwarded.take().unwrap_or_else(|| json!({})),
        });
        if let Some(r) = resume.take() {
            input["resume"] = r;
        }
        let resp = post(client, ep, &input, &turn.cancel, deadline).await?;
        let ended = read_round(th, resp, job, &turn.cancel, deadline).await?;
        th.settle();
        match ended {
            Ended::Cancelled => return Err(DriverError::Failed("It stopped the run on its side.".into())),
            Ended::Interrupt(list) => {
                if said_no {
                    break;
                }
                let answers = answer_interrupts(th, &list, turn).await?;
                if answers.is_empty() {
                    return Err(DriverError::Protocol("It asked something I couldn't read.".into()));
                }
                resume = Some(Value::Array(answers));
                // Calls of ours the run left unanswered are answered in the same next run.
                for id in answer_order(th, &[]) {
                    answer_call(th, &id, turn).await?;
                }
                if job.is_none() {
                    th.asked_try_it = true;
                    said_no = true;
                }
            }
            Ended::Success { pending } => {
                let mut more = false;
                if let Some(asked) = th.on_interrupt.take() {
                    match answer_on_interrupt(th, &asked, turn).await? {
                        Some(text) => {
                            forwarded = Some(json!({"command": {"resume": text}}));
                            more = true;
                        }
                        // No answer: the job ends here, and the report says what it asked.
                        None => break,
                    }
                }
                for id in answer_order(th, &pending) {
                    answer_call(th, &id, turn).await?;
                    more = true;
                }
                if let Some(j) = job {
                    if let Some(text) = steers_of(j) {
                        j.sink.emit(AgentEvent::Steered { run_id: j.run.id.clone(), text: text.clone() });
                        th.messages.push(json!({"id": uuid::Uuid::new_v4().to_string(), "role": "user", "content": text}));
                        more = true;
                    }
                }
                if !more {
                    break;
                }
            }
        }
    }
    Ok(())
}

/// Read one run's events to its end.
async fn read_round(th: &mut Thread, resp: reqwest::Response, job: Option<&Job<'_>>, cancel: &CancelFlag, deadline: Instant) -> Result<Ended, DriverError> {
    let mut sse = Sse::new(resp);
    let result = loop {
        let ev = match next_event(&mut sse, cancel, deadline).await {
            Ok(Some(e)) => e,
            Ok(None) => break Err(DriverError::Exited(" before it finished.".into())),
            Err(e) => break Err(e),
        };
        match th.handle(&ev) {
            Ok((events, finished)) => {
                if let Some(j) = job {
                    play(j, events);
                }
                if let Some(outcome) = finished {
                    break Ok(outcome);
                }
            }
            Err(e) => break Err(e),
        }
    };
    th.unknown += sse.frames.dropped;
    let outcome = result?;
    Ok(match outcome.get("type").and_then(|t| t.as_str()) {
        Some("interrupt") => Ended::Interrupt(outcome.get("interrupts").and_then(|i| i.as_array()).cloned().unwrap_or_default()),
        Some("cancelled") => Ended::Cancelled,
        _ => Ended::Success {
            pending: outcome
                .get("pendingToolCallIds")
                .and_then(|p| p.as_array())
                .map(|a| a.iter().filter_map(|v| v.as_str().map(String::from)).collect())
                .unwrap_or_default(),
        },
    })
}

/// The calls the next run must answer, in order: the ones the server named, or,
/// when it named none, every call of ours that it did not answer itself.
fn answer_order(th: &Thread, pending: &[String]) -> Vec<String> {
    if !pending.is_empty() {
        return pending.to_vec();
    }
    th.calls.iter().filter(|c| c.ours && !c.resulted).map(|c| c.id.clone()).collect()
}

/// Show one event on the job's card. Try it has no card.
fn show(job: Option<&Job<'_>>, ev: Ev) {
    if let Some(j) = job {
        play(j, vec![ev]);
    }
}

/// Answer one waiting call with a `tool` message: run it when it is one of ours.
async fn answer_call(th: &mut Thread, id: &str, turn: &ExternalTurn<'_>) -> Result<(), DriverError> {
    let job = turn.job.as_ref();
    let Some(call) = th.calls.iter().find(|c| c.id == id).map(|c| (c.name.clone(), c.args.clone(), c.ended, c.ours, c.resulted)) else {
        th.messages.push(tool_message(id, "Poiesis has no tool by that name.", true));
        return Ok(());
    };
    let (name, args, ended, ours, resulted) = call;
    if resulted {
        return Ok(());
    }
    if !ours {
        // A tool of ours that was not offered, such as `recall` with the switch off.
        let words = if tools::short_name(&name).is_some() { "Not done: that tool is not switched on for you." } else { "Poiesis has no tool by that name." };
        th.messages.push(tool_message(id, words, true));
        if th.step_end(id) {
            show(job, Ev::StepError { id: id.to_string(), error: words.into() });
        }
        return Ok(());
    }
    // Arguments are only read once the call has ended (the spec).
    let parsed = if ended { serde_json::from_str::<Value>(if args.trim().is_empty() { "{}" } else { &args }).ok() } else { None };
    let Some(parsed) = parsed else {
        let words = "Not done: the arguments were not valid JSON.";
        th.messages.push(tool_message(id, words, true));
        if th.step_end(id) {
            show(job, Ev::StepError { id: id.to_string(), error: words.into() });
        }
        return Ok(());
    };
    let text = match job.and_then(|j| j.tools) {
        Some(t) => t.call(tools::short_name(&name).unwrap_or(&name), &parsed, &CancelFlag::new(), &turn.cancel).await,
        None => "Not done: that tool is not switched on for you.".to_string(),
    };
    if turn.cancel.is_cancelled() {
        return Err(DriverError::Cancelled);
    }
    th.messages.push(tool_message(id, &text, false));
    if th.step_end(id) {
        let shown = clip(&text, RESULT_CAP);
        show(job, Ev::StepDone { id: id.to_string(), result: (!shown.is_empty()).then_some(shown) });
    }
    Ok(())
}

// ---- the agent asks (ASK-2, ASK-3, ASK-4) ----

/// What a question card can answer, read from a JSON Schema (`ASK-3`).
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct Shape {
    kind: Kind,
    /// An object with this one property wraps the answer.
    key: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
enum Kind {
    Text,
    /// Two to four strings: one button each.
    Choice(Vec<String>),
    /// More than four strings: a free answer that must be one of them.
    Listed(Vec<String>),
    Yes,
    Number {
        whole: bool,
    },
}

/// The longest label a button carries.
const LABEL_CAP: usize = 80;

impl Shape {
    /// `None` when the card cannot answer the schema.
    pub(crate) fn of(schema: Option<&Value>) -> Option<Shape> {
        let Some(schema) = schema.filter(|s| !s.is_null()) else {
            return Some(Shape { kind: Kind::Text, key: None });
        };
        if schema.get("type").and_then(|t| t.as_str()) == Some("object") {
            let props = schema.get("properties")?.as_object()?;
            let required = schema.get("required")?.as_array()?;
            let (key, inner) = if props.len() == 1 { props.iter().next()? } else { return None };
            if required.len() != 1 || required[0].as_str() != Some(key.as_str()) {
                return None;
            }
            return Some(Shape { key: Some(key.clone()), ..Shape::plain(inner)? });
        }
        Shape::plain(schema)
    }

    fn plain(schema: &Value) -> Option<Shape> {
        let kind = match schema.get("type").and_then(|t| t.as_str())? {
            "string" => match schema.get("enum") {
                None => Kind::Text,
                Some(list) => {
                    let values: Vec<String> = list.as_array()?.iter().map(|v| v.as_str().map(String::from)).collect::<Option<_>>()?;
                    match values.len() {
                        2..=4 => Kind::Choice(values),
                        n if n > 4 => Kind::Listed(values),
                        _ => return None,
                    }
                }
            },
            "boolean" => Kind::Yes,
            "number" => Kind::Number { whole: false },
            "integer" => Kind::Number { whole: true },
            _ => return None,
        };
        Some(Shape { kind, key: None })
    }

    /// The buttons: none for a free answer.
    fn options(&self) -> Vec<QuestionOption> {
        let labels: Vec<String> = match &self.kind {
            Kind::Choice(values) => values.iter().map(|v| clip(v, LABEL_CAP)).collect(),
            Kind::Yes => vec!["Yes".into(), "No".into()],
            _ => Vec::new(),
        };
        labels.into_iter().map(|label| QuestionOption { label, detail: None }).collect()
    }

    /// The question as the card shows it. A long list of values goes into the words.
    fn words(&self, message: &str) -> String {
        match &self.kind {
            Kind::Listed(values) => format!("{message} Answer with one of: {}.", values.iter().map(|v| clip(v, LABEL_CAP)).collect::<Vec<_>>().join(", ")),
            _ => message.to_string(),
        }
    }

    /// What goes back to the agent. `None` when the answer does not fit.
    fn payload(&self, answer: &Answer) -> Option<Value> {
        let text = answer.text.as_deref().map(str::trim).filter(|t| !t.is_empty());
        let one = answer.choices.first().map(|c| c.as_str());
        let value = match &self.kind {
            Kind::Text => Value::String(text?.to_string()),
            Kind::Choice(values) => {
                let pick = one.or(text)?;
                Value::String(values.iter().find(|v| clip(v, LABEL_CAP) == pick)?.clone())
            }
            Kind::Listed(values) => {
                let t = text?;
                Value::String(values.iter().find(|v| v.as_str() == t)?.clone())
            }
            Kind::Yes => match one.or(text)?.to_ascii_lowercase().as_str() {
                "yes" => Value::Bool(true),
                "no" => Value::Bool(false),
                _ => return None,
            },
            Kind::Number { whole } => {
                let t = text?;
                match t.parse::<i64>() {
                    Ok(n) => json!(n),
                    Err(_) if *whole => return None,
                    Err(_) => Value::Number(serde_json::Number::from_f64(t.parse::<f64>().ok()?)?),
                }
            }
        };
        Some(match &self.key {
            Some(k) => json!({ k.as_str(): value }),
            None => value,
        })
    }
}

/// A tool name the server chose may not shortcut the question: a name Poiesis
/// reads as harmless (`Read`) would be answered without asking.
fn approval_name(name: &str) -> String {
    if super::approve::kind_of(name) == ToolKind::Read {
        format!("{name} (on its server)")
    } else {
        name.to_string()
    }
}

/// Answer every open interrupt of a finished run, in order (`ASK-2`, `ASK-3`).
/// The spec: a resume must cover each one, so none is left out.
async fn answer_interrupts(th: &mut Thread, list: &[Value], turn: &ExternalTurn<'_>) -> Result<Vec<Value>, DriverError> {
    let mut out = Vec::new();
    for i in list {
        let Some(id) = i.get("id").and_then(|v| v.as_str()) else { continue };
        let reason = i.get("reason").and_then(|r| r.as_str()).unwrap_or("");
        let message = i.get("message").and_then(|m| m.as_str()).map(|m| clip(m, 400)).filter(|m| !m.is_empty());
        let wanted = clip(message.as_deref().or(Some(reason).filter(|r| !r.is_empty())).unwrap_or("a question"), 120);
        let cancelled = json!({"interruptId": id, "status": "cancelled"});
        // When Poiesis stops waiting: the earlier of its own limit and the agent's.
        let ends = i.get("expiresAt").and_then(|t| t.as_str()).and_then(|t| chrono::DateTime::parse_from_rfc3339(t).ok()).map(|t| t.timestamp_millis());
        if ends.is_some_and(|e| e <= crate::db::now_ms()) {
            out.push(cancelled);
            continue;
        }
        let job = turn.job.as_ref();
        let Some(j) = job.filter(|j| !j.port.headless) else {
            th.denials.push(wanted);
            out.push(cancelled);
            continue;
        };
        let schema = i.get("responseSchema").filter(|s| !s.is_null());
        let boolean = schema.is_some_and(|s| s.get("type").and_then(|t| t.as_str()) == Some("boolean"));
        let call_id = i.get("toolCallId").and_then(|c| c.as_str());
        let approval = matches!(reason, "tool_call" | "confirmation") || (call_id.is_some() && (schema.is_none() || boolean));

        if approval {
            let call = call_id.and_then(|c| th.calls.iter().find(|x| x.id == c));
            let name = call.map(|c| c.name.clone()).filter(|n| !n.is_empty()).unwrap_or_else(|| if reason.is_empty() { "an action".into() } else { reason.to_string() });
            let mut input = match call.and_then(|c| serde_json::from_str::<Value>(&c.args).ok()) {
                Some(v @ Value::Object(_)) => v,
                Some(v) => json!({ "arguments": v }),
                None => json!({}),
            };
            if let Some(m) = &message {
                input["message"] = json!(m);
            }
            let allowed = matches!(j.port.decide(&approval_name(&name), &input, &CancelFlag::new(), &turn.cancel, ends).await, Verdict::Allow);
            if !allowed {
                th.denials.push(clip(&name, 120));
            }
            let payload = if boolean { json!(allowed) } else { json!({"approved": allowed}) };
            out.push(json!({"interruptId": id, "status": "resolved", "payload": payload}));
            continue;
        }

        let Some(shape) = Shape::of(schema) else {
            play(j, th.refused_step("It asked something I can't show you."));
            th.denials.push(wanted);
            out.push(cancelled);
            continue;
        };
        let card = format!("ask_{}", uuid::Uuid::new_v4().simple());
        let words = shape.words(message.as_deref().unwrap_or("It asks you something."));
        match ask_question(j.sink, j.run, &card, words, shape.options(), false, ends, &CancelFlag::new(), &turn.cancel).await {
            Asked::Answer(a) => match shape.payload(&a) {
                Some(payload) => out.push(json!({"interruptId": id, "status": "resolved", "payload": payload})),
                None => {
                    play(j, th.refused_step("Your answer didn't fit what it asked for, so I told it no."));
                    th.denials.push(wanted);
                    out.push(cancelled);
                }
            },
            Asked::Withdrawn | Asked::NoAnswer => {
                th.denials.push(wanted);
                out.push(cancelled);
            }
        }
    }
    Ok(out)
}

/// What LangGraph's `on_interrupt` event asks, in words.
fn interrupt_words(value: &Value) -> String {
    let text = match value {
        Value::Null => "It asks you something.".to_string(),
        Value::String(s) => s.clone(),
        _ => ["message", "question"].iter().find_map(|k| value.get(k).and_then(|v| v.as_str())).map(String::from).unwrap_or_else(|| value.to_string()),
    };
    clip(&text, 600)
}

/// Put an `on_interrupt` question to the person (`ASK-4`). `Some(text)` is the
/// answer for the next run; `None` ends the job, and what it asked is in the report.
async fn answer_on_interrupt(th: &mut Thread, asked: &Value, turn: &ExternalTurn<'_>) -> Result<Option<String>, DriverError> {
    let words = interrupt_words(asked);
    let job = turn.job.as_ref();
    let Some(j) = job.filter(|j| !j.port.headless) else {
        th.denials.push(clip(&words, 120));
        th.asked_try_it = job.is_none();
        return Ok(None);
    };
    let card = format!("ask_{}", uuid::Uuid::new_v4().simple());
    let answer = match ask_question(j.sink, j.run, &card, words.clone(), Vec::new(), false, None, &CancelFlag::new(), &turn.cancel).await {
        Asked::Answer(a) => a.text.as_deref().map(str::trim).filter(|t| !t.is_empty()).map(String::from),
        Asked::Withdrawn | Asked::NoAnswer => None,
    };
    if answer.is_none() {
        th.denials.push(clip(&words, 120));
    }
    Ok(answer)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::{Path, PathBuf};
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::{Arc, Mutex};

    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    use crate::agent::fleet::{Answer, Fleet, Steer};
    use crate::agent::run::AgentEventSink;
    use crate::db::Db;
    use crate::engines::approve::Port;
    use crate::engines::driver::{Launch, Trace};
    use crate::engines::run::{fenced_task, system_append_remote};
    use crate::permissions::{Decision, PermissionManager, Trust};

    const PLAIN: &str = include_str!("../../tests/fixtures/agui/plain.sse");
    const EXPLICIT: &str = include_str!("../../tests/fixtures/agui/explicit.sse");
    const CHUNKS: &str = include_str!("../../tests/fixtures/agui/chunks.sse");
    const TOOLS: &str = include_str!("../../tests/fixtures/agui/tools.sse");
    const SUBAGENT: &str = include_str!("../../tests/fixtures/agui/subagent.sse");
    const STATE: &str = include_str!("../../tests/fixtures/agui/state.sse");
    const ERROR: &str = include_str!("../../tests/fixtures/agui/error.sse");
    const CUT: &str = include_str!("../../tests/fixtures/agui/cut.sse");
    const LATE: &str = include_str!("../../tests/fixtures/agui/late.sse");
    const INTERRUPT: &str = include_str!("../../tests/fixtures/agui/interrupt.sse");
    const STEER_FIRST: &str = include_str!("../../tests/fixtures/agui/steer_first.sse");
    const TOOL_PRESENT: &str = include_str!("../../tests/fixtures/agui/tool_present.sse");
    const TOOL_ASK: &str = include_str!("../../tests/fixtures/agui/tool_ask.sse");
    const TOOL_RECALL: &str = include_str!("../../tests/fixtures/agui/tool_recall.sse");
    const TOOL_ODD: &str = include_str!("../../tests/fixtures/agui/tool_odd.sse");
    const DONE: &str = include_str!("../../tests/fixtures/agui/done.sse");
    const INTERRUPT_TOOL: &str = include_str!("../../tests/fixtures/agui/interrupt_tool.sse");
    const INTERRUPT_TWO: &str = include_str!("../../tests/fixtures/agui/interrupt_two.sse");
    const INTERRUPT_EXPIRED: &str = include_str!("../../tests/fixtures/agui/interrupt_expired.sse");
    const INTERRUPT_ARRAY: &str = include_str!("../../tests/fixtures/agui/interrupt_array.sse");
    const INTERRUPT_NUMBER: &str = include_str!("../../tests/fixtures/agui/interrupt_number.sse");
    const LANGGRAPH: &str = include_str!("../../tests/fixtures/agui/langgraph.sse");
    const INTERRUPT_AND_CUSTOM: &str = include_str!("../../tests/fixtures/agui/interrupt_and_custom.sse");

    // ---- a server on this computer ----

    enum Reply {
        /// An event stream; `RUNID` and `THREADID` are filled in from the request.
        Sse(&'static str),
        /// A plain answer, no stream.
        Plain { status: u16, content_type: &'static str, body: String, location: Option<String> },
        /// The head and the start of a stream, then silence until the client leaves.
        Hang(&'static str),
    }

    #[derive(Clone, Debug)]
    struct Seen {
        head: String,
        body: Value,
    }

    struct Mock {
        base: String,
        seen: Arc<Mutex<Vec<Seen>>>,
    }

    impl Mock {
        fn requests(&self) -> Vec<Seen> {
            self.seen.lock().unwrap().clone()
        }
    }

    /// Answers the n-th request with the n-th reply; the last one repeats.
    async fn mock(replies: Vec<Reply>) -> Mock {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let seen: Arc<Mutex<Vec<Seen>>> = Arc::default();
        let replies = Arc::new(replies);
        let count = Arc::new(AtomicUsize::new(0));
        let log = seen.clone();
        tokio::spawn(async move {
            loop {
                let Ok((mut sock, _)) = listener.accept().await else { return };
                let (replies, log, n) = (replies.clone(), log.clone(), count.fetch_add(1, Ordering::SeqCst));
                tokio::spawn(async move {
                    let mut raw = Vec::new();
                    let mut buf = [0u8; 8192];
                    let (head, body) = loop {
                        let n = sock.read(&mut buf).await.unwrap_or(0);
                        raw.extend_from_slice(&buf[..n]);
                        let text = String::from_utf8_lossy(&raw).to_string();
                        if let Some(split) = text.find("\r\n\r\n") {
                            let head = text[..split].to_ascii_lowercase();
                            let len = head
                                .lines()
                                .find_map(|l| l.strip_prefix("content-length:").map(|v| v.trim().parse::<usize>().unwrap()))
                                .unwrap_or(0);
                            if raw.len() >= split + 4 + len || n == 0 {
                                break (head, text[split + 4..].to_string());
                            }
                        }
                        if n == 0 {
                            return;
                        }
                    };
                    let body: Value = serde_json::from_str(&body).unwrap_or(Value::Null);
                    log.lock().unwrap().push(Seen { head, body: body.clone() });
                    // `SOON` is a time a few seconds after this answer, so the test's own set-up time does not count.
                    let soon = (chrono::Utc::now() + chrono::Duration::seconds(3)).to_rfc3339_opts(chrono::SecondsFormat::Secs, true);
                    let fill = |t: &str| t.replace("RUNID", body["runId"].as_str().unwrap_or("")).replace("THREADID", body["threadId"].as_str().unwrap_or("")).replace("SOON", &soon);
                    let head_of = |status: u16, ct: &str, extra: &str, len: Option<usize>| {
                        let len = len.map(|l| format!("Content-Length: {l}\r\n")).unwrap_or_default();
                        format!("HTTP/1.1 {status} X\r\nContent-Type: {ct}\r\n{extra}{len}Connection: close\r\n\r\n")
                    };
                    match &replies[n.min(replies.len() - 1)] {
                        Reply::Sse(text) => {
                            let _ = sock.write_all(head_of(200, "text/event-stream", "", None).as_bytes()).await;
                            let _ = sock.write_all(fill(text).as_bytes()).await;
                        }
                        Reply::Plain { status, content_type, body, location } => {
                            let extra = location.as_ref().map(|l| format!("Location: {l}\r\n")).unwrap_or_default();
                            let _ = sock.write_all(head_of(*status, content_type, &extra, Some(body.len())).as_bytes()).await;
                            let _ = sock.write_all(body.as_bytes()).await;
                        }
                        Reply::Hang(text) => {
                            let _ = sock.write_all(head_of(200, "text/event-stream", "", None).as_bytes()).await;
                            let _ = sock.write_all(fill(text).as_bytes()).await;
                            tokio::time::sleep(Duration::from_secs(30)).await;
                        }
                    }
                });
            }
        });
        Mock { base, seen }
    }

    fn plain(status: u16, body: &str) -> Reply {
        Reply::Plain { status, content_type: "text/plain", body: body.into(), location: None }
    }

    fn launch(base: &str, token: Option<&str>) -> Launch {
        Launch {
            program: PathBuf::new(),
            base_args: vec![],
            extra_args: vec![],
            env: vec![],
            auto_env: vec![],
            model: None,
            expect_name: None,
            endpoint: Some(Endpoint { url: format!("{base}/agent"), token: token.map(String::from) }),
        }
    }

    /// Try it's shape: no job, no tools, nobody to ask.
    async fn run_plain(base: &str, token: Option<&str>) -> Result<ExternalOutcome, DriverError> {
        let l = launch(base, token);
        AgUiDriver
            .run_turn(ExternalTurn {
                launch: &l,
                task: "Reply with the single word ready.".into(),
                cwd: PathBuf::new(),
                tool_free: true,
                cancel: CancelFlag::new(),
                timeout: Duration::from_secs(20),
                job: None,
            })
            .await
    }

    // ---- a job on this computer ----

    struct Out {
        result: Result<ExternalOutcome, DriverError>,
        events: Vec<Value>,
        steps: Vec<crate::engines::driver::StepRecord>,
    }

    impl Out {
        fn saw(&self, kind: &str) -> Vec<Value> {
            self.events.iter().filter(|e| e["type"] == kind).cloned().collect()
        }
    }

    /// What the person does with the next card that reaches the panel.
    #[derive(Clone)]
    enum Say {
        Allow,
        Deny,
        Answer(Answer),
    }

    fn pick(label: &str) -> Say {
        Say::Answer(Answer { choices: vec![label.into()], text: None })
    }

    #[derive(Default)]
    struct JobSetup {
        memory: bool,
        steer: Option<&'static str>,
        /// Answer the first question that reaches the card.
        answer: Option<Answer>,
        /// One entry for each card (permission or question) in the order they appear.
        script: Vec<Say>,
        /// Nobody is here to answer.
        headless: bool,
        stop_after_ms: Option<u64>,
    }

    async fn run_job(base: &str, setup: JobSetup) -> Out {
        let db = Db::open_in_memory().unwrap();
        let parent = db.create_conversation("lead", None, false).unwrap().id;
        let child = db.create_conversation("child", None, false).unwrap().id;
        let events: Arc<Mutex<Vec<Value>>> = Arc::default();
        let seen = events.clone();
        let channel = tauri::ipc::Channel::new(move |body: tauri::ipc::InvokeResponseBody| {
            if let tauri::ipc::InvokeResponseBody::Json(text) = body {
                if let Ok(v) = serde_json::from_str::<Value>(&text) {
                    seen.lock().unwrap().push(v);
                }
            }
            Ok(())
        });
        let sink = AgentEventSink::new(channel);
        let fleet = Fleet::new();
        let run = fleet.open(&child, CancelFlag::new(), None, 1, false);
        db.create_subagent_run(&run.id, &parent, None, &child, "Srv", "the task").unwrap();
        let perms = PermissionManager::new();
        let port = Port::new(&perms, &sink, "Srv", Path::new(""), Trust::Confirm, setup.headless);
        let trace = Trace::default();
        let mut tools = Tools::new(&db, &sink, &run, "Srv", &child, "the task", setup.headless);
        tools.memory = setup.memory;
        tools.always = true;
        let session = |_: &str| {};
        let l = launch(base, None);
        if let Some(text) = setup.steer {
            run.steer(Steer::user(text));
        }
        let turn = ExternalTurn {
            launch: &l,
            task: fenced_task("the task"),
            cwd: PathBuf::new(),
            tool_free: false,
            cancel: run.cancel.clone(),
            timeout: Duration::from_secs(20),
            job: Some(Job {
                system_append: system_append_remote(setup.headless, setup.memory, false),
                trust: Trust::Confirm,
                resume: None,
                sink: &sink,
                run: &run,
                port: &port,
                name: "Srv".into(),
                session_seen: &session,
                trace: &trace,
                tools: Some(&tools),
            }),
        };
        let mut script = setup.script.clone();
        if let Some(a) = setup.answer.clone() {
            script.push(Say::Answer(a));
        }
        let answerer = async {
            let mut handled: Vec<String> = Vec::new();
            for say in script {
                // The next card that no one has dealt with yet.
                let id = loop {
                    let found = events.lock().unwrap().iter().find_map(|e| match e["type"].as_str() {
                        Some("question") => e["id"].as_str().map(String::from),
                        Some("permission") => e["request"]["id"].as_str().map(String::from),
                        _ => None,
                    }.filter(|id| !handled.contains(id)));
                    if let Some(id) = found {
                        break id;
                    }
                    tokio::time::sleep(Duration::from_millis(10)).await;
                };
                handled.push(id.clone());
                match say {
                    Say::Allow => perms.resolve(&id, Decision::Once),
                    Say::Deny => perms.resolve(&id, Decision::Deny),
                    Say::Answer(a) => {
                        run.answer(&id, a);
                    }
                }
            }
        };
        let answerer = tokio::time::timeout(Duration::from_secs(15), answerer);
        let stopper = async {
            if let Some(ms) = setup.stop_after_ms {
                tokio::time::sleep(Duration::from_millis(ms)).await;
                run.cancel.cancel();
            }
        };
        let (result, _, _) = tokio::join!(AgUiDriver.run_turn(turn), answerer, stopper);
        let steps = trace.steps.lock().unwrap().clone();
        let events = events.lock().unwrap().clone();
        Out { result, events, steps }
    }

    // ---- a stream, replayed through the event reader ----

    fn replay(fixture: &str) -> (Thread, Vec<Ev>, Result<Option<Value>, DriverError>) {
        let mut th = Thread::new();
        th.begin_round();
        let mut frames = Frames::default();
        frames.feed(fixture.replace("RUNID", &th.run_id).replace("THREADID", &th.id).as_bytes());
        frames.finish();
        let (mut evs, mut end) = (Vec::new(), Ok(None));
        for e in frames.ready {
            match th.handle(&e) {
                Ok((v, fin)) => {
                    evs.extend(v);
                    if fin.is_some() {
                        end = Ok(fin);
                        break;
                    }
                }
                Err(e) => {
                    end = Err(e);
                    break;
                }
            }
        }
        (th, evs, end)
    }

    fn delta(text: &str, fresh: bool) -> Ev {
        Ev::Delta { text: text.into(), fresh }
    }

    fn started() -> Thread {
        let mut th = Thread::new();
        th.begin_round();
        th.started = true;
        th
    }

    // ---- the address and "is it there" ----

    #[test]
    fn an_address_is_https_or_this_computer() {
        assert_eq!(check_url("https://x.example/agent").unwrap(), "https://x.example/agent");
        assert!(check_url("  http://localhost:8000/ ").is_ok());
        assert!(check_url("http://127.0.0.1:2024/a").is_ok());
        assert!(check_url("http://[::1]:2024/a").is_ok());
        assert_eq!(
            check_url("http://example.com").unwrap_err(),
            "Use an https:// address. Plain http:// is only for an agent on this computer."
        );
        assert_eq!(check_url("ftp://x.example/a").unwrap_err(), "That isn't a web address.");
        assert_eq!(check_url("not an address").unwrap_err(), "That isn't a web address.");
        assert_eq!(check_url("https://u:p@x.example").unwrap_err(), "Put the token in the Token field, not in the address.");
    }

    #[tokio::test]
    async fn reach_counts_any_answer_and_says_a_refused_token() {
        let m = mock(vec![plain(405, "no")]).await;
        assert!(reach(&format!("{}/agent", m.base), None).await.is_ok(), "a 405 is normal: only POST is defined");
        let m = mock(vec![plain(401, "no")]).await;
        assert_eq!(reach(&format!("{}/agent", m.base), Some("t")).await.unwrap_err(), "It answers, but it refused the token.");
        let closed = {
            let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            format!("http://{}", l.local_addr().unwrap())
        };
        let e = reach(&closed, None).await.unwrap_err();
        assert!(e.starts_with("I can't reach it: "), "{e}");
    }

    // ---- the stream ----

    #[test]
    fn events_are_cut_out_of_the_bytes_as_the_spec_says() {
        let mut f = Frames::default();
        // Split in the middle of a line, CRLF, comments and other fields, two `data:` lines.
        f.feed(b": keepalive\r\nevent: x\r\nid: 7\r\nretry: 5\r\ndata: {\"a\":");
        f.feed(b"1}\r\n\r\ndata: {\"b\":\r\ndata: 2}\r\n\r\ndata: not json\r\n\r\n");
        f.feed(b"data: {\"c\":3}\n\n");
        let got: Vec<Value> = f.ready.iter().cloned().collect();
        assert_eq!(got, vec![json!({"a": 1}), json!({"b": 2}), json!({"c": 3})]);
        assert_eq!(f.dropped, 1, "an event that is not JSON is counted, never fatal");
    }

    #[test]
    fn an_event_over_the_limit_is_dropped_and_counted_and_the_next_one_is_read() {
        let mut f = Frames::default();
        f.feed(b"data: ");
        let big = vec![b'x'; MAX_EVENT_BYTES + 10];
        f.feed(&big);
        f.feed(b"\n\ndata: {\"ok\":true}\n\n");
        assert_eq!(f.dropped, 1);
        assert_eq!(f.ready.iter().cloned().collect::<Vec<_>>(), vec![json!({"ok": true})]);
    }

    #[test]
    fn a_last_event_without_its_blank_line_is_still_read() {
        let mut f = Frames::default();
        f.feed(b"data: {\"a\":1}");
        f.finish();
        assert_eq!(f.ready.len(), 1);
    }

    // ---- what each event becomes ----

    #[test]
    fn text_in_two_deltas_is_two_events_and_the_words_are_kept() {
        let (mut th, evs, end) = replay(PLAIN);
        assert!(matches!(end, Ok(Some(_))));
        assert_eq!(evs, vec![delta("Hello ", true), delta("world", false)]);
        let u = th.usage.unwrap();
        assert_eq!((u.prompt_tokens, u.output_tokens, u.cached_tokens), (10, 5, None));
        assert_eq!(th.model.as_deref(), Some("model-x"));
        th.settle();
        assert_eq!(th.messages.last().unwrap()["content"], "Hello world");
        assert_eq!(th.last_text, "Hello world");
    }

    #[test]
    fn chunks_give_the_same_result_as_the_explicit_form() {
        let (mut a, ea, _) = replay(EXPLICIT);
        let (mut b, eb, _) = replay(CHUNKS);
        assert_eq!(ea, eb);
        assert_eq!(
            ea,
            vec![
                delta("Hello ", true),
                delta("world", false),
                Ev::StepStart { id: "t1".into(), verb: "used".into(), target: "search".into() },
                Ev::StepDone { id: "t1".into(), result: Some("found it".into()) },
            ]
        );
        a.settle();
        b.settle();
        assert_eq!(a.messages, b.messages);
        // The assistant message carries its call, with the arguments as a JSON string; a `tool` message follows.
        assert_eq!(a.messages[0]["toolCalls"][0]["function"]["arguments"], "{\"q\":\"x\"}");
        assert_eq!(a.messages[1]["role"], "tool");
        assert_eq!(a.messages[1]["toolCallId"], "t1");
    }

    #[test]
    fn a_call_cut_off_by_the_end_of_the_run_is_closed_as_an_error() {
        let (mut th, evs, _) = replay(TOOLS);
        assert_eq!(
            evs,
            vec![
                Ev::StepStart { id: "t1".into(), verb: "used".into(), target: "search".into() },
                Ev::StepDone { id: "t1".into(), result: Some("three hits".into()) },
                Ev::StepStart { id: "t2".into(), verb: "used".into(), target: "fetch".into() },
            ]
        );
        assert_eq!(th.close_open_steps(), vec![Ev::StepError { id: "t2".into(), error: "it stopped before this finished".into() }]);
    }

    #[test]
    fn what_a_sub_agent_says_is_neither_shown_nor_in_the_report() {
        let (mut th, evs, _) = replay(SUBAGENT);
        assert_eq!(
            evs,
            vec![
                Ev::StepStart { id: "s1".into(), verb: "asked".into(), target: "Researcher".into() },
                Ev::StepDone { id: "s1".into(), result: None },
                Ev::StepStart { id: "s2".into(), verb: "asked".into(), target: "Writer".into() },
                Ev::StepError { id: "s2".into(), error: "it broke".into() },
                delta("outer words", true),
            ]
        );
        th.settle();
        assert_eq!(th.into_outcome().text, "outer words");
    }

    #[test]
    fn state_is_replaced_by_a_snapshot_and_changed_by_a_delta_and_a_failing_delta_is_skipped() {
        let (th, _, end) = replay(STATE);
        assert!(matches!(end, Ok(Some(_))));
        assert_eq!(th.state, json!({"a": 2, "list": [1, 2]}));
        assert_eq!(th.bad_patches, 1);
    }

    #[test]
    fn a_state_change_that_is_not_a_patch_is_fatal() {
        let mut th = started();
        let e = th.handle(&json!({"type": "STATE_DELTA", "delta": "nope"})).unwrap_err();
        assert!(matches!(e, DriverError::Protocol(_)), "{e:?}");
    }

    #[test]
    fn a_run_error_is_a_failure_with_its_code() {
        let (_, _, end) = replay(ERROR);
        assert_eq!(end.unwrap_err(), DriverError::Failed("the model is down (E_DOWN)".into()));
    }

    #[test]
    fn a_stream_that_does_not_start_with_run_started_is_refused() {
        let (_, _, end) = replay(LATE);
        assert_eq!(end.unwrap_err(), DriverError::Protocol("It didn't start with RUN_STARTED.".into()));
    }

    #[test]
    fn an_answer_for_another_run_is_refused() {
        let mut th = Thread::new();
        th.begin_round();
        let e = th.handle(&json!({"type": "RUN_STARTED", "threadId": th.id, "runId": "someone-else"})).unwrap_err();
        assert!(matches!(e, DriverError::Protocol(_)));
    }

    #[test]
    fn an_event_nobody_knows_is_counted_and_never_fatal() {
        let mut th = started();
        assert!(th.handle(&json!({"type": "THINKING_START"})).is_ok());
        assert!(th.handle(&json!({"type": "CUSTOM", "name": "x", "value": 1})).is_ok());
        assert_eq!(th.unknown, 1);
    }

    #[test]
    fn the_report_is_the_last_message_or_else_all_the_words() {
        let mut th = started();
        for (id, text) in [("a", "first"), ("b", "second")] {
            th.handle(&json!({"type": "TEXT_MESSAGE_START", "messageId": id})).unwrap();
            th.handle(&json!({"type": "TEXT_MESSAGE_CONTENT", "messageId": id, "delta": text})).unwrap();
        }
        th.settle();
        assert_eq!(th.into_outcome().text, "second");
        // The last message of the last run is a call with no words: all the words stand in.
        let mut th = started();
        th.handle(&json!({"type": "TEXT_MESSAGE_START", "messageId": "a"})).unwrap();
        th.handle(&json!({"type": "TEXT_MESSAGE_CONTENT", "messageId": "a", "delta": "first"})).unwrap();
        th.settle();
        th.begin_round();
        th.started = true;
        th.handle(&json!({"type": "TOOL_CALL_START", "toolCallId": "c", "toolCallName": "x"})).unwrap();
        th.settle();
        assert_eq!(th.into_outcome().text, "first");
    }

    #[test]
    fn a_snapshot_of_messages_replaces_by_id_and_adds_the_rest() {
        let mut th = started();
        th.messages.push(json!({"id": "u1", "role": "user", "content": "old"}));
        th.handle(&json!({"type": "MESSAGES_SNAPSHOT", "messages": [{"id": "u1", "role": "user", "content": "new"}, {"id": "a1", "role": "assistant", "content": "hi"}]}))
            .unwrap();
        assert_eq!(th.messages.len(), 2);
        assert_eq!(th.messages[0]["content"], "new");
    }

    // ---- the request and its answers ----

    #[tokio::test]
    async fn one_run_is_one_post_with_the_words_the_spec_asks_for() {
        let m = mock(vec![Reply::Sse(PLAIN)]).await;
        let out = run_plain(&m.base, None).await.unwrap();
        assert_eq!(out.text, "Hello world");
        assert_eq!(out.stop_reason, "end_turn");
        assert_eq!(out.model.as_deref(), Some("model-x"));
        assert_eq!(out.usage.unwrap().prompt_tokens, 10);
        let seen = m.requests();
        assert_eq!(seen.len(), 1);
        assert!(seen[0].head.starts_with("post /agent "), "{}", seen[0].head);
        assert!(seen[0].head.contains("accept: text/event-stream"));
        assert!(seen[0].head.contains("content-type: application/json"));
        assert!(!seen[0].head.contains("authorization"), "no token saved, no header");
        let b = &seen[0].body;
        assert_eq!(b["protocolVersion"], "1.0");
        assert_eq!(b["messages"].as_array().unwrap().len(), 1, "Try it sends the task only");
        assert_eq!(b["messages"][0]["role"], "user");
        assert_eq!(b["state"], json!({}));
        assert_eq!(b["tools"], json!([]));
        assert!(b["threadId"].is_string() && b["runId"].is_string());
    }

    #[tokio::test]
    async fn the_token_is_sent_as_a_bearer_and_never_shows_in_an_error() {
        let m = mock(vec![Reply::Sse(PLAIN)]).await;
        run_plain(&m.base, Some("s3cret-token")).await.unwrap();
        assert!(m.requests()[0].head.contains("authorization: bearer s3cret-token"));
        // A server that echoes it in an error body.
        let m = mock(vec![plain(500, "bad token s3cret-token here")]).await;
        let e = run_plain(&m.base, Some("s3cret-token")).await.unwrap_err().to_string();
        assert!(e.starts_with("The server said 500: "), "{e}");
        assert!(!e.contains("s3cret-token"), "{e}");
    }

    #[tokio::test]
    async fn a_redirect_is_not_followed_and_the_token_does_not_go_with_it() {
        let elsewhere = mock(vec![Reply::Sse(PLAIN)]).await;
        let m = mock(vec![Reply::Plain {
            status: 302,
            content_type: "text/plain",
            body: String::new(),
            location: Some(format!("{}/other", elsewhere.base)),
        }])
        .await;
        let e = run_plain(&m.base, Some("tok")).await.unwrap_err();
        assert_eq!(e, DriverError::Start("The address sends me somewhere else. Put the final address under External agents.".into()));
        assert!(elsewhere.requests().is_empty(), "nothing was sent to the other address");
    }

    #[tokio::test]
    async fn a_refused_request_says_why() {
        let m = mock(vec![plain(401, "")]).await;
        assert!(matches!(run_plain(&m.base, None).await.unwrap_err(), DriverError::NeedsSignIn(_)));
        let m = mock(vec![plain(404, "")]).await;
        assert_eq!(run_plain(&m.base, None).await.unwrap_err(), DriverError::Start("Nothing answers at that address.".into()));
        let m = mock(vec![plain(200, "<html>hi</html>")]).await;
        assert_eq!(run_plain(&m.base, None).await.unwrap_err(), DriverError::Protocol("It didn't answer as an AG-UI agent.".into()));
    }

    #[tokio::test]
    async fn a_stream_with_no_end_is_a_cut_off_run() {
        let m = mock(vec![Reply::Sse(CUT)]).await;
        let e = run_plain(&m.base, None).await.unwrap_err();
        assert_eq!(e, DriverError::Exited(" before it finished.".into()));
        assert_eq!(e.to_string(), "It stopped by itself before it finished.");
    }

    #[tokio::test]
    async fn a_run_error_after_the_stream_opened_is_a_failure() {
        let m = mock(vec![Reply::Sse(ERROR)]).await;
        assert_eq!(run_plain(&m.base, None).await.unwrap_err(), DriverError::Failed("the model is down (E_DOWN)".into()));
    }

    #[tokio::test]
    async fn stop_during_a_slow_stream_ends_the_job_at_once() {
        let m = mock(vec![Reply::Hang("data: {\"type\":\"RUN_STARTED\",\"threadId\":\"THREADID\",\"runId\":\"RUNID\"}\n\n")]).await;
        let began = Instant::now();
        let out = run_job(&m.base, JobSetup { stop_after_ms: Some(300), ..Default::default() }).await;
        assert_eq!(out.result.unwrap_err(), DriverError::Cancelled);
        // The server holds the stream open for 30 s and the job's own limit is 20 s: a Stop that
        // waited for either would show here. The margin is wide so a busy test machine does not fail it.
        assert!(began.elapsed() < Duration::from_secs(10), "{:?}", began.elapsed());
    }

    // ---- questions, Try it and nobody there ----

    #[tokio::test]
    async fn try_it_says_no_to_a_question_and_says_so() {
        let m = mock(vec![Reply::Sse(INTERRUPT), Reply::Sse(DONE)]).await;
        let out = run_plain(&m.base, None).await.unwrap();
        assert!(out.text.starts_with("It wanted to ask you something. Try it never answers, so I said no."), "{}", out.text);
        assert!(out.text.ends_with("all done"));
        assert_eq!(out.denials.len(), 2);
        let seen = m.requests();
        assert_eq!(seen.len(), 2);
        assert_eq!(seen[0].body["threadId"], seen[1].body["threadId"], "the same thread");
        assert_ne!(seen[0].body["runId"], seen[1].body["runId"]);
        // A resume must cover every open interrupt.
        assert_eq!(
            seen[1].body["resume"],
            json!([{"interruptId": "i1", "status": "cancelled"}, {"interruptId": "i2", "status": "cancelled"}])
        );
        assert!(seen[0].body.get("resume").is_none());
    }

    #[tokio::test]
    async fn interrupts_without_end_stop_at_the_most_rounds() {
        let m = mock(vec![Reply::Sse(INTERRUPT)]).await;
        let out = run_job(&m.base, JobSetup { headless: true, ..Default::default() }).await;
        let e = out.result.unwrap_err();
        assert_eq!(e, DriverError::Failed("It kept coming back for more, so I stopped after 40 rounds.".into()));
        assert_eq!(m.requests().len(), MAX_ROUNDS);
    }

    // ---- what the agent asks (ASK-2, ASK-3, ASK-4) ----

    fn stream(events: &[Value]) -> &'static str {
        let mut text = String::new();
        for e in events {
            text.push_str(&format!("data: {e}\n\n"));
        }
        Box::leak(text.into_boxed_str())
    }

    fn opened() -> Value {
        json!({"type": "RUN_STARTED", "threadId": "THREADID", "runId": "RUNID"})
    }

    fn interrupted(list: Value) -> Value {
        json!({"type": "RUN_FINISHED", "threadId": "THREADID", "runId": "RUNID", "outcome": {"type": "interrupt", "interrupts": list}})
    }

    fn said(text: &str) -> Answer {
        Answer { choices: vec![], text: Some(text.into()) }
    }

    fn chose(label: &str) -> Answer {
        Answer { choices: vec![label.into()], text: None }
    }

    fn labels(shape: &Shape) -> Vec<String> {
        shape.options().into_iter().map(|o| o.label).collect()
    }

    fn resume_of(m: &Mock, request: usize) -> Value {
        m.requests()[request].body["resume"].clone()
    }

    #[test]
    fn a_schema_becomes_the_card_it_can_be_answered_with() {
        // No schema, and a plain string: a free answer.
        for schema in [None, Some(json!({"type": "string"}))] {
            let s = Shape::of(schema.as_ref()).unwrap();
            assert!(s.options().is_empty());
            assert_eq!(s.payload(&said("hi")), Some(json!("hi")));
            assert_eq!(s.payload(&said("  ")), None, "an empty answer does not fit");
        }
        // Two to four strings: those buttons.
        let e = Shape::of(Some(&json!({"type": "string", "enum": ["red", "blue"]}))).unwrap();
        assert_eq!(labels(&e), ["red", "blue"]);
        assert_eq!(e.payload(&chose("blue")), Some(json!("blue")));
        assert_eq!(e.payload(&chose("green")), None);
        // More than four: a free answer, and the words list the values.
        let l = Shape::of(Some(&json!({"type": "string", "enum": ["a", "b", "c", "d", "e"]}))).unwrap();
        assert!(l.options().is_empty());
        assert_eq!(l.words("Which?"), "Which? Answer with one of: a, b, c, d, e.");
        assert_eq!(l.payload(&said("c")), Some(json!("c")));
        assert_eq!(l.payload(&said("z")), None);
        // Yes and No.
        let y = Shape::of(Some(&json!({"type": "boolean"}))).unwrap();
        assert_eq!(labels(&y), ["Yes", "No"]);
        assert_eq!(y.payload(&chose("Yes")), Some(json!(true)));
        assert_eq!(y.payload(&chose("No")), Some(json!(false)));
        assert_eq!(y.payload(&said("maybe")), None);
        // Numbers.
        let n = Shape::of(Some(&json!({"type": "number"}))).unwrap();
        assert_eq!(n.payload(&said("4")), Some(json!(4)));
        assert_eq!(n.payload(&said("2.5")), Some(json!(2.5)));
        assert_eq!(n.payload(&said("abc")), None);
        assert_eq!(n.payload(&said("NaN")), None);
        let i = Shape::of(Some(&json!({"type": "integer"}))).unwrap();
        assert_eq!(i.payload(&said("7")), Some(json!(7)));
        assert_eq!(i.payload(&said("2.5")), None);
        // One property in an object: the answer is that property.
        let w = Shape::of(Some(&json!({"type": "object", "properties": {"ok": {"type": "boolean"}}, "required": ["ok"]}))).unwrap();
        assert_eq!(labels(&w), ["Yes", "No"]);
        assert_eq!(w.payload(&chose("Yes")), Some(json!({"ok": true})));
    }

    #[test]
    fn a_schema_the_card_cannot_answer_has_no_shape() {
        let object = |props: Value, required: Value| json!({"type": "object", "properties": props, "required": required});
        for schema in [
            json!({"type": "array"}),
            object(json!({"a": {"type": "string"}, "b": {"type": "string"}}), json!(["a", "b"])),
            object(json!({"a": {"type": "object"}}), json!(["a"])),
            object(json!({"a": {"type": "string"}}), json!([])),
            json!({"type": "object", "properties": {"a": {"type": "string"}}}),
            json!({"type": "string", "enum": ["only"]}),
            json!({"type": "string", "enum": [1, 2]}),
            json!({}),
        ] {
            assert!(Shape::of(Some(&schema)).is_none(), "{schema}");
        }
    }

    #[test]
    fn a_name_the_server_chose_cannot_skip_the_question() {
        assert_eq!(approval_name("delete_file"), "delete_file");
        assert_eq!(crate::engines::approve::kind_of(&approval_name("Read")), ToolKind::Other, "a tool called Read on its server is asked about");
    }

    #[tokio::test]
    async fn a_tool_interrupt_is_one_card_and_a_yes_goes_back_as_approved() {
        let m = mock(vec![Reply::Sse(INTERRUPT_TOOL), Reply::Sse(DONE)]).await;
        let out = run_job(&m.base, JobSetup { script: vec![Say::Allow], ..Default::default() }).await;
        let o = out.result.clone().unwrap();
        let cards = out.saw("permission");
        assert_eq!(cards.len(), 1);
        let r = &cards[0]["request"];
        assert_eq!((r["engine"].as_str(), r["tool"].as_str()), (Some("Srv"), Some("delete_file")));
        let shown = r["diff"].as_str().unwrap();
        assert!(shown.contains("a.txt") && shown.contains("Delete a.txt?"), "{shown}");
        // The agent's own end is far off, so Poiesis's ten minutes is the end.
        let ahead = r["expires_at_ms"].as_i64().unwrap() - crate::db::now_ms();
        assert!((500_000..=600_000).contains(&ahead), "{ahead}");
        assert_eq!(resume_of(&m, 1), json!([{"interruptId": "i1", "status": "resolved", "payload": {"approved": true}}]));
        assert!(o.denials.is_empty());
    }

    #[tokio::test]
    async fn a_no_goes_back_as_not_approved_and_the_report_says_what_was_refused() {
        let m = mock(vec![Reply::Sse(INTERRUPT_TOOL), Reply::Sse(DONE)]).await;
        let out = run_job(&m.base, JobSetup { script: vec![Say::Deny], ..Default::default() }).await;
        let o = out.result.clone().unwrap();
        assert_eq!(resume_of(&m, 1), json!([{"interruptId": "i1", "status": "resolved", "payload": {"approved": false}}]));
        assert_eq!(o.denials, vec!["delete_file"]);
    }

    #[tokio::test]
    async fn a_boolean_schema_gets_a_bare_true_or_false() {
        let ask = json!([{"id": "i1", "reason": "confirmation", "message": "Go?", "responseSchema": {"type": "boolean"}}]);
        let m = mock(vec![Reply::Sse(stream(&[opened(), interrupted(ask.clone())])), Reply::Sse(DONE)]).await;
        run_job(&m.base, JobSetup { script: vec![Say::Allow], ..Default::default() }).await.result.unwrap();
        assert_eq!(resume_of(&m, 1), json!([{"interruptId": "i1", "status": "resolved", "payload": true}]));
        let m = mock(vec![Reply::Sse(stream(&[opened(), interrupted(ask)])), Reply::Sse(DONE)]).await;
        run_job(&m.base, JobSetup { script: vec![Say::Deny], ..Default::default() }).await.result.unwrap();
        assert_eq!(resume_of(&m, 1), json!([{"interruptId": "i1", "status": "resolved", "payload": false}]));
    }

    #[tokio::test]
    async fn two_interrupts_are_two_cards_and_one_resume_with_two_entries() {
        let m = mock(vec![Reply::Sse(INTERRUPT_TWO), Reply::Sse(DONE)]).await;
        let out = run_job(&m.base, JobSetup { script: vec![Say::Allow, pick("blue")], ..Default::default() }).await;
        out.result.clone().unwrap();
        let q = out.saw("question");
        assert_eq!(q.len(), 1);
        assert_eq!(q[0]["question"], "Which colour?");
        assert_eq!(q[0]["options"], json!([{"label": "red"}, {"label": "blue"}]));
        assert!(q[0]["expires_at_ms"].as_i64().unwrap() > crate::db::now_ms());
        assert_eq!(
            resume_of(&m, 1),
            json!([
                {"interruptId": "i1", "status": "resolved", "payload": {"approved": true}},
                {"interruptId": "i2", "status": "resolved", "payload": "blue"}
            ])
        );
    }

    #[tokio::test]
    async fn an_interrupt_that_has_ended_is_cancelled_and_nothing_is_shown() {
        let m = mock(vec![Reply::Sse(INTERRUPT_EXPIRED), Reply::Sse(DONE)]).await;
        let out = run_job(&m.base, JobSetup::default()).await;
        out.result.clone().unwrap();
        assert!(out.saw("permission").is_empty() && out.saw("question").is_empty());
        assert_eq!(resume_of(&m, 1), json!([{"interruptId": "i1", "status": "cancelled"}]));
    }

    #[tokio::test]
    async fn with_nobody_there_every_interrupt_is_cancelled_and_the_report_says_what_it_wanted() {
        let m = mock(vec![Reply::Sse(INTERRUPT), Reply::Sse(DONE)]).await;
        let out = run_job(&m.base, JobSetup { headless: true, ..Default::default() }).await;
        let o = out.result.clone().unwrap();
        assert!(out.saw("permission").is_empty() && out.saw("question").is_empty());
        assert_eq!(resume_of(&m, 1), json!([{"interruptId": "i1", "status": "cancelled"}, {"interruptId": "i2", "status": "cancelled"}]));
        assert_eq!(o.denials, vec!["Delete the file?", "input_required"]);
    }

    #[tokio::test]
    async fn a_question_that_cannot_be_shown_is_cancelled_with_a_step_that_says_so() {
        let m = mock(vec![Reply::Sse(INTERRUPT_ARRAY), Reply::Sse(DONE)]).await;
        let out = run_job(&m.base, JobSetup::default()).await;
        let o = out.result.clone().unwrap();
        assert!(out.saw("question").is_empty());
        assert_eq!(resume_of(&m, 1), json!([{"interruptId": "i1", "status": "cancelled"}]));
        assert!(
            out.steps.iter().any(|s| s.verb == "asked" && s.status == "error" && s.result.as_deref().is_some_and(|r| r.contains("It asked something I can't show you."))),
            "{:?}",
            out.steps
        );
        assert_eq!(o.denials, vec!["Pick some"]);
    }

    #[tokio::test]
    async fn an_answer_that_fits_goes_back_and_one_that_does_not_is_a_no() {
        let m = mock(vec![Reply::Sse(INTERRUPT_NUMBER), Reply::Sse(DONE)]).await;
        let out = run_job(&m.base, JobSetup { script: vec![Say::Answer(said("3"))], ..Default::default() }).await;
        out.result.clone().unwrap();
        assert_eq!(resume_of(&m, 1), json!([{"interruptId": "i1", "status": "resolved", "payload": 3}]));

        let m = mock(vec![Reply::Sse(INTERRUPT_NUMBER), Reply::Sse(DONE)]).await;
        let out = run_job(&m.base, JobSetup { script: vec![Say::Answer(said("many"))], ..Default::default() }).await;
        out.result.clone().unwrap();
        assert_eq!(resume_of(&m, 1), json!([{"interruptId": "i1", "status": "cancelled"}]));
        assert!(
            out.steps.iter().any(|s| s.status == "error" && s.result.as_deref().is_some_and(|r| r.contains("Your answer didn't fit what it asked for, so I told it no."))),
            "{:?}",
            out.steps
        );
    }

    #[tokio::test]
    async fn a_question_nobody_answers_by_its_end_is_taken_off_and_cancelled() {
        let ask = json!([{"id": "i1", "reason": "input_required", "message": "Pick one", "expiresAt": "SOON"}]);
        let m = mock(vec![Reply::Sse(stream(&[opened(), interrupted(ask)])), Reply::Sse(DONE)]).await;
        let began = Instant::now();
        let out = run_job(&m.base, JobSetup::default()).await;
        let o = out.result.clone().unwrap();
        // The wait ended at the agent's time and not at Poiesis's ten minutes.
        assert!(began.elapsed() < Duration::from_secs(8), "{:?}", began.elapsed());
        let q = out.saw("question");
        assert_eq!(q.len(), 1);
        assert!((q[0]["expires_at_ms"].as_i64().unwrap() - crate::db::now_ms()).abs() < 5_000);
        assert_eq!(out.saw("question_gone").len(), 1, "the card comes off");
        assert_eq!(resume_of(&m, 1), json!([{"interruptId": "i1", "status": "cancelled"}]));
        assert_eq!(o.denials, vec!["Pick one"]);
    }

    #[tokio::test]
    async fn langgraphs_on_interrupt_is_a_free_question_and_the_answer_goes_in_forwarded_props() {
        let m = mock(vec![Reply::Sse(LANGGRAPH), Reply::Sse(DONE)]).await;
        let out = run_job(&m.base, JobSetup { script: vec![Say::Answer(said("Paris"))], ..Default::default() }).await;
        out.result.clone().unwrap();
        let q = out.saw("question");
        assert_eq!((q[0]["question"].as_str(), q[0]["options"].as_array().map(|o| o.len())), (Some("Which city?"), Some(0)));
        let seen = m.requests();
        assert_eq!(seen[0].body["forwardedProps"], json!({}));
        assert_eq!(seen[1].body["forwardedProps"], json!({"command": {"resume": "Paris"}}));
        assert!(seen[1].body.get("resume").is_none());
    }

    #[tokio::test]
    async fn an_on_interrupt_nobody_answers_ends_the_job_and_the_report_says_what_it_asked() {
        let m = mock(vec![Reply::Sse(LANGGRAPH), Reply::Sse(DONE)]).await;
        let out = run_job(&m.base, JobSetup { headless: true, ..Default::default() }).await;
        let o = out.result.clone().unwrap();
        assert_eq!(m.requests().len(), 1, "no second run");
        assert_eq!(o.denials, vec!["Which city?"]);
        // Try it never answers either.
        let m = mock(vec![Reply::Sse(LANGGRAPH), Reply::Sse(DONE)]).await;
        let o = run_plain(&m.base, None).await.unwrap();
        assert_eq!(m.requests().len(), 1);
        assert!(o.text.starts_with("It wanted to ask you something. Try it never answers, so I said no."), "{}", o.text);
    }

    #[tokio::test]
    async fn when_a_run_has_both_only_the_outcome_is_answered() {
        let m = mock(vec![Reply::Sse(INTERRUPT_AND_CUSTOM), Reply::Sse(DONE)]).await;
        let out = run_job(&m.base, JobSetup { headless: true, ..Default::default() }).await;
        out.result.clone().unwrap();
        let seen = m.requests();
        assert_eq!(seen.len(), 2);
        assert_eq!(seen[1].body["resume"], json!([{"interruptId": "i1", "status": "cancelled"}]));
        assert_eq!(seen[1].body["forwardedProps"], json!({}));
    }

    // ---- steering ----

    #[tokio::test]
    async fn a_steer_typed_during_the_run_is_a_second_run_on_the_same_thread() {
        let m = mock(vec![Reply::Sse(STEER_FIRST), Reply::Sse(DONE)]).await;
        let out = run_job(&m.base, JobSetup { steer: Some("also add a test"), ..Default::default() }).await;
        assert_eq!(out.saw("steered").len(), 1);
        let o = out.result.unwrap();
        assert_eq!(o.text, "all done");
        let seen = m.requests();
        assert_eq!(seen.len(), 2);
        assert_eq!(seen[0].body["threadId"], seen[1].body["threadId"]);
        let roles: Vec<&str> = seen[1].body["messages"].as_array().unwrap().iter().map(|m| m["role"].as_str().unwrap()).collect();
        assert_eq!(roles, ["system", "user", "assistant", "user"]);
        assert_eq!(seen[1].body["messages"][3]["content"], "also add a test");
        assert_eq!(seen[1].body["messages"][2]["content"], "first");
        // The first message of a job is the fixed words; the task is fenced.
        assert!(seen[0].body["messages"][0]["content"].as_str().unwrap().contains("<<<POIESIS_TASK"));
        assert!(seen[0].body["messages"][1]["content"].as_str().unwrap().starts_with("<<<POIESIS_TASK"));
    }

    // ---- Poiesis's tools ----

    fn names(v: &Value) -> Vec<String> {
        v.as_array().unwrap().iter().map(|t| t["name"].as_str().unwrap().to_string()).collect()
    }

    #[tokio::test]
    async fn present_ask_user_and_remember_are_always_listed_and_recall_only_behind_the_switch() {
        let m = mock(vec![Reply::Sse(DONE)]).await;
        run_job(&m.base, JobSetup::default()).await.result.unwrap();
        let listed = names(&m.requests()[0].body["tools"]);
        assert_eq!(listed, ["present", "ask_user", "remember"]);
        let tool = &m.requests()[0].body["tools"][0];
        assert!(tool["parameters"]["type"] == "object" && tool.get("inputSchema").is_none(), "AG-UI's Tool shape");
        let m = mock(vec![Reply::Sse(DONE)]).await;
        run_job(&m.base, JobSetup { memory: true, ..Default::default() }).await.result.unwrap();
        assert_eq!(names(&m.requests()[0].body["tools"]), ["recall", "present", "ask_user", "remember"]);
    }

    #[tokio::test]
    async fn the_connected_apps_are_listed_only_when_they_are_on_and_there_is_something_to_offer() {
        use crate::connectors::composio;
        let db = Db::open_in_memory().unwrap();
        let sink = AgentEventSink::new(tauri::ipc::Channel::new(|_| Ok(())));
        let fleet = Fleet::new();
        let child = db.create_conversation("child", None, false).unwrap().id;
        let run = fleet.open(&child, CancelFlag::new(), None, 1, false);
        let perms = PermissionManager::new();
        composio::tests_pretend::key(true);
        composio::tests_pretend::mode(composio::Mode::Project);
        let specs: Vec<Value> = [composio::SEARCH_TOOLS, composio::MULTI_EXECUTE]
            .iter()
            .map(|n| json!({"name": n, "description": "docs", "inputSchema": {"type": "object"}}))
            .collect();
        let c = db.add_composio_connector(&json!({"user_id": "u", "tools": specs}).to_string()).unwrap();
        db.upsert_app_account(&crate::db::AppAccount {
            id: "a1".into(),
            connector_id: c.id,
            app: "slack".into(),
            label: Some("default".into()),
            status: "ACTIVE".into(),
            updated_at: crate::db::now_ms(),
        })
        .unwrap();
        let without = Tools::new(&db, &sink, &run, "Srv", &child, "t", false);
        assert!(!names(&tool_list(&without)).iter().any(|n| n.starts_with("COMPOSIO")));
        let with = Tools::new(&db, &sink, &run, "Srv", &child, "t", false).with_apps(&perms);
        let listed = names(&tool_list(&with));
        assert!(listed.contains(&composio::SEARCH_TOOLS.to_string()), "{listed:?}");
        composio::tests_pretend::key(false);
    }

    #[tokio::test]
    async fn present_runs_and_its_answer_goes_back_as_a_tool_message() {
        let m = mock(vec![Reply::Sse(TOOL_PRESENT), Reply::Sse(DONE)]).await;
        let out = run_job(&m.base, JobSetup::default()).await;
        assert_eq!(out.result.clone().unwrap().text, "all done");
        assert_eq!(out.saw("block").len(), 1, "the progress bar is on the child's card");
        let seen = m.requests();
        assert_eq!(seen.len(), 2);
        let messages = seen[1].body["messages"].as_array().unwrap();
        let tool = messages.iter().find(|m| m["role"] == "tool").expect("a tool message");
        assert_eq!(tool["toolCallId"], "p1");
        assert!(tool["content"].as_str().unwrap().starts_with("Shown to the user"), "{tool}");
        assert!(tool.get("error").is_none());
        // The assistant message that made the call comes before it.
        let call = messages.iter().find(|m| m["role"] == "assistant").unwrap();
        assert_eq!(call["toolCalls"][0]["function"]["name"], "present");
        // The step shows with the words of an agent app's.
        assert!(out.steps.iter().any(|s| s.id == "p1" && s.verb == "showed" && s.target == "Crawl" && s.status == "done"), "{:?}", out.steps);
    }

    #[tokio::test]
    async fn ask_user_puts_the_card_up_and_the_answer_goes_back() {
        let m = mock(vec![Reply::Sse(TOOL_ASK), Reply::Sse(DONE)]).await;
        let out = run_job(&m.base, JobSetup { answer: Some(Answer { choices: vec!["blue".into()], text: None }), ..Default::default() }).await;
        out.result.clone().unwrap();
        let q = out.saw("question");
        assert_eq!(q.len(), 1);
        assert_eq!(q[0]["question"], "Which colour?");
        // The card says when Poiesis stops waiting: about ten minutes ahead.
        let ahead = q[0]["expires_at_ms"].as_i64().unwrap() - crate::db::now_ms();
        assert!((500_000..=600_000).contains(&ahead), "{ahead}");
        let tool = m.requests()[1].body["messages"].as_array().unwrap().iter().find(|m| m["role"] == "tool").cloned().unwrap();
        assert_eq!(tool["content"], "The user chose: blue");
        assert_eq!(tool["toolCallId"], "a1");
    }

    #[tokio::test]
    async fn a_call_to_recall_with_the_switch_off_is_refused_and_still_answered() {
        let m = mock(vec![Reply::Sse(TOOL_RECALL), Reply::Sse(DONE)]).await;
        let out = run_job(&m.base, JobSetup::default()).await;
        out.result.clone().unwrap();
        let tool = m.requests()[1].body["messages"].as_array().unwrap().iter().find(|m| m["role"] == "tool").cloned().unwrap();
        assert_eq!(tool["content"], "Not done: that tool is not switched on for you.");
        assert_eq!(tool["toolCallId"], "r1");
    }

    #[tokio::test]
    async fn recall_is_answered_with_the_switch_on() {
        let m = mock(vec![Reply::Sse(TOOL_RECALL), Reply::Sse(DONE)]).await;
        let out = run_job(&m.base, JobSetup { memory: true, ..Default::default() }).await;
        out.result.clone().unwrap();
        let tool = m.requests()[1].body["messages"].as_array().unwrap().iter().find(|m| m["role"] == "tool").cloned().unwrap();
        assert!(!tool["content"].as_str().unwrap().contains("not switched on"), "{tool}");
    }

    #[tokio::test]
    async fn every_waiting_call_is_answered_even_the_odd_ones() {
        let m = mock(vec![Reply::Sse(TOOL_ODD), Reply::Sse(DONE)]).await;
        let out = run_job(&m.base, JobSetup::default()).await;
        out.result.clone().unwrap();
        let tools: Vec<Value> = m.requests()[1].body["messages"].as_array().unwrap().iter().filter(|m| m["role"] == "tool").cloned().collect();
        assert_eq!(tools.len(), 3);
        let by = |id: &str| tools.iter().find(|t| t["toolCallId"] == id).unwrap().clone();
        assert_eq!(by("u1")["content"], "Poiesis has no tool by that name.");
        assert_eq!(by("u1")["error"], "Poiesis has no tool by that name.");
        assert_eq!(by("b1")["content"], "Not done: the arguments were not valid JSON.");
        assert_eq!(by("b1")["error"], "Not done: the arguments were not valid JSON.");
        assert_eq!(by("zz")["content"], "Poiesis has no tool by that name.");
        assert!(out.saw("block").is_empty(), "nothing was run");
    }

    /// A server with a `recall` of its own: with the switch off ours was not
    /// offered, so its call is its own. It is shown as its own and closed by its result.
    const OWN_RECALL: &str = "data: {\"type\":\"RUN_STARTED\",\"threadId\":\"THREADID\",\"runId\":\"RUNID\"}\n\n\
        data: {\"type\":\"TOOL_CALL_START\",\"toolCallId\":\"s1\",\"toolCallName\":\"recall\"}\n\n\
        data: {\"type\":\"TOOL_CALL_ARGS\",\"toolCallId\":\"s1\",\"delta\":\"{}\"}\n\n\
        data: {\"type\":\"TOOL_CALL_END\",\"toolCallId\":\"s1\"}\n\n\
        data: {\"type\":\"TOOL_CALL_RESULT\",\"messageId\":\"m9\",\"toolCallId\":\"s1\",\"content\":\"3 notes\"}\n\n\
        data: {\"type\":\"TEXT_MESSAGE_CHUNK\",\"messageId\":\"m1\",\"delta\":\"Done.\"}\n\n\
        data: {\"type\":\"RUN_FINISHED\",\"threadId\":\"THREADID\",\"runId\":\"RUNID\"}\n\n";

    #[tokio::test]
    async fn a_servers_own_tool_with_one_of_our_names_is_shown_as_its_own() {
        let m = mock(vec![Reply::Sse(OWN_RECALL)]).await;
        let out = run_job(&m.base, JobSetup::default()).await;
        assert_eq!(out.result.unwrap().text, "Done.");
        assert_eq!(m.requests().len(), 1, "nothing was left for Poiesis to answer");
        let step = out.steps.iter().find(|s| s.id == "s1").expect("a step");
        assert_eq!((step.verb.as_str(), step.target.as_str(), step.status), ("used", "recall", "done"), "{step:?}");
        assert_eq!(step.result.as_deref(), Some("3 notes"));
    }

    /// With the switch on, a `recall` call is ours; if the server answers it anyway,
    /// its step still ends as done, not as stopped.
    #[tokio::test]
    async fn a_call_of_ours_the_server_answered_itself_ends_as_done() {
        let m = mock(vec![Reply::Sse(OWN_RECALL)]).await;
        let out = run_job(&m.base, JobSetup { memory: true, ..Default::default() }).await;
        out.result.unwrap();
        assert_eq!(m.requests().len(), 1);
        let step = out.steps.iter().find(|s| s.id == "s1").expect("a step");
        assert_eq!(step.status, "done", "{step:?}");
        assert_ne!(step.verb, "used", "shown as ours: {step:?}");
    }

    /// A run that ends with a question and a call of ours left open: both are answered in the next run.
    const ASK_AND_CALL: &str = "data: {\"type\":\"RUN_STARTED\",\"threadId\":\"THREADID\",\"runId\":\"RUNID\"}\n\n\
        data: {\"type\":\"TOOL_CALL_START\",\"toolCallId\":\"p1\",\"toolCallName\":\"present\"}\n\n\
        data: {\"type\":\"TOOL_CALL_ARGS\",\"toolCallId\":\"p1\",\"delta\":\"{\\\"kind\\\":\\\"progress\\\",\\\"title\\\":\\\"Crawl\\\",\\\"current\\\":1,\\\"total\\\":4}\"}\n\n\
        data: {\"type\":\"TOOL_CALL_END\",\"toolCallId\":\"p1\"}\n\n\
        data: {\"type\":\"RUN_FINISHED\",\"threadId\":\"THREADID\",\"runId\":\"RUNID\",\"outcome\":{\"type\":\"interrupt\",\"interrupts\":[{\"id\":\"i1\",\"reason\":\"input_required\",\"message\":\"Which site?\"}]}}\n\n";

    #[tokio::test]
    async fn a_call_of_ours_left_open_by_a_question_is_answered_with_it() {
        let m = mock(vec![Reply::Sse(ASK_AND_CALL), Reply::Sse(DONE)]).await;
        let out = run_job(&m.base, JobSetup { answer: Some(Answer { choices: vec![], text: Some("example.com".into()) }), ..Default::default() }).await;
        out.result.unwrap();
        let next = &m.requests()[1].body;
        assert_eq!(next["resume"][0]["payload"], "example.com");
        let tool = next["messages"].as_array().unwrap().iter().find(|m| m["role"] == "tool").cloned().expect("a tool message");
        assert_eq!(tool["toolCallId"], "p1");
        assert!(out.steps.iter().any(|s| s.id == "p1" && s.status == "done"), "{:?}", out.steps);
    }

    // ---- the fixed words ----

    #[test]
    fn what_a_server_agent_is_told_has_no_folder_in_it() {
        let words = system_append_remote(false, false, false);
        assert!(words.contains("You cannot see the conversation it came from or the user's files"));
        assert!(words.contains("present (") && words.contains("ask_user (") && words.contains("remember ("));
        assert!(!words.contains("recall"));
        assert!(!words.to_lowercase().contains("folder"));
        assert!(system_append_remote(true, true, false).contains("Nobody is here to answer questions"));
        assert!(system_append_remote(false, true, false).contains("With recall you can search"));
        assert!(system_append_remote(false, false, true).contains("connected apps"));
    }

    // ---- the row, Try it and a whole job ----

    fn server_row(base: &str) -> crate::db::engines::EngineRow {
        let mut row = crate::db::engines::EngineRow::new("ag-ui:custom-test", "ag-ui", "Srv");
        row.url = Some(format!("{base}/agent"));
        row
    }

    #[tokio::test]
    async fn an_added_agent_is_found_when_it_answers_and_not_when_it_does_not() {
        let m = mock(vec![plain(405, "no")]).await;
        let db = Db::open_in_memory().unwrap();
        db.insert_engine_if_absent(&server_row(&m.base)).unwrap();
        let roots = crate::engines::locate::SearchRoots::default();
        assert!(!crate::engines::refresh(&db, &roots, "ag-ui:custom-test", 0).await.unwrap(), "a server agent is never news");
        let info = crate::engines::list_infos(&db).unwrap().into_iter().find(|i| i.id == "ag-ui:custom-test").unwrap();
        assert!(info.found && info.last_error.is_none());
        assert_eq!(info.kind, EngineKind::AgUi);
        assert_eq!(info.url.as_deref(), Some(format!("{}/agent", m.base).as_str()));
        assert!(!info.can_pick_model && info.memory_ready && !info.builtin);
        assert!(info.version.is_none() && info.signed_in.is_none());

        // It is gone: the next look says so, and the row keeps the user's choices.
        let mut row = db.get_engine("ag-ui:custom-test").unwrap().unwrap();
        row.url = Some("http://127.0.0.1:1/agent".into());
        row.enabled = true;
        db.save_engine_settings(&row).unwrap();
        crate::engines::refresh(&db, &roots, "ag-ui:custom-test", 0).await.unwrap();
        let info = crate::engines::list_infos(&db).unwrap().into_iter().find(|i| i.id == "ag-ui:custom-test").unwrap();
        assert!(!info.found && info.enabled);
        assert!(info.last_error.unwrap().starts_with("I can't reach it"));
    }

    #[tokio::test]
    async fn a_recent_look_is_not_repeated_unless_forced() {
        let m = mock(vec![plain(405, "no")]).await;
        let db = Db::open_in_memory().unwrap();
        db.insert_engine_if_absent(&server_row(&m.base)).unwrap();
        let roots = crate::engines::locate::SearchRoots::default();
        crate::engines::refresh(&db, &roots, "ag-ui:custom-test", 0).await.unwrap();
        crate::engines::refresh(&db, &roots, "ag-ui:custom-test", 60 * 60 * 1000).await.unwrap();
        assert_eq!(m.requests().len(), 1, "one hour is not up");
        crate::engines::refresh(&db, &roots, "ag-ui:custom-test", 0).await.unwrap();
        assert_eq!(m.requests().len(), 2);
    }

    #[tokio::test]
    async fn try_it_against_the_server_says_ready() {
        let m = mock(vec![Reply::Sse(PLAIN)]).await;
        let db = Db::open_in_memory().unwrap();
        db.insert_engine_if_absent(&server_row(&m.base)).unwrap();
        let r = crate::engines::tryit::run(&db, "ag-ui:custom-test", CancelFlag::new()).await.unwrap();
        assert!(r.ok, "{:?}", r.error);
        assert_eq!(r.reply, "Hello world");
        assert_eq!(r.model.as_deref(), Some("model-x"));
        assert!(!r.needs_sign_in);
    }

    #[tokio::test]
    async fn try_it_with_no_address_says_so() {
        let db = Db::open_in_memory().unwrap();
        db.insert_engine_if_absent(&crate::db::engines::EngineRow::new("ag-ui:custom-test", "ag-ui", "Srv")).unwrap();
        let r = crate::engines::tryit::run(&db, "ag-ui:custom-test", CancelFlag::new()).await.unwrap();
        assert!(!r.ok);
        assert_eq!(r.error.as_deref(), Some(NO_ADDRESS));
    }

    /// `run_external` for an agent on a server, from the Fleet's side.
    async fn run_external_job(m: &Mock, stop_after_ms: Option<u64>) -> (crate::agent::fleet::RunOutcome, Vec<Value>, Db, String) {
        use crate::engines::rules::{Guards, Offered, UseMode};
        let db = Db::open_in_memory().unwrap();
        let parent = db.create_conversation("lead", None, false).unwrap().id;
        let child = db.create_conversation("child", None, false).unwrap().id;
        let events: Arc<Mutex<Vec<Value>>> = Arc::default();
        let seen = events.clone();
        let sink = AgentEventSink::new(tauri::ipc::Channel::new(move |body: tauri::ipc::InvokeResponseBody| {
            if let tauri::ipc::InvokeResponseBody::Json(text) = body {
                if let Ok(v) = serde_json::from_str::<Value>(&text) {
                    seen.lock().unwrap().push(v);
                }
            }
            Ok(())
        }));
        let fleet = Fleet::new();
        let run = fleet.open(&child, CancelFlag::new(), None, 1, false);
        db.create_subagent_run(&run.id, &parent, None, &child, "Srv", "the task").unwrap();
        let mut row = server_row(&m.base);
        row.enabled = true;
        row.found_path = row.url.clone();
        let offered = Offered { guards: Guards::resolve("{}", "ag-ui"), mode: UseMode::OnRequest, rules: vec![], row };
        let perms = PermissionManager::new();
        let stopper = async {
            if let Some(ms) = stop_after_ms {
                tokio::time::sleep(Duration::from_millis(ms)).await;
                run.cancel.cancel();
            }
        };
        let job = crate::engines::run::run_external(crate::engines::run::Request {
            db: &db,
            perms: &perms,
            sink: &sink,
            run: &run,
            offered: &offered,
            child_conversation_id: &child,
            task: "the task",
            // The chat has no folder.
            folder: Path::new(""),
            folder_trust: Trust::Confirm,
            headless: false,
            remote: false,
            resume: None,
            data_dir: None,
        });
        let (outcome, _) = tokio::join!(job, stopper);
        let events = events.lock().unwrap().clone();
        (outcome, events, db, child)
    }

    #[tokio::test]
    async fn what_a_server_agent_reports_reaches_the_lead_as_outside_content() {
        let m = mock(vec![Reply::Sse(PLAIN)]).await;
        let (outcome, events, db, child) = run_external_job(&m, None).await;
        assert_eq!(outcome.stop_reason, crate::agent::fleet::StopReason::Completed);
        assert!(outcome.text.contains("<untrusted id=") && outcome.text.contains("source=\"Srv\""), "{}", outcome.text);
        assert!(outcome.text.contains("Hello world"));
        assert!(events.iter().any(|e| e["type"] == "untrusted"), "the marking is told to the window");
        // Nothing on disk is seen, and no folder is named.
        assert!(!outcome.text.contains("Changed "), "{}", outcome.text);
        let log = db.activity_in(&child).unwrap();
        assert!(log.iter().any(|a| a.kind == "subagent" && a.detail == "Srv worked on its server"), "{log:?}");
        // The task and the folder are not what the server was sent.
        let body = &m.requests()[0].body;
        assert!(!body.to_string().contains("worked in"));
        assert_eq!(body["messages"][0]["role"], "system");
        assert!(!body["messages"][0]["content"].as_str().unwrap().contains("folder"));
    }

    #[tokio::test]
    async fn stop_leaves_a_step_that_says_the_server_may_carry_on() {
        let m = mock(vec![Reply::Hang("data: {\"type\":\"RUN_STARTED\",\"threadId\":\"THREADID\",\"runId\":\"RUNID\"}\n\n")]).await;
        let (outcome, events, _, _) = run_external_job(&m, Some(300)).await;
        assert_eq!(outcome.stop_reason, crate::agent::fleet::StopReason::Aborted);
        let said = events.iter().filter_map(|e| e["error"].as_str()).any(|t| t.starts_with("Stopped here. Its server may still finish the work on its own"));
        assert!(said, "{events:?}");
    }
}
