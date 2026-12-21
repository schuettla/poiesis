//! `HRW-1`: one entry point for a user turn.
//!
//! Until this module existed, a typed message was put together in the React
//! store: the model's copy of the message, recall, the system prompt, the rows
//! in the database. This module is that, in Rust, so a typed message, a resumed
//! run and the eval harness can all start the same way.
//!
//! The rule (`HRW-0`): anything that changes what the model sees or does is
//! decided here. The window passes the user's input and choices, and shows what
//! comes back.
//!
//! The assistant row is finished here too: the steps are folded by
//! `agent::timeline` as events pass, saved with the row, and sent back in
//! `TurnFinalized`.

use std::sync::{Arc, Mutex};

use serde::Deserialize;
use tauri::ipc::Channel;

use crate::agent::context::{self, GatherOpts, KEEP_RECENT, KEEP_RECENT_WORKSPACE};
use crate::agent::context_sizes::{ContextSizes, Item};
use crate::agent::fleet::{ChatGuard, StopReason};
use crate::agent::plan::Plan;
use crate::agent::run::{AgentEventSink, RunOptions};
use crate::agent::tier;
use crate::agent::timeline::{self, Timeline};
use crate::agent::AgentEvent;
use crate::commands::agent::{execute_turn, resolve_turn, ChatTarget, TurnEnv};
use crate::commands::attachments;
use crate::db::{NewAttachment, NewMessage};

/// What the model reads of the user's PDF, at most (UTF-16 units, as the
/// window counted them).
const PDF_TEXT_CAP: usize = 20_000;

/// Said as the answer when a resume finds nothing to pick up.
pub const NOTHING_TO_RESUME: &str = "I have no record of that run to pick up \u{2014} it finished before I started keeping one. Ask me again and I will start it fresh.";

/// `PAR-3`: said by a turn that finds its chat already working. The window and the phone steer a
/// chat that works, so this is only for the moment both send to it at once.
pub const CHAT_BUSY: &str = "This chat is already working. What you type now goes to it.";

/// Temperature when neither the conversation nor its persona says.
const DEFAULT_TEMPERATURE: f32 = 0.7;

/// The window a turn is budgeted against when nothing better is known: a
/// hosted provider we have no figure for, a connected server that was added
/// without one, and an engine that has not reported its own.
const DEFAULT_CLOUD_CTX: usize = 32_000;
const DEFAULT_ENDPOINT_CTX: usize = 8192;
const DEFAULT_LOCAL_CTX: usize = 4096;

/// The setting behind "summarize older turns when they stop fitting". On
/// unless it says `false`.
const AUTOCOMPACT_KEY: &str = "context.autocompact";

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnAttachment {
    /// `image` | `pdf` | `file`.
    pub kind: String,
    pub name: String,
    #[serde(default)]
    pub path: String,
    /// A pasted or browser-dropped image carries its bytes inline; a picked or
    /// dropped file is read from `path`.
    #[serde(default)]
    pub data_uri: Option<String>,
}

/// `CMP-3`: something the user pointed at with `+`.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnRef {
    /// `conversation` | `artifact` | `file` (an `@` mention; `id` is its path
    /// under the working folder).
    pub kind: String,
    pub id: String,
    pub label: String,
}

/// `EPI-UI-1`: "Do it the same way", as the composer holds it.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LastTimeTaken {
    pub at: i64,
    pub conversation_id: String,
    pub digest: String,
    #[serde(default)]
    pub skill: Option<String>,
}

/// The model the window picked, as far as a turn needs to know it.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnModel {
    pub name: String,
    /// `local` | `cloud` | `endpoint`.
    pub provenance: String,
    #[serde(default)]
    pub vision: bool,
    /// The connected server's own window, which `/v1/models` does not report.
    #[serde(default)]
    pub ctx_size: Option<i64>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnInput {
    pub conversation_id: String,
    /// What the user typed; saved on the user row.
    pub text: String,
    /// A block or surface action. It is the recall query in place of `text`.
    #[serde(default)]
    pub action: Option<String>,
    #[serde(default)]
    pub attachments: Vec<TurnAttachment>,
    #[serde(default)]
    pub refs: Vec<TurnRef>,
    /// `W2`: workspace interactions since the last reply, already worded.
    #[serde(default)]
    pub pending_actions: Vec<String>,
    #[serde(default)]
    pub last_time: Option<LastTimeTaken>,
    /// `VTN-1`: the user spoke this turn and will hear the reply.
    #[serde(default)]
    pub spoken: bool,
    pub model: TurnModel,
    #[serde(default)]
    pub target: ChatTarget,
    #[serde(default)]
    pub options: RunOptions,
    #[serde(default)]
    pub tools_enabled: bool,
    /// The rows `save_turn` already wrote for this turn. The window saves first
    /// when it has to start the engine, so a failed or abandoned start still
    /// leaves the message behind.
    #[serde(default)]
    pub saved: Option<SavedTurn>,
}

/// The two rows of a turn, once saved.
#[derive(Debug, Clone, serde::Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedTurn {
    pub user_message_id: String,
    pub assistant_message_id: String,
}

// ---------------------------------------------------------------------------
// The model's copy of the user's message
// ---------------------------------------------------------------------------

/// "12 Oct". Fixed English, because the date goes to the model and the model's
/// copy must not change with the language of the window.
pub fn short_date(ms: i64) -> String {
    use chrono::TimeZone;
    chrono::Local
        .timestamp_millis_opt(ms)
        .single()
        .map(|d| d.format("%-d %b").to_string())
        .unwrap_or_default()
}

/// What "Do it the same way" adds to this one message. It names the conversation
/// so the model can read the whole of it, and says nothing about the user that
/// the digest did not.
pub fn last_time_note(taken: &LastTimeTaken) -> String {
    let skill = taken
        .skill
        .as_deref()
        .filter(|s| !s.is_empty())
        .map(|s| format!(" The skill I used was \"{s}\"."))
        .unwrap_or_default();
    format!(
        "\n\n[Context: last time ({}) we did something like this (conversation id {}). What I recorded about it: {}{} Do it the same way unless this message says otherwise. Read that conversation with read_conversation if you need more.]",
        short_date(taken.at),
        taken.conversation_id,
        taken.digest.trim(),
        skill,
    )
}

/// What the model gets of one attached PDF.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PdfBody {
    Text(String),
    Unreadable,
}

/// The text of the model's copy of the message: the user's words, with what
/// they attached and pointed at written in after them.
///
/// Word for word what the window wrote (`sendMessage` in `store.ts`), in the
/// same order: workspace updates in front, then `+` refs, the last-time note,
/// each PDF, and the sentence about images the model cannot see.
pub fn user_text(input: &TurnInput, pdfs: &[(String, PdfBody)], sees: bool) -> String {
    let mut out = input.text.clone();
    if !input.pending_actions.is_empty() {
        out = format!(
            "(Workspace updates since your last reply: {}.)\n\n{out}",
            input.pending_actions.join("; ")
        );
    }
    for r in &input.refs {
        if r.kind == "conversation" {
            out.push_str(&format!(
                "\n\n[Context: the earlier conversation \"{}\" (id {}). Read it with read_conversation before answering.]",
                r.label, r.id
            ));
        } else if r.kind == "file" {
            // `id` is the path under the working folder, which `read_file` takes as is.
            out.push_str(&format!(
                "\n\n[Context: I pointed at the file \"{}\" in the working folder. Read it with read_file before answering.]",
                r.id
            ));
        } else {
            out.push_str(&format!(
                "\n\n[Context: \"{}\" from the library (artifact id {}). Read it with read_artifact before answering.]",
                r.label, r.id
            ));
        }
    }
    if let Some(taken) = &input.last_time {
        out.push_str(&last_time_note(taken));
    }
    for (name, body) in pdfs {
        match body {
            PdfBody::Text(text) => {
                let shown = if text.trim().is_empty() {
                    "(No selectable text \u{2014} this looks like a scanned PDF.)".to_string()
                } else {
                    context::take_chars(text, PDF_TEXT_CAP)
                };
                out.push_str(&format!("\n\n[Attached PDF: {name}]\n{shown}"));
            }
            PdfBody::Unreadable => {
                out.push_str(&format!("\n\n[Attached PDF: {name} \u{2014} couldn't be read]"));
            }
        }
    }
    let images = input.attachments.iter().filter(|a| a.kind == "image").count();
    if images > 0 && !sees {
        out.push_str(&format!(
            "\n\n(I attached {images} image(s), but \u{201c}{}\u{201d} can't see images. Pick a vision-capable model to use them.)",
            input.model.name
        ));
    }
    // `VC-3`: what "this" means to someone who talks over another app.
    if let Some(front) = input.options.control.as_ref().and_then(|c| c.front.as_ref()) {
        out.push_str(&front.line());
    }
    // `VC-20`: what the live model made of the words.
    if let Some(task) = input.options.control.as_ref().and_then(|c| c.task.as_ref()) {
        out.push_str(&format!("\n\n[The live model that listens handed this over to you: {task}]"));
    }
    out
}

/// The message as the model receives it: plain text, or text plus the images
/// when the model can see them. An image that cannot be read is skipped.
pub fn user_content(text: String, images: Vec<String>) -> serde_json::Value {
    if images.is_empty() {
        return serde_json::Value::String(text);
    }
    let mut parts = vec![serde_json::json!({ "type": "text", "text": text })];
    parts.extend(
        images.into_iter().map(|url| serde_json::json!({ "type": "image_url", "image_url": { "url": url } })),
    );
    serde_json::Value::Array(parts)
}

/// Read what the model is to be shown of the attachments: the PDF texts, and the
/// images as data URIs when the model has eyes. Every read answers to the same
/// scope check the window's own reads do.
async fn read_attachments(env: &TurnEnv<'_>, input: &TurnInput, sees: bool) -> (Vec<(String, PdfBody)>, Vec<String>) {
    let mut pdfs = Vec::new();
    for a in input.attachments.iter().filter(|a| a.kind == "pdf") {
        let body = match attachments::pdf_text(env.db, env.grants, None, &a.path).await {
            Ok(text) => PdfBody::Text(text),
            Err(_) => PdfBody::Unreadable,
        };
        pdfs.push((a.name.clone(), body));
    }
    let mut images = Vec::new();
    if sees {
        for a in input.attachments.iter().filter(|a| a.kind == "image") {
            if let Some(uri) = &a.data_uri {
                images.push(uri.clone());
            } else if let Ok(uri) = attachments::image_data_uri(env.db, env.grants, None, &a.path).await {
                images.push(uri);
            }
        }
    }
    (pdfs, images)
}

// ---------------------------------------------------------------------------
// What the turn keeps of its own events
// ---------------------------------------------------------------------------

/// What a turn keeps of the events that pass, to save when it ends. Read through
/// the sink's tap, so it sees exactly what the window would have seen.
#[derive(Default)]
pub struct TurnFold {
    /// The prose as it streamed. This, and not the run's return value, is what
    /// the window has always saved.
    text: String,
    /// Lessons that spoke up at a step, in the order they did, once each.
    fired: Vec<String>,
    /// `HRW-5`: the steps, as the row will hold them.
    timeline: Timeline,
    /// `PLN-UI-5`: the plan as it last stood, from a `Plan` event or the run's end.
    plan: Option<Plan>,
    /// The row the turn was written to, once it has been. A background check
    /// that reports after that (`USE-8`) still reaches the saved timeline.
    saved_as: Option<String>,
}

impl TurnFold {
    fn see(&mut self, event: &AgentEvent) {
        match event {
            AgentEvent::Token { text } => self.text.push_str(text),
            AgentEvent::Fired { lesson, .. } if !self.fired.contains(lesson) => {
                self.fired.push(lesson.clone());
            }
            AgentEvent::Error { message } if self.text.is_empty() => {
                self.text = format!("That didn't work: {message}");
            }
            AgentEvent::Plan { plan, .. } => self.plan = Some(plan.clone()),
            AgentEvent::RunEnded { plan: Some(plan), .. } => self.plan = Some(plan.clone()),
            _ => {}
        }
        if timeline::reads(event) {
            if let Some(wire) = timeline::as_wire(event) {
                self.timeline.see(&wire);
            }
        }
    }
}

/// A sink whose events also feed a fresh `TurnFold`.
fn folding_sink(channel: Channel<AgentEvent>) -> (AgentEventSink, Arc<Mutex<TurnFold>>) {
    let fold = Arc::new(Mutex::new(TurnFold::default()));
    let tap = fold.clone();
    let sink = AgentEventSink::new(channel).with_tap(move |e| {
        let Ok(mut fold) = tap.lock() else { return };
        fold.see(e);
        if let (Some(id), AgentEvent::UntrustedFlag { .. }) = (&fold.saved_as, e) {
            if let (Some(db), Some(steps)) = (crate::agent::decide::db(), fold.timeline.steps_json()) {
                let _ = db.replace_message_steps(id, &steps);
            }
        }
    });
    (sink, fold)
}

// ---------------------------------------------------------------------------
// History, its budget and compaction
// ---------------------------------------------------------------------------

/// How many tokens of history, summary and prompt this turn may fill. The same
/// rule as the window's `resolveBudget`.
pub fn context_budget(model: &TurnModel, target: &ChatTarget, engine_ctx: Option<u32>) -> usize {
    match model.provenance.as_str() {
        // What the provider's catalog says of this very model. The figure per
        // provider is only for a model the catalog has not told us about.
        "cloud" => {
            let provider = target.provider.as_deref().unwrap_or_default();
            crate::cloud::tier_facts(provider, target.model.as_deref().unwrap_or_default())
                .and_then(|f| f.window)
                .unwrap_or(match provider {
                    "anthropic" => 200_000,
                    "openai" | "chatgpt" => 128_000,
                    _ => DEFAULT_CLOUD_CTX,
                })
        }
        // `/v1/models` does not report a window, so the user's own figure is
        // the only one there is.
        "endpoint" => model.ctx_size.map_or(DEFAULT_ENDPOINT_CTX, |n| n as usize),
        _ => engine_ctx.map_or(DEFAULT_LOCAL_CTX, |n| n as usize),
    }
}

/// The saved turns still sent word for word: everything after the summary
/// boundary, without empty rows and without the turn being sent (which goes in
/// as `current`, and twice would put the user's words in front of the model
/// twice).
fn history(
    db: &crate::db::Db,
    conversation_id: &str,
    current_id: &str,
    boundary: Option<&str>,
) -> Vec<(String, serde_json::Value)> {
    let all: Vec<crate::db::Message> = db
        .list_messages(conversation_id)
        .unwrap_or_default()
        .into_iter()
        .filter(|m| m.id != current_id && !m.content.trim().is_empty())
        .collect();
    let from = boundary.and_then(|b| all.iter().position(|m| m.id == b)).map_or(0, |i| i + 1);
    all.into_iter()
        .skip(from)
        .map(|m| (m.id, serde_json::json!({ "role": m.role, "content": m.content })))
        .collect()
}

/// Fit the summary, the earlier turns and the new message into `budget`. The one
/// place a turn's transcript is cut: `run_turn` sends what it returns, and the
/// CTX-4 gate (`context_golden`) renders the same call.
///
/// `TIER-6`: the tool specs go to the model beside the transcript, so their
/// tokens come off the budget first. Without that, history plus specs overflows a
/// small window. `0` for a turn with no tools.
pub fn fit(
    system: &str,
    summary: &str,
    prior: &[serde_json::Value],
    current: &serde_json::Value,
    budget: usize,
    keep: usize,
    spec_tokens: usize,
) -> context::Budgeted {
    context::budget_turns(
        &context::with_summary(system, summary),
        prior,
        current,
        budget.saturating_sub(spec_tokens),
        keep,
    )
}

/// The turns to send: the system prompt, as much history as the window holds,
/// and the new message. When history overflows and auto-compact is on, the older
/// part is summarized first, once, and the window is told (`Compacted`).
/// Nothing is deleted. A summary that fails never blocks the send: the oldest
/// turns are simply dropped.
async fn budgeted_turns(
    env: &TurnEnv<'_>,
    input: &TurnInput,
    system: &str,
    current: serde_json::Value,
    current_id: &str,
    sink: &AgentEventSink,
    // `TIER-6`: what this turn's tool specs will cost, and so what history gets.
    spec_tokens: usize,
) -> Vec<serde_json::Value> {
    let db = env.db;
    let conversation_id = input.conversation_id.as_str();
    let conv = db.get_conversation(conversation_id).ok().flatten();
    let keep = if conv.as_ref().is_some_and(|c| c.workspace) { KEEP_RECENT_WORKSPACE } else { KEEP_RECENT };
    let budget = context_budget(&input.model, &input.target, env.mgr.engine_ctx_size().await);

    let mut summary = conv.as_ref().and_then(|c| c.summary.clone()).unwrap_or_default();
    let boundary = conv.and_then(|c| c.summary_upto_message_id);
    let mut prior = history(db, conversation_id, current_id, boundary.as_deref());
    let turns_of = |prior: &[(String, serde_json::Value)]| -> Vec<serde_json::Value> {
        prior.iter().map(|(_, t)| t.clone()).collect()
    };
    let mut bt = fit(system, &summary, &turns_of(&prior), &current, budget, keep, spec_tokens);

    let auto = db.get_setting(AUTOCOMPACT_KEY).ok().flatten().as_deref() != Some("false");
    if bt.needs_compaction && auto {
        // The overflow is the oldest prefix, so the boundary is its last turn.
        if let Some((upto, _)) = prior.get(bt.overflow - 1) {
            let upto = upto.clone();
            if let Ok(made) = crate::commands::conversations::compact_conversation(
                env.mgr,
                db,
                conversation_id,
                &upto,
                input.target.clone(),
                None,
            )
            .await
            {
                sink.emit(AgentEvent::Compacted {
                    conversation_id: conversation_id.to_string(),
                    summary: made.clone(),
                    summary_upto_message_id: upto.clone(),
                });
                summary = made;
                prior = history(db, conversation_id, current_id, Some(&upto));
                bt = fit(system, &summary, &turns_of(&prior), &current, budget, keep, spec_tokens);
            }
        }
    }
    bt.turns
}

// ---------------------------------------------------------------------------
// Settings the turn reads
// ---------------------------------------------------------------------------

/// What the next message of a chat would carry besides itself, by part and thing by thing.
#[derive(Debug, serde::Serialize)]
pub struct ContextPreview {
    #[serde(flatten)]
    pub sizes: ContextSizes,
    pub items: Vec<Item>,
    /// Tokens of older messages that do not fit, and so are summarized or left out.
    pub left_out: u64,
}

/// What a local model will run with once it is loaded. The running engine speaks for a
/// loaded one; before that only the model list knows.
#[derive(Debug, Clone, Copy, Deserialize)]
pub struct Planned {
    pub window: usize,
    pub tier: tier::ModelTier,
}

/// Build the next request of a chat without sending it, so the context dialog can show any
/// chat, also one that has not run since it was opened. Nothing is written.
pub async fn preview(
    env: &TurnEnv<'_>,
    conversation_id: &str,
    model: &TurnModel,
    target: &ChatTarget,
    tools_enabled: bool,
    planned: Option<Planned>,
) -> ContextPreview {
    let db = env.db;
    let (tier, window) = match planned {
        Some(p) => (p.tier, p.window),
        None => (
            crate::commands::agent::tier_of(env.mgr, db, target).await,
            context_budget(model, target, env.mgr.engine_ctx_size().await),
        ),
    };
    let tools_enabled = tier::tools_on(tools_enabled, tier);
    let inputs = context::gather_preview(
        db,
        env.memory,
        env.mgr,
        env.embed_mgr,
        GatherOpts { conversation_id, tools_enabled, tier, model_name: &model.name, query: "", attended: false },
    )
    .await;
    let conv = db.get_conversation(conversation_id).ok().flatten();
    let summary = conv.as_ref().and_then(|c| c.summary.clone()).unwrap_or_default();
    let keep = if conv.as_ref().is_some_and(|c| c.workspace) { KEEP_RECENT_WORKSPACE } else { KEEP_RECENT };
    let boundary = conv.and_then(|c| c.summary_upto_message_id);
    let (specs, apps) = if tools_enabled {
        crate::agent::run::tool_specs_preview(db, env.mgr, conversation_id, tier)
    } else {
        Default::default()
    };
    // Cut to the window the way a send is, with an empty message standing in for the next one.
    let prior: Vec<_> = history(db, conversation_id, "", boundary.as_deref()).into_iter().map(|(_, t)| t).collect();
    let spec_tokens = specs.iter().map(|s| context::estimate_tokens(&s.to_string())).sum();
    let next = serde_json::json!({ "role": "user", "content": "" });
    let system = context::compose_system_prompt(&inputs);
    let cut = fit(&system, &summary, &prior, &next, window, keep, spec_tokens);
    let left_out = prior[..cut.overflow].iter().map(|t| context::turn_tokens(t) as u64).sum();
    let mut msgs = cut.turns;
    context::insert_briefs(db, conversation_id, tools_enabled, false, &mut msgs);
    // The stand-in is not part of what is shown.
    msgs.pop();
    let apps = apps.iter().map(String::as_str).collect();
    let mut items = Vec::new();
    let mut sizes = ContextSizes::itemize(&msgs, &specs, &apps, &mut items);
    sizes.window = window as u64;
    ContextPreview { sizes, items, left_out }
}

/// The conversation's own temperature, else its persona's, else the default.
pub fn temperature_for(db: &crate::db::Db, conversation_id: &str) -> f32 {
    let from_json = |json: Option<&str>| -> Option<f32> {
        let v: serde_json::Value = serde_json::from_str(json?).ok()?;
        v.get("temperature")?.as_f64().map(|t| t as f32)
    };
    let Some(conv) = db.get_conversation(conversation_id).ok().flatten() else {
        return DEFAULT_TEMPERATURE;
    };
    from_json(conv.overrides_json.as_deref())
        .or_else(|| {
            let persona = db.get_persona(conv.persona_id.as_deref()?).ok().flatten()?;
            from_json(persona.params_json.as_deref())
        })
        .unwrap_or(DEFAULT_TEMPERATURE)
}

// ---------------------------------------------------------------------------
// The two entry points
// ---------------------------------------------------------------------------

/// Write the turn's end onto its assistant row, and say so. `TurnFinalized` is
/// the last thing a turn sends: the window takes the saved timeline from it.
fn finalize(
    db: &crate::db::Db,
    sink: &AgentEventSink,
    assistant_message_id: &str,
    fold: &Mutex<TurnFold>,
    context_json: Option<&str>,
    stop_reason: Option<StopReason>,
) {
    let stop = stop_reason.filter(|r| r.is_partial()).map(StopReason::as_str);
    // Written under the fold's lock, so a late flag lands either in this write
    // or in its own one after it, never between.
    let steps_json = fold.lock().ok().and_then(|mut f| {
        let plan = f.plan.as_ref().filter(|p| !p.is_empty()).and_then(|p| serde_json::to_string(p).ok());
        let steps_json = f.timeline.steps_json();
        let _ = db.finalize_message(
            assistant_message_id,
            &f.text,
            steps_json.as_deref(),
            context_json,
            stop,
            plan.as_deref(),
        );
        f.saved_as = Some(assistant_message_id.to_string());
        steps_json
    });
    sink.emit(AgentEvent::TurnFinalized { message_id: assistant_message_id.to_string(), steps_json });
}

