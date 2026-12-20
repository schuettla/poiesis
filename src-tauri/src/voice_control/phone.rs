//! Voice control from a phone (Part VI of plans/VOICE_CONTROL_PLAN.md). The phone holds the mic
//! and shows a picture of the window. Hearing, the words and the model stay here, so a phone's
//! words go through the same `VoiceControl::say` as the bar's.
//!
//! There is one session at a time, on a phone or at the computer (`D16`). While a phone has it, the
//! bar's window shows what happens, without a mic.

use std::time::Duration;

use serde::Serialize;
use serde_json::{json, Value};
use tauri::ipc::Channel;
use tauri::{AppHandle, Manager};
use tokio::sync::{mpsc::UnboundedSender, watch};

use super::awake::{self, Awake};
use super::{bar, warm_up, front_of, front_window, turn_model, Said, VoiceControl, EXPERIMENT, LOOK_EVERY};
use crate::agent::desktop;
use crate::agent::fleet::Fleet;
use crate::agent::AgentEvent;
use crate::db::Db;
use crate::permissions::PermissionManager;
use crate::remote::pairing::{self, Sender};
use crate::remote::{session, Gateway};
use crate::runtime::proxy::CancelFlag;
use crate::runtime::RuntimeManager;

/// `Sender.level` of a phone that may use the apps on this computer (`D13`).
pub const LEVEL: &str = "control";
/// What a phone is told when its session is ended from this computer.
pub const ENDED_HERE: &str = "Voice control was ended at the computer.";
/// `D15`: what a phone says to a spoken yes.
const TAP_PLEASE: &str = "Tap the button, please. I don't take a spoken yes.";
/// How long a session stays after the phone's mic stream has gone.
const LINGER: Duration = Duration::from_secs(120);

/// The session a phone holds. Its chat, questions and driver are the fields the bar uses.
pub(super) struct Phone {
    sender: Sender,
    /// What the person said last, for the bar at the computer.
    said: String,
    /// Says why, when the session is ended from this computer.
    ended: watch::Sender<Option<String>>,
    /// Counts the mic streams, so a new one stops the closing of an old one.
    streams: u64,
    _awake: Awake,
}

impl Phone {
    fn new(sender: Sender) -> Self {
        Phone { sender, said: String::new(), ended: watch::channel(None).0, streams: 0, _awake: Awake::hold() }
    }

    /// Listed under the phone, with the desktop on.
    pub(super) fn new_chat(&self, db: &Db) -> Result<String, String> {
        let chat = session::new_conversation(db, &self.sender)?;
        db.set_conversation_desktop_on(&chat, true).map_err(|e| e.to_string())?;
        Ok(chat)
    }
}

/// What the bar at the computer shows of a phone's session (`VC-UI-12`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct From {
    pub label: String,
    pub chat: Option<String>,
    pub said: String,
}

/// Why a phone can't start, apart from the model.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum No {
    Off,
    NotAllowed,
    BarOpen,
    OtherPhone,
    /// The hearing is missing.
    Hearing,
    /// A voice is missing.
    Voice,
    Locked,
}

impl No {
    /// The title and the text on the phone's screen. `computer` is its name.
    fn words(self, computer: &str) -> (String, String) {
        let (title, text) = match self {
            No::Off => ("Voice control is off", "Turn it on in Experiments on your computer.".to_string()),
            No::NotAllowed => (
                "Allow this phone first",
                "On your computer, open Remote and switch on 'May use the apps on this computer'.".to_string(),
            ),
            No::BarOpen => ("In use on your computer", "Voice control is open there. Close its bar first.".to_string()),
            No::OtherPhone => ("In use on another phone", "End voice control there first.".to_string()),
            No::Hearing => ("No hearing yet", "Download the hearing on your computer, in Runtime, Hearing.".to_string()),
            No::Voice => (
                "No voice yet",
                "Download a voice on your computer, in Settings, Voice, or switch off saying answers out loud.".to_string(),
            ),
            No::Locked => {
                return (
                    format!("{computer} is locked"),
                    format!("{computer} is locked. I can't use its apps until you sign in there. A chat works as usual."),
                )
            }
        };
        (title.to_string(), text)
    }
}

