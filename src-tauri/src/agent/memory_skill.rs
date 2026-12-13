//! The Memory skill (MEM-2, SOUL-2): how the agent writes to its own durable
//! self.
//!
//! Two verbs with very different weight. `memory` edits *facts about the user* —
//! narrow ops, visible in the timeline, undoable from a toast. `propose_soul_edit`
//! touches *standing instructions*, which change the agent's own behaviour
//! everywhere; it can only ever propose. Nothing here applies a soul change,
//! by construction — that requires the user saying yes.

use super::toolsets::ToolContext;
use super::AgentEvent;
use super::leader::Keep;
use crate::autonomy::{autonomy_gate, Rung};
use crate::memory::belief::Outcome;
use crate::commands::embedgen::embed_texts_or_none;
use crate::db::Db;
use crate::memory::{Fact, FACTS};
use crate::runtime::embedserver::EmbedInput;
use crate::runtime::{EmbedManager, RuntimeManager};

/// `PRJ-8`: the project this turn is happening in, if any.
///
/// Nothing is asked of the model. A memory saved inside a project belongs to
/// it, the same way the working folder follows from the conversation rather
/// than from a tool argument the model has to remember to pass.
fn project_of(ctx: &ToolContext<'_>) -> Option<String> {
    ctx.db.conversation_project(ctx.conversation_id).ok().flatten().map(|p| p.id)
}

pub fn tool_specs() -> serde_json::Value {
    serde_json::json!([
        {
            "type": "function",
            "function": {
                "name": "memory",
                "description": "Manage durable memory about the user that persists across ALL conversations. op:save stores a NEW fact (name, description, type, text required). op:update rewrites one fact's text. op:forget deletes a fact. op:read returns a fact's full text — do this before relying on details of an indexed fact. Save ONLY durable, user-relevant facts (preferences, standing decisions, stable personal/project facts). NEVER save task state, opinions, or anything the user hasn't confirmed. When in doubt, don't save. type:intention saves something the user asked to be reminded of: description is what to remind them of, trigger is when. It is told once, then done.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "op": { "type": "string", "enum": ["save", "update", "forget", "read"] },
                        "name": { "type": "string", "description": "short-kebab-case-slug" },
                        "description": { "type": "string", "description": "one line for the index" },
                        "type": { "type": "string", "enum": ["preference", "fact", "decision", "project", "intention"] },
                        "trigger": { "type": "string", "description": "type:intention only, when to remind the user: project:<id>, topic:<words> or mail:<sender>. For a time use the harness tool with name schedule instead" },
                        "text": { "type": "string", "description": "the fact body, under 1500 chars" },
                        "expires_in_days": { "type": "integer", "description": "optional, op:save only: forget this fact automatically after N days, for something you know is transient" }
                    },
                    "required": ["op"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "propose_soul_edit",
                "description": "Propose adding/changing a STANDING instruction (how the assistant should always behave) after the user has confirmed a lasting preference more than once. The user must approve; do not assume it is active.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "proposed_text": { "type": "string", "description": "the COMPLETE new SOUL.md text (existing text with your change applied)" },
                        "rationale": { "type": "string", "description": "one sentence: why" }
                    },
                    "required": ["proposed_text", "rationale"]
                }
            }
        }
    ])
}

pub fn handles(name: &str) -> bool {
    matches!(name, "memory" | "propose_soul_edit")
}

/// Human-readable (verb, target) for the timeline (§5.6 plain past-tense).
pub fn describe(name: &str, args: &serde_json::Value) -> (String, String) {
    let entry = args.get("name").and_then(|n| n.as_str()).unwrap_or("").to_string();
    match name {
        "propose_soul_edit" => ("proposed".into(), "a standing instruction".to_string()),
        "memory" => match args.get("op").and_then(|o| o.as_str()).unwrap_or("") {
            "save" => ("remembered".into(), entry),
            "update" => ("updated memory".into(), entry),
            "forget" => ("forgot".into(), entry),
            "read" => ("recalled memory".into(), entry),
            other => (other.into(), entry),
        },
        other => (other.into(), entry),
    }
}