/// The user row and an empty assistant row of a turn. `run_turn` does this
/// itself unless the window already did (`save_turn_cmd`).
pub fn save_turn(db: &crate::db::Db, input: &TurnInput) -> Result<SavedTurn, crate::db::DbError> {
    let conversation_id = input.conversation_id.as_str();
    let (user, assistant) = db
        .append_message(
            conversation_id,
            &NewMessage {
                role: "user".into(),
                content: input.text.clone(),
                model_name: None,
                model_provenance: None,
                steps_json: None,
                attachments: input
                    .attachments
                    .iter()
                    .map(|a| NewAttachment {
                        kind: a.kind.clone(),
                        name: a.name.clone(),
                        path: a.path.clone(),
                        artifact_id: None,
                    })
                    .collect(),
            },
        )
        .and_then(|user| {
            let assistant = db.append_message(
                conversation_id,
                &NewMessage {
                    role: "assistant".into(),
                    content: String::new(),
                    model_name: Some(input.model.name.clone()),
                    model_provenance: Some(input.model.provenance.clone()),
                    steps_json: None,
                    attachments: Vec::new(),
                },
            )?;
            Ok((user, assistant))
        })?;
    if input.spoken {
        let _ = db.mark_spoken(&user.id);
        let _ = db.mark_spoken(&assistant.id);
    }
    Ok(SavedTurn { user_message_id: user.id, assistant_message_id: assistant.id })
}

/// `TEAM-18`: the one row of a reply nobody asked for. There is no user row: what the persona is told
/// (`input.text`) is not the person's and is never saved. The id the turn reads as "the current user
/// row" is the reply's own, which is empty, so history leaves it out.
pub fn save_unasked(db: &crate::db::Db, input: &TurnInput) -> Result<SavedTurn, crate::db::DbError> {
    let assistant = db.append_message(
        &input.conversation_id,
        &NewMessage {
            role: "assistant".into(),
            content: String::new(),
            model_name: Some(input.model.name.clone()),
            model_provenance: Some(input.model.provenance.clone()),
            steps_json: None,
            attachments: Vec::new(),
        },
    )?;
    Ok(SavedTurn { user_message_id: assistant.id.clone(), assistant_message_id: assistant.id })
}

/// `TEAM-17`/`TEAM-18`: the person spoke to a member of the team that leads this chat, or a persona is
/// speaking up unasked. That member answers this message alone, as itself, and the team keeps leading
/// (`give_back`). Anything else (no line, a helper, a role that is not there) goes to the coordinator as
/// any message does. Returns what the turn is lent to, who answers, and what the board says of that
/// member's work (read before the chat is lent: while the member answers, no team leads it).
///
/// A function of its own and never inlined, so the locals stay out of `run_turn`'s frame: a member's
/// work runs inside the coordinator's call in a test, and that stack is shallow enough to notice.
#[inline(never)]
fn lend_to_a_member(
    env: &TurnEnv<'_>,
    sink: &AgentEventSink,
    input: &TurnInput,
    conversation_id: &str,
    user_id: &str,
    lent: Option<crate::agent::leader::Lent>,
) -> (Option<crate::agent::leader::Lent>, Option<crate::agent::team::Addressable>, Option<String>) {
    let db = env.db;
    let unasked = input.options.unasked;
    let addressed = input
        .options
        .addressed
        .as_deref()
        .and_then(|role| {
            if unasked {
                crate::agent::team::voice(db, env.memory, conversation_id, role)
            } else {
                crate::agent::team::addressable(db, env.memory, conversation_id, role)
            }
        })
        .filter(|_| lent.is_none());
    let board_note = addressed.as_ref().and_then(|a| {
        crate::agent::team::of_session(db, env.memory, conversation_id).map(|t| crate::agent::team::board_note(db, &t, conversation_id, &a.role))
    });
    let lent = match &addressed {
        Some(a) => crate::agent::leader::lend_member(db, conversation_id, &a.persona_id),
        None => lent,
    };
    let addressed = addressed.filter(|_| lent.is_some());
    if let (Some(a), false) = (&addressed, unasked) {
        let _ = db.set_message_addressed(user_id, Some(&a.role));
        crate::agent::team::record(
            db,
            sink,
            conversation_id,
            crate::db::NewPost { from: crate::agent::team::YOU, to: &a.role, kind: crate::agent::team::KIND_NOTE, text: input.text.trim(), ..Default::default() },
        );
    }
    (lent, addressed, board_note)
}

/// `HRW-1`: start, run and save one user turn.
///
/// In order: the user row and an empty assistant row are saved (unless the
/// window saved them already), and `TurnSaved` goes out before anything slow;
/// the place to run is resolved; the model's copy of the message and the system
/// prompt are built; what recall brought in is announced; the run happens; the
/// assistant row is finished.
///
/// Not an `async fn` around `run_turn_held`: that would be one more copy of a very large future
/// on a stack that is already deep when a member's work runs inside the coordinator's call.
pub fn run_turn<'a>(
    env: &'a TurnEnv<'a>,
    input: TurnInput,
    on_event: Channel<AgentEvent>,
) -> impl std::future::Future<Output = ()> + 'a {
    run_turn_held(env, input, on_event, None)
}

/// `run_turn` for a caller that holds the chat already (`PAR-3`): the remote gateway takes it
/// before it works out which model to use, so a second message in that gap is told to wait.
pub async fn run_turn_held(env: &TurnEnv<'_>, input: TurnInput, on_event: Channel<AgentEvent>, held: Option<ChatGuard>) {
    let db = env.db;
    let conversation_id = input.conversation_id.as_str();
    let (sink, fold) = folding_sink(on_event);

    // 1. The two rows. `TEAM-18`: a reply nobody asked for has only its own.
    let unasked = input.options.unasked;
    let saved = match input.saved.clone().map_or_else(|| if unasked { save_unasked(db, &input) } else { save_turn(db, &input) }, Ok) {
        Ok(saved) => saved,
        Err(e) => {
            sink.emit(AgentEvent::Error { message: format!("I couldn't save your message. {e}") });
            return;
        }
    };
    let SavedTurn { user_message_id: user_id, assistant_message_id: assistant_id } = saved;

    // 2. The window takes the real ids at once.
    sink.emit(AgentEvent::TurnSaved {
        user_message_id: (!unasked).then(|| user_id.clone()),
        assistant_message_id: assistant_id.clone(),
    });

    // `PAR-3`: one turn per chat. Before anything below changes who leads it.
    let Some(chat) = held.or_else(|| env.fleet.enter_chat(conversation_id, input.options.remote)) else {
        sink.emit(AgentEvent::Error { message: CHAT_BUSY.to_string() });
        finalize(env.db, &sink, &assistant_id, &fold, None, None);
        return;
    };

    // `TEAM-1`: a chat nobody led yet takes the leader where it starts says, before
    // anything below reads its persona.
    let placed = crate::agent::leader::start_of_turn(db, env.memory, conversation_id);

    // 3. Where this turn runs.
    let mut setup = match resolve_turn(env.mgr, db, &input.target).await {
        Ok(setup) => setup,
        Err(message) => {
            sink.emit(AgentEvent::Error { message });
            finalize(env.db, &sink, &assistant_id, &fold, None, None);
            return;
        }
    };

    // `TIER-4`: the one place a Chat-tier model loses its tools. Everything below
    // that depends on tools follows this value: no toolsets, no loop tools, no
    // skills block, no tool or memory guidance, no narrowing, no wrap-up.
    let tools_enabled = tier::tools_on(input.tools_enabled, setup.tier);

    // `DEC-4`/`CTL-2`: the decision engine warm by the first decision, and the
    // turn's decision budget started with it.
    crate::agent::decide::prewarm();
    crate::agent::decide::begin_turn(conversation_id);
    // `VLT-14`: what the last turn read does not mark what this one saves.
    crate::agent::untrusted::forget_outside(conversation_id);

    // 4. The model's copy of the message.
    // `EYE-1`: attached pictures and the pictures tools take go by the same answer.
    // Only a cloud model whose catalog is not read yet takes the window's word.
    let sees = setup.vision.unwrap_or(input.model.vision);
    setup.vision = Some(sees);
    let (pdfs, images) = read_attachments(env, &input, sees).await;
    let content = user_content(user_text(&input, &pdfs, sees), images);

    // `TEAM-1`: `/lead mira <message>`. Mira reads this message alone; the chat's own
    // leader comes back below, before the answer is finished.
    let lent = crate::agent::leader::lend(db, conversation_id, input.options.leader.as_deref());

    // `TEAM-17`/`TEAM-18`: a member of the team that leads this chat answers this message alone.
    let (lent, addressed, board_note) = lend_to_a_member(env, &sink, &input, conversation_id, &user_id, lent);

    // `TEAM-3`: the reply is stamped with who gives it, which is how a name line can
    // appear where the speaker changes. The window hears it too: a default it never saw
    // is the chat's leader now.
    let mut speaker = crate::agent::leader::speaker(db, env.memory, conversation_id, lent.is_some());
    if placed && lent.is_none() {
        // The place gave the chat its leader just now: said as such, so the window takes it.
        speaker.source = "default";
    }
    let _ = db.set_message_author(&assistant_id, Some(&speaker.leader));
    sink.emit(AgentEvent::LeaderSet { leader: speaker.leader, source: speaker.source.to_string() });

    // 5. The system prompt, and what recall brought in.
    let query = input.action.as_deref().unwrap_or(&input.text);
    let mut inputs = context::gather(
        env.db,
        env.memory,
        env.mgr,
        env.embed_mgr,
        GatherOpts {
            conversation_id,
            tools_enabled,
            tier: setup.tier,
            model_name: &setup.model_name,
            query,
            attended: true,
        },
    )
    .await;
    // `VC-3`: the bar shows the answer as text, so it has a sentence of its own.
    inputs.control = input.options.control.is_some();
    inputs.control_phone = input.options.control.as_ref().is_some_and(|c| c.phone);
    inputs.spoken = input.spoken && !inputs.control;
    let system = context::compose_system_prompt(&inputs);
    if !inputs.recalled_matches.is_empty() {
        sink.emit(AgentEvent::Recall {
            id: format!("{}{}", timeline::RECALL_STEP_PREFIX, crate::db::now_ms()),
            matches: inputs.recalled_matches.clone(),
        });
    }

    let current = serde_json::json!({ "role": "user", "content": content });
    let spec_tokens = if tools_enabled {
        crate::agent::run::tool_spec_tokens(db, env.mgr, conversation_id, setup.tier)
    } else {
        0
    };
    let window = context_budget(&input.model, &input.target, env.mgr.engine_ctx_size().await);
    let mut msgs = budgeted_turns(env, &input, &system, current, &user_id, &sink, spec_tokens).await;
    context::insert_briefs(db, conversation_id, tools_enabled, false, &mut msgs);
    // `TEAM-17`: who is speaking, and what the board says of its work, just before the message.
    if let (Some(_), Some(note)) = (&addressed, &board_note) {
        if !msgs.is_empty() {
            msgs.insert(msgs.len() - 1, serde_json::json!({ "role": "system", "content": note }));
        }
    }

    // 6. The run.
    let temperature = temperature_for(db, conversation_id);
    let outcome = execute_turn(
        env,
        &setup,
        &input.target,
        conversation_id,
        Some(&assistant_id),
        msgs,
        temperature,
        tools_enabled,
        None,
        input.options.clone(),
        &sink,
    )
    .await;
    if let Some(lent) = lent {
        crate::agent::leader::give_back(db, lent);
    }

    // 7. The assistant row, finished.
    let mut refs = inputs.context_refs.clone();
    if let Ok(fold) = fold.lock() {
        refs.fired = fold.fired.clone();
    }
    refs.sizes = outcome.context.clone().map(|mut s| {
        s.window = window as u64;
        s
    });
    let context_json = serde_json::to_string(&refs).ok();
    // Free before the last word goes out, so what the window sends next is not refused.
    drop(chat);
    finalize(env.db, &sink, &assistant_id, &fold, context_json.as_deref(), Some(outcome.stop_reason));
}

/// A turn no window started: a phone's (`REM-3`) or the voice control bar's (`VC-3`). The caller
/// holds the chat.
pub async fn run_from_rust(app: &tauri::AppHandle, input: TurnInput, channel: Channel<AgentEvent>, turn: ChatGuard) {
    use tauri::Manager;

    let mgr = app.state::<crate::runtime::RuntimeManager>();
    let embed = app.state::<crate::runtime::EmbedManager>();
    let rerank = app.state::<crate::runtime::RerankManager>();
    let db = app.state::<crate::db::Db>();
    let perms = app.state::<crate::permissions::PermissionManager>();
    let memory = app.state::<crate::memory::MemoryStore>();
    let pool = app.state::<crate::agent::browser::BrowserPool>();
    let fleet = app.state::<crate::agent::fleet::Fleet>();
    let grants = app.state::<crate::commands::files::DialogGrants>();
    let env = TurnEnv {
        mgr: &mgr,
        embed_mgr: &embed,
        rerank_mgr: &rerank,
        db: &db,
        perms: &perms,
        memory: &memory,
        browser_pool: &pool,
        fleet: &fleet,
        grants: &grants,
    };
    run_turn_held(&env, input, channel, Some(turn)).await;
}

/// `VC-10`: a turn without a model. The person's words and one line of mine are two messages of the
/// chat, and the windows hear it as any turn. The caller holds the chat.
pub struct PlainTurn {
    sink: AgentEventSink,
    fold: Arc<Mutex<TurnFold>>,
    assistant: String,
}

impl PlainTurn {
    pub fn begin(
        db: &crate::db::Db,
        conversation_id: &str,
        text: &str,
        channel: Channel<AgentEvent>,
    ) -> Result<Self, crate::db::DbError> {
        let row = |role: &str, content: &str| NewMessage {
            role: role.into(),
            content: content.into(),
            model_name: None,
            model_provenance: None,
            steps_json: None,
            attachments: Vec::new(),
        };
        let user = db.append_message(conversation_id, &row("user", text))?;
        let assistant = db.append_message(conversation_id, &row("assistant", ""))?.id;
        let (sink, fold) = folding_sink(channel);
        sink.emit(AgentEvent::TurnSaved { user_message_id: Some(user.id), assistant_message_id: assistant.clone() });
        Ok(Self { sink, fold, assistant })
    }

    /// Where the questions on the way are asked.
    pub fn sink(&self) -> &AgentEventSink {
        &self.sink
    }

    pub fn finish(self, db: &crate::db::Db, line: &str) {
        self.sink.token(line);
        self.sink.done();
        finalize(db, &self.sink, &self.assistant, &self.fold, None, None);
    }
}