/// What has to hold before a model is looked for.
#[derive(Debug, Clone, Copy)]
struct Gates {
    on: bool,
    allowed: bool,
    bar_open: bool,
    other_phone: bool,
    hearing: bool,
    /// Answers are to be said, and there is no voice.
    voice_missing: bool,
}

fn first_no(g: Gates) -> Option<No> {
    [
        (!g.on, No::Off),
        (!g.allowed, No::NotAllowed),
        (g.bar_open, No::BarOpen),
        (g.other_phone, No::OtherPhone),
        (!g.hearing, No::Hearing),
        (g.voice_missing, No::Voice),
    ]
    .into_iter()
    .find_map(|(holds, no)| holds.then_some(no))
}

/// `VC-14`: what `status` tells a phone about voice control. Nothing while the experiment is off.
pub fn offer(db: &Db, sender: &Sender) -> Option<&'static str> {
    crate::experiments::is_on(db, EXPERIMENT).then(|| if sender.level == LEVEL { "on" } else { "ask" })
}

/// `VC-13`: allow a paired phone to use the apps here, or take that away. Only the window calls
/// this: it is not on the phone's list.
pub fn set_level(db: &Db, id: &str, on: bool) -> Result<(), String> {
    let level = if on { LEVEL } else { "chat" };
    pairing::update(db, crate::remote::phone_api::TRANSPORT, id, |s| s.level = level.to_string())
}

/// Where a phone's turn writes, and who it is.
pub struct Line {
    sender: Sender,
    out: UnboundedSender<Value>,
}

impl Line {
    /// The phone and the windows hear each event, and a question is the phone's to answer.
    pub(super) fn channel(&self, app: &AppHandle, chat: &str) -> Channel<AgentEvent> {
        app.state::<Gateway>().tee(chat.to_string(), &self.sender, self.out.clone())
    }

    /// A turn with a model starts: it is noted, and the first words name the chat.
    pub(super) fn note(&self, db: &Db, chat: &str, text: &str) {
        crate::remote::audit(db, chat, &self.sender, "turn", text);
        if db.list_messages(chat).is_ok_and(|m| m.is_empty()) {
            if let Some(title) = session::title_from(text) {
                let _ = db.rename_conversation(chat, &title);
            }
        }
    }
}

impl VoiceControl {
    /// A line to the phone that has the session, which writes into `out` (`VC-19`).
    pub(super) fn line_to(&self, out: UnboundedSender<Value>) -> Option<Line> {
        self.lock().phone.as_ref().map(|p| Line { sender: p.sender.clone(), out })
    }

    /// Whether a phone has the session: the one with this id, or with `None` any.
    pub fn has_phone(&self, id: Option<&str>) -> bool {
        self.lock().phone.as_ref().is_some_and(|p| id.is_none_or(|id| p.sender.id == id))
    }

    /// The chat of this phone's session. A phone sees no other (`VC-16`).
    pub fn phone_chat(&self, id: &str) -> Option<String> {
        let inner = self.lock();
        inner.phone.as_ref().filter(|p| p.sender.id == id)?;
        inner.chat.clone()
    }

    /// Whether the chat is the one a phone works in.
    pub fn is_phone_chat(&self, chat: &str) -> bool {
        let inner = self.lock();
        inner.phone.is_some() && inner.chat.as_deref() == Some(chat)
    }

    /// `VC-15`: whether this question asks for an app in the phone's session. A tap on yes then
    /// counts until voice control is closed (`D14`).
    pub fn app_question(&self, chat: &str, request_id: &str) -> bool {
        let inner = self.lock();
        inner.phone.is_some()
            && inner.chat.as_deref() == Some(chat)
            && inner.asked.iter().any(|a| {
                matches!(a, super::words::Asked::Permission { id, kind } if id == request_id && kind == "desktop")
            })
    }

    /// What the bar at the computer shows while a phone has the session.
    pub(super) fn phone_view_of_bar(&self) -> Option<From> {
        let inner = self.lock();
        inner.phone.as_ref().map(|p| From { label: p.sender.label.clone(), chat: inner.chat.clone(), said: p.said.clone() })
    }

