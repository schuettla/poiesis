//! Conversation, message, and settings commands (Phase 2, CHT-3/CHT-4).

use tauri::State;

use crate::cloud::{drive_turn, ChatEndpoint};
use crate::commands::agent::{build_remote_endpoint, ChatTarget};
use crate::db::library::{ArtifactQuery, Page, SessionQuery, SessionRow};
use crate::db::{Artifact, Block, Conversation, Db, Message, MessageHit, NewAttachment, NewMessage};
use crate::runtime::proxy::{CancelFlag, TurnOutcome};
use crate::runtime::RuntimeManager;
use crate::PoiesisError;

type Cmd<T> = Result<T, PoiesisError>;

fn err<E: std::fmt::Display>(e: E) -> PoiesisError {
    PoiesisError::Message(e.to_string())
}

#[tauri::command]
pub fn list_conversations_cmd(db: State<'_, Db>) -> Cmd<Vec<Conversation>> {
    db.list_conversations().map_err(err)
}

#[tauri::command]
pub fn create_conversation_cmd(
    db: State<'_, Db>,
    title: Option<String>,
    model_id: Option<String>,
    workspace: Option<bool>,
) -> Cmd<Conversation> {
    db.create_conversation(
        title.as_deref().unwrap_or("New chat"),
        model_id.as_deref(),
        workspace.unwrap_or(false),
    )
    .map_err(err)
}

#[tauri::command]
pub fn set_conversation_workspace_cmd(
    db: State<'_, Db>,
    id: String,
    workspace: bool,
) -> Cmd<()> {
    db.set_conversation_workspace(&id, workspace).map_err(err)
}

/// `PICK-3`: the model this chat goes on with. `None` is not decided: the default, or
/// Auto, says which.
#[tauri::command]
pub fn set_conversation_model_cmd(db: State<'_, Db>, id: String, model_id: Option<String>) -> Cmd<()> {
    db.set_conversation_model(&id, model_id.as_deref()).map_err(err)
}

#[tauri::command]
pub fn rename_conversation_cmd(db: State<'_, Db>, id: String, title: String) -> Cmd<()> {
    db.rename_conversation(&id, &title).map_err(err)
}

#[tauri::command]
pub fn delete_conversation_cmd(mgr: State<'_, RuntimeManager>, db: State<'_, Db>, id: String) -> Cmd<()> {
    // Collect generated media before the cascade removes the rows that would
    // otherwise be the only record these files ever existed (`FIX-2`).
    let media_dir = mgr.generated_media_dir();
    let candidates: Vec<String> = db
        .list_artifacts(&id)
        .unwrap_or_default()
        .into_iter()
        .filter(|a| matches!(a.kind.as_str(), "image" | "video"))
        .filter(|a| std::path::Path::new(&a.content).starts_with(&media_dir))
        .map(|a| a.content)
        .collect();

    db.delete_conversation(&id).map_err(err)?;

    // `HRN-8`: tool results kept on disk are this conversation's, and nothing
    // else refers to them, so they go with it.
    let _ = std::fs::remove_dir_all(mgr.app_data_dir().join("results").join(&id));

    for path in candidates {
        let still_referenced = db.is_known_attachment(&path).unwrap_or(true)
            || db.is_known_artifact_content(&path).unwrap_or(true);
        if !still_referenced {
            let _ = std::fs::remove_file(&path);
        }
    }
    Ok(())
}