/// `TTL-1`: does this read like something that stops being true soon? A crude
/// phrase/pattern scan, not a classifier — false positives just mean a fact
/// gets a 14-day TTL it didn't strictly need, which is recoverable; false
/// negatives just mean the old always-durable behavior, which is safe too.
fn looks_transient(body: &str) -> bool {
    let lower = body.to_lowercase();
    const MARKERS: &[&str] = &[
        "currently", "right now", "today", "this week", "latest", "at the moment", "for now",
        "is down", "is failing", "is broken",
    ];
    if MARKERS.iter().any(|m| lower.contains(m)) {
        return true;
    }
    // A price: a $ sign anywhere near a digit.
    if lower.contains('$') && lower.chars().any(|c| c.is_ascii_digit()) {
        return true;
    }
    const WEATHER: &[&str] = &["weather", "forecast", "raining", "sunny", "temperature"];
    WEATHER.iter().any(|w| lower.contains(w))
}

fn required<'a>(args: &'a serde_json::Value, key: &str) -> Result<&'a str, String> {
    args.get(key)
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .ok_or_else(|| format!("missing '{key}' argument"))
}

pub async fn execute(
    ctx: &ToolContext<'_>,
    name: &str,
    args: &serde_json::Value,
) -> Result<String, String> {
    match name {
        "memory" => memory_op(ctx, args).await,
        "propose_soul_edit" => propose_soul_edit(ctx, args),
        other => Err(format!("Memory doesn't handle '{other}'.")),
    }
}

/// `DEC-6`: the scope as a decision (`Purpose::MemScope`, a background purpose,
/// so it only ever runs on this computer). The outer `None` means no decision
/// was made and the caller asks the old way; `Some(None)` means the model was
/// asked and is not sure, which leaves the fact unclassified.
async fn decide_scope(
    name: &str,
    description: &str,
    body: &str,
    conversation_id: Option<&str>,
) -> Option<Option<String>> {
    let site = super::decide::sites::scope(name, description, body);
    let opts = super::decide::Opts { conversation_id, run_id: None };
    let verdict = super::decide::ask(&site.as_ask(), super::decide::Purpose::MemScope, opts).await.ok()?;
    let kept = super::decide::sites::scope_from(&verdict);
    let act = if kept.is_some() { super::decide::control::Act::Go } else { super::decide::control::Act::Below };
    super::decide::settle(&verdict, super::decide::Purpose::MemScope, act, opts);
    Some(kept)
}

/// The saved notes nearest in meaning to `f`, closest first, by the vectors the
/// notes already have. Empty when nothing embeds right now.
async fn nearest_notes(mgr: &RuntimeManager, embed_mgr: &EmbedManager, db: &Db, f: &Fact) -> Vec<String> {
    use crate::db::vectors::ScopeSearch;
    // Embedded the way `missing_vector_texts` embeds every note, so the two compare.
    let input = [EmbedInput::document(Some(&f.name), format!("{}\n{}", f.name, f.description))];
    let Some((vectors, space, dim)) = embed_texts_or_none(mgr, embed_mgr, db, &input).await else { return Vec::new() };
    match db.search_vectors("memory", FACTS, &space, dim, &vectors[0], 8) {
        Ok(ScopeSearch::Hits(hits)) => hits.into_iter().map(|h| h.ref_key).collect(),
        _ => Vec::new(),
    }
}