    /// The phone's mic stream began. `None` when it has no session. The receiver says why, when the
    /// session is ended from this computer.
    pub fn voice_began(&self, id: &str) -> Option<(u64, watch::Receiver<Option<String>>)> {
        let mut inner = self.lock();
        let phone = inner.phone.as_mut().filter(|p| p.sender.id == id)?;
        phone.streams += 1;
        Some((phone.streams, phone.ended.subscribe()))
    }

    /// Takes the session away from the phone that has it. With `ended`, it was not the phone that
    /// closed it, so a simple command that runs is stopped too. Gives back its chat.
    fn take_phone(&self, id: Option<&str>, why: Option<&str>) -> Option<Option<String>> {
        let mut inner = self.lock();
        inner.phone.as_ref().filter(|p| id.is_none_or(|id| p.sender.id == id))?;
        let phone = inner.phone.take()?;
        if why.is_none() {
            // What the phone leaves running goes on to its end.
            inner.instant = None;
        }
        phone.ended.send_replace(why.map(str::to_string));
        Some(inner.forget())
    }
}

/// Ends a phone's session: the one of `id`, or with `None` any. `why` is told to the phone and
/// stops what runs for it; without it the phone closed, and a run goes on to its end. The bar's
/// window is not touched.
pub(super) fn end(app: &AppHandle, id: Option<&str>, why: Option<&str>) -> bool {
    let control = app.state::<VoiceControl>();
    if !control.has_phone(id) {
        return false;
    }
    if why.is_some() {
        control.stop(app);
    }
    let Some(chat) = control.take_phone(id, why) else { return false };
    if let Some(chat) = chat {
        let app = app.clone();
        // The yeses last while something runs in the chat, then go (`D14`).
        tauri::async_runtime::spawn(async move {
            while app.state::<Fleet>().chat_busy(&chat) {
                tokio::time::sleep(LOOK_EVERY).await;
            }
            app.state::<PermissionManager>().clear_chat_apps(&chat);
            // Nothing was said: no empty chats pile up.
            let db = app.state::<Db>();
            if db.list_messages(&chat).is_ok_and(|m| m.is_empty()) {
                let _ = db.delete_conversation(&chat);
            }
        });
    }
    true
}

/// Ends a phone's session and takes the bar that showed it off the screen.
pub fn drop_session(app: &AppHandle, id: Option<&str>, why: Option<&str>) -> bool {
    if !end(app, id, why) {
        return false;
    }
    let control = app.state::<VoiceControl>();
    if !control.is_open() {
        bar::close(app);
    }
    control.tell(app, false);
    true
}

/// The phone has no mic stream, or none yet: the session closes after a while, unless one opens
/// or something still runs.
pub fn voice_gone(app: &AppHandle, id: &str, stream: u64) {
    let (app, id) = (app.clone(), id.to_string());
    tauri::async_runtime::spawn(async move {
        let control = app.state::<VoiceControl>();
        loop {
            tokio::time::sleep(LINGER).await;
            let busy = {
                let inner = control.lock();
                if !inner.phone.as_ref().is_some_and(|p| p.sender.id == id && p.streams == stream) {
                    return;
                }
                inner.chat.as_deref().is_some_and(|chat| app.state::<Fleet>().chat_busy(chat))
            };
            if !busy {
                drop_session(&app, Some(&id), None);
                return;
            }
        }
    });
}