#[tauri::command]
pub fn list_messages_cmd(db: State<'_, Db>, conversation_id: String) -> Cmd<Vec<Message>> {
    db.list_messages(&conversation_id).map_err(err)
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub fn append_message_cmd(
    db: State<'_, Db>,
    conversation_id: String,
    role: String,
    content: String,
    model_name: Option<String>,
    model_provenance: Option<String>,
    steps_json: Option<String>,
    attachments: Option<Vec<NewAttachment>>,
    // `VTN-7`: a turn the user spoke, or a reply that will be read out.
    spoken: Option<bool>,
) -> Cmd<Message> {
    let mut saved = db
        .append_message(
            &conversation_id,
            &NewMessage {
                role,
                content,
                model_name,
                model_provenance,
                steps_json,
                attachments: attachments.unwrap_or_default(),
            },
        )
        .map_err(err)?;
    if spoken == Some(true) {
        db.mark_spoken(&saved.id).map_err(err)?;
        saved.spoken = true;
    }
    Ok(saved)
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub fn finalize_message_cmd(
    db: State<'_, Db>,
    id: String,
    content: String,
    steps_json: Option<String>,
    context_json: Option<String>,
    stop_reason: Option<String>,
    // `PLN-UI-5`: the plan the run worked to, so reopening the conversation
    // brings it back with the timeline rather than losing it.
    plan_json: Option<String>,
) -> Cmd<()> {
    db.finalize_message(
        &id,
        &content,
        steps_json.as_deref(),
        context_json.as_deref(),
        stop_reason.as_deref(),
        plan_json.as_deref(),
    )
    .map_err(err)
}

/// `VTN-6`: the user cut a spoken reply off. What is kept is what they heard;
/// the whole reply moves beside the timeline and the row says it was interrupted.
/// Rust finishes a turn before the audio does, so the window calls this after.
/// Returns whether a message was updated.
#[tauri::command]
pub fn set_heard_cmd(db: State<'_, Db>, message_id: String, heard: String) -> Cmd<bool> {
    db.set_message_heard(&message_id, &heard).map_err(err)
}

/// Each word becomes a quoted prefix term, so punctuation the user types
/// (`-`, `:`, `(`) is searched for rather than parsed as FTS5 syntax — which
/// used to fail the whole query and read as "no results".
fn fts_prefix_query(input: &str) -> Option<String> {
    let terms: Vec<String> = input
        .split_whitespace()
        .map(|t| t.replace('"', ""))
        .filter(|t| !t.is_empty())
        .map(|t| format!("\"{t}\"*"))
        .collect();
    (!terms.is_empty()).then(|| terms.join(" "))
}

#[tauri::command]
pub fn search_messages_cmd(db: State<'_, Db>, query: String) -> Cmd<Vec<MessageHit>> {
    match fts_prefix_query(&query) {
        Some(fts) => db.search_messages(&fts, 30).map_err(err),
        None => Ok(Vec::new()),
    }
}

#[cfg(test)]
mod tests {
    use super::fts_prefix_query;

    #[test]
    fn quotes_every_term_as_a_prefix() {
        assert_eq!(fts_prefix_query("  cache  bug "), Some("\"cache\"* \"bug\"*".into()));
        assert_eq!(fts_prefix_query("foo-bar (x):"), Some("\"foo-bar\"* \"(x):\"*".into()));
        assert_eq!(fts_prefix_query("say \"hi\""), Some("\"say\"* \"hi\"*".into()));
        assert_eq!(fts_prefix_query("   "), None);
        assert_eq!(fts_prefix_query("\"\""), None);
    }
}

/// One page of the Library's artifacts. Async, as is the next, so a long search never
/// stalls the window.
#[tauri::command]
pub async fn library_artifacts_cmd(db: State<'_, Db>, query: ArtifactQuery) -> Cmd<Page<Artifact>> {
    db.library_artifacts(&query).map_err(err)
}

/// One page of the Library's chats.
#[tauri::command]
pub async fn library_sessions_cmd(db: State<'_, Db>, query: SessionQuery) -> Cmd<Page<SessionRow>> {
    db.library_sessions(&query, fts_prefix_query(&query.search).as_deref()).map_err(err)
}

#[tauri::command]
pub fn list_artifacts_cmd(db: State<'_, Db>, conversation_id: String) -> Cmd<Vec<crate::db::ListedArtifact>> {
    db.session_artifacts(&conversation_id).map_err(err)
}

#[tauri::command]
pub fn list_all_artifacts_cmd(db: State<'_, Db>) -> Cmd<Vec<Artifact>> {
    db.list_all_artifacts().map_err(err)
}

/// `OVR-5`: the control center's cards, for the sessions the window names and for waiting plans.
/// Off the main thread: it reads changed files of many sessions, again every few seconds.
#[tauri::command(async)]
pub fn session_board_cmd(db: State<'_, Db>, ids: Vec<String>) -> Cmd<Vec<crate::agent::board::Card>> {
    Ok(crate::agent::board::cards(&db, &ids))
}

/// What the Rail's hover card shows for a session, read when the pointer rests on its row.
#[tauri::command]
pub fn session_card_cmd(db: State<'_, Db>, conversation_id: String) -> Cmd<crate::db::SessionCard> {
    db.session_card(&conversation_id).map_err(err)
}

/// `DBG-2`: everything recorded about one chat, for the session details dialog. `full`
/// is the report that is saved to a file. Async so a long log never stalls the window.
#[tauri::command]
pub async fn session_report_cmd(
    app: tauri::AppHandle,
    mgr: State<'_, RuntimeManager>,
    db: State<'_, Db>,
    fleet: State<'_, crate::agent::fleet::Fleet>,
    conversation_id: String,
    full: bool,
) -> Cmd<crate::agent::inspect::SessionReport> {
    let os = sysinfo::System::long_os_version().unwrap_or_else(|| "unknown".into());
    let env = crate::agent::inspect::Env {
        app_version: crate::commands::updater::running_version(&app),
        os,
        data_dir: mgr.app_data_dir().display().to_string(),
    };
    let mut report = crate::agent::inspect::report(&db, &env, &conversation_id, full)
        .map_err(err)?
        .ok_or_else(|| PoiesisError::Message("I can't find that conversation.".into()))?;
    mark_live(&mut report, &fleet);
    Ok(report)
}

/// Which runs in a report are still working: only the live registry knows.
fn mark_live(report: &mut crate::agent::inspect::SessionReport, fleet: &crate::agent::fleet::Fleet) {
    for run in &mut report.runs {
        run.live = run.stop_reason.is_none() && fleet.get(&run.run_id).is_some();
    }
    report.children.iter_mut().for_each(|c| mark_live(c, fleet));
}

/// `DBG-2`: one row of a chat's log, whole.
#[tauri::command]
pub fn session_event_cmd(db: State<'_, Db>, conversation_id: String, seq: i64) -> Cmd<Option<String>> {
    crate::agent::inspect::event(&db, &conversation_id, seq).map_err(err)
}

/// Per chat, how many artifacts it made and files it changed: the Rail's "Has output" filter.
#[tauri::command]
pub fn session_outputs_cmd(db: State<'_, Db>) -> Cmd<std::collections::HashMap<String, (u32, u32)>> {
    db.session_outputs().map_err(err)
}

/// `PAR-11`: per chat, how its newest answer ended, when it did not finish.
#[tauri::command]
pub fn session_outcomes_cmd(db: State<'_, Db>) -> Cmd<std::collections::HashMap<String, String>> {
    db.session_outcomes().map_err(err)
}

#[tauri::command]
pub fn list_blocks_cmd(db: State<'_, Db>, conversation_id: String) -> Cmd<Vec<Block>> {
    db.list_blocks(&conversation_id).map_err(err)
}

#[tauri::command]
pub fn update_block_state_cmd(db: State<'_, Db>, id: String, state_json: String) -> Cmd<()> {
    db.update_block_state(&id, &state_json).map_err(err)
}

/// `UCM-9`: the conversation as Markdown, for the caller to save where the user
/// chooses. Nothing is written here.
#[tauri::command]
pub fn export_conversation_cmd(db: State<'_, Db>, conversation_id: String) -> Cmd<String> {
    let conversation = db
        .get_conversation(&conversation_id)
        .map_err(err)?
        .ok_or_else(|| PoiesisError::Message("I can't find that conversation.".into()))?;
    let messages = db.list_messages(&conversation_id).map_err(err)?;
    Ok(crate::agent::export::markdown(&conversation, &messages))
}

#[tauri::command]
pub fn get_session_state_cmd(db: State<'_, Db>, conversation_id: String) -> Cmd<Option<String>> {
    db.get_session_state(&conversation_id).map_err(err)
}

#[tauri::command]
pub fn set_session_state_cmd(db: State<'_, Db>, conversation_id: String, state_json: String) -> Cmd<()> {
    db.set_session_state(&conversation_id, &state_json).map_err(err)
}

#[tauri::command]
pub fn get_setting_cmd(db: State<'_, Db>, key: String) -> Cmd<Option<String>> {
    db.get_setting(&key).map_err(err)
}

#[tauri::command]
pub fn set_setting_cmd(db: State<'_, Db>, key: String, value: String) -> Cmd<()> {
    db.set_setting(&key, &value).map_err(err)
}

// ---- context compaction (CTX-3) ----

/// Clip a message body for the summarization prompt. Compaction is about the
/// shape of the conversation, not its every word.
fn clip(s: &str, max: usize) -> String {
    let s = s.trim();
    if s.chars().count() <= max {
        return s.to_string();
    }
    s.chars().take(max).collect::<String>() + "…"
}

/// Summarize every message up to and including `upto_message_id` into
/// `conversations.summary`, merging any existing summary, and return the result.
///
/// Runs on the same endpoint the chat uses — a local model summarizes locally.
/// This changes only what is *sent* to the model on later turns: no message is
/// ever deleted, hidden, or altered.
#[tauri::command]
pub async fn compact_conversation_cmd(
    mgr: State<'_, RuntimeManager>,
    db: State<'_, Db>,
    conversation_id: String,
    upto_message_id: String,
    target: Option<ChatTarget>,
    // `UCM-3`: what `/compact <focus>` asked to be kept in particular.
    focus: Option<String>,
) -> Cmd<String> {
    compact_conversation(&mgr, &db, &conversation_id, &upto_message_id, target.unwrap_or_default(), focus.as_deref())
        .await
}

/// The body of `compact_conversation_cmd`, shared with the turn that compacts
/// on its own when history overflows (`HRW-2`).
pub(crate) async fn compact_conversation(
    mgr: &RuntimeManager,
    db: &Db,
    conversation_id: &str,
    upto_message_id: &str,
    target: ChatTarget,
    focus: Option<&str>,
) -> Cmd<String> {
    let endpoint = match build_remote_endpoint(db, &target).map_err(PoiesisError::Message)? {
        Some(ep) => ep,
        None => {
            let Some((base_url, token)) = mgr.engine_endpoint().await else {
                return Err(PoiesisError::Message(
                    "No model is loaded, so older turns can't be summarized.".into(),
                ));
            };
            ChatEndpoint::OpenAi {
                base_url,
                api_key: Some(token),
                model: None,
            }
        }
    };

    let conv = db
        .list_conversations()
        .map_err(err)?
        .into_iter()
        .find(|c| c.id == conversation_id)
        .ok_or_else(|| PoiesisError::Message("That conversation no longer exists.".into()))?;

    let messages = db.list_messages_until(conversation_id, upto_message_id).map_err(err)?;
    if messages.is_empty() {
        return Err(PoiesisError::Message("Nothing to summarize yet.".into()));
    }

    let transcript = messages
        .iter()
        .map(|m| format!("{}: {}", m.role, clip(&m.content, 500)))
        .collect::<Vec<_>>()
        .join("\n");
    let existing = conv.summary.as_deref().unwrap_or("none");

    // In workspace mode the live surface holds the task state, so restating it
    // in the summary would only duplicate (and can contradict) what's on screen.
    let workspace_rule = if conv.workspace {
        "\nThe live workspace surface is authoritative; do not restate its contents."
    } else {
        ""
    };

    let focus_rule = focus
        .map(str::trim)
        .filter(|f| !f.is_empty())
        .map(|f| format!("\nKeep in particular everything about: {f}."))
        .unwrap_or_default();

    let prompt = format!(
        "Summarize this conversation so a colleague can continue it.\n\
         Use exactly these sections, plain text, max 300 words total:\n\
         FACTS: (stable facts, names, numbers)\n\
         DECISIONS: (settled choices)\n\
         OPEN: (unresolved threads, next steps){workspace_rule}{focus_rule}\n\
         Existing summary to merge in:\n{existing}\n\
         Conversation:\n{transcript}"
    );

    let msgs = vec![
        serde_json::json!({
            "role": "system",
            "content": "You compress conversation history. Output ONLY the summary, no preamble.",
        }),
        serde_json::json!({ "role": "user", "content": prompt }),
    ];

    let outcome = drive_turn(&mgr.client, &endpoint, &msgs, &[], 0.2, crate::cloud::Effort::Off, &CancelFlag::new(), |_| {})
        .await
        .map_err(err)?;

    let summary = match outcome {
        TurnOutcome::Final { content, .. } => content.trim().to_string(),
        TurnOutcome::ToolCalls { .. } => {
            return Err(PoiesisError::Message("The model tried to use a tool while summarizing.".into()))
        }
        TurnOutcome::Cancelled => return Err(PoiesisError::Message("Summarizing was cancelled.".into())),
    };
    if summary.is_empty() {
        return Err(PoiesisError::Message("The model returned an empty summary.".into()));
    }

    db.set_conversation_summary(conversation_id, &summary, upto_message_id)
        .map_err(err)?;

    // `CTX-5`: the column above holds only the newest summary, so a second
    // compaction erases the first. The log keeps every one, with the stretch of
    // conversation it stands in for, so "what happened to the beginning of this
    // chat" has an answer that survives being compacted again.
    let previous = conv.summary_upto_message_id.as_deref();
    let covered: Vec<&crate::db::Message> = match previous {
        // Everything after the last boundary, up to this one.
        Some(prev) => messages
            .iter()
            .skip_while(|m| m.id != prev)
            .skip(1)
            .collect(),
        None => messages.iter().collect(),
    };
    crate::agent::log::record_compaction(
        db,
        conversation_id,
        &crate::agent::log::Compaction {
            text: summary.clone(),
            from_message_id: covered.first().map(|m| m.id.clone()),
            upto_message_id: upto_message_id.to_string(),
            replaced: covered.len(),
            merged_earlier: conv.summary.is_some(),
        },
    );
    Ok(summary)
}

/// `CTX-5`: every compaction this conversation has been through, oldest first.
///
/// Read separately from the conversation itself because it is history, not
/// state: the chat list loads on every launch and nothing there needs it.
#[tauri::command]
pub fn conversation_summaries_cmd(
    db: State<'_, Db>,
    conversation_id: String,
) -> Cmd<Vec<CompactionView>> {
    Ok(crate::agent::log::compactions(&db, &conversation_id)
        .into_iter()
        .map(|(at, c)| CompactionView {
            at,
            text: c.text,
            from_message_id: c.from_message_id,
            upto_message_id: c.upto_message_id,
            replaced: c.replaced,
            merged_earlier: c.merged_earlier,
        })
        .collect())
}

/// One compaction as the UI shows it: the summary, when it happened, and how
/// much of the conversation it stands in for.
#[derive(serde::Serialize)]
pub struct CompactionView {
    pub at: i64,
    pub text: String,
    pub from_message_id: Option<String>,
    pub upto_message_id: String,
    pub replaced: usize,
    pub merged_earlier: bool,
}