/// `HRN-UI-5`, moved here by `HRW-1`: pick an interrupted run back up with its
/// work intact.
///
/// The transcript comes out of the session log rather than being rebuilt from
/// the visible messages: the messages have the prose, but the log has the tool
/// results, which are the part that cost minutes and money.
///
/// Like a typed turn it saves its own assistant row and says so with
/// `TurnSaved`; there is no user row. Returns `false` when there was nothing to
/// resume, in which case the row says so.
pub async fn resume_turn(
    env: &TurnEnv<'_>,
    conversation_id: &str,
    model: &TurnModel,
    target: ChatTarget,
    tools_enabled: bool,
    options: RunOptions,
    on_event: Channel<AgentEvent>,
) -> bool {
    let db = env.db;
    let ran_on = target.clone();
    let (sink, fold) = folding_sink(on_event);
    // `PAR-3`: one turn per chat.
    let chat = env.fleet.enter_chat(conversation_id, options.remote);
    // `TEAM-1`: a one-message lead the app closed during ends here, before the run goes on.
    // Not while another turn works: the lead it lent is in use.
    if chat.is_some() {
        crate::agent::leader::give_back_left(db, conversation_id);
    }

    let row = match db.append_message(
        conversation_id,
        &NewMessage {
            role: "assistant".into(),
            content: String::new(),
            model_name: Some(model.name.clone()),
            model_provenance: Some(model.provenance.clone()),
            steps_json: None,
            attachments: Vec::new(),
        },
    ) {
        Ok(row) => row,
        Err(e) => {
            sink.emit(AgentEvent::Error { message: format!("I couldn't save the answer. {e}") });
            return false;
        }
    };
    sink.emit(AgentEvent::TurnSaved { user_message_id: None, assistant_message_id: row.id.clone() });
    let Some(chat) = chat else {
        sink.emit(AgentEvent::Error { message: CHAT_BUSY.to_string() });
        finalize(env.db, &sink, &row.id, &fold, None, None);
        return false;
    };

    let nothing = |text: &str| {
        sink.emit(AgentEvent::Token { text: text.to_string() });
        finalize(env.db, &sink, &row.id, &fold, None, None);
        false
    };

    let Some((run_id, _reason)) = db.last_logged_run(conversation_id).ok().flatten() else {
        return nothing(NOTHING_TO_RESUME);
    };
    let mut msgs = crate::agent::log::replay(db, &run_id);
    if msgs.is_empty() {
        return nothing(NOTHING_TO_RESUME);
    }
    // `LRN-2`: never do again what has already left the machine. The model would
    // be told not to repeat its work, but "not to" is a request; this is a refusal.
    // Said as the reply, not as an error: nothing failed.
    if let Some(what) = crate::agent::log::outward_done(db, &run_id) {
        return nothing(&crate::agent::log::cut_off_after(&what));
    }
    // The replayed prompt carries the date of the day it was written.
    msgs.push(serde_json::json!({
        "role": "system",
        "content": format!("{} {}", crate::agent::log::RESUME_PROMPT, context::today_line()),
    }));

    let setup = match resolve_turn(env.mgr, db, &target).await {
        Ok(setup) => setup,
        Err(message) => {
            sink.emit(AgentEvent::Error { message });
            finalize(env.db, &sink, &row.id, &fold, None, None);
            return false;
        }
    };
    // `TIER-4`: same rule as a typed turn.
    let tools_enabled = tier::tools_on(tools_enabled, setup.tier);
    // `CRD-1`: the resumed answer was prepared from the interrupted run's log, so
    // it carries that answer's record of what reached it.
    let _ = db.carry_context_to(conversation_id, &row.id);

    let outcome = execute_turn(
        env,
        &setup,
        &target,
        conversation_id,
        Some(&row.id),
        msgs,
        temperature_for(db, conversation_id),
        tools_enabled,
        // `PLN-T4`: the plan is not in the replayed messages, so it is handed over
        // separately. Without it a resumed run would show its plan vanish at the
        // moment it was picked back up, and write a second one.
        crate::agent::log::last_plan(db, conversation_id),
        options,
        &sink,
    )
    .await;
    drop(chat);
    if let Some(mut sizes) = outcome.context.clone() {
        sizes.window = context_budget(model, &ran_on, env.mgr.engine_ctx_size().await) as u64;
        let _ = db.set_message_context_sizes(&row.id, &sizes);
    }
    finalize(env.db, &sink, &row.id, &fold, None, Some(outcome.stop_reason));
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    fn input(text: &str) -> TurnInput {
        TurnInput {
            conversation_id: "c".into(),
            text: text.into(),
            action: None,
            attachments: Vec::new(),
            refs: Vec::new(),
            pending_actions: Vec::new(),
            last_time: None,
            spoken: false,
            model: TurnModel { name: "Tiny".into(), provenance: "local".into(), vision: false, ctx_size: None },
            target: ChatTarget::default(),
            options: RunOptions::default(),
            tools_enabled: false,
            saved: None,
        }
    }

    fn attachment(kind: &str, name: &str) -> TurnAttachment {
        TurnAttachment { kind: kind.into(), name: name.into(), path: String::new(), data_uri: None }
    }

    /// A plain message reaches the model as the user typed it, with nothing added.
    #[test]
    fn a_plain_message_is_left_alone() {
        assert_eq!(user_text(&input("hello"), &[], false), "hello");
    }

    /// `VC-3`: only a turn from the bar says what is in front of the person.
    #[test]
    fn a_turn_from_the_bar_names_the_window_in_front() {
        let mut i = input("make it bold");
        i.options.control = Some(Default::default());
        assert_eq!(user_text(&i, &[], false), "make it bold", "nothing known is nothing said");
        let front = crate::voice_control::Front { app: "Notepad".into(), key: "notepad.exe".into(), pid: 4242, window_id: 1312 };
        i.options.control = Some(crate::voice_control::Control { front: Some(front), ..Default::default() });
        assert!(user_text(&i, &[], false).starts_with("make it bold\n\n[In front of the user: Notepad (pid 4242,"));
    }

    #[test]
    fn workspace_updates_go_in_front() {
        let mut i = input("next");
        i.pending_actions = vec!["checked step 2".into(), "pinned A".into()];
        assert_eq!(
            user_text(&i, &[], false),
            "(Workspace updates since your last reply: checked step 2; pinned A.)\n\nnext"
        );
    }

    #[test]
    fn refs_name_what_to_read_and_how() {
        let mut i = input("compare");
        i.refs = vec![
            TurnRef { kind: "conversation".into(), id: "c1".into(), label: "Trip".into() },
            TurnRef { kind: "artifact".into(), id: "a9".into(), label: "Plan".into() },
        ];
        let out = user_text(&i, &[], false);
        assert!(out.contains("\n\n[Context: the earlier conversation \"Trip\" (id c1). Read it with read_conversation before answering.]"), "{out}");
        assert!(out.contains("\n\n[Context: \"Plan\" from the library (artifact id a9). Read it with read_artifact before answering.]"), "{out}");
        assert!(out.find("Trip").unwrap() < out.find("Plan").unwrap(), "in the order given");
    }

    /// An `@` mention names the file by its path and tells the model to read it.
    #[test]
    fn a_mentioned_file_is_named_by_path_and_read_with_read_file() {
        let mut i = input("fix @src/lib.rs");
        i.refs = vec![TurnRef { kind: "file".into(), id: "src/lib.rs".into(), label: "src/lib.rs".into() }];
        assert_eq!(
            user_text(&i, &[], false),
            "fix @src/lib.rs\n\n[Context: I pointed at the file \"src/lib.rs\" in the working folder. Read it with read_file before answering.]"
        );
    }

    /// `EPI-UI-1`: the digest is trimmed, the skill is named only when there was one.
    #[test]
    fn the_last_time_note_has_the_date_the_conversation_and_the_digest() {
        let at = 1_760_270_400_000; // 12 Oct 2025, midday UTC: the 12th in any time zone
        let mut taken = LastTimeTaken { at, conversation_id: "c7".into(), digest: "  Ran the report.  ".into(), skill: None };
        let note = last_time_note(&taken);
        assert_eq!(
            note,
            "\n\n[Context: last time (12 Oct) we did something like this (conversation id c7). What I recorded about it: Ran the report. Do it the same way unless this message says otherwise. Read that conversation with read_conversation if you need more.]"
        );
        taken.skill = Some("weekly".into());
        assert!(last_time_note(&taken).contains("Ran the report. The skill I used was \"weekly\". Do it the same way"));
    }

    #[test]
    fn a_pdf_is_cut_at_its_cap_and_a_scan_and_a_failure_say_so() {
        let i = input("read");
        let big = "x".repeat(PDF_TEXT_CAP + 500);
        let out = user_text(&i, &[("big.pdf".into(), PdfBody::Text(big))], false);
        assert!(out.contains("\n\n[Attached PDF: big.pdf]\n"), "{out}");
        assert_eq!(out.matches('x').count(), PDF_TEXT_CAP);

        let out = user_text(&i, &[("scan.pdf".into(), PdfBody::Text("  \n ".into()))], false);
        assert!(out.ends_with("[Attached PDF: scan.pdf]\n(No selectable text \u{2014} this looks like a scanned PDF.)"), "{out}");

        let out = user_text(&i, &[("bad.pdf".into(), PdfBody::Unreadable)], false);
        assert!(out.ends_with("\n\n[Attached PDF: bad.pdf \u{2014} couldn't be read]"), "{out}");
    }

    /// A model that cannot see is told so, in words, rather than sent nothing.
    #[test]
    fn images_for_a_model_without_eyes_become_a_sentence() {
        let mut i = input("what is this");
        i.attachments = vec![attachment("image", "a.png"), attachment("image", "b.png")];
        assert!(user_text(&i, &[], false).ends_with(
            "\n\n(I attached 2 image(s), but \u{201c}Tiny\u{201d} can't see images. Pick a vision-capable model to use them.)"
        ));
        assert_eq!(user_text(&i, &[], true), "what is this", "a model that sees is sent the pictures instead");
    }

    #[test]
    fn images_ride_as_parts_after_the_text() {
        assert_eq!(user_content("hi".into(), vec![]), serde_json::json!("hi"));
        let v = user_content("hi".into(), vec!["data:image/png;base64,AA".into()]);
        assert_eq!(v[0], serde_json::json!({ "type": "text", "text": "hi" }));
        assert_eq!(v[1]["image_url"]["url"], "data:image/png;base64,AA");
    }

    fn hit(snippet: &str) -> crate::db::SearchHit {
        crate::db::SearchHit {
            source: "memory".into(),
            conversation_id: None,
            title: "t".into(),
            created_at: 0,
            snippet: snippet.into(),
            kind: Some("fact".into()),
            path: None,
            why: None,
        }
    }

    /// `CRD-1`: the record kept beside an answer names every lesson that came
    /// and the reason recall gave for each entry that has one.
    #[test]
    fn the_record_beside_an_answer_keeps_lessons_and_reasons() {
        use crate::commands::memory::ContextRefs;
        let named = |title: &str, kind: &str, why: Option<&str>| crate::db::SearchHit {
            title: title.into(),
            kind: Some(kind.into()),
            why: why.map(str::to_string),
            ..hit("")
        };
        let facts = ["be-concise".to_string(), "anna-contact".to_string()];
        let refs = ContextRefs::for_turn(
            None,
            false,
            false,
            &facts,
            &[
                named("anna-contact", "preference", Some("you named Anna")),
                named("check-header", "lesson", Some("about check header")),
            ],
        );
        assert_eq!(refs.facts, facts);
        assert_eq!(refs.lessons, ["check-header"]);
        assert_eq!(refs.why.get("anna-contact").map(String::as_str), Some("you named Anna"));
        assert_eq!(refs.why.get("check-header").map(String::as_str), Some("about check header"));

        let none = ContextRefs::for_turn(None, false, false, &[], &[named("a", "fact", None)]);
        assert!(none.why.is_empty(), "no reasons when recall gave none");
    }

    #[test]
    fn the_conversation_then_the_persona_then_the_default_sets_the_temperature() {
        let db = crate::db::Db::open_in_memory().unwrap();
        let conv = db.create_conversation("t", None, false).unwrap().id;
        assert_eq!(temperature_for(&db, &conv), DEFAULT_TEMPERATURE);

        let persona = db
            .create_persona(&crate::db::NewPersona {
                name: "Cold".into(),
                system_prompt: "x".into(),
                model_id: None,
                params_json: Some(r#"{"temperature":0.2}"#.into()),
                tools_json: None,
                skills_json: None,
                description: None,
                spawnable: false,
            })
            .unwrap();
        db.set_conversation_persona(&conv, Some(&persona.id), None).unwrap();
        assert_eq!(temperature_for(&db, &conv), 0.2);

        db.set_conversation_persona(&conv, Some(&persona.id), Some(r#"{"temperature":1.1}"#)).unwrap();
        assert_eq!(temperature_for(&db, &conv), 1.1);
    }

    /// The fold keeps what the window kept: the prose as it streamed, an error
    /// only when nothing was said, and each lesson once.
    #[test]
    fn the_fold_keeps_the_prose_the_first_error_and_each_lesson_once() {
        let mut f = TurnFold::default();
        f.see(&AgentEvent::Token { text: "Hel".into() });
        f.see(&AgentEvent::Token { text: "lo".into() });
        f.see(&AgentEvent::Fired { id: "s".into(), lesson: "L1".into(), line: "x".into() });
        f.see(&AgentEvent::Fired { id: "t".into(), lesson: "L1".into(), line: "y".into() });
        f.see(&AgentEvent::Fired { id: "t".into(), lesson: "L2".into(), line: "y".into() });
        f.see(&AgentEvent::Error { message: "boom".into() });
        assert_eq!(f.text, "Hello", "something was said, so the error does not replace it");
        assert_eq!(f.fired, ["L1", "L2"]);

        let mut f = TurnFold::default();
        f.see(&AgentEvent::Error { message: "boom".into() });
        assert_eq!(f.text, "That didn't work: boom");
    }

    // -- the whole turn, against a fake model server ------------------------------

    use crate::agent::browser::BrowserPool;
    use crate::agent::fleet::Fleet;
    use crate::commands::files::DialogGrants;
    use crate::db::Db;
    use crate::memory::MemoryStore;
    use crate::permissions::PermissionManager;
    use crate::runtime::{EmbedManager, RerankManager, RuntimeManager};

    type Bodies = Arc<Mutex<Vec<serde_json::Value>>>;

    /// An OpenAI-shaped server that answers every chat request with `reply` as a
    /// stream, and keeps the bodies it was sent.
    async fn fake_model(reply: &'static str) -> (String, Bodies) {
        scripted_model(vec![serde_json::json!({ "content": reply })]).await
    }

    /// A delta that is a call to a tool.
    fn call(name: &str, args: serde_json::Value) -> serde_json::Value {
        serde_json::json!({ "tool_calls": [{
            "index": 0,
            "id": format!("call_{name}"),
            "type": "function",
            "function": { "name": name, "arguments": args.to_string() },
        }] })
    }

    /// `fake_model`, but the model's turns are scripted: the nth request that
    /// offers tools (a turn of the loop) is answered with the nth delta, and the
    /// last one repeats. Anything else is answered `ok`.
    async fn scripted_model(deltas: Vec<serde_json::Value>) -> (String, Bodies) {
        scripted_model_with(deltas, Vec::new()).await
    }

    /// The same, and the calls the loop makes on the side (no tools offered) are
    /// answered by what they are: `asides` pairs a phrase in the call's first
    /// system message with the replies it gets in turn, the last repeating.
    async fn scripted_model_with(deltas: Vec<serde_json::Value>, asides: Vec<(&'static str, Vec<String>)>) -> (String, Bodies) {
        scripted_model_full(deltas, asides, Vec::new()).await
    }

    /// The same, and `routes` answers the turns of other agents (helpers): a request
    /// that offers tools and has the phrase anywhere in its messages is answered
    /// from that route's own script instead of the lead's.
    async fn scripted_model_full(
        deltas: Vec<serde_json::Value>,
        asides: Vec<(&'static str, Vec<String>)>,
        routes: Vec<(&'static str, Vec<serde_json::Value>)>,
    ) -> (String, Bodies) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let routes = Arc::new(routes.into_iter().map(|(k, v)| (k, v, std::sync::atomic::AtomicUsize::new(0))).collect::<Vec<_>>());
        let asides = Arc::new(asides.into_iter().map(|(k, v)| (k, v, std::sync::atomic::AtomicUsize::new(0))).collect::<Vec<_>>());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let bodies: Bodies = Arc::default();
        let seen = bodies.clone();
        let turns = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        tokio::spawn(async move {
            loop {
                let Ok((mut sock, _)) = listener.accept().await else { return };
                let seen = seen.clone();
                let turns = turns.clone();
                let deltas = deltas.clone();
                let asides = asides.clone();
                let routes = routes.clone();
                tokio::spawn(async move {
                    let mut buf = Vec::new();
                    let mut chunk = [0u8; 8192];
                    let (head_end, len) = loop {
                        let n = sock.read(&mut chunk).await.unwrap_or(0);
                        if n == 0 {
                            return;
                        }
                        buf.extend_from_slice(&chunk[..n]);
                        if let Some(p) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                            let head = String::from_utf8_lossy(&buf[..p]).to_ascii_lowercase();
                            let len = head
                                .lines()
                                .find_map(|l| l.strip_prefix("content-length:"))
                                .and_then(|v| v.trim().parse::<usize>().ok())
                                .unwrap_or(0);
                            break (p + 4, len);
                        }
                    };
                    while buf.len() < head_end + len {
                        let n = sock.read(&mut chunk).await.unwrap_or(0);
                        if n == 0 {
                            return;
                        }
                        buf.extend_from_slice(&chunk[..n]);
                    }
                    let mut delta = serde_json::json!({ "content": "ok" });
                    if let Ok(v) = serde_json::from_slice::<serde_json::Value>(&buf[head_end..head_end + len]) {
                        if v["tools"].as_array().is_some_and(|t| !t.is_empty()) {
                            let all = v["messages"].to_string();
                            if let Some((_, script, at)) = routes.iter().find(|(k, _, _)| all.contains(k)) {
                                let n = at.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                                delta = script[n.min(script.len() - 1)].clone();
                            } else {
                                let n = turns.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                                delta = deltas[n.min(deltas.len() - 1)].clone();
                            }
                        } else {
                            delta = deltas.last().cloned().unwrap_or(delta);
                            let first = v["messages"][0]["content"].as_str().unwrap_or("").to_string();
                            if let Some((_, replies, at)) = asides.iter().find(|(k, _, _)| first.contains(k)) {
                                let n = at.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                                delta = serde_json::json!({ "content": replies[n.min(replies.len() - 1)] });
                            }
                        }
                        seen.lock().unwrap().push(v);
                    }
                    let frame = serde_json::json!({ "choices": [{ "delta": delta }] });
                    let body = format!("data: {frame}\n\ndata: [DONE]\n\n");
                    let response = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    let _ = sock.write_all(response.as_bytes()).await;
                });
            }
        });
        (format!("http://{addr}"), bodies)
    }

    /// Every long-lived handle a turn needs, over an empty database.
    struct Rig {
        db: Db,
        mgr: RuntimeManager,
        embed: EmbedManager,
        rerank: RerankManager,
        perms: PermissionManager,
        memory: MemoryStore,
        pool: BrowserPool,
        fleet: Fleet,
        grants: DialogGrants,
        tmp: tempfile::TempDir,
    }

    impl Rig {
        fn new() -> Self {
            let tmp = tempfile::tempdir().unwrap();
            Rig {
                db: Db::open_in_memory().unwrap(),
                mgr: RuntimeManager::new(tmp.path().to_path_buf()),
                embed: EmbedManager::new(),
                rerank: RerankManager::new(),
                perms: PermissionManager::new(),
                memory: MemoryStore::new(tmp.path()).unwrap(),
                pool: BrowserPool::new(),
                fleet: Fleet::new(),
                grants: DialogGrants::new(),
                tmp,
            }
        }

        fn env(&self) -> TurnEnv<'_> {
            TurnEnv {
                mgr: &self.mgr,
                embed_mgr: &self.embed,
                rerank_mgr: &self.rerank,
                db: &self.db,
                perms: &self.perms,
                memory: &self.memory,
                browser_pool: &self.pool,
                fleet: &self.fleet,
                grants: &self.grants,
            }
        }

        /// A conversation, and a target pointing at the fake server.
        fn conversation_on(&self, base_url: &str) -> (String, ChatTarget) {
            self.conversation_with_window(base_url, 8192)
        }

        /// The same, on a server whose window puts it on the Full tier.
        fn full_conversation_on(&self, base_url: &str) -> (String, ChatTarget) {
            self.conversation_with_window(base_url, 65536)
        }

        fn conversation_with_window(&self, base_url: &str, window: i64) -> (String, ChatTarget) {
            let conv = self.db.create_conversation("A chat", None, false).unwrap().id;
            let ep = self.db.insert_local_endpoint("fake", base_url, window).unwrap();
            let target = ChatTarget {
                provenance: Some("endpoint".into()),
                provider: Some(ep.id),
                model: Some("fake-model".into()),
            };
            (conv, target)
        }
    }

    /// Events a channel was sent, as JSON.
    fn recording_channel() -> (Channel<AgentEvent>, Arc<Mutex<Vec<serde_json::Value>>>) {
        let seen: Arc<Mutex<Vec<serde_json::Value>>> = Arc::default();
        let writer = seen.clone();
        let channel = Channel::new(move |body: tauri::ipc::InvokeResponseBody| {
            if let tauri::ipc::InvokeResponseBody::Json(text) = body {
                if let Ok(v) = serde_json::from_str::<serde_json::Value>(&text) {
                    writer.lock().unwrap().push(v);
                }
            }
            Ok(())
        });
        (channel, seen)
    }

    fn typed(conv: &str, target: ChatTarget, text: &str) -> TurnInput {
        let mut i = input(text);
        i.conversation_id = conv.into();
        i.target = target;
        i.model = TurnModel { name: "Fake".into(), provenance: "endpoint".into(), vision: false, ctx_size: Some(8192) };
        i
    }

    /// The first request that was a chat, as the model received it.
    fn first_chat(bodies: &Bodies) -> Vec<serde_json::Value> {
        let all = bodies.lock().unwrap();
        let body = all.iter().find(|b| b["messages"].is_array()).expect("a chat request");
        body["messages"].as_array().unwrap().clone()
    }

    /// `EYE-7` end to end against a real browser: a seeing model is offered a screenshot that
    /// shows it the page, calls it, and gets the page as an image part after the tool result.
    /// Needs Chrome or Edge installed, run by hand:
    /// `cargo test --lib a_seeing_model_gets_the_page -- --ignored --nocapture`.
    #[tokio::test]
    #[ignore = "starts a real browser"]
    async fn a_seeing_model_gets_the_page_as_a_picture() {
        use crate::agent::toolsets::Toolset;
        let rig = Rig::new();
        Toolset::Browser.set_enabled(&rig.db, true);
        let (url, bodies) = scripted_model(vec![
            call("browser_screenshot", serde_json::json!({ "full_page": true })),
            serde_json::json!({ "content": "It is red." }),
        ])
        .await;
        let (conv, mut target) = rig.full_conversation_on(&url);
        target.model = Some("llava-fake".into());
        let page = crate::agent::browser::red_page();
        rig.pool.open_for_test(&conv, rig.tmp.path(), &page).await;
        let (channel, events) = recording_channel();
        let mut turn = typed(&conv, target, "What colour is it?");
        turn.tools_enabled = true;

        run_turn(&rig.env(), turn, channel).await;

        // `EYE-UI-1`/`EYE-UI-2`: the step says it looked, and the panel knows at what.
        {
            let events = events.lock().unwrap();
            let step = events.iter().find(|e| e["type"] == "step_start").expect("a step");
            assert_eq!((step["verb"].as_str(), step["target"].as_str()), (Some("looked at"), Some("127.0.0.1")));
            let done = events.iter().find(|e| e["type"] == "step_done").expect("it ended");
            assert_eq!(done["result"], "", "nothing is said twice");
        }
        let panel = rig.pool.snapshot(&conv).await.expect("still open");
        assert!(panel.seen.is_some() && panel.seen == panel.screenshot, "{panel:?}");
        assert!(!panel.reading && !panel.refused, "{panel:?}");

        let all = bodies.lock().unwrap();
        let chats: Vec<&serde_json::Value> = all.iter().filter(|b| b["messages"].is_array()).collect();
        let spec = chats.iter().filter_map(|b| b["tools"].as_array()).flatten().find(|t| t["function"]["name"] == "browser_screenshot");
        assert!(spec.unwrap()["function"]["description"].as_str().unwrap().starts_with("Look at the open page"));

        let answered = |b: &&&serde_json::Value| b["messages"].as_array().unwrap().iter().any(|m| m["role"] == "tool");
        let sent = chats.iter().find(answered).expect("a request after the tool ran")["messages"].as_array().unwrap();
        let at = sent.iter().position(|m| m["role"] == "tool").unwrap();
        let result = sent[at]["content"].as_str().unwrap();
        assert!(result.starts_with("Here is the page at 127.0.0.1"), "{result}");
        assert!(result.contains("scroll and look again"), "the page is longer than the picture: {result}");
        let view = &sent[at + 1];
        assert_eq!(view["role"], "user");
        let picture = view["content"][1]["image_url"]["url"].as_str().expect("an image part");
        assert!(picture.starts_with("data:image/"));
        assert!(view.get(crate::agent::views::KEY).is_none(), "the private key stays here");
    }

    /// `EYE-UI-2` against a real browser: for a model that cannot see, the step reads as it
    /// did and the panel says it reads; a refused picture takes "looked at" back.
    #[tokio::test]
    #[ignore = "starts a real browser"]
    async fn a_blind_models_screenshot_leaves_the_panel_reading() {
        use crate::agent::toolsets::Toolset;
        let rig = Rig::new();
        Toolset::Browser.set_enabled(&rig.db, true);
        let (url, _) = scripted_model(vec![
            call("browser_screenshot", serde_json::json!({})),
            serde_json::json!({ "content": "Saved." }),
        ])
        .await;
        let (conv, mut target) = rig.full_conversation_on(&url);
        target.model = Some("plain-fake".into());
        rig.pool.open_for_test(&conv, rig.tmp.path(), &crate::agent::browser::red_page()).await;
        let (channel, events) = recording_channel();
        let mut turn = typed(&conv, target, "Take a picture.");
        turn.tools_enabled = true;

        run_turn(&rig.env(), turn, channel.clone()).await;

        let verb = events.lock().unwrap().iter().find(|e| e["type"] == "step_start").expect("a step")["verb"].clone();
        assert_eq!(verb, "photographed");
        let panel = rig.pool.snapshot(&conv).await.expect("still open");
        assert!(panel.reading && !panel.refused && panel.seen.is_none(), "{panel:?}");

        let sink = crate::agent::run::AgentEventSink::new(channel);
        rig.pool.picture_refused(&conv, &rig.db, &sink).await;
        let panel = rig.pool.snapshot(&conv).await.expect("still open");
        assert!(panel.refused && panel.seen.is_none(), "{panel:?}");
        assert_eq!(events.lock().unwrap().last().unwrap()["state"]["refused"], true, "the window is told at once");
    }

    /// `HRW-T-2`: a typed message is saved, run and finished, and the window is
    /// told the real ids before anything slow happens.
    #[tokio::test]
    async fn a_typed_turn_saves_its_rows_runs_and_finishes_the_answer() {
        let rig = Rig::new();
        let (url, bodies) = fake_model("Hello there").await;
        let (conv, target) = rig.conversation_on(&url);
        let (channel, events) = recording_channel();
        let mut turn = typed(&conv, target, "Say hi");
        turn.spoken = true;

        run_turn(&rig.env(), turn, channel).await;

        let rows = rig.db.list_messages(&conv).unwrap();
        assert_eq!(rows.len(), 2, "the user's row and the answer's");
        assert_eq!((rows[0].role.as_str(), rows[0].content.as_str()), ("user", "Say hi"));
        assert_eq!(rows[1].role, "assistant");
        assert_eq!(rows[1].content, "Hello there");
        assert_eq!(rows[1].model_name.as_deref(), Some("Fake"));
        assert_eq!(rows[1].model_provenance.as_deref(), Some("endpoint"));
        assert_eq!(rows[1].stop_reason, None, "a finished run leaves no stop reason");
        assert!(rows[0].spoken && rows[1].spoken, "spoken is saved on both rows");
        assert!(rig.db.message_context_json(&rows[1].id).unwrap().is_some(), "the record of what reached it");
        let sizes = crate::commands::memory::answer_contexts(&rig.db, &conv).unwrap();
        assert_eq!(sizes.len(), 1);
        assert_eq!((sizes[0].message_id.as_str(), sizes[0].sizes.window), (rows[1].id.as_str(), 8192));
        assert!(sizes[0].sizes.instructions > 0 && sizes[0].sizes.messages > 0, "{:?}", sizes[0].sizes);
        // Looked at without sending anything: the same chat, both messages in it.
        let model = TurnModel { name: "Fake".into(), provenance: "endpoint".into(), vision: false, ctx_size: Some(8192) };
        let target = ChatTarget { provenance: Some("endpoint".into()), provider: None, model: Some("fake-model".into()) };
        let next = preview(&rig.env(), &conv, &model, &target, true, None).await;
        assert!(next.sizes.messages > 0 && next.sizes.instructions > 0, "{:?}", next.sizes);
        assert!(next.items.iter().any(|i| i.label == "You: Say hi"), "{:?}", next.items);
        assert_eq!(rig.db.list_messages(&conv).unwrap().len(), 2, "nothing is written");
        // A small local model that is not loaded: its own window, and no tools, which it never gets.
        let small = Planned { window: 4096, tier: tier::ModelTier::Chat };
        let local = ChatTarget { provenance: Some("local".into()), provider: None, model: None };
        let next = preview(&rig.env(), &conv, &model_with("local", None), &local, true, Some(small)).await;
        assert_eq!((next.sizes.window, next.sizes.tools, next.sizes.apps, next.left_out), (4096, 0, 0, 0));
        // More said than the window holds: the older part is left out, not counted as used.
        for i in 0..12 {
            let role = if i % 2 == 0 { "user" } else { "assistant" };
            let said = crate::db::NewMessage {
                role: role.into(),
                content: "word ".repeat(400),
                model_name: None,
                model_provenance: None,
                steps_json: None,
                attachments: Vec::new(),
            };
            rig.db.append_message(&conv, &said).unwrap();
        }
        let next = preview(&rig.env(), &conv, &model_with("local", None), &local, true, Some(small)).await;
        assert!(next.left_out > 0 && next.sizes.messages <= 3100, "{:?} {}", next.sizes, next.left_out);

        let events = events.lock().unwrap();
        assert_eq!(events[0]["type"], "turn_saved", "before anything slow: {events:?}");
        assert_eq!(events[0]["user_message_id"], rows[0].id.as_str());
        assert_eq!(events[0]["assistant_message_id"], rows[1].id.as_str());
        assert!(events.iter().any(|e| e["type"] == "token" && e["text"] == "Hello there"));
        let last = events.last().unwrap();
        assert_eq!(last["type"], "turn_finalized", "the last thing a turn says");
        assert_eq!(last["message_id"], rows[1].id.as_str());
        assert!(last["steps_json"].is_null(), "no steps, nothing saved: {last}");

        let sent = first_chat(&bodies);
        assert_eq!(sent.first().unwrap()["role"], "system");
        let last = sent.last().unwrap();
        assert_eq!((last["role"].as_str(), last["content"].as_str()), (Some("user"), Some("Say hi")));
    }

    /// `PAR-3`: a chat that works takes no second turn. The second one says so on its own row,
    /// and another chat is not held up.
    #[tokio::test]
    async fn a_second_turn_in_a_working_chat_is_refused_and_its_row_finished() {
        let rig = Rig::new();
        let (url, _) = fake_model("Hello there").await;
        let (conv, target) = rig.conversation_on(&url);
        let (other, _) = rig.conversation_on(&url);
        let working = rig.fleet.enter_chat(&conv, false).expect("free");

        let (channel, events) = recording_channel();
        run_turn(&rig.env(), typed(&conv, target.clone(), "Me too"), channel).await;
        let rows = rig.db.list_messages(&conv).unwrap();
        assert_eq!(rows.len(), 2, "the message is kept");
        assert_eq!(rows[1].content, format!("That didn't work: {CHAT_BUSY}"));
        {
            let events = events.lock().unwrap();
            assert!(events.iter().any(|e| e["type"] == "error" && e["message"] == CHAT_BUSY), "{events:?}");
            assert_eq!(events.last().unwrap()["type"], "turn_finalized");
            assert!(!events.iter().any(|e| e["type"] == "run_started"), "no run");
        }

        let (channel, _) = recording_channel();
        run_turn(&rig.env(), typed(&other, target.clone(), "Say hi"), channel).await;
        assert_eq!(rig.db.list_messages(&other).unwrap()[1].content, "Hello there");

        drop(working);
        let (channel, _) = recording_channel();
        run_turn(&rig.env(), typed(&conv, target, "Now"), channel).await;
        assert_eq!(rig.db.list_messages(&conv).unwrap()[3].content, "Hello there");
        assert!(!rig.fleet.chat_busy(&conv), "free again once the turn ends");
    }

    /// `PAR-5`: while one chat holds a folder, another chat's write waits and says why, and its
    /// reads do not wait. When the first run ends, the write is made.
    #[tokio::test]
    async fn a_write_waits_while_another_chat_holds_the_folder() {
        use crate::agent::toolsets::Toolset;
        let rig = Rig::new();
        Toolset::FileSystem.set_enabled(&rig.db, true);
        let folder = rig.tmp.path().join("project");
        std::fs::create_dir_all(&folder).unwrap();
        std::fs::write(folder.join("notes.txt"), "old").unwrap();
        let at = folder.to_string_lossy().to_string();
        let (url, _) = scripted_model(vec![
            call("read_file", serde_json::json!({ "path": "notes.txt" })),
            call("write_file", serde_json::json!({ "path": "notes.txt", "content": "new" })),
            serde_json::json!({ "content": "Done." }),
        ])
        .await;
        let (conv, target) = rig.full_conversation_on(&url);
        rig.db.set_conversation_folder(&conv, Some(&at)).unwrap();
        rig.db.set_conversation_trust(&conv, "auto").unwrap();

        // The other chat has changed something here and is still working.
        let first = rig.db.create_conversation("Fix the login", None, false).unwrap().id;
        let holder = rig.fleet.open(&first, crate::runtime::proxy::CancelFlag::new(), None, 0, false);
        let quiet = AgentEventSink::new(recording_channel().0);
        let held = crate::permissions::canonicalize_lenient(&folder);
        assert!(crate::agent::subagents::hold_folder(&rig.db, Some(&rig.fleet), &holder, &held, &holder.cancel, &quiet, "c").await);

        let (channel, events) = recording_channel();
        let mut turn = typed(&conv, target, "Rewrite the notes");
        turn.tools_enabled = true;
        let release = async {
            // Until the turn says it waits.
            for _ in 0..200 {
                if events.lock().unwrap().iter().any(|e| e["type"] == "held") {
                    break;
                }
                tokio::time::sleep(std::time::Duration::from_millis(25)).await;
            }
            tokio::time::sleep(std::time::Duration::from_millis(200)).await;
            assert_eq!(std::fs::read_to_string(folder.join("notes.txt")).unwrap(), "old", "the write waits");
            rig.fleet.close(&holder.id);
        };
        let env = rig.env();
        let both = async { tokio::join!(run_turn(&env, turn, channel), release) };
        tokio::time::timeout(std::time::Duration::from_secs(30), both).await.expect("the turn finished");

        assert_eq!(std::fs::read_to_string(folder.join("notes.txt")).unwrap(), "new");
        let events = events.lock().unwrap();
        let waits: Vec<&serde_json::Value> = events.iter().filter(|e| e["type"] == "held").collect();
        assert_eq!(waits.len(), 2, "told once that it waits and once that it goes on: {waits:?}");
        assert_eq!(waits[0]["reason"], "Waiting: \"Fix the login\" is changing files in this folder.");
        assert!(waits[1].get("reason").is_none());
        let read_done = events.iter().position(|e| e["type"] == "step_done" && e["id"] == "call_read_file");
        let first_wait = events.iter().position(|e| e["type"] == "held");
        assert!(read_done.is_some() && read_done < first_wait, "reading never waits: {events:?}");
    }

    /// `TIER-T-4`: the whole turn, on servers whose windows put them on each tier.
    /// A Chat turn sends no tools, a Basic turn only the short list, and each run
    /// tells the window the tier it ran at.
    #[tokio::test]
    async fn each_tier_sends_what_it_can_carry() {
        use crate::agent::toolsets::Toolset;
        async fn sent_on(window: i64) -> (Option<Vec<String>>, serde_json::Value) {
            let rig = Rig::new();
            for t in [Toolset::FileSystem, Toolset::WebSearch, Toolset::CodeExec] {
                t.set_enabled(&rig.db, true);
            }
            let (url, bodies) = fake_model("ok").await;
            let conv = rig.db.create_conversation("A chat", None, false).unwrap().id;
            let ep = rig.db.insert_local_endpoint("fake", &url, window).unwrap();
            let target = ChatTarget {
                provenance: Some("endpoint".into()),
                provider: Some(ep.id),
                model: Some("fake-model".into()),
            };
            let (channel, events) = recording_channel();
            let mut turn = typed(&conv, target, "Look something up");
            turn.tools_enabled = true;
            run_turn(&rig.env(), turn, channel).await;

            let all = bodies.lock().unwrap();
            let body = all.iter().find(|b| b["messages"].is_array()).expect("a chat request");
            let tools = body["tools"].as_array().map(|ts| {
                ts.iter().filter_map(|t| t["function"]["name"].as_str().map(String::from)).collect()
            });
            let started = events.lock().unwrap().iter().find(|e| e["type"] == "run_started").cloned().unwrap();
            (tools, started)
        }

        let (chat, started) = sent_on(4096).await;
        assert!(chat.as_ref().is_none_or(|t| t.is_empty()), "a Chat turn sends no tools: {chat:?}");
        assert_eq!(started["tier"], "chat");

        let (basic, started) = sent_on(16384).await;
        let basic = basic.expect("a Basic turn has tools");
        assert!(basic.iter().any(|n| n == "web_search"), "{basic:?}");
        for left_out in ["run_code", "delegate", "skill", "plan"] {
            assert!(!basic.iter().any(|n| n == left_out), "{left_out} in {basic:?}");
        }
        assert_eq!(started["tier"], "basic");

        let (full, started) = sent_on(65536).await;
        let full = full.expect("a Full turn has tools");
        assert!(full.len() > basic.len(), "{full:?}");
        assert_eq!(started["tier"], "full");
    }

    /// The tools a request offered, by name.
    fn tools_of(body: &serde_json::Value) -> Vec<String> {
        body["tools"]
            .as_array()
            .map(|t| t.iter().filter_map(|t| t["function"]["name"].as_str().map(String::from)).collect())
            .unwrap_or_default()
    }

    /// Every request that offered tools, in order: the turns of the loop.
    fn loop_turns(bodies: &Bodies) -> Vec<serde_json::Value> {
        bodies.lock().unwrap().iter().filter(|b| b["tools"].as_array().is_some_and(|t| !t.is_empty())).cloned().collect()
    }

    /// Does any message in this request say `words`?
    fn says(body: &serde_json::Value, words: &str) -> bool {
        body["messages"].as_array().unwrap().iter().any(|m| m["content"].as_str().is_some_and(|c| c.contains(words)))
    }

    /// `WRK-T`: a chat set to Lean works its plan one item at a time. The plan is
    /// written with what done means for each item, the loop starts each item
    /// itself and says where each one ended, and the board and the saved timeline
    /// agree. Run through the whole turn, against a scripted model.
    #[tokio::test]
    async fn a_lean_turn_works_its_items_one_at_a_time_and_marks_where_each_ended() {
        let rig = Rig::new();
        let (url, bodies) = scripted_model_with(vec![
            call(
                "plan",
                serde_json::json!({ "items": [
                    { "text": "Export function", "done_when": "the function writes a file" },
                    { "text": "Button", "done_when": "the button is there" },
                ]}),
            ),
            call("plan", serde_json::json!({ "updates": [{ "index": 1, "status": "done" }] })),
            call("plan", serde_json::json!({ "updates": [{ "index": 2, "status": "done" }] })),
            serde_json::json!({ "content": "All done." }),
        ],
        vec![(LOOK, vec!["VERDICT: CHECKED\nREASON: It is there.".to_string()])])
        .await;
        let (conv, target) = rig.full_conversation_on(&url);
        rig.db.set_conversation_style(&conv, Some("lean")).unwrap();
        let (channel, events) = recording_channel();
        let mut turn = typed(&conv, target, "Add an export button");
        turn.tools_enabled = true;
        run_turn(&rig.env(), turn, channel).await;

        let events = events.lock().unwrap();
        let types: Vec<(&str, String)> = events
            .iter()
            .filter(|e| matches!(e["type"].as_str(), Some("style_set" | "item_started" | "item_ended")))
            .map(|e| (e["type"].as_str().unwrap(), e["item"].to_string()))
            .collect();
        assert_eq!(
            types,
            vec![
                ("style_set", "null".to_string()),
                ("item_started", "0".to_string()),
                ("item_ended", "0".to_string()),
                ("item_started", "1".to_string()),
                ("item_ended", "1".to_string()),
            ],
            "the loop starts each item and says where it ended: {events:?}"
        );
        let style = events.iter().find(|e| e["type"] == "style_set").unwrap();
        assert_eq!((style["preset"].as_str(), style["source"].as_str()), (Some("lean"), Some("chat")));

        // The saved timeline carries the dividers, so a reload draws them again.
        let last = events.last().unwrap();
        let steps: Vec<serde_json::Value> = serde_json::from_str(last["steps_json"].as_str().unwrap()).unwrap();
        let dividers: Vec<&str> = steps.iter().filter_map(|s| s["divider"].as_str()).collect();
        assert_eq!(dividers, vec!["Export function \u{b7} done", "Button \u{b7} done"]);

        // The plan kept with the answer remembers what done meant and how it worked.
        let rows = rig.db.list_messages(&conv).unwrap();
        let plan: serde_json::Value = serde_json::from_str(&rig.db.message_plan_json(&rows[1].id).unwrap().unwrap()).unwrap();
        assert_eq!(plan["style"], "lean");
        assert_eq!(plan["items"][0]["done_when"], "the function writes a file");
        assert!(plan["items"].as_array().unwrap().iter().all(|i| i["status"] == "done"));

        // What the model was shown: the plan tool asks for what done means, it is
        // told to write the plan first, and then which item is in hand.
        let turns = loop_turns(&bodies);
        assert_eq!(turns[0]["tools"].as_array().unwrap().iter().find(|t| t["function"]["name"] == "plan").unwrap()
            ["function"]["parameters"]["properties"]["items"]["items"]["type"], "object");
        assert!(says(&turns[0], "Before your first tool call, write the plan"), "{:?}", turns[0]["messages"]);
        assert!(says(&turns[1], "The item in hand is 1: \"Export function\""));
        assert!(says(&turns[2], "The item in hand is 2: \"Button\""), "the next item started by itself");
        assert!(!says(&turns[3], "The item in hand"), "nothing is in hand once the plan is done");
        // And a record of how it worked is in the log for later, not in the model's view:
        // only the two second looks fired, and the run said it worked the Lean way.
        let rows: Vec<String> =
            rig.db.session_events(&conv).unwrap().into_iter().filter(|r| r.kind == "way").map(|r| r.payload_json).collect();
        let (styles, moves): (Vec<&String>, Vec<&String>) = rows.iter().partition(|p| p.contains("\"rule\":\"style\""));
        assert_eq!(moves.len(), 2);
        assert_eq!(styles.len(), 1);
        assert!(styles[0].contains("\"move\":\"lean\""), "{}", styles[0]);
    }

    /// The phrase that tells a second look from every other call on the side.
    const LOOK: &str = "You are giving a second look";

    /// `WRK-4`: an item the model calls done is looked at by someone who never saw
    /// the work. A send-back keeps the item in hand and gives the reason to the
    /// model; the item counts only once the look agrees.
    #[tokio::test]
    async fn a_second_look_sends_an_item_back_with_its_reason_and_it_only_counts_once_it_agrees() {
        let rig = Rig::new();
        let (url, bodies) = scripted_model_with(
            vec![
                call(
                    "plan",
                    serde_json::json!({ "items": [
                        { "text": "Export function", "done_when": "the function writes a file" },
                        { "text": "Button", "done_when": "the button is there" },
                    ]}),
                ),
                call("plan", serde_json::json!({ "updates": [{ "index": 1, "status": "done" }] })),
                call("plan", serde_json::json!({ "updates": [{ "index": 1, "status": "done" }] })),
                call("plan", serde_json::json!({ "updates": [{ "index": 2, "status": "done" }] })),
                serde_json::json!({ "content": "All done." }),
            ],
            vec![(
                LOOK,
                vec![
                    "VERDICT: SENT BACK\nREASON: Nothing shows the function was ever run.".to_string(),
                    "VERDICT: CHECKED\nREASON: It was run and wrote the file.".to_string(),
                    "VERDICT: CHECKED\nREASON: The button is there.".to_string(),
                ],
            )],
        )
        .await;
        let (conv, target) = rig.full_conversation_on(&url);
        rig.db.set_conversation_style(&conv, Some("lean")).unwrap();
        let (channel, events) = recording_channel();
        let mut turn = typed(&conv, target, "Add an export button");
        turn.tools_enabled = true;
        run_turn(&rig.env(), turn, channel).await;

        let events = events.lock().unwrap();
        let story: Vec<String> = events
            .iter()
            .filter_map(|e| match e["type"].as_str()? {
                "review" => Some(format!("review {} {}", e["item"], e["state"].as_str()?)),
                "item_ended" => Some(format!("ended {}", e["item"])),
                _ => None,
            })
            .collect();
        assert_eq!(
            story,
            vec![
                "review 0 checking",
                "review 0 sent_back",
                "review 0 checking",
                "review 0 checked",
                "ended 0",
                "review 1 checking",
                "review 1 checked",
                "ended 1",
            ],
            "the first item does not end until the look agrees: {events:?}"
        );
        let back = events.iter().find(|e| e["type"] == "review" && e["state"] == "sent_back").unwrap();
        assert_eq!(back["reason"], "Nothing shows the function was ever run.", "a send-back always has its reason");

        // The model was told, in the result of the call it made.
        let turns = loop_turns(&bodies);
        assert!(says(&turns[2], "Second look on item 1: sent back. Nothing shows the function was ever run."), "{:?}", turns[2]["messages"]);
        assert!(says(&turns[2], "still in hand"));

        // The look was given the outcome and not the path: two messages, no transcript.
        let looks: Vec<serde_json::Value> = bodies
            .lock()
            .unwrap()
            .iter()
            .filter(|b| b["messages"][0]["content"].as_str().is_some_and(|c| c.contains(LOOK)))
            .cloned()
            .collect();
        assert_eq!(looks.len(), 3);
        assert_eq!(looks[0]["messages"].as_array().unwrap().len(), 2);
        assert!(says(&looks[0], "the function writes a file") && says(&looks[0], "Add an export button"));
        assert!(!says(&looks[0], "Before your first tool call"), "none of the loop's own instructions");

        // Kept with the answer: the verdict and the signals.
        let rows = rig.db.list_messages(&conv).unwrap();
        let plan: serde_json::Value = serde_json::from_str(&rig.db.message_plan_json(&rows[1].id).unwrap().unwrap()).unwrap();
        assert_eq!(plan["items"][0]["review"]["state"], "checked");
        let ways: Vec<String> = rig
            .db
            .session_events(&conv)
            .unwrap()
            .into_iter()
            .filter(|r| r.kind == "way" && !r.payload_json.contains("\"rule\":\"style\""))
            .map(|r| r.payload_json)
            .collect();
        assert_eq!(ways.len(), 3);
        assert!(ways[0].contains("sent back: Nothing shows the function was ever run."), "{}", ways[0]);
    }

    /// `WRK-5`: when the head is full, the run writes itself a note and goes on
    /// from the note alone. The old transcript is gone from its view; the request
    /// and the plan are not.
    #[tokio::test]
    async fn a_lean_run_with_a_full_head_starts_fresh_from_a_handover_note() {
        let rig = Rig::new();
        let long = "word ".repeat(700);
        let (url, bodies) = scripted_model_with(
            vec![
                call(
                    "plan",
                    serde_json::json!({ "items": [
                        { "text": format!("Export function {long}"), "done_when": "the function writes a file" },
                        { "text": format!("Button {long}"), "done_when": "the button is there" },
                    ]}),
                ),
                call("plan", serde_json::json!({ "updates": [{ "index": 1, "status": "done" }] })),
                serde_json::json!({ "content": "Carried on." }),
            ],
            vec![
                (HANDOVER, vec!["I am building the export. The function is in src/export.rs and works. The button is still to do.".to_string()]),
                (LOOK, vec!["VERDICT: CHECKED\nREASON: Fine.".to_string()]),
            ],
        )
        .await;
        let (conv, target) = rig.conversation_with_window(&url, 4096);
        let endpoint = target.provider.clone().unwrap();
        rig.db
            .set_setting(&crate::agent::tier::tier_key(&crate::agent::tier::endpoint_model_id(&endpoint, "fake-model")), "full")
            .unwrap();
        rig.db.set_conversation_style(&conv, Some("lean")).unwrap();
        let (channel, events) = recording_channel();
        let mut turn = typed(&conv, target, "Add an export button");
        turn.tools_enabled = true;
        run_turn(&rig.env(), turn, channel).await;

        let events = events.lock().unwrap();
        let fresh = events.iter().find(|e| e["type"] == "fresh_start").expect("the run started fresh");
        assert!(fresh["note"].as_str().unwrap().contains("src/export.rs"));

        // What the model was shown after: the request, the note and nothing of the path.
        let turns = loop_turns(&bodies);
        let after = turns.iter().find(|b| says(b, "carrying on this work after a fresh start")).expect("a request after the fresh start");
        assert!(says(after, "Add an export button"), "the request is kept");
        assert!(says(after, "The function is in src/export.rs"));
        assert!(
            !after["messages"].as_array().unwrap().iter().any(|m| m["role"] == "tool"),
            "no result from before the fresh start: {:?}",
            after["messages"]
        );

        // The timeline saved a divider that opens the note.
        let last = events.last().unwrap();
        let steps: Vec<serde_json::Value> = serde_json::from_str(last["steps_json"].as_str().unwrap()).unwrap();
        let divider = steps.iter().find(|s| s["divider"] == "Fresh start: I wrote myself a handover note").expect("a divider");
        assert!(divider["note"].as_str().unwrap().contains("src/export.rs"));
        let ways: Vec<String> = rig.db.session_events(&conv).unwrap().into_iter().filter(|r| r.kind == "way").map(|r| r.payload_json).collect();
        assert!(ways.iter().any(|w| w.contains("started fresh")), "{ways:?}");
    }

    /// `WRK-6`: an item that failed twice is tried two ways, each in its own copy of
    /// the folder. One copy is kept: its changes land in the real folder, the other
    /// way stays readable as a patch, and the board remembers which was kept.
    #[tokio::test]
    async fn an_item_that_failed_twice_is_tried_two_ways_and_one_is_kept() {
        use crate::agent::toolsets::Toolset;
        let rig = Rig::new();
        Toolset::FileSystem.set_enabled(&rig.db, true);
        // A learned way, as a person (or one day evolution) would have written it.
        let ways = rig.tmp.path().join("memory/ways");
        std::fs::create_dir_all(&ways).unwrap();
        std::fs::write(
            ways.join("two-ways-when-stuck.md"),
            "---\nwhen: item-failed-twice\nmove: two-ways\nscope: everywhere\nstatus: learned\norigin: you\nsince: 2026-11-07\n---\n",
        )
        .unwrap();
        let folder = rig.tmp.path().join("project");
        std::fs::create_dir_all(&folder).unwrap();
        std::fs::write(folder.join("keep.txt"), "untouched\n").unwrap();

        let (url, bodies) = scripted_model_full(
            vec![
                call("plan", serde_json::json!({ "items": [{ "text": "Fix the export", "done_when": "the export works" }] })),
                call("plan", serde_json::json!({ "updates": [{ "index": 1, "status": "done" }] })),
                call("plan", serde_json::json!({ "updates": [{ "index": 1, "status": "done" }] })),
                serde_json::json!({ "content": "Carried on with the kept way." }),
            ],
            vec![
                (LOOK, vec!["VERDICT: SENT BACK\nREASON: Nothing shows it runs.".to_string()]),
                ("Two ways of doing the same item", vec!["KEEP: B\nREASON: no new dependency".to_string()]),
            ],
            vec![
                (
                    "the most direct fix",
                    vec![
                        call("write_file", serde_json::json!({ "path": "fix.txt", "content": "direct\n" })),
                        serde_json::json!({ "content": "I wrote fix.txt the direct way." }),
                    ],
                ),
                (
                    "a different route",
                    vec![
                        call("write_file", serde_json::json!({ "path": "fix.txt", "content": "other route\n" })),
                        serde_json::json!({ "content": "I wrote fix.txt another way, with no new dependency." }),
                    ],
                ),
            ],
        )
        .await;
        let (conv, target) = rig.full_conversation_on(&url);
        rig.db.set_conversation_style(&conv, Some("lean")).unwrap();
        rig.db.set_conversation_folder(&conv, Some(&folder.to_string_lossy())).unwrap();
        rig.db.set_conversation_trust(&conv, "auto").unwrap();
        let (channel, events) = recording_channel();
        let mut turn = typed(&conv, target, "Fix the export");
        turn.tools_enabled = true;
        run_turn(&rig.env(), turn, channel).await;

        let events = events.lock().unwrap();
        let branched = events.iter().find(|e| e["type"] == "branched").expect("two ways were tried");
        let kept = events.iter().find(|e| e["type"] == "branch_kept").expect("one was kept");
        assert_eq!((kept["kept"].as_str(), kept["reason"].as_str()), (Some("b"), Some("no new dependency")));
        assert_eq!(kept["id"], branched["id"]);
        assert_eq!(events.iter().filter(|e| e["type"] == "sub_spawned").count(), 2, "two helpers on the Fleet card");

        // The kept way is in the real folder; nothing else was touched.
        assert_eq!(std::fs::read_to_string(folder.join("fix.txt")).unwrap(), "other route\n");
        assert_eq!(std::fs::read_to_string(folder.join("keep.txt")).unwrap(), "untouched\n");

        // Both copies are gone, and the other way can still be read.
        let id = kept["id"].as_str().unwrap();
        let data_dir = rig.mgr.generated_media_dir();
        let data = data_dir.as_path();
        let record = crate::agent::branch::load(data, id).expect("a record of both ways");
        assert_eq!(record.kept, "b");
        assert!(record.patches[0].contains("+direct") && record.patches[1].contains("+other route"), "{:?}", record.patches);
        assert!(!crate::agent::branch::workdir(data, id).join("a").exists());

        // It is on the board for good, and the lead was told in plain words.
        let rows = rig.db.list_messages(&conv).unwrap();
        let plan: serde_json::Value = serde_json::from_str(&rig.db.message_plan_json(&rows[1].id).unwrap().unwrap()).unwrap();
        assert_eq!(plan["items"][0]["branches"]["kept"], "b");
        assert_eq!(plan["items"][0]["branches"]["reason"], "no new dependency");
        // And so is why: the moves that were made, with the rule behind each, for the board's hover.
        let moves = plan["moves"].as_array().expect("moves are kept with the plan");
        assert!(moves.iter().any(|m| m["move"] == "two-ways" && m["item"] == 0 && m["from"] == "learned" && m["text"] == "When an item has failed twice, I try two ways and keep the better one."), "{moves:?}");
        assert!(moves.iter().any(|m| m["move"] == "second-look" && m["from"] == "preset" && m["state"] == "fired"));
        let turns = loop_turns(&bodies);
        assert!(turns.iter().any(|t| says(t, "failed twice, so I had two helpers try it")));
        let ways: Vec<String> = rig.db.session_events(&conv).unwrap().into_iter().filter(|r| r.kind == "way").map(|r| r.payload_json).collect();
        assert!(ways.iter().any(|w| w.contains("two-ways")), "{ways:?}");

        // The change can be undone like any other.
        let set = crate::agent::changes::change_set(&rig.db, &conv, 0);
        assert!(set.files.iter().any(|f| f.display.ends_with("fix.txt")), "{:?}", set.files.iter().map(|f| &f.display).collect::<Vec<_>>());
    }

    /// The phrase that tells the handover call from every other call on the side.
    const HANDOVER: &str = "You are about to be replaced";

    /// `WRK-4`: a look that cannot be read lets the item stand. A check that cannot
    /// be made must not stop the work it checks.
    #[tokio::test]
    async fn a_second_look_that_gives_no_verdict_lets_the_item_stand() {
        let rig = Rig::new();
        let (url, _bodies) = scripted_model_with(
            vec![
                call("plan", serde_json::json!({ "items": [{ "text": "Only item", "done_when": "it is done" }] })),
                call("plan", serde_json::json!({ "updates": [{ "index": 1, "status": "done" }] })),
                serde_json::json!({ "content": "Done." }),
            ],
            vec![(LOOK, vec!["Hmm, hard to say really.".to_string()])],
        )
        .await;
        let (conv, target) = rig.full_conversation_on(&url);
        rig.db.set_conversation_style(&conv, Some("lean")).unwrap();
        let (channel, events) = recording_channel();
        let mut turn = typed(&conv, target, "Do the thing");
        turn.tools_enabled = true;
        run_turn(&rig.env(), turn, channel).await;
        let events = events.lock().unwrap();
        assert!(events.iter().any(|e| e["type"] == "item_ended" && e["outcome"] == "done"));
        assert!(!events.iter().any(|e| e["type"] == "review" && e["state"] == "sent_back"));
    }

    /// `WRK-T`: the same problem twice is put to the person. Until it is asked,
    /// the one thing on the menu is the question; a model that answers in words
    /// instead is asked once more and then let go. Ad hoc, because the base rules
    /// hold in every preset.
    #[tokio::test]
    async fn the_same_problem_twice_leaves_only_the_question_on_the_menu() {
        use crate::agent::toolsets::Toolset;
        let rig = Rig::new();
        Toolset::FileSystem.set_enabled(&rig.db, true);
        let read = call("read_file", serde_json::json!({ "path": "nope.txt" }));
        let (url, bodies) = scripted_model(vec![
            read.clone(),
            read,
            serde_json::json!({ "content": "I cannot read it." }),
        ])
        .await;
        let (conv, target) = rig.full_conversation_on(&url);
        let (channel, events) = recording_channel();
        let mut turn = typed(&conv, target, "Read nope.txt");
        turn.tools_enabled = true;
        run_turn(&rig.env(), turn, channel).await;

        let turns = loop_turns(&bodies);
        assert!(tools_of(&turns[0]).len() > 1 && tools_of(&turns[1]).len() > 1, "a first failure is only a mistake");
        assert_eq!(tools_of(&turns[2]), vec!["ask_user"], "the same failure twice: only the question is offered");
        assert!(says(&turns[2], "You have hit the same problem twice"));
        assert!(says(&turns[2], "I've hit the same problem twice:"), "it is told how to begin the question");
        // The model answered in words; it is asked once more, still with only the question.
        assert_eq!(tools_of(&turns[3]), vec!["ask_user"]);
        assert!(says(&turns[3], "have not asked yet"));
        assert_eq!(turns.len(), 4, "and then it is let go: a model that will not ask is not made to");

        // The person sees a move on the board's account, and the log keeps the signal.
        let events = events.lock().unwrap();
        let moved = events.iter().find(|e| e["type"] == "move").expect("a move was shown");
        assert_eq!((moved["mv"].as_str(), moved["rule"].as_str()), (Some("check-in"), Some("ask-on-repeat")));
        let ways: Vec<_> = rig
            .db
            .session_events(&conv)
            .unwrap()
            .into_iter()
            .filter(|r| r.kind == "way" && !r.payload_json.contains("\"rule\":\"style\""))
            .collect();
        assert_eq!(ways.len(), 1);
        assert!(ways[0].payload_json.contains("same-problem-twice"), "{}", ways[0].payload_json);
        // A way row never reaches the model if the run is resumed.
        assert!(crate::agent::log::replay(&rig.db, events.iter().find(|e| e["type"] == "run_started").unwrap()["run_id"].as_str().unwrap())
            .iter()
            .all(|m| m.get("rule").is_none()));
    }

    /// The window saved the rows before it started the engine (`save_turn_cmd`):
    /// the turn runs on them and adds none of its own.
    /// `WRK-11`: the advice a risky call gathered goes above the first question that
    /// call raises, and only that one.
    #[test]
    fn advice_rides_on_the_next_permission_question_once() {
        use crate::permissions::{Mode, PermissionRequest};
        let (channel, events) = recording_channel();
        let sink = crate::agent::run::AgentEventSink::new(channel);
        let ask = |id: &str| PermissionRequest::scope(id.into(), "Delete it?".into(), "old/notes.md".into(), Mode::ReadWrite);
        sink.advise_next_permission("I asked first: your notes say /old is a backup folder.".into());
        sink.send_permission(ask("p1"));
        sink.send_permission(ask("p2"));
        sink.advise_next_permission("stale".into());
        sink.clear_advice();
        sink.send_permission(ask("p3"));
        let events = events.lock().unwrap();
        let advice: Vec<Option<&str>> = events.iter().map(|e| e["request"]["advice"].as_str()).collect();
        assert_eq!(advice, vec![Some("I asked first: your notes say /old is a backup folder."), None, None]);
    }

    /// Answer every question the run asks, until it ends. How many there were.
    async fn answered(
        rig: &Rig,
        turn: TurnInput,
        decision: crate::permissions::Decision,
    ) -> (Vec<serde_json::Value>, Vec<serde_json::Value>) {
        let (channel, events) = recording_channel();
        let env = rig.env();
        let run = run_turn(&env, turn, channel);
        tokio::pin!(run);
        let mut asked: Vec<serde_json::Value> = Vec::new();
        loop {
            tokio::select! {
                _ = &mut run => break,
                _ = tokio::time::sleep(std::time::Duration::from_millis(5)) => {
                    let open = events.lock().unwrap().iter()
                        .filter(|e| e["type"] == "permission")
                        .map(|e| e["request"].clone())
                        .find(|r| rig.perms.is_pending(r["id"].as_str().unwrap()));
                    if let Some(request) = open {
                        rig.perms.resolve(request["id"].as_str().unwrap(), decision);
                        asked.push(request);
                    }
                }
            }
        }
        let events = events.lock().unwrap().clone();
        (asked, events)
    }

    #[cfg(not(target_os = "macos"))]
    fn offers(body: &serde_json::Value, tool: &str) -> bool {
        body["tools"].as_array().unwrap().iter().any(|t| t["function"]["name"] == tool)
    }

    /// `CU-12`: "write a poem in Notepad" in a chat whose desktop switch is off. The model asks,
    /// the person says yes, and the same run goes on with the tools that click and type.
    #[cfg(not(target_os = "macos"))]
    #[tokio::test]
    async fn a_yes_to_the_desktop_puts_its_tools_on_the_menu_in_the_same_run() {
        let rig = Rig::new();
        crate::agent::run::tests_support::desktop_ready(&rig.db, rig.tmp.path());
        let (url, bodies) =
            scripted_model(vec![call("use_desktop", serde_json::json!({})), serde_json::json!({ "content": "On it." })]).await;
        let (conv, target) = rig.full_conversation_on(&url);
        let mut turn = typed(&conv, target, "Open Notepad and write a poem in it");
        turn.tools_enabled = true;
        let (asked, events) = answered(&rig, turn, crate::permissions::Decision::Chat).await;

        assert_eq!(asked.len(), 1);
        assert_eq!(asked[0]["capability"], "desktop-on");
        let turns = loop_turns(&bodies);
        assert!(offers(&turns[0], "use_desktop") && !offers(&turns[0], "type_text"));
        assert!(offers(&turns[1], "type_text") && offers(&turns[1], "list_windows"));
        assert!(!offers(&turns[1], "use_desktop"), "nothing left to ask for");
        assert!(rig.db.get_conversation(&conv).unwrap().unwrap().desktop_on);
        assert!(events.iter().any(|e| e["type"] == "desktop_on"), "the chip shows it");
    }

    #[cfg(not(target_os = "macos"))]
    #[tokio::test]
    async fn a_no_to_the_desktop_is_asked_once_in_a_run() {
        let rig = Rig::new();
        crate::agent::run::tests_support::desktop_ready(&rig.db, rig.tmp.path());
        let (url, bodies) = scripted_model(vec![
            call("use_desktop", serde_json::json!({})),
            call("use_desktop", serde_json::json!({})),
            serde_json::json!({ "content": "Then I will not." }),
        ])
        .await;
        let (conv, target) = rig.full_conversation_on(&url);
        let mut turn = typed(&conv, target, "Open Notepad and write a poem in it");
        turn.tools_enabled = true;
        let (asked, _) = answered(&rig, turn, crate::permissions::Decision::Deny).await;

        assert_eq!(asked.len(), 1);
        let turns = loop_turns(&bodies);
        assert!(!offers(&turns[1], "use_desktop") && !offers(&turns[1], "type_text"));
        assert!(!rig.db.get_conversation(&conv).unwrap().unwrap().desktop_on);
    }

    /// A chat that waits for an answer does not keep the desktop from the others. One once sat on
    /// a question for eight minutes while a second chat was told the desktop was in use.
    #[cfg(not(target_os = "macos"))]
    #[tokio::test]
    async fn a_run_that_asks_the_person_lets_go_of_the_desktop() {
        use crate::agent::desktop;
        let _turn = desktop::TURN.lock().await;
        let rig = Rig::new();
        crate::agent::run::tests_support::desktop_ready(&rig.db, rig.tmp.path());
        let (url, bodies) = scripted_model(vec![
            // The stand-in driver is an empty file and does not start, but the desktop is taken.
            call("list_windows", serde_json::json!({})),
            call("ask_user", serde_json::json!({ "question": "Which one?", "options": [{ "label": "A" }, { "label": "B" }] })),
            serde_json::json!({ "content": "A it is." }),
        ])
        .await;
        let (conv, target) = rig.full_conversation_on(&url);
        rig.db.set_conversation_desktop_on(&conv, true).unwrap();
        let mut turn = typed(&conv, target, "Tidy the note");
        turn.tools_enabled = true;
        let (channel, events) = recording_channel();
        let env = rig.env();
        let run = run_turn(&env, turn, channel);
        tokio::pin!(run);
        let mut while_asked = None;
        loop {
            tokio::select! {
                _ = &mut run => break,
                _ = tokio::time::sleep(std::time::Duration::from_millis(1)) => {
                    let question = events.lock().unwrap().iter().find(|e| e["type"] == "question").cloned();
                    match question {
                        Some(q) if while_asked.is_none() => {
                            while_asked = Some(desktop::held_by());
                            let asking = rig.fleet.get(q["run_id"].as_str().unwrap()).unwrap();
                            let answer = crate::agent::fleet::Answer { choices: vec!["A".into()], text: None };
                            assert!(asking.answer(q["id"].as_str().unwrap(), answer));
                        }
                        _ => {}
                    }
                }
            }
        }
        assert!(says(&loop_turns(&bodies)[1], "The desktop driver"), "it had its turn and got as far as the driver");
        assert_eq!(while_asked, Some(None), "free while the person thinks");
        assert_eq!(loop_turns(&bodies).len(), 3, "and the run went on after the answer");
    }

    /// A turn as the bar sends it, with its driver and the window in front.
    #[cfg(not(target_os = "macos"))]
    fn from_the_bar(conv: &str, target: ChatTarget, control: crate::voice_control::Control) -> TurnInput {
        let mut turn = typed(conv, target, "Scroll to the end");
        turn.tools_enabled = true;
        turn.options.control = Some(control);
        turn
    }

    /// `VC-9`: two commands use the same driver, and a turn that was not said to the bar has its own.
    #[cfg(not(target_os = "macos"))]
    #[tokio::test]
    async fn the_bar_keeps_one_driver_for_two_runs() {
        use crate::agent::desktop;
        let _turn = desktop::TURN.lock().await;
        let rig = Rig::new();
        crate::agent::run::tests_support::desktop_ready(&rig.db, rig.tmp.path());
        let control = crate::voice_control::Control::default();
        control.driver.pool().lock().await.insert(desktop::ID.to_string(), crate::agent::run::tests_support::fake_driver().await);
        let looks = || call("list_windows", serde_json::json!({}));
        let done = || serde_json::json!({ "content": "Done." });
        let (url, bodies) = scripted_model(vec![looks(), done(), looks(), done(), looks(), done()]).await;
        let (conv, target) = rig.full_conversation_on(&url);
        rig.db.set_conversation_desktop_on(&conv, true).unwrap();
        for _ in 0..2 {
            let (channel, _) = recording_channel();
            run_turn(&rig.env(), from_the_bar(&conv, target.clone(), control.clone()), channel).await;
        }
        let answered = |turns: &[serde_json::Value], at: usize| says(&turns[at], "A window.");
        let turns = loop_turns(&bodies);
        assert!(answered(&turns, 1) && answered(&turns, 3), "the kept driver answered both");
        assert!(offers(&turns[0], "point_out"), "`VC-12`: a turn from the bar may show where something is");
        assert!(control.driver.pool().lock().await.contains_key(desktop::ID), "and it is still there");

        // Not from the bar: its own driver, which here is an empty file and does not start.
        let mut typed_turn = typed(&conv, target, "List the windows");
        typed_turn.tools_enabled = true;
        let (channel, _) = recording_channel();
        run_turn(&rig.env(), typed_turn, channel).await;
        assert!(!offers(&loop_turns(&bodies)[4], "point_out"), "no other turn may");
        assert!(says(loop_turns(&bodies).last().unwrap(), "The desktop driver did not start"));
    }

    /// `VC-9`: the window in front is read before the model's first word, once its app has a yes.
    #[cfg(not(target_os = "macos"))]
    #[tokio::test]
    async fn the_first_look_needs_a_yes_for_the_app() {
        use crate::agent::desktop;
        let _turn = desktop::TURN.lock().await;
        let rig = Rig::new();
        crate::agent::run::tests_support::desktop_ready(&rig.db, rig.tmp.path());
        let done = || serde_json::json!({ "content": "Done." });
        let (url, bodies) = scripted_model(vec![done(), done()]).await;
        let (conv, target) = rig.full_conversation_on(&url);
        rig.db.set_conversation_desktop_on(&conv, true).unwrap();
        let front = crate::voice_control::Front { app: "Notepad".into(), key: "notepad.exe".into(), pid: 7, window_id: 3 };
        let control = crate::voice_control::Control { front: Some(front), ..Default::default() };
        let looked = |events: &[serde_json::Value]| events.iter().any(|e| e["type"] == "step_start");

        let (channel, events) = recording_channel();
        run_turn(&rig.env(), from_the_bar(&conv, target.clone(), control.clone()), channel).await;
        assert!(!looked(&events.lock().unwrap()), "an app without a yes is not looked at");

        rig.perms.add_chat_app(&conv, "notepad.exe");
        let (channel, events) = recording_channel();
        run_turn(&rig.env(), from_the_bar(&conv, target, control), channel).await;
        assert!(looked(&events.lock().unwrap()));
        let step = events.lock().unwrap().iter().find(|e| e["type"] == "step_start").unwrap()["target"].clone();
        assert_eq!(step, "Notepad", "the step names the app");
        // What it found is in front of the model at its first request.
        let first = &loop_turns(&bodies)[1];
        assert!(first["messages"].as_array().unwrap().iter().any(|m| m["role"] == "tool"), "{first}");
    }

    /// A no is not a call that went wrong: the model is not told to send a corrected one, which
    /// is how a run once tried folder after folder.
    #[tokio::test]
    async fn a_declined_write_is_not_nudged_to_try_again() {
        let rig = Rig::new();
        crate::agent::toolsets::Toolset::FileSystem.set_enabled(&rig.db, true);
        let outside = tempfile::tempdir().unwrap();
        let path = outside.path().join("poem.txt");
        let (url, bodies) = scripted_model(vec![
            call("write_file", serde_json::json!({ "path": path.to_string_lossy(), "content": "A poem" })),
            serde_json::json!({ "content": "I did not save it." }),
        ])
        .await;
        let (conv, target) = rig.full_conversation_on(&url);
        let mut turn = typed(&conv, target, "Write a poem");
        turn.tools_enabled = true;
        let (asked, _) = answered(&rig, turn, crate::permissions::Decision::Deny).await;

        assert_eq!(asked.len(), 1);
        assert!(!path.exists());
        let turns = loop_turns(&bodies);
        assert!(says(&turns[1], "That is their decision, not a mistake in the call"));
        assert!(!says(&turns[1], "Fix the previous tool call"));
    }

    /// `WRK-14`: a swarm hands items to helpers, several in one call. The board says who
    /// has each item while they work, the way of working says what it did, and the lead
    /// finishes the items itself once the helpers' reports are in.
    #[tokio::test]
    async fn a_swarm_hands_items_to_helpers_side_by_side_and_the_board_says_who_has_each() {
        let rig = Rig::new();
        // Children take the next scripted turn after the lead's delegate call; both
        // are told the same words, so which one asks first does not matter.
        let (url, _bodies) = scripted_model_with(
            vec![
                call("plan", serde_json::json!({ "items": ["Write the export", "Write the button"] })),
                call(
                    "delegate",
                    serde_json::json!({ "tasks": [
                        { "task": "Write the export function.", "item": 1 },
                        { "task": "Write the button.", "item": 2 },
                    ]}),
                ),
                serde_json::json!({ "content": "My part is finished." }),
                serde_json::json!({ "content": "My part is finished." }),
                call("plan", serde_json::json!({ "updates": [{ "index": 1, "status": "done" }, { "index": 2, "status": "done" }] })),
                serde_json::json!({ "content": "Both pieces are done." }),
            ],
            vec![(LOOK, vec!["VERDICT: CHECKED\nREASON: fine".to_string()])],
        )
        .await;
        let (conv, target) = rig.full_conversation_on(&url);
        rig.db.set_conversation_style(&conv, Some("swarm")).unwrap();
        let (channel, events) = recording_channel();
        let mut turn = typed(&conv, target, "Build the export and its button");
        turn.tools_enabled = true;
        run_turn(&rig.env(), turn, channel).await;

        let events = events.lock().unwrap();
        assert_eq!(events.iter().filter(|e| e["type"] == "sub_spawned").count(), 2, "two helpers on the Fleet card");
        let held = events
            .iter()
            .filter(|e| e["type"] == "plan")
            .find(|e| e["plan"]["items"][0]["by"] == "helper")
            .expect("the board said who had item 1 while they worked");
        assert_eq!(held["plan"]["items"][1]["by"], "helper");
        assert_eq!(held["plan"]["items"][0]["status"], "doing", "handed over, so it is being worked on");
        let moves: Vec<&str> = events.iter().filter(|e| e["type"] == "move").map(|e| e["mv"].as_str().unwrap()).collect();
        assert!(moves.contains(&"parallel"), "two items at once is the parallel move: {moves:?}");
        let ended = events.iter().filter(|e| e["type"] == "run_ended").last().unwrap();
        assert_eq!(ended["plan"]["items"][0]["status"], "done");
        assert_eq!(ended["plan"]["items"][1]["by"], "helper", "who did it stays on the board");
        // `WRK-18`: a helper works one thing at a time unless the lead said otherwise.
        for run in rig.db.list_subagent_runs(&conv).unwrap() {
            let child = rig.db.get_conversation(&run.child_conversation_id).unwrap().unwrap();
            assert_eq!(child.style.as_deref(), Some("lean"));
        }
    }

    const CRITERIA: &str = "You are checking whether work meets what the person agreed";

    /// `WRK-10`: Mission Command agrees what done means before anything changes. The
    /// run reads and writes the plan with its criteria, and then it stops and waits for
    /// the person's yes: the plan is saved awaiting approval, with the criteria on it.
    #[tokio::test]
    async fn mission_command_agrees_what_done_means_first_and_waits_for_the_yes() {
        let rig = Rig::new();
        let (url, bodies) = scripted_model(vec![
            call(
                "plan",
                serde_json::json!({
                    "criteria": ["The Fleet view has an Export button", "The file opens in Excel with all columns"],
                    "items": ["Export function", "Button"],
                }),
            ),
            // What a model left running did: work on without the yes.
            call("plan", serde_json::json!({ "updates": [{ "index": 1, "status": "done" }] })),
            serde_json::json!({ "content": "Done." }),
        ])
        .await;
        let (conv, target) = rig.full_conversation_on(&url);
        rig.db.set_conversation_style(&conv, Some("mission-command")).unwrap();
        let (channel, events) = recording_channel();
        let mut turn = typed(&conv, target, "Add an export button");
        turn.tools_enabled = true;
        run_turn(&rig.env(), turn, channel).await;

        let turns = loop_turns(&bodies);
        assert_eq!(turns.len(), 1, "the turn ends once the plan is ready: the card asks for the yes");
        assert!(says(&turns[0], "agree with the person what done means"), "the run is told what to do first");
        let spec = turns[0]["tools"].to_string();
        assert!(spec.contains("What done means for the whole task"), "the plan tool offers criteria");

        let rows = rig.db.list_messages(&conv).unwrap();
        let plan: serde_json::Value = serde_json::from_str(&rig.db.message_plan_json(&rows[1].id).unwrap().unwrap()).unwrap();
        assert_eq!(plan["awaiting_approval"], true, "nothing changes until the person says yes");
        assert_eq!(plan["criteria"].as_array().unwrap().len(), 2);
        assert_eq!(plan["style"], "mission-command");
        assert_eq!(plan["items"][0]["status"], "todo", "no item was started");
        assert!(rows[1].content.contains("Nothing changes until you say go ahead"), "{}", rows[1].content);
        // The window is told the message is finished: a message still streaming
        // never shows the card's Go ahead.
        assert!(events.lock().unwrap().iter().any(|e| e["type"] == "done"), "the turn is finished for the window");
    }

    /// `WRK-10`/`WRK-12`: after the yes, the run works, and the answer is held to the
    /// criteria by someone who never saw the path. A criterion that is not met sends the
    /// answer back once with its reason; when the look agrees, the boxes are ticked. The
    /// way of working is carried from the approved plan, not from the chat.
    #[tokio::test]
    async fn the_answer_is_held_to_the_criteria_and_sent_back_with_the_reason() {
        let rig = Rig::new();
        let (url, bodies) = scripted_model_with(
            vec![
                serde_json::json!({ "content": "Done. The button is there." }),
                serde_json::json!({ "content": "Fixed: the file now has both columns." }),
            ],
            vec![(
                CRITERIA,
                vec![
                    "1: MET - the button is in the Fleet view\n2: NOT MET - Excel shows one column".to_string(),
                    "1: MET - the button is in the Fleet view\n2: MET - both columns are written".to_string(),
                ],
            )],
        )
        .await;
        let (conv, target) = rig.full_conversation_on(&url);
        let mut agreed = Plan::default();
        agreed.set_criteria(vec!["The Fleet view has an Export button".into(), "The file opens in Excel with all columns".into()]);
        agreed.style = Some("mission-command".into());
        let (channel, events) = recording_channel();
        let mut turn = typed(&conv, target, "Go ahead with the plan.");
        turn.tools_enabled = true;
        turn.options.approved_plan = Some(agreed);
        run_turn(&rig.env(), turn, channel).await;

        let turns = loop_turns(&bodies);
        assert_eq!(turns.len(), 2, "one answer, sent back once, then the second");
        assert!(says(&turns[1], "not everything the person agreed to is met yet"), "{:?}", turns[1]["messages"]);
        assert!(says(&turns[1], "Excel shows one column"), "with the reason");

        // The look was given the criteria and the answer, never the transcript.
        let looks: Vec<serde_json::Value> = bodies
            .lock()
            .unwrap()
            .iter()
            .filter(|b| b["messages"][0]["content"].as_str().is_some_and(|c| c.contains(CRITERIA)))
            .cloned()
            .collect();
        assert_eq!(looks.len(), 2);
        assert_eq!(looks[0]["messages"].as_array().unwrap().len(), 2);
        assert!(says(&looks[0], "Done. The button is there.") && says(&looks[0], "1. The Fleet view has an Export button"));

        let rows = rig.db.list_messages(&conv).unwrap();
        let plan: serde_json::Value = serde_json::from_str(&rig.db.message_plan_json(&rows[1].id).unwrap().unwrap()).unwrap();
        assert_eq!(plan["criteria"][0]["met"], true);
        assert_eq!(plan["criteria"][1]["met"], true, "ticked once the second look agreed");
        let ways: Vec<String> =
            rig.db.session_events(&conv).unwrap().into_iter().filter(|r| r.kind == "way").map(|r| r.payload_json).collect();
        assert!(ways.iter().any(|w| w.contains("not met: The file opens in Excel with all columns")), "{ways:?}");
        assert!(ways.iter().any(|w| w.contains("all criteria met")), "{ways:?}");
        let _ = events;
    }

    /// `WRK-12`: `/goal x until y` is Mission Command with `y` already agreed. The run asks
    /// nothing about it and starts at once, says how it worked even though it never wrote a
    /// plan, and its answer is still held to `y` by someone who never saw the path.
    #[tokio::test]
    async fn a_goal_is_mission_command_with_its_condition_already_agreed() {
        let rig = Rig::new();
        let (url, bodies) = scripted_model_with(
            vec![serde_json::json!({ "content": "I ran npm test and it exited 0." })],
            vec![(CRITERIA, vec!["1: MET - npm test exited 0 in the answer, with the command named".to_string()])],
        )
        .await;
        let (conv, target) = rig.full_conversation_on(&url);
        let (channel, _events) = recording_channel();
        let mut turn = typed(&conv, target, "make the tests pass");
        turn.tools_enabled = true;
        turn.options.style = Some("mission-command".into());
        turn.options.criteria = vec!["npm test exits 0".into()];
        run_turn(&rig.env(), turn, channel).await;

        let turns = loop_turns(&bodies);
        assert_eq!(turns.len(), 1, "it went straight to the work: nothing was agreed, nothing was waited for");
        assert!(!says(&turns[0], "agree with the person what done means"));
        assert!(says(&turns[0], "The person agreed what done means"));
        let rows = rig.db.list_messages(&conv).unwrap();
        let plan: serde_json::Value = serde_json::from_str(&rig.db.message_plan_json(&rows[1].id).unwrap().unwrap()).unwrap();
        assert!(plan["awaiting_approval"].is_null() || plan["awaiting_approval"] == false);
        assert_eq!(plan["style"], "mission-command");
        assert_eq!(plan["criteria"][0]["text"], "npm test exits 0");
        assert_eq!(plan["criteria"][0]["met"], true);
    }

    /// `WRK-10`: a look that gives no verdict leaves the criteria unticked and lets the
    /// answer stand: a check that cannot be made must not stop the work it checks.
    #[tokio::test]
    async fn a_criteria_check_with_no_verdict_lets_the_answer_stand() {
        let rig = Rig::new();
        let (url, bodies) = scripted_model_with(
            vec![serde_json::json!({ "content": "All done." })],
            vec![(CRITERIA, vec!["Looks fine to me.".to_string()])],
        )
        .await;
        let (conv, target) = rig.full_conversation_on(&url);
        let mut agreed = Plan::default();
        agreed.set_criteria(vec!["It works".into()]);
        agreed.style = Some("mission-command".into());
        let (channel, _events) = recording_channel();
        let mut turn = typed(&conv, target, "Go ahead with the plan.");
        turn.tools_enabled = true;
        turn.options.approved_plan = Some(agreed);
        run_turn(&rig.env(), turn, channel).await;

        assert_eq!(loop_turns(&bodies).len(), 1, "nothing was sent back");
        let rows = rig.db.list_messages(&conv).unwrap();
        let plan: serde_json::Value = serde_json::from_str(&rig.db.message_plan_json(&rows[1].id).unwrap().unwrap()).unwrap();
        assert!(plan["criteria"][0]["met"].is_null(), "not ticked on a verdict nobody can read");
    }

    /// `WRK-10`: Command & Control checks in after each item. The loop asks, with its
    /// own three answers; "I'll take it from here" ends the work there, and the run is
    /// offered no tools for its last words.
    #[tokio::test]
    async fn command_and_control_checks_in_after_an_item_and_the_person_can_take_it_over() {
        let rig = Rig::new();
        let (url, bodies) = scripted_model_with(
            vec![
                call(
                    "plan",
                    serde_json::json!({ "items": [
                        { "text": "Export function", "done_when": "the function writes a file" },
                        { "text": "Button", "done_when": "the button is there" },
                    ]}),
                ),
                call("plan", serde_json::json!({ "updates": [{ "index": 1, "status": "done" }] })),
                serde_json::json!({ "content": "I stopped after the export function; the button is left." }),
            ],
            vec![(LOOK, vec!["VERDICT: CHECKED\nREASON: It wrote the file.".to_string()])],
        )
        .await;
        let (conv, target) = rig.full_conversation_on(&url);
        // The plan is agreed already, so the run goes straight to work.
        let mut agreed = Plan::default();
        agreed.set_criteria(vec!["The button exports the runs".into()]);
        agreed.style = Some("command-and-control".into());
        let (channel, events) = recording_channel();
        let mut turn = typed(&conv, target, "Go ahead with the plan.");
        turn.tools_enabled = true;
        turn.options.approved_plan = Some(agreed);

        // Answer the check-in the moment it is asked.
        let answering = async {
            for _ in 0..400 {
                tokio::time::sleep(std::time::Duration::from_millis(25)).await;
                let asked = events.lock().unwrap().iter().find(|e| e["type"] == "question").cloned();
                if let Some(q) = asked {
                    assert!(q["question"].as_str().unwrap().starts_with("\"Export function\" is done and checked. Next: Button."), "{q}");
                    let labels: Vec<String> = q["options"].as_array().unwrap().iter().map(|o| o["label"].as_str().unwrap().to_string()).collect();
                    assert_eq!(labels, vec!["Continue", "Change the next step", "I'll take it from here"]);
                    let run = rig.fleet.get(q["run_id"].as_str().unwrap()).expect("the run is live");
                    run.answer(
                        q["id"].as_str().unwrap(),
                        crate::agent::fleet::Answer { choices: vec!["I'll take it from here".into()], text: None },
                    );
                    return;
                }
            }
            panic!("the run never checked in");
        };
        let env = rig.env();
        tokio::join!(run_turn(&env, turn, channel), answering);

        // The last request is the words that say where things stand: the model was told,
        // and was offered no tool, so it could not start the next item.
        let all = bodies.lock().unwrap().clone();
        let last = all
            .iter()
            .find(|b| says(b, "The person will take it from here"))
            .unwrap_or_else(|| panic!("the model was never told: {all:?}"));
        assert!(last["tools"].as_array().map_or(true, |t| t.is_empty()), "no tools for the last words");
        let ways: Vec<String> =
            rig.db.session_events(&conv).unwrap().into_iter().filter(|r| r.kind == "way").map(|r| r.payload_json).collect();
        assert!(ways.iter().any(|w| w.contains("check-in") && w.contains("after an item")), "{ways:?}");
    }

    /// `WRK-13`: a preset asked for in the middle of a run starts between items, never
    /// in the middle of one, and is said once. Command & Control checks in after item 1,
    /// which pauses the run with item 2 already in hand: the switch is asked for then, and
    /// has to wait for item 2 to end.
    #[tokio::test]
    async fn a_switch_asked_for_mid_run_starts_at_the_end_of_the_item_and_is_said_once() {
        let rig = Rig::new();
        let (url, _bodies) = scripted_model_with(
            vec![
                call(
                    "plan",
                    serde_json::json!({ "items": [
                        { "text": "One", "done_when": "one works" },
                        { "text": "Two", "done_when": "two works" },
                    ]}),
                ),
                call("plan", serde_json::json!({ "updates": [{ "index": 1, "status": "done" }] })),
                call("plan", serde_json::json!({ "updates": [{ "index": 2, "status": "done" }] })),
                serde_json::json!({ "content": "All done." }),
            ],
            vec![(LOOK, vec!["VERDICT: CHECKED
REASON: fine".to_string()])],
        )
        .await;
        let (conv, target) = rig.full_conversation_on(&url);
        let mut carried = Plan::default();
        carried.style = Some("command-and-control".into());
        let (channel, events) = recording_channel();
        let mut turn = typed(&conv, target, "Do two things");
        turn.tools_enabled = true;
        turn.options.approved_plan = Some(carried);

        let asking = async {
            for _ in 0..400 {
                tokio::time::sleep(std::time::Duration::from_millis(25)).await;
                let asked = events.lock().unwrap().iter().find(|e| e["type"] == "question").cloned();
                if let Some(q) = asked {
                    let run = rig.fleet.get(q["run_id"].as_str().unwrap()).expect("the run is live");
                    *run.style_switch.lock().unwrap() = Some("swarm".into());
                    run.answer(q["id"].as_str().unwrap(), crate::agent::fleet::Answer { choices: vec!["Continue".into()], text: None });
                    return;
                }
            }
            panic!("the run never checked in");
        };
        let env = rig.env();
        tokio::join!(run_turn(&env, turn, channel), asking);

        let events = events.lock().unwrap();
        let story: Vec<String> = events
            .iter()
            .filter_map(|e| match e["type"].as_str()? {
                "style_set" => Some(format!("style {} {}", e["preset"].as_str()?, e["source"].as_str()?)),
                "item_ended" => Some(format!("ended {}", e["item"])),
                "harness_command" if e["name"] == "style" => Some(format!("said: {}", e["note"].as_str()?)),
                _ => None,
            })
            .collect();
        assert_eq!(
            story,
            vec![
                "style command-and-control chat",
                "ended 0",
                // Item 2 was in hand when it was asked for; the switch comes as it ends, before
                // anything further is started under the old way.
                "style swarm switch",
                "said: I'm switching to Swarm from here.",
                "ended 1",
            ],
            "the switch waits for item 2 to end, and is said once"
        );
    }

    #[tokio::test]
    async fn a_turn_saved_ahead_runs_on_its_rows() {
        let rig = Rig::new();
        let (url, _bodies) = fake_model("Hello there").await;
        let (conv, target) = rig.conversation_on(&url);
        let (channel, events) = recording_channel();
        let mut turn = typed(&conv, target, "Say hi");
        let saved = save_turn(&rig.db, &turn).unwrap();
        turn.saved = Some(saved.clone());

        run_turn(&rig.env(), turn, channel).await;

        let rows = rig.db.list_messages(&conv).unwrap();
        assert_eq!(rows.len(), 2, "no second pair of rows");
        assert_eq!(rows[0].id, saved.user_message_id);
        assert_eq!((rows[1].id.as_str(), rows[1].content.as_str()), (saved.assistant_message_id.as_str(), "Hello there"));
        let events = events.lock().unwrap();
        assert_eq!(events[0]["type"], "turn_saved");
        assert_eq!(events[0]["assistant_message_id"], saved.assistant_message_id.as_str());
    }

    /// An image reaches a model that can see it as a part of the message.
    #[tokio::test]
    async fn an_image_goes_as_a_part_to_a_model_that_sees() {
        let rig = Rig::new();
        let (url, bodies) = fake_model("A cat").await;
        let (conv, mut target) = rig.conversation_on(&url);
        // `EYE-1`: the server's own models are judged by name, as the model list does.
        target.model = Some("llava-fake".into());
        let mut turn = typed(&conv, target, "What is this?");
        turn.attachments = vec![TurnAttachment {
            kind: "image".into(),
            name: "cat.png".into(),
            path: String::new(),
            data_uri: Some("data:image/png;base64,AAAA".into()),
        }];
        let (channel, _) = recording_channel();

        run_turn(&rig.env(), turn, channel).await;

        let sent = first_chat(&bodies);
        let content = &sent.last().unwrap()["content"];
        assert_eq!(content[0], serde_json::json!({ "type": "text", "text": "What is this?" }));
        assert_eq!(content[1]["image_url"]["url"], "data:image/png;base64,AAAA");
        let rows = rig.db.list_messages(&conv).unwrap();
        assert_eq!(rows[0].attachments.len(), 1, "the attachment is saved on the user's row");
        assert_eq!(rows[0].attachments[0].name, "cat.png");
    }

    /// A one-page PDF with the words "Hello from the PDF".
    fn tiny_pdf() -> Vec<u8> {
        let stream = "BT /F1 18 Tf 20 100 Td (Hello from the PDF) Tj ET";
        let objects = [
            "<< /Type /Catalog /Pages 2 0 R >>".to_string(),
            "<< /Type /Pages /Kids [3 0 R] /Count 1 >>".to_string(),
            "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>".to_string(),
            format!("<< /Length {} >>\nstream\n{stream}\nendstream", stream.len()),
            "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>".to_string(),
        ];
        let mut out = b"%PDF-1.4\n".to_vec();
        let mut offsets = Vec::new();
        for (i, body) in objects.iter().enumerate() {
            offsets.push(out.len());
            out.extend_from_slice(format!("{} 0 obj\n{body}\nendobj\n", i + 1).as_bytes());
        }
        let xref = out.len();
        out.extend_from_slice(format!("xref\n0 {}\n0000000000 65535 f \n", objects.len() + 1).as_bytes());
        for o in &offsets {
            out.extend_from_slice(format!("{o:010} 00000 n \n").as_bytes());
        }
        out.extend_from_slice(
            format!("trailer\n<< /Size {} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n", objects.len() + 1).as_bytes(),
        );
        out
    }

    /// `CHT-8`: the words of an attached PDF are part of the message the model
    /// reads, and one that cannot be read is named as such.
    #[tokio::test]
    async fn a_pdfs_words_are_in_the_message_the_model_reads() {
        let rig = Rig::new();
        let (url, bodies) = fake_model("ok").await;
        let (conv, target) = rig.conversation_on(&url);
        let good = rig.tmp.path().join("good.pdf");
        std::fs::write(&good, tiny_pdf()).unwrap();
        rig.grants.remember(&good);
        let mut turn = typed(&conv, target, "Summarise");
        turn.attachments = vec![
            TurnAttachment { kind: "pdf".into(), name: "good.pdf".into(), path: good.to_string_lossy().into(), data_uri: None },
            TurnAttachment { kind: "pdf".into(), name: "gone.pdf".into(), path: "/no/such/file.pdf".into(), data_uri: None },
        ];
        let (channel, _) = recording_channel();

        run_turn(&rig.env(), turn, channel).await;

        let sent = first_chat(&bodies);
        let content = sent.last().unwrap()["content"].as_str().unwrap().to_string();
        assert!(content.starts_with("Summarise\n\n[Attached PDF: good.pdf]\n"), "{content}");
        assert!(content.contains("Hello from the PDF"), "{content}");
        assert!(content.ends_with("[Attached PDF: gone.pdf \u{2014} couldn't be read]"), "{content}");
    }

    /// With no model to run on, the turn still leaves both rows, and the answer's
    /// says why.
    #[tokio::test]
    async fn a_turn_with_nowhere_to_run_says_so_on_its_row() {
        let rig = Rig::new();
        let conv = rig.db.create_conversation("A chat", None, false).unwrap().id;
        let (channel, events) = recording_channel();
        let mut turn = typed(&conv, ChatTarget::default(), "Anyone there?");
        turn.model.provenance = "local".into();

        run_turn(&rig.env(), turn, channel).await;

        let rows = rig.db.list_messages(&conv).unwrap();
        assert_eq!(rows.len(), 2);
        assert_eq!(
            rows[1].content,
            "That didn't work: No model is loaded yet. Pick a model to get started."
        );
        let events = events.lock().unwrap();
        assert_eq!(events[0]["type"], "turn_saved");
        assert!(events.iter().any(|e| e["type"] == "error"));
    }

    /// `HRW-T-5`: with nothing to resume the answer is a row that says so.
    #[tokio::test]
    async fn resuming_with_nothing_to_resume_saves_the_fixed_words() {
        let rig = Rig::new();
        let conv = rig.db.create_conversation("A chat", None, false).unwrap().id;
        let (channel, events) = recording_channel();
        let model = TurnModel { name: "Fake".into(), provenance: "endpoint".into(), vision: false, ctx_size: None };

        let resumed =
            resume_turn(&rig.env(), &conv, &model, ChatTarget::default(), false, RunOptions::default(), channel).await;

        assert!(!resumed);
        let rows = rig.db.list_messages(&conv).unwrap();
        assert_eq!(rows.len(), 1, "one answer row, no user row");
        assert_eq!(rows[0].role, "assistant");
        assert_eq!(rows[0].content, NOTHING_TO_RESUME);
        let events = events.lock().unwrap();
        assert_eq!(events[0]["type"], "turn_saved");
        assert!(events[0]["user_message_id"].is_null());
        assert_eq!(events[0]["assistant_message_id"], rows[0].id.as_str());
        assert_eq!(events.last().unwrap()["type"], "turn_finalized");
    }

    /// `HRW-5`: the steps the events described are what the row holds, with the
    /// plan and the reason it stopped, and the window is handed the same text.
    #[tokio::test]
    async fn the_row_holds_the_timeline_the_plan_and_why_it_stopped() {
        let rig = Rig::new();
        let conv = rig.db.create_conversation("A chat", None, false).unwrap().id;
        let row = rig
            .db
            .append_message(
                &conv,
                &NewMessage {
                    role: "assistant".into(),
                    content: String::new(),
                    model_name: None,
                    model_provenance: None,
                    steps_json: None,
                    attachments: Vec::new(),
                },
            )
            .unwrap();
        let (channel, events) = recording_channel();
        let (sink, fold) = folding_sink(channel);
        let plan = Plan {
            items: vec![crate::agent::plan::PlanItem {
                text: "read it".into(),
                status: crate::agent::plan::PlanStatus::Done,
                why: None,
                added: false,
                judged: None,
                decision: None,
                done_when: None,
                review: None,
                branches: None,
                by: None,
            }],
            ..Default::default()
        };
        sink.emit(AgentEvent::Recall {
            id: "recall-1".into(),
            matches: vec![hit("Likes tea")],
        });
        sink.step_start("a", "read", "notes.md");
        sink.emit(AgentEvent::Fired { id: "a".into(), lesson: "L1".into(), line: "careful".into() });
        sink.emit(AgentEvent::StepDone { id: "a".into(), result: Some("— 4 lines".into()) });
        sink.emit(AgentEvent::Plan { run_id: "r".into(), plan });
        sink.token("Here you go");

        finalize(&rig.db, &sink, &row.id, &fold, None, Some(StopReason::MaxSteps));

        let saved: serde_json::Value =
            serde_json::from_str(&rig.db.list_messages(&conv).unwrap()[0].steps_json.clone().unwrap()).unwrap();
        assert_eq!(saved[0]["verb"], "remembered", "recall first");
        assert_eq!(saved[0]["target"], "Likes tea");
        assert_eq!(saved[1]["id"], "a");
        assert_eq!(saved[1]["result"], "— 4 lines");
        assert_eq!(saved[1]["fired"][0]["lesson"], "L1");
        let rows = rig.db.list_messages(&conv).unwrap();
        assert_eq!(rows[0].content, "Here you go");
        assert_eq!(rows[0].stop_reason.as_deref(), Some("max_steps"));
        assert!(rig.db.message_plan_json(&row.id).unwrap().unwrap().contains("read it"));

        let events = events.lock().unwrap();
        let told = events.last().unwrap();
        assert_eq!(told["type"], "turn_finalized");
        let told_steps: serde_json::Value = serde_json::from_str(told["steps_json"].as_str().unwrap()).unwrap();
        assert_eq!(told_steps, saved, "the window gets exactly what was saved");
    }

    /// `HRW-T-6`: a spoken reply cut off keeps what was heard; the whole reply
    /// moves beside the timeline; the row says it was interrupted.
    #[test]
    fn a_cut_off_reply_keeps_what_was_heard_and_the_whole_beside_the_steps() {
        let db = Db::open_in_memory().unwrap();
        let conv = db.create_conversation("A chat", None, false).unwrap().id;
        let row = db
            .append_message(
                &conv,
                &NewMessage {
                    role: "assistant".into(),
                    content: String::new(),
                    model_name: None,
                    model_provenance: None,
                    steps_json: None,
                    attachments: Vec::new(),
                },
            )
            .unwrap();
        let steps = r#"[{"id":"a","verb":"read","target":"x","status":"done"}]"#;
        db.finalize_message(&row.id, "One. Two. Three.", Some(steps), None, None, None).unwrap();

        assert!(db.set_message_heard(&row.id, "One.").unwrap());

        let saved = &db.list_messages(&conv).unwrap()[0];
        assert_eq!(saved.content, "One.");
        assert_eq!(saved.stop_reason.as_deref(), Some("interrupted"));
        let parsed: serde_json::Value = serde_json::from_str(saved.steps_json.as_deref().unwrap()).unwrap();
        assert_eq!(parsed["unspoken"], "One. Two. Three.");
        assert_eq!(parsed["steps"][0]["id"], "a");

        // Said again, the whole reply is not overwritten by what was heard.
        db.set_message_heard(&row.id, "One. Two.").unwrap();
        let again: serde_json::Value =
            serde_json::from_str(db.list_messages(&conv).unwrap()[0].steps_json.as_deref().unwrap()).unwrap();
        assert_eq!(again["unspoken"], "One. Two. Three.");
        assert!(!db.set_message_heard("no-such-row", "x").unwrap());

        // `USE-8`: a check that reports late rewrites the steps, not the whole reply.
        let flagged = r#"[{"id":"a","verb":"read","target":"x","status":"done","untrusted":[]}]"#;
        db.replace_message_steps(&row.id, flagged).unwrap();
        let late: serde_json::Value =
            serde_json::from_str(db.list_messages(&conv).unwrap()[0].steps_json.as_deref().unwrap()).unwrap();
        assert_eq!(late["unspoken"], "One. Two. Three.");
        assert!(late["steps"][0]["untrusted"].is_array(), "{late}");

        // A reply with no steps still holds the whole of it.
        let bare = db
            .append_message(
                &conv,
                &NewMessage {
                    role: "assistant".into(),
                    content: "Only words.".into(),
                    model_name: None,
                    model_provenance: None,
                    steps_json: None,
                    attachments: Vec::new(),
                },
            )
            .unwrap();
        db.set_message_heard(&bare.id, "Only").unwrap();
        let bare = db.list_messages(&conv).unwrap().into_iter().find(|m| m.id == bare.id).unwrap();
        assert_eq!(bare.steps_json.as_deref().map(|s| serde_json::from_str::<serde_json::Value>(s).unwrap()),
            Some(serde_json::json!({"steps": [], "unspoken": "Only words."})));
    }

    /// `HRW-T-5`: a run that was logged is picked up from the log, and the
    /// answer is a new row that is finished like any other.
    #[tokio::test]
    async fn resuming_a_logged_run_sends_its_work_back_and_finishes_a_new_row() {
        let rig = Rig::new();
        let (url, bodies) = fake_model("Done now").await;
        let (conv, target) = rig.conversation_on(&url);
        let (channel, _) = recording_channel();
        run_turn(&rig.env(), typed(&conv, target.clone(), "Start the job"), channel).await;
        bodies.lock().unwrap().clear();

        let (channel, events) = recording_channel();
        let model = TurnModel { name: "Fake".into(), provenance: "endpoint".into(), vision: false, ctx_size: None };
        let resumed = resume_turn(&rig.env(), &conv, &model, target, false, RunOptions::default(), channel).await;

        assert!(resumed);
        let rows = rig.db.list_messages(&conv).unwrap();
        assert_eq!(rows.len(), 3, "user, first answer, resumed answer");
        assert_eq!(rows[2].role, "assistant");
        assert_eq!(rows[2].content, "Done now");
        let events = events.lock().unwrap();
        assert_eq!(events[0]["type"], "turn_saved");
        assert!(events[0]["user_message_id"].is_null());
        assert_eq!(events[0]["assistant_message_id"], rows[2].id.as_str());
        let sent = first_chat(&bodies);
        let told = sent.last().unwrap();
        assert_eq!(told["role"], "system");
        let note = format!("{} {}", crate::agent::log::RESUME_PROMPT, context::today_line());
        assert_eq!(told["content"], note.as_str());
        assert!(
            sent.iter().any(|m| m["role"] == "user" && m["content"] == "Start the job"),
            "the interrupted run's own transcript came back: {sent:?}"
        );
    }

    // -- history, budget and compaction (HRW-2) ----------------------------------

    /// The last request that was a chat: for a turn that compacted first, the
    /// first one is the summary's.
    fn last_chat(bodies: &Bodies) -> Vec<serde_json::Value> {
        let all = bodies.lock().unwrap();
        let body = all.iter().rev().find(|b| b["messages"].is_array()).expect("a chat request");
        body["messages"].as_array().unwrap().clone()
    }

    /// Save `n` earlier turns, each about `len` characters, alternating roles.
    fn earlier_turns(rig: &Rig, conv: &str, n: usize, len: usize) -> Vec<String> {
        (0..n)
            .map(|i| {
                let role = if i % 2 == 0 { "user" } else { "assistant" };
                let content = format!("turn {i} {}", "x".repeat(len));
                rig.db
                    .append_message(
                        conv,
                        &NewMessage {
                            role: role.into(),
                            content,
                            model_name: None,
                            model_provenance: None,
                            steps_json: None,
                            attachments: Vec::new(),
                        },
                    )
                    .unwrap()
                    .id
            })
            .collect()
    }

    /// `TIER-T-5`: the tool specs share the window with the history, so a small
    /// window with specs counted keeps less of it than the same window without.
    #[test]
    fn the_tool_specs_come_off_the_budget_before_the_history_is_fitted() {
        let turn = |n: usize| serde_json::json!({ "role": "user", "content": "w".repeat(n) });
        let prior: Vec<serde_json::Value> = (0..12).map(|_| turn(1000)).collect();
        let current = turn(100);
        let without = fit("sys", "", &prior, &current, 4096, 2, 0);
        let with = fit("sys", "", &prior, &current, 4096, 2, 1500);
        assert!(with.turns.len() < without.turns.len(), "{} vs {}", with.turns.len(), without.turns.len());
        assert!(with.overflow > without.overflow);
        // Specs bigger than the window leave only what must be kept.
        let swamped = fit("sys", "", &prior, &current, 1000, 2, 5000);
        assert_eq!(swamped.turns.len(), 1 + 2 + 1, "system, the two kept turns, the new message");
    }

    fn model_with(provenance: &str, ctx_size: Option<i64>) -> TurnModel {
        TurnModel { name: "m".into(), provenance: provenance.into(), vision: false, ctx_size }
    }

    /// The budget is what the window worked out, case by case.
    #[test]
    fn the_budget_is_the_providers_window_then_the_servers_then_the_engines() {
        let cloud = model_with("cloud", None);
        let on = |provider: &str, model: &str| ChatTarget {
            provenance: Some("cloud".into()),
            provider: Some(provider.into()),
            model: Some(model.into()),
        };
        let nowhere = ChatTarget::default();
        assert_eq!(context_budget(&cloud, &on("anthropic", "not-listed"), None), 200_000);
        assert_eq!(context_budget(&cloud, &on("openai", "not-listed"), None), 128_000);
        assert_eq!(context_budget(&cloud, &on("openrouter", "not-listed"), None), 32_000);
        assert_eq!(context_budget(&cloud, &on("somebody-else", "not-listed"), None), 32_000);
        assert_eq!(context_budget(&cloud, &nowhere, None), 32_000);

        assert_eq!(context_budget(&model_with("endpoint", Some(16_384)), &nowhere, Some(4096)), 16_384);
        assert_eq!(context_budget(&model_with("endpoint", None), &nowhere, Some(4096)), 8192, "added without a window");

        assert_eq!(context_budget(&model_with("local", None), &nowhere, Some(12_000)), 12_000);
        assert_eq!(context_budget(&model_with("local", None), &nowhere, None), 4096, "engine has not said");
    }

    /// A hosted model is budgeted by its own window, not by a figure for its whole provider.
    #[test]
    fn a_cloud_model_is_budgeted_by_the_window_its_catalog_gives() {
        let listed = |model: &str, window| crate::cloud::CloudModel {
            id: format!("openrouter:{model}"),
            name: model.into(),
            provider: "openrouter".into(),
            model: model.into(),
            vision: false,
            tools: true,
            prompt_per_mtok: None,
            output_per_mtok: None,
            window: Some(window),
            score: None,
        };
        crate::cloud::remember_tier_facts(&[listed("test/budget-huge", 1_048_576), listed("test/budget-small", 16_384)]);
        for (model, window) in [("test/budget-huge", 1_048_576), ("test/budget-small", 16_384)] {
            let target = ChatTarget {
                provenance: Some("cloud".into()),
                provider: Some("openrouter".into()),
                model: Some(model.into()),
            };
            assert_eq!(context_budget(&model_with("cloud", None), &target, None), window);
        }
    }

    /// Earlier turns go in order, between the prompt and the new message; an
    /// empty row and the turn being sent are not among them.
    #[tokio::test]
    async fn earlier_turns_are_sent_once_in_order_without_empty_rows() {
        let rig = Rig::new();
        let (url, bodies) = fake_model("ok").await;
        let (conv, target) = rig.conversation_on(&url);
        earlier_turns(&rig, &conv, 2, 10);
        rig.db
            .append_message(
                &conv,
                &NewMessage {
                    role: "assistant".into(),
                    content: "  ".into(),
                    model_name: None,
                    model_provenance: None,
                    steps_json: None,
                    attachments: Vec::new(),
                },
            )
            .unwrap();
        let (channel, _) = recording_channel();

        run_turn(&rig.env(), typed(&conv, target, "and now?"), channel).await;

        let sent = last_chat(&bodies);
        let roles: Vec<_> = sent.iter().map(|m| m["role"].as_str().unwrap()).collect();
        assert_eq!(roles, ["system", "user", "assistant", "user"], "{sent:?}");
        assert!(sent[1]["content"].as_str().unwrap().starts_with("turn 0"));
        assert!(sent[2]["content"].as_str().unwrap().starts_with("turn 1"));
        assert_eq!(sent[3]["content"], "and now?", "the new message once, not also as history");
    }

    /// Turns the summary already stands in for are not sent again; the summary
    /// rides in the system prompt.
    #[tokio::test]
    async fn a_summary_replaces_the_turns_it_covers() {
        let rig = Rig::new();
        let (url, bodies) = fake_model("ok").await;
        let (conv, target) = rig.conversation_on(&url);
        let ids = earlier_turns(&rig, &conv, 4, 10);
        rig.db.set_conversation_summary(&conv, "FACTS: the sky is blue", &ids[1]).unwrap();
        let (channel, _) = recording_channel();

        run_turn(&rig.env(), typed(&conv, target, "next"), channel).await;

        let sent = last_chat(&bodies);
        let system = sent[0]["content"].as_str().unwrap();
        assert!(system.contains("## Conversation so far"), "{system}");
        assert!(system.contains("the sky is blue"));
        let texts: Vec<_> = sent[1..].iter().map(|m| m["content"].as_str().unwrap()).collect();
        assert!(texts[0].starts_with("turn 2") && texts[1].starts_with("turn 3"), "{texts:?}");
        assert_eq!(texts.len(), 3);
    }

    /// History that does not fit is summarized once, the window is told, and the
    /// turn runs on the summary plus the recent turns.
    #[tokio::test]
    async fn overflowing_history_is_summarized_and_the_window_is_told() {
        let rig = Rig::new();
        let (url, bodies) = fake_model("SUMMARY TEXT").await;
        let (conv, target) = rig.conversation_on(&url);
        let ids = earlier_turns(&rig, &conv, 10, 400);
        let mut turn = typed(&conv, target, "go on");
        turn.model.ctx_size = Some(800);
        let (channel, events) = recording_channel();

        run_turn(&rig.env(), turn, channel).await;

        let events = events.lock().unwrap();
        let compacted: Vec<_> = events.iter().filter(|e| e["type"] == "compacted").collect();
        assert_eq!(compacted.len(), 1, "{events:?}");
        assert_eq!(compacted[0]["summary"], "SUMMARY TEXT");
        assert_eq!(compacted[0]["conversation_id"], conv.as_str());
        let upto = compacted[0]["summary_upto_message_id"].as_str().unwrap();
        assert_eq!(upto, ids[3], "the oldest four did not fit");
        assert!(
            events.iter().position(|e| e["type"] == "compacted") < events.iter().position(|e| e["type"] == "token"),
            "told before the answer streams"
        );

        let saved = rig.db.get_conversation(&conv).unwrap().unwrap();
        assert_eq!(saved.summary.as_deref(), Some("SUMMARY TEXT"));
        assert_eq!(saved.summary_upto_message_id.as_deref(), Some(upto));

        let sent = last_chat(&bodies);
        assert!(sent[0]["content"].as_str().unwrap().contains("SUMMARY TEXT"));
        assert_eq!(sent.len(), 1 + 6 + 1, "system, the six recent turns, the new message");
        assert!(sent[1]["content"].as_str().unwrap().starts_with("turn 4"));
        assert_eq!(rig.db.list_messages(&conv).unwrap().len(), 12, "nothing was deleted");
    }

    /// With auto-compact off the oldest turns are dropped from what is sent and
    /// the turn still runs; nothing is summarized or announced.
    #[tokio::test]
    async fn with_auto_compact_off_the_oldest_turns_are_dropped_not_summarized() {
        let rig = Rig::new();
        let (url, bodies) = fake_model("fine").await;
        let (conv, target) = rig.conversation_on(&url);
        rig.db.set_setting(AUTOCOMPACT_KEY, "false").unwrap();
        earlier_turns(&rig, &conv, 10, 400);
        let mut turn = typed(&conv, target, "go on");
        turn.model.ctx_size = Some(800);
        let (channel, events) = recording_channel();

        run_turn(&rig.env(), turn, channel).await;

        assert!(!events.lock().unwrap().iter().any(|e| e["type"] == "compacted"));
        assert!(rig.db.get_conversation(&conv).unwrap().unwrap().summary.is_none());
        let sent = last_chat(&bodies);
        assert_eq!(sent.len(), 1 + 6 + 1, "the six recent turns are never dropped");
        assert_eq!(rig.db.list_messages(&conv).unwrap().last().unwrap().content, "fine");
    }

    /// A Workspace conversation keeps fewer turns word for word, because the
    /// live surface carries the task.
    #[tokio::test]
    async fn a_workspace_conversation_keeps_three_recent_turns_not_six() {
        let rig = Rig::new();
        let (url, bodies) = fake_model("fine").await;
        let (conv, target) = rig.conversation_on(&url);
        rig.db.set_conversation_workspace(&conv, true).unwrap();
        rig.db.set_setting(AUTOCOMPACT_KEY, "false").unwrap();
        earlier_turns(&rig, &conv, 10, 400);
        let mut turn = typed(&conv, target, "go on");
        turn.model.ctx_size = Some(400);
        let (channel, _) = recording_channel();

        run_turn(&rig.env(), turn, channel).await;

        // The loop drops an assistant turn that would open the transcript, so
        // the third-newest can be missing; the fourth-newest must be.
        let told = last_chat(&bodies).iter().map(|m| m["content"].to_string()).collect::<String>();
        assert!(told.contains("turn 8") && told.contains("turn 9"), "{told}");
        assert!(!told.contains("turn 6"), "only three are kept: {told}");
    }

    /// With the composer's tools switch off the memory index still goes in,
    /// marked as the only detail there is, as the window always sent it.
    #[tokio::test]
    async fn the_memory_index_goes_in_with_tools_off() {
        let rig = Rig::new();
        let (url, bodies) = fake_model("ok").await;
        let (conv, target) = rig.conversation_on(&url);
        rig.memory
            .save(
                &rig.db,
                &crate::memory::Fact {
                    name: "tea".into(),
                    description: "drinks green tea".into(),
                    kind: "preference".into(),
                    body: "Drinks green tea every morning.".into(),
                    ..Default::default()
                },
            )
            .unwrap();
        let (channel, _) = recording_channel();

        run_turn(&rig.env(), typed(&conv, target, "what do I drink?"), channel).await;

        let sent = last_chat(&bodies);
        let system = sent[0]["content"].as_str().unwrap();
        assert!(system.contains("Your notes about the user"), "{system}");
        assert!(system.contains("Only these descriptions are available"), "{system}");
        assert!(system.contains("tea"));
    }

    /// What it takes to run a team with a reviewed member: a team that leads the chat, `api` on a
    /// route of its own and `verifier` on another, so the scripted server tells their turns apart.
    fn reviewed_team(rig: &Rig, rounds: u32, reviewed: bool) -> String {
        use crate::memory::ways::{Limits, Line, LineKind, Member, Team, AD_HOC};
        rig.memory.ensure_ways();
        let member = |role: &str, job: &str| Member { role: role.into(), persona: "helper".into(), job: job.into(), owns: vec![] };
        let mut team = Team::blank();
        team.name = "Shop team".into();
        team.line = "Builds web shop features".into();
        team.member_style = AD_HOC.into();
        // Nobody answers a check-in card in a test, so the team reports at the end only.
        team.report = crate::memory::ways::Report::End;
        // These tests are about the work, and nobody answers a cost card in them.
        team.limits = Limits { rounds, ask_cost: false, ..Limits::default() };
        team.members = vec![member("api", "Builds the API"), member("verifier", "Checks every change")];
        team.lines = vec![
            Line::new(LineKind::HandsOver, "coordinator", "api"),
            Line::new(LineKind::Reports, "coordinator", "you"),
            Line::new(LineKind::Talks, "you", "coordinator"),
        ];
        if reviewed {
            team.lines.push(Line::new(LineKind::Reviews, "verifier", "api"));
        }
        rig.memory.save_team(team, "you", "").unwrap().slug
    }

    fn team_routes(verdicts: &[&str]) -> Vec<(&'static str, Vec<serde_json::Value>)> {
        vec![
            (
                "Your part: Builds the API",
                vec![
                    serde_json::json!({ "content": "Built the charge endpoint." }),
                    serde_json::json!({ "content": "Built it again, with a test." }),
                    serde_json::json!({ "content": "Built it a third time." }),
                ],
            ),
            (
                "Your part: Checks every change",
                verdicts.iter().map(|v| serde_json::json!({ "content": v })).collect(),
            ),
        ]
    }

    async fn run_team_turn(rig: &Rig, rounds: u32, reviewed: bool, verdicts: &[&str]) -> (String, Arc<Mutex<Vec<serde_json::Value>>>, Bodies) {
        let slug = reviewed_team(rig, rounds, reviewed);
        let (url, bodies) = scripted_model_full(
            vec![
                call(
                    "delegate",
                    serde_json::json!({ "tasks": [{ "agent": "api", "task": "Build the charge endpoint", "item": 1 }] }),
                ),
                serde_json::json!({ "content": "All done." }),
            ],
            Vec::new(),
            team_routes(verdicts),
        )
        .await;
        let (conv, target) = rig.full_conversation_on(&url);
        crate::agent::leader::set_leader(&rig.db, &rig.memory, &conv, Some(&crate::agent::leader::Leader::Team(slug))).unwrap();
        rig.db.set_conversation_style(&conv, Some(crate::memory::ways::AD_HOC)).unwrap();
        let (channel, events) = recording_channel();
        let mut turn = typed(&conv, target, "Add Apple Pay");
        turn.tools_enabled = true;
        run_turn(&rig.env(), turn, channel).await;
        (conv, events, bodies)
    }

    /// `TEAM-T11`: the member on a `reviews` line looks at the item without the coordinator
    /// asking for it, and a send-back reaches the member as a new task in its own chat.
    #[test]
    fn a_reviewed_member_is_looked_at_by_the_loop_and_sent_back_with_the_reason() {
        on_a_big_stack(|| async {
        let rig = Rig::new();
        let (conv, events, bodies) = run_team_turn(
            &rig,
            3,
            true,
            &["VERDICT: SENT BACK\nREASON: There is no test.", "VERDICT: CHECKED\nREASON: The test is there."],
        )
        .await;

        // The coordinator handed work to api and nobody else: every other run is the loop's.
        let runs = rig.db.list_subagent_runs(&conv).unwrap();
        let story: Vec<String> =
            runs.iter().map(|r| format!("{} {}", r.member.clone().unwrap_or_default(), r.task.lines().next().unwrap_or(""))).collect();
        assert_eq!(
            story,
            vec![
                "api Build the charge endpoint",
                "verifier Review item 1 by api: Build the charge endpoint",
                "api Sent back by verifier on item 1: There is no test.",
                "verifier Review item 1 by api: Build the charge endpoint",
            ]
        );
        assert!(runs.iter().all(|r| r.item == Some(1)));
        // The reviewer was handed the report and told how to answer.
        assert!(
            runs[1].task.contains("api's report:\nBuilt the charge endpoint.") && runs[1].task.contains("VERDICT: CHECKED or SENT BACK"),
            "{}",
            runs[1].task
        );
        // Its second review continued its own chat; api's second run continued api's.
        assert_eq!(runs[1].child_conversation_id, runs[3].child_conversation_id);
        assert_eq!(runs[0].child_conversation_id, runs[2].child_conversation_id);
        let seen = bodies.lock().unwrap();
        let second_api = seen
            .iter()
            .filter(|b| b["messages"].to_string().contains("Your part: Builds the API"))
            .nth(1)
            .expect("api worked again");
        assert!(says(second_api, "Built the charge endpoint.") && says(second_api, "Sent back by verifier on item 1: There is no test."));
        drop(seen);

        // The board hears it, with the item as the plan numbers it (from 0).
        let events = events.lock().unwrap();
        let looks: Vec<String> =
            events.iter().filter(|e| e["type"] == "review").map(|e| format!("{} {}", e["item"], e["state"].as_str().unwrap())).collect();
        assert_eq!(looks, vec!["0 checking", "0 sent_back", "0 checking", "0 checked"]);
        assert_eq!(events.iter().filter(|e| e["type"] == "member_started").count(), 4);

        // The coordinator read the final report, with what the reviewer said.
        let turns = loop_turns(&bodies);
        let last = turns.last().unwrap();
        assert!(says(last, "Built it again, with a test."), "{:?}", last["messages"]);
        assert!(says(last, "verifier looked at it and kept it. The test is there."), "{:?}", last["messages"]);
        });
    }

    /// `TEAM-T11`: at `limits.rounds` the loop stops the back and forth and tells the coordinator
    /// in the plan's words.
    #[test]
    fn at_the_rounds_limit_the_coordinator_is_told_the_two_did_not_agree() {
        on_a_big_stack(|| async {
        let rig = Rig::new();
        let (conv, _, bodies) = run_team_turn(&rig, 2, true, &["VERDICT: SENT BACK\nREASON: There is still no test."]).await;

        let runs = rig.db.list_subagent_runs(&conv).unwrap();
        let roles: Vec<&str> = runs.iter().map(|r| r.member.as_deref().unwrap()).collect();
        assert_eq!(roles, vec!["api", "verifier", "api", "verifier"], "two rounds, and api does not work a third time");

        let turns = loop_turns(&bodies);
        let last = turns.last().unwrap();
        assert!(says(last, "api and verifier did not agree on item 1: There is still no test."), "{:?}", last["messages"]);
        assert!(says(last, "Decide what happens with it"));
        });
    }

    /// `TEAM-T11`: a member nobody reviews is handed back as before.
    #[test]
    fn a_member_nobody_reviews_is_handed_back_as_before() {
        on_a_big_stack(|| async {
        let rig = Rig::new();
        let (conv, events, bodies) = run_team_turn(&rig, 3, false, &["VERDICT: SENT BACK\nREASON: never read"]).await;
        assert_eq!(rig.db.list_subagent_runs(&conv).unwrap().len(), 1);
        assert!(events.lock().unwrap().iter().all(|e| e["type"] != "review"));
        // The coordinator's request says the work is the members'; the member's own does not.
        let told = |b: &serde_json::Value| b["messages"].as_array().unwrap().iter().any(|m| {
            m["role"] == "system" && m["content"].as_str().is_some_and(|c| c.starts_with("You coordinate the team \"Shop team\""))
        });
        let bodies = bodies.lock().unwrap();
        assert!(told(&bodies[0]), "the coordinator's first request");
        assert_eq!(bodies[0]["messages"][1]["role"], "system", "the note comes right after the system prompt");
        assert!(told(&serde_json::json!({ "messages": [bodies[0]["messages"][1].clone()] })));
        // And it can only hand work over: its own work tools are off; the member keeps them.
        let tools = |b: &serde_json::Value| -> Vec<String> {
            b["tools"].as_array().map(|t| t.iter().filter_map(|s| s["function"]["name"].as_str().map(str::to_string)).collect()).unwrap_or_default()
        };
        let coordinator = tools(&bodies[0]);
        assert!(coordinator.contains(&"delegate".to_string()), "{coordinator:?}");
        let allowed = ["delegate", "check_agents", "collect_agents", "post", "plan", "ask_user", "harness", "read_result", "search_result"];
        assert!(coordinator.iter().all(|n| allowed.contains(&n.as_str())), "{coordinator:?}");
        let member = bodies.iter().find(|b| !told(b)).expect("a member's request");
        assert!(tools(member).iter().any(|n| !allowed.contains(&n.as_str())), "the member keeps its tools: {:?}", tools(member));
        });
    }

    // ---- TEAM-12 ----

    /// A team that asks before a task (the default), with one member, leading a new chat.
    async fn asking_team_turn(rig: &Rig, text: &str, answer: Option<&[&str]>) -> (String, Arc<Mutex<Vec<serde_json::Value>>>, Bodies, ChatTarget) {
        use crate::memory::ways::{Line, LineKind, Member, Team};
        rig.memory.ensure_ways();
        let mut team = Team::blank();
        team.name = "Shop team".into();
        team.member_style = crate::memory::ways::AD_HOC.into();
        team.report = crate::memory::ways::Report::End;
        team.members = vec![Member { role: "api".into(), persona: "helper".into(), job: "Builds the API".into(), owns: vec![] }];
        team.lines = vec![
            Line::new(LineKind::HandsOver, "coordinator", "api"),
            Line::new(LineKind::Reports, "coordinator", "you"),
            Line::new(LineKind::Talks, "you", "coordinator"),
        ];
        let slug = match rig.memory.teams().into_iter().next() {
            Some(t) => t.team.slug,
            None => rig.memory.save_team(team, "you", "").unwrap().slug,
        };
        let (url, bodies) = fake_model("Built it.").await;
        let (conv, target) = rig.full_conversation_on(&url);
        crate::agent::leader::set_leader(&rig.db, &rig.memory, &conv, Some(&crate::agent::leader::Leader::Team(slug))).unwrap();
        rig.db.set_conversation_style(&conv, Some(crate::memory::ways::AD_HOC)).unwrap();
        let (channel, events) = recording_channel();
        let mut turn = typed(&conv, target.clone(), text);
        turn.tools_enabled = true;
        let watching = events.clone();
        let fleet = &rig.fleet;
        let answering = async move {
            let Some(choices) = answer else { return };
            for _ in 0..300 {
                let q = watching.lock().unwrap().iter().find(|e| e["type"] == "question").cloned();
                if let Some(q) = q {
                    let run = fleet.get(q["run_id"].as_str().unwrap()).expect("the run waits");
                    let choices = choices.iter().map(|c| c.to_string()).collect();
                    assert!(run.answer("team-cost", crate::agent::fleet::Answer { choices, text: None }));
                    return;
                }
                tokio::time::sleep(std::time::Duration::from_millis(20)).await;
            }
            panic!("the cost card never came");
        };
        let env = rig.env();
        tokio::join!(run_turn(&env, turn, channel), answering);
        (conv, events, bodies, target)
    }

    fn chat_requests(bodies: &Bodies) -> usize {
        bodies.lock().unwrap().iter().filter(|b| b["messages"].is_array()).count()
    }

    /// `TEAM-T12`: the card comes before the coordinator's first request, in its own words.
    /// Start lets the task go ahead and it is not asked again in this chat.
    #[tokio::test]
    async fn the_cost_card_comes_before_the_first_task_and_start_goes_ahead() {
        let rig = Rig::new();
        let (conv, events, bodies, target) = asking_team_turn(&rig, "Add Apple Pay", Some(&["Start"])).await;
        let events = events.lock().unwrap();
        let card = events.iter().find(|e| e["type"] == "question").expect("a card");
        assert_eq!(card["title"], "Shop team is about to start");
        assert_eq!(card["check"], "Don't ask for this team");
        let labels: Vec<&str> = card["options"].as_array().unwrap().iter().map(|o| o["label"].as_str().unwrap()).collect();
        assert_eq!(labels, vec!["Start", "Not now"]);
        let text = card["question"].as_str().unwrap();
        assert!(text.contains("2 members: Poiesis (fake-model), api (fake-model)."), "{text}");
        assert!(text.ends_with("It stops at $2.00 or after 90 minutes."), "{text}");
        assert!(chat_requests(&bodies) >= 1, "the coordinator ran");
        let rows = rig.db.list_messages(&conv).unwrap();
        assert_eq!(rows[1].content, "Built it.");
        drop(events);

        // The same chat, the next message: no card.
        let (channel, again) = recording_channel();
        let mut next = typed(&conv, target, "And Google Pay");
        next.tools_enabled = true;
        run_turn(&rig.env(), next, channel).await;
        assert!(again.lock().unwrap().iter().all(|e| e["type"] != "question"), "asked once per chat");
    }

    /// `TEAM-T12`: Not now means the task does not start: the model is never asked.
    #[tokio::test]
    async fn not_now_leaves_the_task_unstarted() {
        let rig = Rig::new();
        let (conv, events, bodies, _) = asking_team_turn(&rig, "Add Apple Pay", Some(&["Not now"])).await;
        assert_eq!(chat_requests(&bodies), 0, "no model request was made");
        let rows = rig.db.list_messages(&conv).unwrap();
        assert_eq!(rows[1].content, "Not started.");
        assert!(rig.db.list_subagent_runs(&conv).unwrap().is_empty());
        assert!(events.lock().unwrap().iter().any(|e| e["type"] == "turn_finalized"));
    }

    /// `TEAM-T12`: the box writes `ask_cost: no` to the team file as a version, and the team
    /// does not ask in the next chat either.
    #[tokio::test]
    async fn the_box_stops_the_team_asking() {
        let rig = Rig::new();
        let (_, events, _, _) = asking_team_turn(&rig, "Add Apple Pay", Some(&["Start", "Don't ask for this team"])).await;
        assert!(events.lock().unwrap().iter().any(|e| e["type"] == "question"));
        let team = rig.memory.teams().into_iter().next().unwrap().team;
        assert!(!team.limits.ask_cost);
        assert!(team.version >= 2, "saved as a version: {}", team.version);

        let (_, events, bodies, _) = asking_team_turn(&rig, "Another job", None).await;
        assert!(events.lock().unwrap().iter().all(|e| e["type"] != "question"));
        assert_eq!(chat_requests(&bodies), 1);
    }

    /// A chat nobody led with a team never meets the card.
    #[tokio::test]
    async fn a_chat_poiesis_leads_is_never_asked() {
        let rig = Rig::new();
        let (url, bodies) = fake_model("Hello").await;
        let (conv, target) = rig.full_conversation_on(&url);
        let (channel, events) = recording_channel();
        let mut turn = typed(&conv, target, "Hi");
        turn.tools_enabled = true;
        run_turn(&rig.env(), turn, channel).await;
        assert!(events.lock().unwrap().iter().all(|e| e["type"] != "question"));
        assert_eq!(chat_requests(&bodies), 1);
    }

    // ---- TEAM-15 ----

    /// Run a test on a thread with room for the loop to call itself. A member that works inside the
    /// coordinator's call (no pool in a test) and uses a tool is the loop three levels deep, which the
    /// default 2 MB test stack does not hold in a debug build; the app runs members on the pool.
    fn on_a_big_stack<F: std::future::Future<Output = ()> + 'static>(make: impl FnOnce() -> F + Send + 'static) {
        std::thread::Builder::new()
            .stack_size(64 * 1024 * 1024)
            .spawn(move || {
                tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap().block_on(make());
            })
            .unwrap()
            .join()
            .unwrap();
    }


    /// A reviewed-less team of `api` and `verifier`, a coordinator that follows `lead` and `api` that
    /// follows `api_script`, on a scripted model.
    async fn run_posting_team(
        rig: &Rig,
        lead: Vec<serde_json::Value>,
        api_script: Vec<serde_json::Value>,
    ) -> (String, Arc<Mutex<Vec<serde_json::Value>>>, Bodies) {
        let slug = reviewed_team(rig, 3, false);
        let (url, bodies) = scripted_model_full(lead, Vec::new(), vec![("Your part: Builds the API", api_script)]).await;
        let (conv, target) = rig.full_conversation_on(&url);
        crate::agent::leader::set_leader(&rig.db, &rig.memory, &conv, Some(&crate::agent::leader::Leader::Team(slug))).unwrap();
        rig.db.set_conversation_style(&conv, Some(crate::memory::ways::AD_HOC)).unwrap();
        let (channel, events) = recording_channel();
        let mut turn = typed(&conv, target, "Add Apple Pay");
        turn.tools_enabled = true;
        run_turn(&rig.env(), turn, channel).await;
        (conv, events, bodies)
    }

    fn posted(events: &Arc<Mutex<Vec<serde_json::Value>>>) -> Vec<serde_json::Value> {
        events
            .lock()
            .unwrap()
            .iter()
            .filter_map(|e| match e["type"].as_str() {
                Some("posted") => Some(e["post"].clone()),
                Some("sub") if e["event"]["type"] == "posted" => Some(e["event"]["post"].clone()),
                _ => None,
            })
            .collect()
    }

    /// `TEAM-T15`: a member posts to the coordinator along its line, a post to someone it has no line to
    /// is refused in the plan's words, and the coordinator reads what was posted with the report. Every
    /// hand-over and result is on the board too, in order, and the window hears each as it is written.
    #[test]
    fn a_member_posts_along_a_line_and_the_board_keeps_what_passed() {
        on_a_big_stack(|| async {
        let rig = Rig::new();
        let (conv, events, bodies) = run_posting_team(
            &rig,
            vec![
                call("delegate", serde_json::json!({ "tasks": [{ "agent": "api", "task": "Build the charge endpoint", "item": 1 }] })),
                serde_json::json!({ "content": "All done." }),
            ],
            vec![
                call("post", serde_json::json!({ "to": "coordinator", "text": "The charge table is locked." })),
                call("post", serde_json::json!({ "to": "verifier", "text": "Look at this" })),
                serde_json::json!({ "content": "Built it." }),
            ],
        )
        .await;

        let board: Vec<String> =
            rig.db.list_posts(&conv).unwrap().iter().map(|p| format!("{} {}>{} {}", p.kind, p.from_member, p.to_member, p.text)).collect();
        assert_eq!(
            board,
            vec![
                "hand-over coordinator>api Build the charge endpoint",
                "note api>coordinator The charge table is locked.",
                "result api>coordinator Built it.",
            ],
            "the refused post is not on the board"
        );
        assert_eq!(rig.db.list_posts(&conv).unwrap()[0].item, Some(1));
        assert_eq!(posted(&events).len(), 3, "the window heard all three");

        let turns = loop_turns(&bodies);
        let api_turns: Vec<&serde_json::Value> = turns.iter().filter(|b| says(b, "Your part: Builds the API")).collect();
        assert!(tools_of(api_turns[0]).contains(&"post".to_string()), "a member is offered the tool");
        assert!(tools_of(&turns[0]).contains(&"post".to_string()), "and so is the coordinator");
        let after_refusal = api_turns.last().unwrap();
        assert!(says(after_refusal, "Posted to coordinator."), "{:?}", after_refusal["messages"]);
        assert!(says(after_refusal, "There is no line from api to verifier in this team. Ask the coordinator instead."));

        // The coordinator reads the note with the report.
        let last = turns.iter().rev().find(|b| !says(b, "Your part: Builds the API")).unwrap();
        assert!(says(last, "Posts for you:") && says(last, "api says on item 1"), "{:?}", last["messages"]);
        assert!(says(last, "The charge table is locked."));
        });
    }

    /// `TEAM-T15`: a question the coordinator waits on wakes the member that is not working, with the
    /// post as its next task, and the member's final message comes back as the answer. Nothing was
    /// handed over by the coordinator's `delegate`, so only the post and its answer are on the board.
    #[test]
    fn a_question_wakes_an_idle_member_and_its_final_message_is_the_answer() {
        on_a_big_stack(|| async {
        let rig = Rig::new();
        let (conv, events, bodies) = run_posting_team(
            &rig,
            vec![
                call("post", serde_json::json!({ "to": "api", "text": "Which table does the charge endpoint use?", "wait": true })),
                serde_json::json!({ "content": "Used the charges table." }),
            ],
            vec![serde_json::json!({ "content": "The charges table." })],
        )
        .await;

        let posts = rig.db.list_posts(&conv).unwrap();
        let kinds: Vec<&str> = posts.iter().map(|p| p.kind.as_str()).collect();
        assert_eq!(kinds, vec!["ask", "result", "answer"], "{posts:#?}");
        let (ask, answer) = (&posts[0], &posts[2]);
        assert!(ask.delivered_at.is_some(), "the member was woken with it");
        assert_eq!((answer.reply_to.as_deref(), answer.from_member.as_str(), answer.to_member.as_str()), (Some(ask.id.as_str()), "api", "coordinator"));
        assert_eq!(answer.text, "The charges table.");

        let runs = rig.db.list_subagent_runs(&conv).unwrap();
        assert_eq!(runs.len(), 1);
        assert!(runs[0].task.starts_with(&format!("Message from coordinator (post {})", ask.id)), "{}", runs[0].task);
        let turns = loop_turns(&bodies);
        let api = turns.iter().find(|b| says(b, "Your part: Builds the API")).unwrap();
        assert!(says(api, "Which table does the charge endpoint use?") && says(api, "This is a question for you"));
        // The coordinator was told the answer as the tool's result, and went on.
        let last = turns.last().unwrap();
        assert!(says(last, "api answered: The charges table."), "{:?}", last["messages"]);
        assert_eq!(posted(&events).len(), 3);
        });
    }

    // ---- TEAM-17 ----

    /// A persona by name, with a system prompt the scripted server can tell apart.
    fn persona_named(rig: &Rig, name: &str) -> String {
        rig.db
            .create_persona(&crate::db::NewPersona {
                name: name.into(),
                system_prompt: format!("You are {name}, speaking as yourself."),
                model_id: None,
                params_json: None,
                tools_json: None,
                skills_json: None,
                description: None,
                spawnable: false,
            })
            .unwrap()
            .id
    }

    /// A team of Mira (coordinator, Poiesis) and a member `kai` that is Kai, with a line from the
    /// person to Kai only when `talks`.
    fn talking_team(rig: &Rig, kai: &str, talks: bool) -> String {
        use crate::memory::ways::{Limits, Line, LineKind, Member, Team, AD_HOC};
        rig.memory.ensure_ways();
        let mut team = Team::blank();
        team.name = "Shop team".into();
        team.member_style = AD_HOC.into();
        team.report = crate::memory::ways::Report::End;
        team.limits = Limits { ask_cost: false, ..Limits::default() };
        team.members = vec![Member { role: "kai".into(), persona: format!("persona:{kai}"), job: "Checks the copy".into(), owns: vec![] }];
        team.lines = vec![Line::new(LineKind::HandsOver, "coordinator", "kai"), Line::new(LineKind::Reports, "coordinator", "you"), Line::new(LineKind::Talks, "you", "coordinator")];
        if talks {
            team.lines.push(Line::new(LineKind::Talks, "you", "kai"));
        }
        rig.memory.save_team(team, "you", "").unwrap().slug
    }

    async fn ask_kai(rig: &Rig, talks: bool) -> (String, String, Arc<Mutex<Vec<serde_json::Value>>>, Bodies) {
        let kai = persona_named(rig, "Kai");
        let slug = talking_team(rig, &kai, talks);
        let (url, bodies) = scripted_model_full(
            vec![serde_json::json!({ "content": "The coordinator speaks." })],
            Vec::new(),
            vec![("You are Kai, speaking as yourself.", vec![serde_json::json!({ "content": "Kai here: the copy is fine." })])],
        )
        .await;
        let (conv, target) = rig.full_conversation_on(&url);
        crate::agent::leader::set_leader(&rig.db, &rig.memory, &conv, Some(&crate::agent::leader::Leader::Team(slug))).unwrap();
        // Something passed on the board that Kai was part of.
        rig.db
            .add_post(&conv, &crate::db::NewPost { from: "coordinator", to: "kai", kind: "hand-over", item: Some(2), text: "Read the Apple Pay copy", delivered: true, ..Default::default() })
            .unwrap();
        let (channel, events) = recording_channel();
        let mut turn = typed(&conv, target, "Is the copy fine?");
        turn.tools_enabled = true;
        turn.options.addressed = Some("kai".into());
        run_turn(&rig.env(), turn, channel).await;
        (conv, kai, events, bodies)
    }

    /// `TEAM-T17`: a message spoken to a member is answered by that member, as itself, in the session:
    /// the row says whom it was for, the reply says who gave it, the member read what the board says of
    /// it, and the team leads the chat again afterwards.
    #[tokio::test]
    async fn a_message_spoken_to_a_member_is_answered_by_that_member_and_the_team_keeps_leading() {
        let rig = Rig::new();
        let (conv, kai, events, bodies) = ask_kai(&rig, true).await;

        let rows = rig.db.list_messages(&conv).unwrap();
        assert_eq!(rows[0].addressed.as_deref(), Some("kai"));
        assert_eq!(rows[1].content, "Kai here: the copy is fine.");
        assert_eq!(rows[1].author, Some(format!("persona:{kai}")), "the reply carries the member's name line");
        assert_eq!(rows[1].addressed, None);

        // Kai read its own instructions, the board and the person's words; this was not a team's task.
        let turns = loop_turns(&bodies);
        assert_eq!(turns.len(), 1);
        assert!(says(&turns[0], "You are Kai, speaking as yourself."));
        assert!(says(&turns[0], "The person is speaking to you directly"), "{:?}", turns[0]["messages"]);
        assert!(says(&turns[0], "coordinator to kai, hand-over, item 2: Read the Apple Pay copy"));
        let tools = turns[0]["tools"].as_array().unwrap();
        let delegate = tools.iter().find(|t| t["function"]["name"] == "delegate");
        assert!(delegate.is_none_or(|d| !d["function"]["description"].as_str().unwrap().contains("Shop team")), "Kai is not the coordinator");
        assert!(!tools_of(&turns[0]).contains(&"post".to_string()), "and has no lines of its own to post along");
        assert!(events.lock().unwrap().iter().all(|e| e["type"] != "question"), "no cost card for a member's answer");

        // The team leads the chat again, and the person's words are on the board, from the person.
        let led = rig.db.get_conversation(&conv).unwrap().unwrap();
        assert!(led.leader.as_deref().is_some_and(|l| l.starts_with("team:")), "{:?}", led.leader);
        let board = rig.db.list_posts(&conv).unwrap();
        assert!(board.iter().any(|p| p.from_member == "you" && p.to_member == "kai" && p.text == "Is the copy fine?"));
    }

    /// `TEAM-T17`: with no line from the person to the member, the message goes to the coordinator.
    #[tokio::test]
    async fn without_a_line_to_the_member_the_message_goes_to_the_coordinator() {
        let rig = Rig::new();
        let (conv, _, _, bodies) = ask_kai(&rig, false).await;
        let rows = rig.db.list_messages(&conv).unwrap();
        assert_eq!(rows[0].addressed, None);
        assert_eq!(rows[1].content, "The coordinator speaks.");
        assert!(!says(&loop_turns(&bodies)[0], "You are Kai, speaking as yourself."));
    }

    // ---- TEAM-18 ----

    /// A team where the person talks to Kai and Juno as well as the coordinator, so either may speak up
    /// after the other.
    fn open_team(rig: &Rig, kai: &str, juno: &str, juno_talks: bool) -> String {
        use crate::memory::ways::{Limits, Line, LineKind, Member, Team, AD_HOC};
        rig.memory.ensure_ways();
        let mut team = Team::blank();
        team.name = "Open team".into();
        team.member_style = AD_HOC.into();
        team.report = crate::memory::ways::Report::End;
        team.limits = Limits { ask_cost: false, ..Limits::default() };
        let member = |role: &str, id: &str| Member { role: role.into(), persona: format!("persona:{id}"), job: format!("Does {role}"), owns: vec![] };
        team.members = vec![member("kai", kai), member("juno", juno)];
        team.lines = vec![
            Line::new(LineKind::Reports, "coordinator", "you"),
            Line::new(LineKind::Talks, "you", "coordinator"),
            Line::new(LineKind::Talks, "you", "kai"),
        ];
        if juno_talks {
            team.lines.push(Line::new(LineKind::Talks, "you", "juno"));
        }
        rig.memory.save_team(team, "you", "").unwrap().slug
    }

    /// `TEAM-T18`: after Kai answers, one call picks Juno; Juno's reply is saved with no user row, says who
    /// gave it, and the turn rule then closes it for this message. A reply that names nobody, or something
    /// that is not on the list, is nobody.
    #[tokio::test]
    async fn an_unasked_reply_follows_one_answer_and_the_turn_rule_closes_it() {
        let rig = Rig::new();
        let (kai, juno) = (persona_named(&rig, "Kai"), persona_named(&rig, "Juno"));
        let slug = open_team(&rig, &kai, &juno, true);
        let (url, _bodies) = scripted_model_full(
            vec![serde_json::json!({ "content": "The coordinator speaks." })],
            Vec::new(),
            vec![
                ("You are Kai, speaking as yourself.", vec![serde_json::json!({ "content": "Kai: the copy is fine." })]),
                ("You are Juno, speaking as yourself.", vec![serde_json::json!({ "content": "Juno: the button is too small." })]),
            ],
        )
        .await;
        let (conv, target) = rig.full_conversation_on(&url);
        crate::agent::leader::set_leader(&rig.db, &rig.memory, &conv, Some(&crate::agent::leader::Leader::Team(slug))).unwrap();
        let mut ask = typed(&conv, target.clone(), "Is the page fine?");
        ask.tools_enabled = true;
        ask.options.addressed = Some("kai".into());
        let (channel, _) = recording_channel();
        run_turn(&rig.env(), ask, channel).await;

        // Nothing is asked about when nobody could chime in, and what cannot be read is nobody.
        let asked = std::sync::atomic::AtomicUsize::new(0);
        let said = |reply: &'static str| {
            let asked = &asked;
            move |_: Vec<serde_json::Value>| async move {
                asked.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                Some(reply.to_string())
            }
        };
        assert!(crate::agent::team_voices::next_voice(&rig.db, &rig.memory, &conv, said("SPEAKER: nobody")).await.is_none());
        assert!(crate::agent::team_voices::next_voice(&rig.db, &rig.memory, &conv, said("kai, please")).await.is_none());
        assert!(crate::agent::team_voices::next_voice(&rig.db, &rig.memory, &conv, said("SPEAKER: zed")).await.is_none());
        let (voice, nudge) = crate::agent::team_voices::next_voice(&rig.db, &rig.memory, &conv, said("SPEAKER: juno")).await.expect("juno speaks up");
        assert_eq!(voice.role, "juno");

        // The reply is a turn of its own with no user row.
        let before = rig.db.list_messages(&conv).unwrap().len();
        let mut unasked = typed(&conv, target, nudge);
        unasked.tools_enabled = true;
        unasked.options.addressed = Some("juno".into());
        unasked.options.unasked = true;
        let (channel, events) = recording_channel();
        run_turn(&rig.env(), unasked, channel).await;
        let rows = rig.db.list_messages(&conv).unwrap();
        assert_eq!(rows.len(), before + 1, "one row, the reply's");
        let reply = rows.last().unwrap();
        assert_eq!((reply.role.as_str(), reply.content.as_str()), ("assistant", "Juno: the button is too small."));
        assert_eq!(reply.author, Some(format!("persona:{juno}")));
        assert!(rows.iter().filter(|m| m.role == "user").all(|m| m.content != nudge), "the nudge is never saved as the person's");
        let saved = events.lock().unwrap().iter().find(|e| e["type"] == "turn_saved").cloned().unwrap();
        assert!(saved["user_message_id"].is_null(), "the window has no user bubble to fill in: {saved}");
        // The team leads the chat again.
        assert!(rig.db.get_conversation(&conv).unwrap().unwrap().leader.unwrap().starts_with("team:"));

        // One unasked reply for each message of the person: nobody more is asked about.
        let calls = asked.load(std::sync::atomic::Ordering::SeqCst);
        assert!(crate::agent::team_voices::next_voice(&rig.db, &rig.memory, &conv, said("SPEAKER: kai")).await.is_none());
        assert_eq!(asked.load(std::sync::atomic::Ordering::SeqCst), calls, "the rule closed it without a call");
    }

    /// `TEAM-T18`: with no line from the person to Juno, Juno is never a candidate: no call is made.
    #[tokio::test]
    async fn without_a_line_nobody_is_asked_about_and_no_call_is_made() {
        let rig = Rig::new();
        let (kai, juno) = (persona_named(&rig, "Kai"), persona_named(&rig, "Juno"));
        let slug = open_team(&rig, &kai, &juno, false);
        let (url, _) = scripted_model_full(
            vec![serde_json::json!({ "content": "x" })],
            Vec::new(),
            vec![("You are Kai, speaking as yourself.", vec![serde_json::json!({ "content": "Kai: fine." })])],
        )
        .await;
        let (conv, target) = rig.full_conversation_on(&url);
        crate::agent::leader::set_leader(&rig.db, &rig.memory, &conv, Some(&crate::agent::leader::Leader::Team(slug))).unwrap();
        let mut ask = typed(&conv, target, "Is it fine?");
        ask.tools_enabled = true;
        ask.options.addressed = Some("kai".into());
        let (channel, _) = recording_channel();
        run_turn(&rig.env(), ask, channel).await;
        let asked = std::sync::atomic::AtomicBool::new(false);
        let got = crate::agent::team_voices::next_voice(&rig.db, &rig.memory, &conv, |_| async {
            asked.store(true, std::sync::atomic::Ordering::SeqCst);
            Some("SPEAKER: juno".to_string())
        })
        .await;
        assert!(got.is_none() && !asked.load(std::sync::atomic::Ordering::SeqCst));
    }
}