/// `BLF-2` with the decision model (`Purpose::MemRelation`): the closest saved notes,
/// by meaning and by words, are each asked about at once, and what they say decides
/// whether `f` repeats one, adds to it, changes it, or stands apart. A pair the model
/// is not sure of falls to the word rule; when no decision model answers at all, the
/// word rule decides the whole save, as before.
#[allow(clippy::too_many_arguments)]
pub async fn save_decided(
    mgr: &RuntimeManager,
    embed_mgr: &EmbedManager,
    db: &Db,
    mem: &crate::memory::MemoryStore,
    f: &Fact,
    by_user: bool,
    conversation_id: Option<&str>,
) -> Result<crate::memory::belief::Saved, String> {
    use super::decide::{self, control::Act, memcheck, Purpose};
    use crate::memory::belief::{self, Relation};

    let near = nearest_notes(mgr, embed_mgr, db, f).await;
    let candidates = mem.candidates(f, &near);
    if candidates.is_empty() {
        return mem.save_judged(db, f, Vec::new(), by_user);
    }
    let opts = decide::Opts { conversation_id, run_id: None };
    let sites: Vec<decide::sites::SiteAsk> = candidates.iter().map(|old| memcheck::relation_ask(old, f)).collect();
    let asks: Vec<decide::Ask<'_>> = sites.iter().map(decide::sites::SiteAsk::as_ask).collect();
    let verdicts = futures_util::future::join_all(asks.iter().map(|a| decide::ask(a, Purpose::MemRelation, opts))).await;
    if verdicts.iter().all(Result::is_err) {
        return mem.save_checked(db, f, by_user);
    }
    let judged: Vec<(Fact, Relation, bool)> = candidates
        .into_iter()
        .zip(verdicts)
        .map(|(old, verdict)| {
            let decided = verdict.ok().and_then(|v| {
                let r = memcheck::relation_from(&v);
                decide::settle(&v, Purpose::MemRelation, if r.is_some() { Act::Go } else { Act::Below }, opts);
                r
            });
            match decided {
                Some(r) => (old, r, true),
                None => {
                    let r = belief::relation(f, &old);
                    (old, r, false)
                }
            }
        })
        .filter(|(_, r, _)| *r != Relation::Unrelated)
        .collect();
    mem.save_judged(db, f, judged, by_user)
}

/// The scope of a fact: the decision first, then a chat model: the local engine, or the
/// model the chat runs on when the person chose a cloud one and nothing is loaded here.
pub async fn scope_for(
    client: &reqwest::Client,
    endpoint: Option<&crate::cloud::ChatEndpoint>,
    name: &str,
    description: &str,
    body: &str,
    conversation_id: Option<&str>,
) -> Option<String> {
    if let Some(decided) = decide_scope(name, description, body, conversation_id).await {
        return decided;
    }
    match endpoint {
        Some(endpoint) => classify_scope(client, endpoint, name, description, body).await,
        None => None,
    }
}

/// `SCP-1`: one call, right at save time, asking whether a fact applies to every
/// answer or only when its subject comes up. `endpoint` is the local engine when
/// one is loaded, else the model the chat runs on (`TEAM-5`). `None` on any
/// failure (bad response, network hiccup) — the fact is simply left
/// unclassified, which `recall_for` already treats as global (`SCP-2`/`SCP-3`),
/// and the backfill in `recall_for` gets another try at it later.
pub async fn classify_scope(
    client: &reqwest::Client,
    endpoint: &crate::cloud::ChatEndpoint,
    name: &str,
    description: &str,
    body: &str,
) -> Option<String> {
    let prompt = format!(
        "A personal note was just saved:\nname: {name}\ndescription: {description}\ntext: {body}\n\n\
         Does this apply to every response regardless of subject, or only when a specific subject \
         comes up? Answer with exactly one word: global or topical."
    );
    let msgs = vec![serde_json::json!({ "role": "user", "content": prompt })];
    let outcome = crate::cloud::drive_turn(
        client,
        endpoint,
        &msgs,
        &[],
        0.0,
        crate::cloud::Effort::Off,
        &crate::runtime::proxy::CancelFlag::new(),
        |_| {},
    )
    .await
    .ok()?;
    let crate::runtime::proxy::TurnOutcome::Final { content, .. } = outcome else {
        return None;
    };
    let lower = content.to_lowercase();
    if lower.contains("topical") {
        Some("topical".to_string())
    } else if lower.contains("global") {
        Some("global".to_string())
    } else {
        None
    }
}

