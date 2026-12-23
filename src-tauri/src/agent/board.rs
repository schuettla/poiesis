//! `OVR-5`: what the control center's cards show, for many sessions in one call.
//!
//! Everything here is read from what a session already saved. What a session does right now
//! (running, asking, waiting) is the window's to say: it holds the live runs.

use serde::Serialize;

use crate::db::Db;
use crate::engines::run::{CheckState, Evidence};

/// A plan nobody answered for this long is no longer put in front of the person.
const PLAN_DAYS: i64 = 7;
const LINE: usize = 200;
const ASKED: usize = 600;

/// An agent app that worked for the session.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct App {
    pub id: String,
    pub name: String,
    /// The file in `public/agent-logos/`, when the catalog has one.
    pub logo: Option<String>,
}

/// What Poiesis saw of the project's check after the last helper that changed files.
#[derive(Debug, Clone, Serialize)]
pub struct Check {
    pub text: String,
    pub ok: bool,
}

#[derive(Debug, Clone, Default, Serialize)]
pub struct Card {
    pub id: String,
    /// The person's last message.
    pub asked: String,
    /// The start of the last answer.
    pub line: String,
    pub stop_reason: Option<String>,
    pub model: Option<String>,
    pub finished_at: Option<i64>,
    pub plan_done: usize,
    pub plan_total: usize,
    pub plan_waits: bool,
    pub helpers: usize,
    pub apps: Vec<App>,
    pub made: usize,
    pub files: usize,
    /// The runs of the session added up, as Session details counts them.
    pub working_ms: i64,
    /// The session and its helpers at list prices. `None` when no price is known.
    pub cost_usd: Option<f64>,
    pub check: Option<Check>,
}

fn clip(text: &str, most: usize) -> String {
    let squeezed = text.split_whitespace().collect::<Vec<_>>().join(" ");
    match squeezed.char_indices().nth(most) {
        Some((at, _)) => format!("{}…", &squeezed[..at]),
        None => squeezed,
    }
}

/// The first words of an answer, without the marks of its Markdown.
fn first_line(answer: &str) -> String {
    let line = answer
        .lines()
        .map(|l| l.trim().trim_start_matches(['#', '>', '-', '*', ' ']))
        .find(|l| !l.is_empty())
        .unwrap_or_default();
    clip(&line.replace("**", "").replace('`', ""), LINE)
}

fn card(db: &Db, id: &str) -> Option<Card> {
    let conversation = db.get_conversation(id).ok().flatten()?;
    let said = db.board_messages(&conversation.id).ok()?;
    let helpers = db.helper_chats(id).unwrap_or_default();
    let chats: Vec<&str> = std::iter::once(id).chain(helpers.iter().map(|(chat, _)| chat.as_str())).collect();

    let plan: serde_json::Value = said.plan_json.as_deref().and_then(|p| serde_json::from_str(p).ok()).unwrap_or_default();
    let items = plan["items"].as_array().map(Vec::as_slice).unwrap_or_default();
    let state = |want: &str| items.iter().filter(|i| i["status"] == want).count();

    let mut usage = Vec::new();
    for chat in &chats {
        usage.extend(db.usage_rows_in(chat).unwrap_or_default());
    }
    let began = said.answer_began.unwrap_or(0);
    let runs = db.board_runs(id, began).unwrap_or_default();
    let finished_at = runs.ended_at.max(said.answer_began);
    let apps = runs
        .apps
        .into_iter()
        .map(|(id, name)| App { logo: crate::engines::catalog::find(&id).and_then(|e| e.logo.clone()), id, name })
        .collect();
    let check = runs
        .evidence
        .iter()
        .rev()
        .filter_map(|json| serde_json::from_str::<Evidence>(json).ok())
        .find(|e| e.state != CheckState::None)
        .map(|e| Check { text: e.line(), ok: !e.unproven() });

    Some(Card {
        id: id.to_string(),
        asked: clip(&said.asked, ASKED),
        line: first_line(&said.answer),
        stop_reason: said.stop_reason.filter(|r| r != "completed"),
        model: said.model,
        finished_at,
        plan_done: state("done"),
        plan_total: items.len() - state("dropped"),
        plan_waits: said.plan_is_last && plan["awaiting_approval"] == true,
        helpers: helpers.len(),
        apps,
        made: db.session_artifacts(id).map(|a| a.len()).unwrap_or(0),
        files: super::changes::session_change_set(db, id).files.len(),
        working_ms: db.run_time_ms(id).unwrap_or(0),
        cost_usd: super::inspect::cost_of(&usage),
        check,
    })
}