/// `control_open` (`VC-14`): checks, makes the chat and shows the bar at the computer.
pub async fn open(app: &AppHandle, sender: Sender) -> Result<Value, String> {
    let control = app.state::<VoiceControl>();
    let (db, mgr) = (app.state::<Db>(), app.state::<RuntimeManager>());
    let computer = crate::remote::phone_api::desktop_name();
    let refused = |title: String, text: String| Ok(json!({ "ready": false, "title": title, "text": text }));
    let say_no = |no: No| {
        let (title, text) = no.words(&computer);
        refused(title, text)
    };

    let speak = db.get_setting(super::SPEAK_KEY).ok().flatten().is_some_and(|v| v == "on");
    let gates = Gates {
        on: crate::experiments::is_on(&db, EXPERIMENT),
        allowed: sender.level == LEVEL,
        bar_open: control.is_open(),
        other_phone: control.has_phone(None) && !control.has_phone(Some(&sender.id)),
        hearing: crate::commands::voice::hearing_installed(&mgr),
        voice_missing: speak && !crate::commands::voice::voice_installed(&mgr),
    };
    if let Some(no) = first_no(gates) {
        return say_no(no);
    }
    if let Err(problem) = turn_model(app).await {
        let title = if problem.kind == "tier" { "This model can't use apps" } else { "No model" };
        return refused(title.to_string(), problem.text);
    }
    if awake::is_locked() {
        return say_no(No::Locked);
    }

    // The same phone coming back goes on in the same chat, with the same yeses.
    let (driver, streams) = {
        let mut inner = control.lock();
        match inner.phone.as_mut().filter(|p| p.sender.id == sender.id) {
            Some(phone) => phone.streams += 1,
            None => {
                if inner.open || inner.phone.is_some() {
                    drop(inner);
                    return say_no(No::BarOpen);
                }
                inner.forget();
                inner.phone = Some(Phone::new(sender.clone()));
            }
        }
        (inner.driver.clone(), inner.phone.as_ref().map_or(0, |p| p.streams))
    };
    // It closes again unless the mic opens (`VC-15`, 9).
    voice_gone(app, &sender.id, streams);
    // A voice conversation in the main window ends: there is one live session for both.
    app.state::<crate::runtime::voice_session::VoiceSessions>().replace(None);
    let chat = control.chat_for(&db, "")?.ok_or(ENDED_HERE)?;
    app.state::<Gateway>().open_chat(crate::remote::phone_api::TRANSPORT, &sender.id, &chat)?;

    // A window must not be built on an async thread.
    let shown = app.clone();
    let _ = tauri::async_runtime::spawn_blocking(move || bar::open(&shown).map_err(|e| eprintln!("voice control: {e}"))).await;
    control.tell(app, false);
    warm_up(app, driver);
    Ok(json!({ "ready": true, "conversation_id": chat, "speak": speak }))
}

/// `control_say` (`VC-15`): the phone's words. Returns when what they started is over.
pub async fn say(app: &AppHandle, sender: Sender, text: String, out: UnboundedSender<Value>) -> Result<(), String> {
    let control = app.state::<VoiceControl>();
    let db = app.state::<Db>();
    if !control.has_phone(Some(&sender.id)) {
        return Err(ENDED_HERE.into());
    }
    if awake::is_locked() {
        return Err(No::Locked.words(&crate::remote::phone_api::desktop_name()).1);
    }
    let chat = control.chat_for(&db, &text)?.ok_or(ENDED_HERE)?;
    // The phone's Stop and its answers are about its active chat.
    app.state::<Gateway>().open_chat(crate::remote::phone_api::TRANSPORT, &sender.id, &chat)?;
    let _ = out.send(json!({ "type": "chat", "conversation_id": chat }));
    if let Some(phone) = control.lock().phone.as_mut() {
        phone.said = text.trim().to_string();
    }
    control.tell(app, false);

    let line = Line { sender, out: out.clone() };
    let came = control.say(app, text, Some(&line)).await.map_err(|p| p.text)?;
    let told = match came {
        Said::Steered => json!({ "type": "steered" }),
        Said::Stopped => json!({ "type": "stopped" }),
        Said::NeedsClick => json!({ "type": "remote_notice", "text": TAP_PLEASE }),
        Said::Started | Said::Answered => return Ok(()),
    };
    let _ = out.send(told);
    Ok(())
}

/// Whether a fresh look may be taken: nothing works, and the app has its yes.
fn may_look(fleet: &Fleet, perms: &PermissionManager, chat: &str, app_key: &str) -> bool {
    !fleet.chat_busy(chat) && !desktop::in_use() && perms.chat_app_allowed(chat, app_key)
}