async fn memory_op(ctx: &ToolContext<'_>, args: &serde_json::Value) -> Result<String, String> {
    let op = required(args, "op")?;
    let mem = ctx.memory;

    // AUT-1: `read` changes nothing and is always allowed. Anything that writes
    // obeys the `facts` rung.
    //
    // v1 implements `auto` and `off` fully. `ask` falls back to refusing the
    // write: a fact-as-proposal has no review UI, so accepting one would be
    // impossible and the proposal would sit pending forever. The Autonomy card
    // therefore offers facts only Auto-with-undo or Off.
    if op != "read" && autonomy_gate(ctx.db, "facts") != Rung::Auto {
        return Err(
            "saving memories is turned off — carry on and mention what you'd have remembered".into(),
        );
    }

    // `TEAM-5`: another persona's entries are not this chat's to read, change or forget,
    // the same as they are left out of its index. Such a name reads as no memory at all.
    let mine = crate::agent::leader::memory_persona(ctx.db, ctx.conversation_id);
    let hidden = |name: &str| mem.read(name).is_some_and(|f| !f.shown_to(mine.as_deref()));

    match op {
        "save" => {
            let name = required(args, "name")?;
            let description = required(args, "description")?;
            let text = required(args, "text")?;
            if hidden(name) {
                return Err(format!("the name {name} is taken; save it under another name"));
            }
            let kind = args
                .get("type")
                .and_then(|t| t.as_str())
                .filter(|t| !t.trim().is_empty())
                .unwrap_or("fact");
            if kind == crate::memory::intention::KIND {
                return save_intention(ctx, name, description, text, args);
            }
            // The local model when one is loaded; otherwise the model this chat runs on,
            // which the person chose (`TEAM-5`: whether it is about them everywhere decides
            // whose it is, so it is asked rather than left open).
            let scope = scope_for(
                ctx.client,
                Some(ctx.local_endpoint.unwrap_or(ctx.endpoint)),
                name,
                description,
                text,
                Some(ctx.conversation_id),
            )
            .await;

            // TTL-1: an explicit expiry from the model wins. Otherwise, a body
            // that reads as transient gets a 14-day default rather than living
            // forever — a wrong TTL is recoverable (`.trash/`), a fact nobody
            // ever revisits is not.
            let explicit_days = args.get("expires_in_days").and_then(|v| v.as_i64());
            let (expires_at, ttl_note) = match explicit_days {
                Some(n) if n > 0 => (Some(crate::memory::expiry_date(n)), String::new()),
                _ if looks_transient(text) => (
                    Some(crate::memory::expiry_date(14)),
                    " I'll let it go in 14 days since it read as temporary.".to_string(),
                ),
                _ => (None, String::new()),
            };

            // `TEAM-5`: what a persona learns is its own, except what is true of the
            // person everywhere. A persona that does not remember keeps nothing.
            let about_person = matches!(kind, "fact" | "preference") && scope.as_deref() != Some("topical");
            let persona = match crate::agent::leader::keep(ctx.db, ctx.conversation_id, about_person) {
                Keep::Shared => None,
                Keep::Persona(id) => Some(id),
                Keep::Nowhere => {
                    return Ok("This persona does not keep memory across chats, so nothing was saved. If it is about the user in general, say it plainly and the user can ask for it to be remembered.".to_string());
                }
            };

            // `BLF-2`: held against what is believed already. A turn the person is in
            // makes them the newer source; an unattended run does not.
            let saved = save_decided(
                ctx.mgr,
                ctx.embed_mgr,
                ctx.db,
                mem,
                &Fact {
                    name: name.to_string(),
                    description: description.to_string(),
                    kind: kind.to_string(),
                    source_conversation: Some(ctx.conversation_id.to_string()),
                    body: text.to_string(),
                    scope,
                    expires_at,
                    // `PRJ-8`: a memory saved inside a project belongs to it.
                    // Nothing is asked of the model — the tag follows from
                    // where the turn is happening, the same way the working
                    // folder does.
                    project: project_of(ctx),
                    persona,
                    origin: outside_origin(ctx),
                    ..Default::default()
                },
                !ctx.headless,
                Some(ctx.conversation_id),
            )
            .await?;
            // Where it ended up: an answer that replaces a shared one is shared, too.
            let own = mem.read(&saved.name).is_some_and(|f| f.persona.is_some());
            let where_note = if own {
                " It is in your index in every chat you lead."
            } else if project_of(ctx).is_some() {
                " It is in your index in every chat in this project."
            } else {
                " It is now in your index in every conversation."
            };
            Ok(match saved.outcome {
                Outcome::New => {
                    announce(ctx, "save", &saved.name, description, "");
                    format!("Saved memory \"{}\".{where_note}{ttl_note}", saved.name)
                }
                Outcome::Merged(old) => {
                    announce(ctx, "merge", &old, description, "");
                    format!("\"{old}\" already says this, so nothing new was written; this chat is noted as another source.")
                }
                Outcome::Replaced(old) => {
                    announce(ctx, "replace", &saved.name, description, &old);
                    format!(
                        "Saved memory \"{}\". It replaces \"{old}\", which is kept as an earlier version.{where_note}{ttl_note}",
                        saved.name
                    )
                }
                Outcome::Contested(old) => {
                    announce(ctx, "contest", &saved.name, description, &old);
                    format!(
                        "Saved memory \"{}\", but it disagrees with \"{old}\". Both are marked unsure until the user decides; do not pick one yourself.{ttl_note}",
                        saved.name
                    )
                }
            })
        }
        "update" | "forget" | "read" if hidden(required(args, "name")?) => {
            Err(format!("no memory named {}", required(args, "name")?))
        }
        "update" => {
            let name = required(args, "name")?;
            let text = required(args, "text")?;
            let description = args.get("description").and_then(|d| d.as_str());
            mem.update(ctx.db, name, description, text)?;
            if outside_origin(ctx).is_some() {
                let _ = mem.set_outside(name, true);
            }
            let entry = mem.read(name);
            let description = description
                .map(str::to_string)
                .or_else(|| entry.map(|f| f.description))
                .unwrap_or_default();
            announce(ctx, "update", name, &description, "");
            Ok(format!("Updated \"{name}\"."))
        }
        "forget" => {
            let name = required(args, "name")?;
            let description = mem.read(name).map(|f| f.description).unwrap_or_default();
            // The returned trash filename is the token that undoes this forget.
            let token = mem.forget(ctx.db, name)?;
            announce(ctx, "forget", name, &description, &token);
            Ok(format!("Forgot \"{name}\"."))
        }
        "read" => {
            let name = required(args, "name")?;
            let fact = mem.read(name).ok_or_else(|| format!("no memory named {name}"))?;
            // Reading changes nothing, so no toast — but it is still part of the
            // record the user can audit (MEM-6).
            let _ = ctx
                .db
                .log_activity(Some(ctx.conversation_id), "memory", &format!("read {name}"));
            Ok(fact.body)
        }
        other => Err(format!(
            "unknown op '{other}' — use save, update, forget, or read"
        )),
    }
}