/// The cards of these sessions, and of every session whose plan waits for "Go ahead", which the
/// window cannot know of a chat it has not opened.
pub fn cards(db: &Db, ids: &[String]) -> Vec<Card> {
    let since = crate::db::now_ms() - PLAN_DAYS * 24 * 60 * 60 * 1000;
    let mut all: Vec<String> = ids.to_vec();
    for id in db.chats_with_waiting_plan(since).unwrap_or_default() {
        if !all.contains(&id) {
            all.push(id);
        }
    }
    all.iter().filter_map(|id| card(db, id)).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::NewMessage;

    fn say(db: &Db, chat: &str, role: &str, content: &str) -> String {
        let message = NewMessage {
            role: role.into(),
            content: content.into(),
            model_name: (role == "assistant").then(|| "m-1".to_string()),
            model_provenance: None,
            steps_json: None,
            attachments: Vec::new(),
        };
        db.append_message(chat, &message).unwrap().id
    }

    /// `OVR-5`: one call, every value a card shows.
    #[test]
    fn a_card_holds_what_the_session_saved() {
        let db = Db::open_in_memory().unwrap();
        let chat = db.create_conversation("Opening", None, false).unwrap().id;
        let child = db.create_conversation("child", None, false).unwrap().id;
        db.add_artifact(Some(&child), "Menu", "markdown", "# Menu", None).unwrap();
        say(&db, &chat, "user", "Prepare the opening.");
        let answer = say(&db, &chat, "assistant", "## Done\n\nThe **menu** is ready.");
        db.create_subagent_run("r1", &chat, None, &child, "general", "t").unwrap();
        db.set_subagent_evidence("r1", r#"{"changed":1,"check":"cargo test","state":"failed","left":[]}"#).unwrap();
        db.set_message_plan(
            &answer,
            r#"{"items":[{"text":"a","status":"done"},{"text":"b","status":"todo"},{"text":"c","status":"dropped"}],"awaiting_approval":true}"#,
        )
        .unwrap();

        let cards = cards(&db, std::slice::from_ref(&chat));
        assert_eq!(cards.len(), 1);
        let c = &cards[0];
        assert_eq!((c.asked.as_str(), c.line.as_str(), c.model.as_deref()), ("Prepare the opening.", "Done", Some("m-1")));
        assert_eq!((c.plan_done, c.plan_total, c.plan_waits), (1, 2, true));
        assert_eq!((c.helpers, c.made, c.files), (1, 1, 0));
        assert!(!c.check.as_ref().unwrap().ok);
    }

    /// The time on the card is when the work ended, not when the answer was begun, and the check
    /// is the last turn's own.
    #[test]
    fn a_card_dates_the_end_and_drops_an_older_check() {
        let db = Db::open_in_memory().unwrap();
        let chat = db.create_conversation("Long", None, false).unwrap().id;
        let child = db.create_conversation("child", None, false).unwrap().id;
        let first = say(&db, &chat, "assistant", "First.");
        db.exec_for_tests("UPDATE messages SET created_at = 1000 WHERE id = ?1", &[&first]);
        db.create_subagent_run("r1", &chat, None, &child, "general", "t").unwrap();
        db.set_subagent_evidence("r1", r#"{"changed":1,"check":"cargo test","state":"failed","left":[]}"#).unwrap();
        db.exec_for_tests("UPDATE subagent_runs SET started_at = 1100, ended_at = 9000 WHERE id = ?1", &[&"r1".to_string()]);
        for (kind, at) in [("prompt", 1000), ("stop", 5000), ("decision", 8000)] {
            db.append_session_event(&chat, Some("run"), kind, &serde_json::json!({})).unwrap();
            db.exec_for_tests(&format!("UPDATE session_events SET created_at = {at} WHERE kind = ?1"), &[&kind.to_string()]);
        }
        let c = &cards(&db, std::slice::from_ref(&chat))[0];
        assert_eq!((c.finished_at, c.working_ms), (Some(9000), 4000));
        assert!(c.check.is_some());

        let second = say(&db, &chat, "assistant", "Second.");
        db.exec_for_tests("UPDATE messages SET created_at = 10000 WHERE id = ?1", &[&second]);
        let c = &cards(&db, std::slice::from_ref(&chat))[0];
        assert!(c.check.is_none(), "the check was of the turn before");
        assert_eq!(c.finished_at, Some(10000));
    }

    /// `OVR-5`: fifty sessions, each with helpers and changed files, in one call. Run by hand:
    /// `cargo test --lib -- --ignored --nocapture fifty_sessions`.
    #[test]
    #[ignore = "a measurement, not a check"]
    fn fifty_sessions_in_one_call() {
        let db = Db::open_in_memory().unwrap();
        let base = std::env::temp_dir().join(format!("poiesis_board_{}", uuid::Uuid::new_v4().simple()));
        let (root, data) = (base.join("work"), base.join("data"));
        std::fs::create_dir_all(&root).unwrap();
        let text: String = (0..500).map(|i| format!("line {i}\n")).collect();
        let ids: Vec<String> = (0..50)
            .map(|n| {
                let chat = db.create_conversation("c", None, false).unwrap().id;
                db.set_conversation_folder(&chat, Some(&root.to_string_lossy())).unwrap();
                say(&db, &chat, "user", "Do it.");
                say(&db, &chat, "assistant", "Done.");
                for f in 0..20 {
                    let file = root.join(format!("{n}_{f}.txt"));
                    std::fs::write(&file, &text).unwrap();
                    crate::agent::trash::record(&db, &data, &chat, "edit", &file, None);
                    std::fs::write(&file, text.replace("line 250", "changed")).unwrap();
                }
                chat
            })
            .collect();
        let started = std::time::Instant::now();
        assert_eq!(cards(&db, &ids).len(), 50);
        eprintln!("50 sessions with 1000 changed files: {:?}", started.elapsed());
        std::fs::remove_dir_all(base).ok();
    }

    /// A waiting plan is found without the window naming its chat, until something follows it.
    #[test]
    fn a_waiting_plan_is_listed_on_its_own() {
        let db = Db::open_in_memory().unwrap();
        let chat = db.create_conversation("Plan", None, false).unwrap().id;
        say(&db, &chat, "user", "Do it.");
        let answer = say(&db, &chat, "assistant", "Here is my plan.");
        db.set_message_plan(&answer, r#"{"items":[],"awaiting_approval":true}"#).unwrap();
        assert_eq!(cards(&db, &[]).iter().map(|c| c.id.clone()).collect::<Vec<_>>(), vec![chat.clone()]);

        say(&db, &chat, "user", "No, something else.");
        assert!(cards(&db, &[]).is_empty());
    }
}