/// A new picture of the window I last worked in, so also a model that can't see gives the phone
/// one. It goes through `desktop::call`, with all its guards.
async fn look_again(app: &AppHandle, chat: &str) {
    let worked = desktop::panel_of(chat).and_then(|p| p.window);
    let found = tauri::async_runtime::spawn_blocking(move || worked.and_then(front_of).or_else(front_window)).await;
    let Some(front) = found.ok().flatten() else { return };
    let (db, fleet) = (app.state::<Db>(), app.state::<Fleet>());
    let perms = app.state::<PermissionManager>();
    if !may_look(&fleet, &perms, chat, &front.key) {
        return;
    }
    // The next words wait while it looks.
    let Some(_turn) = fleet.enter_chat(chat, true) else { return };
    // The picture goes into the panel; nobody listens to the rest.
    let sink = crate::agent::run::AgentEventSink::new(Channel::new(|_| Ok(())));
    let cancel = CancelFlag::new();
    let env = desktop::Env {
        db: &db,
        perms: &perms,
        sink: &sink,
        cancel: &cancel,
        conversation_id: chat,
        run_id: "voice-look",
        call_id: "voice_look",
        headless: false,
        remote: true,
        phone: true,
        on: desktop::switched_on(&db, chat),
        own: std::process::id(),
        patience: desktop::PATIENCE,
        front: None,
        quick: true,
    };
    let runtimes = app.state::<RuntimeManager>().runtimes_dir();
    let data_dir = app.path().app_data_dir().unwrap_or_default();
    let driver = app.state::<VoiceControl>().lock().driver.clone();
    let mut run = desktop::DesktopRun::default();
    let args = json!({ "pid": front.pid, "window_id": front.window_id });
    if let Err(e) = desktop::call(&env, &mut run, driver.pool(), &runtimes, &data_dir, "get_window_state", &args, true).await {
        eprintln!("voice control: {e}");
    }
}

/// What the phone is shown of the chat's window: the newest picture, or nothing.
fn picture_of(chat: &str) -> Value {
    let shown = desktop::panel_of(chat).and_then(|panel| {
        let path = std::path::PathBuf::from(panel.picture?);
        let url = crate::agent::views::data_url(&path).ok()?;
        let (width, height) = image::image_dimensions(&path).ok()?;
        Some(json!({ "app": panel.app, "title": panel.title, "picture": url, "width": width, "height": height }))
    });
    shown.unwrap_or_else(|| json!({}))
}