/// `INT-1`: something to remind the user of when its trigger comes up. It is
/// not held against what is believed (a reminder is not a belief) and it has no
/// scope to ask for; a trigger that is a time is sent to the schedule.
fn save_intention(ctx: &ToolContext<'_>, name: &str, description: &str, text: &str, args: &serde_json::Value) -> Result<String, String> {
    let saved = ctx.memory.save_intention(
        ctx.db,
        &Fact {
            name: name.to_string(),
            description: description.to_string(),
            body: text.to_string(),
            source_conversation: Some(ctx.conversation_id.to_string()),
            trigger: Some(required(args, "trigger")?.to_string()),
            origin: outside_origin(ctx),
            ..Default::default()
        },
    )?;
    announce(ctx, "save", &saved, description, "");
    Ok(format!("Saved a reminder \"{saved}\". I will tell the user once, when its trigger comes up."))
}

/// `VLT-14`: the `origin` for what is saved now: `outside` when this turn has read
/// outside content (a page, a mail, an app's answer). The save still happens; the
/// person keeps it or drops it.
fn outside_origin(ctx: &ToolContext<'_>) -> Option<String> {
    super::untrusted::read_outside(ctx.conversation_id).then(|| crate::memory::OUTSIDE_ORIGIN.to_string())
}

/// Every self-write is visible: a timeline event the UI turns into an undoable
/// toast, plus a line in the activity log the user can audit later. `undo_token`
/// carries the trash filename for a `forget`, so its Undo restores rather than
/// re-deletes; it is empty for other ops.
fn announce(ctx: &ToolContext<'_>, op: &str, name: &str, description: &str, undo_token: &str) {
    ctx.sink.emit(AgentEvent::MemoryWrite {
        op: op.to_string(),
        name: name.to_string(),
        description: description.to_string(),
        collection: FACTS.to_string(),
        undo_token: undo_token.to_string(),
        // Something was written (a repeat and a forget write nothing new).
        from_outside: matches!(op, "save" | "update" | "replace" | "contest") && outside_origin(ctx).is_some(),
    });
    let _ = ctx
        .db
        .log_activity(Some(ctx.conversation_id), "memory", &format!("{op} {name}"));
}

fn propose_soul_edit(ctx: &ToolContext<'_>, args: &serde_json::Value) -> Result<String, String> {
    let proposed_text = required(args, "proposed_text")?;
    let rationale = required(args, "rationale")?;

    // Reject an over-long proposal now: storing one that `set_soul` will later
    // refuse leaves a card the user can never accept and a badge that never clears.
    if proposed_text.chars().count() > crate::memory::SOUL_CAP {
        return Err(format!(
            "that would make the standing instructions too long (max {} characters) — tighten it first",
            crate::memory::SOUL_CAP
        ));
    }

    let proposal = ctx
        .db
        // The soul is one body of text with no separate summary of its own.
        .add_change_proposal("soul", None, proposed_text, rationale, None)
        .map_err(|e| e.to_string())?;

    ctx.sink.emit(AgentEvent::Proposal {
        id: proposal.id.clone(),
        target: "soul".to_string(),
        rationale: rationale.to_string(),
    });
    let _ = ctx.db.log_activity(
        Some(ctx.conversation_id),
        "memory",
        &format!("proposed a standing instruction: {rationale}"),
    );

    Ok("Proposed. The user will review it; continue without assuming it's active.".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_memory_tool_offers_intentions_with_a_trigger() {
        let specs = tool_specs();
        let props = &specs[0]["function"]["parameters"]["properties"];
        assert!(props["type"]["enum"].as_array().unwrap().iter().any(|t| t == "intention"));
        assert!(props["trigger"]["description"].as_str().unwrap().contains("harness"), "a time goes to the schedule");
    }

    #[test]
    fn transient_markers_are_caught() {
        assert!(looks_transient("The build is currently failing on main."));
        assert!(looks_transient("Right now I'm working from the coffee shop."));
        assert!(looks_transient("The flight costs $340 today."));
        assert!(looks_transient("The forecast says it'll be raining all week."));
        assert!(looks_transient("The deploy is down again."));
    }

    #[test]
    fn durable_facts_are_not_flagged() {
        assert!(!looks_transient("Prefers metric units for all measurements."));
        assert!(!looks_transient("Lives in Berlin and works remotely."));
        assert!(!looks_transient("The project uses SQLite for local storage."));
    }
}