/// `control_view` (`VC-16`). It takes no path: only the phone's own session has a picture.
pub async fn view(app: &AppHandle, id: &str, fresh: bool) -> Result<Value, String> {
    let chat = app.state::<VoiceControl>().phone_chat(id).ok_or(ENDED_HERE)?;
    if fresh {
        look_again(app, &chat).await;
    }
    Ok(tauri::async_runtime::spawn_blocking(move || picture_of(&chat)).await.unwrap_or_else(|_| json!({})))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn phone(id: &str, level: &str) -> Sender {
        Sender {
            transport: "phone".into(),
            id: id.into(),
            label: "S23".into(),
            paired_at: 1,
            last_seen: 1,
            level: level.into(),
            conversation_id: None,
        }
    }

    fn in_session(chat: &str) -> VoiceControl {
        let control = VoiceControl::default();
        let mut inner = control.lock();
        inner.phone = Some(Phone::new(phone("k1", LEVEL)));
        inner.chat = Some(chat.into());
        drop(inner);
        control
    }

    #[test]
    fn a_phone_cannot_raise_its_own_level() {
        for name in remote_proto::CALLS.iter().chain(remote_proto::STREAMS) {
            assert!(!name.contains("level") && !name.contains("set_control"), "{name}");
        }
        assert!(!remote_proto::is_allowed("remote_set_control_cmd"));
    }

    #[test]
    fn a_phone_paired_again_starts_without_control() {
        let db = Db::open_in_memory().unwrap();
        let codes = pairing::Codes::default();
        let pair = |codes: &pairing::Codes| {
            let code = codes.issue(0).code;
            crate::remote::pair_sender(&db, codes, true, "phone", "k1", "S23", &code, 1).unwrap()
        };
        assert_eq!(pair(&codes).level, "chat");
        set_level(&db, "k1", true).unwrap();
        assert_eq!(pairing::find(&db, "phone", "k1").unwrap().level, LEVEL);
        assert_eq!(pair(&codes).level, "chat");
        assert_eq!(pairing::find(&db, "phone", "k1").unwrap().level, "chat");
    }

    #[test]
    fn taking_the_right_away_stops_the_run() {
        let (control, fleet) = (in_session("c"), Fleet::new());
        let run = fleet.open("c", CancelFlag::new(), None, 0, false);
        assert_eq!(control.take_phone(Some("k2"), Some(ENDED_HERE)), None, "another phone's session stays");
        let ended = control.voice_began("k1").unwrap().1;
        assert_eq!(control.take_phone(Some("k1"), Some(ENDED_HERE)), Some(Some("c".into())));
        assert_eq!(ended.borrow().as_deref(), Some(ENDED_HERE), "the phone's mic stream is told");
        assert!(crate::voice_control::stop_now(&fleet, "c"));
        assert!(run.cancel.is_cancelled());
        assert!(!control.has_phone(None));
        assert_eq!(control.chat(), None);
    }

    #[test]
    fn the_button_needs_the_experiment() {
        let db = Db::open_in_memory().unwrap();
        assert_eq!(offer(&db, &phone("k1", LEVEL)), None);
        for id in ["desktop", EXPERIMENT] {
            db.set_setting(&format!("experiment.{id}"), "on").unwrap();
        }
        assert_eq!(offer(&db, &phone("k1", LEVEL)), Some("on"));
        assert_eq!(offer(&db, &phone("k1", "chat")), Some("ask"));
    }

    #[test]
    fn each_refusal_has_its_own_words() {
        let fine = Gates { on: true, allowed: true, bar_open: false, other_phone: false, hearing: true, voice_missing: false };
        assert_eq!(first_no(fine), None);
        let order = [
            (Gates { on: false, allowed: false, ..fine }, No::Off),
            (Gates { allowed: false, bar_open: true, ..fine }, No::NotAllowed),
            (Gates { bar_open: true, hearing: false, ..fine }, No::BarOpen),
            (Gates { other_phone: true, ..fine }, No::OtherPhone),
            (Gates { hearing: false, voice_missing: true, ..fine }, No::Hearing),
            (Gates { voice_missing: true, ..fine }, No::Voice),
        ];
        for (gates, no) in order {
            assert_eq!(first_no(gates), Some(no));
        }
        let all = [No::Off, No::NotAllowed, No::BarOpen, No::OtherPhone, No::Hearing, No::Voice, No::Locked];
        let texts: std::collections::HashSet<String> = all.iter().map(|no| no.words("ERICH-PC").1).collect();
        assert_eq!(texts.len(), all.len());
        assert!(No::Locked.words("ERICH-PC").1.starts_with("ERICH-PC is locked."));
    }

    #[test]
    fn the_phone_sees_only_its_own_control_chat() {
        let control = in_session("c");
        assert_eq!(control.phone_chat("k1").as_deref(), Some("c"));
        assert_eq!(control.phone_chat("k2"), None);
        assert_eq!(VoiceControl::default().phone_chat("k1"), None);
        assert_eq!(picture_of("never-shown"), json!({}));
    }

    #[test]
    fn a_fresh_look_waits_for_the_run_and_needs_the_apps_yes() {
        let (fleet, perms) = (Fleet::new(), PermissionManager::new());
        assert!(!may_look(&fleet, &perms, "c", "notepad.exe"), "no picture before the app has its yes");
        perms.add_chat_app("c", "notepad.exe");
        let turn = fleet.enter_chat("c", true).unwrap();
        assert!(!may_look(&fleet, &perms, "c", "notepad.exe"), "a run works");
        drop(turn);
        if !desktop::in_use() {
            assert!(may_look(&fleet, &perms, "c", "notepad.exe"));
        }
    }

    #[test]
    fn only_an_app_question_of_the_session_lasts_it() {
        use crate::voice_control::words::Asked;
        let control = in_session("c");
        control.lock().asked = vec![
            Asked::Permission { id: "p1".into(), kind: "desktop".into() },
            Asked::Permission { id: "p2".into(), kind: "step".into() },
        ];
        assert!(control.app_question("c", "p1"));
        assert!(!control.app_question("c", "p2"), "a send is asked each time");
        assert!(!control.app_question("other", "p1"), "not for another chat");
    }
}
