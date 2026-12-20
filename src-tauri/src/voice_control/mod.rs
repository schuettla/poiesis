//! Voice control (plans/VOICE_CONTROL_PLAN.md): a small bar on top of the person's apps. They
//! say what they want, and it happens in the app in front.
//!
//! The bar is a second window (`bar.rs`). Its turns start here, in Rust, the way a phone's do, so
//! the main window can be hidden. Each opening of the bar is one chat.

pub mod awake;
pub mod bar;
pub mod instant;
#[cfg(feature = "voice")]
pub mod live_tools;
pub mod phone;
pub mod words;

use std::sync::{Arc, Mutex, MutexGuard, OnceLock};
use std::time::{Duration, Instant};

use serde::Serialize;
use serde_json::{json, Value};
use tauri::ipc::{Channel, InvokeResponseBody};
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut, ShortcutState};

use crate::agent::desktop;
use crate::agent::fleet::{Answer, ChatGuard, Fleet, RunHandle, Steer};
use crate::agent::run::{McpPool, RunOptions};
use crate::agent::turn::{run_from_rust, PlainTurn, TurnInput};
use crate::agent::AgentEvent;
use crate::db::Db;
use crate::permissions::{Decision, PermissionManager};
use crate::remote::model::{self, ResolvedModel};
use crate::remote::{session, TURN_EVENT};
use crate::runtime::proxy::CancelFlag;
use crate::runtime::RuntimeManager;
use words::{Asked, Words};

/// The experiment that switches all of this on.
pub const EXPERIMENT: &str = "voice-control";
/// App event `{open, mode, ask_close}`. `open` says whether the bar is there: the main window
/// shows the mic by it (`VC-UI-7`). `ask_close` asks an open bar to close while I work, so it can
/// ask the person first.
pub const EVENT: &str = "poiesis-voice-control";
/// App event: the main window shows this view.
pub const VIEW_EVENT: &str = "poiesis-open-view";

const HOTKEY_KEY: &str = "voice_control.hotkey";
const MODEL_KEY: &str = "voice_control.model";
/// `on`: the bar also says its answers out loud (D1).
const SPEAK_KEY: &str = "voice_control.speak";
const DEFAULT_HOTKEY: &str = "Ctrl+Alt+Space";

/// How long words wait for a turn that is just starting or just ending.
const PATIENCE: Duration = Duration::from_secs(15);
const LOOK_EVERY: Duration = Duration::from_millis(50);
/// How often the Escape key is read while a run works.
const ESCAPE_EVERY: Duration = Duration::from_millis(25);
/// Two presses of Escape this close together stop the run.
const TWICE_WITHIN_MS: u64 = 600;
/// "Again" repeats the last simple command for this long.
const AGAIN_WITHIN: Duration = Duration::from_secs(15);
/// The kind of the times in the activity log (`VC-7`).
const ACTIVITY: &str = "voice-control";

// ---------------------------------------------------------------------------
// What a turn from the bar carries
// ---------------------------------------------------------------------------

/// `RunOptions::control`: this turn was said to the bar.
#[derive(Debug, Clone, Default)]
pub struct Control {
    pub front: Option<Front>,
    /// `VC-9`: the bar's desktop driver, used in place of one of the run's own.
    pub driver: Driver,
    /// `VC-7`: when the words ended, to say how long each part took.
    pub clock: Option<Clock>,
    /// `VC-15`: said to a phone, so the person may not be at the computer.
    pub phone: bool,
    /// `VC-12`: where a ring is drawn.
    pub screen: Screen,
    /// `VC-20`: what the live model handed over, when the person's words are the message.
    pub task: Option<String>,
}

/// The screen of this computer. Empty in tests, which have no windows.
#[derive(Clone, Default)]
pub struct Screen(Option<AppHandle>);

impl Screen {
    /// Draws the rings, and says how many are there.
    pub fn point(&self, rings: &[desktop::Ring]) -> Result<usize, String> {
        match &self.0 {
            Some(app) => bar::point(app, rings),
            None => Err("I can't draw on the screen here.".to_string()),
        }
    }
}

impl std::fmt::Debug for Screen {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Screen")
    }
}

/// `VC-9`: the desktop driver the bar keeps from one command to the next. It ends with its last
/// holder.
#[derive(Clone, Default)]
pub struct Driver(Arc<McpPool>);

impl Driver {
    pub fn pool(&self) -> &McpPool {
        &self.0
    }
}

impl std::fmt::Debug for Driver {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Driver")
    }
}

/// `VC-7`: the times of one turn, in milliseconds from the end of speech as the hearing saw it.
#[derive(Debug, Clone)]
pub struct Clock {
    ended: Instant,
    /// When the words arrived.
    heard: u64,
    /// When the first desktop call was made.
    first_step: Arc<OnceLock<u64>>,
}

impl Clock {
    /// The words are here now.
    fn new(ended: Instant) -> Self {
        Clock { ended, heard: ended.elapsed().as_millis() as u64, first_step: Default::default() }
    }

    fn ms(&self) -> u64 {
        self.ended.elapsed().as_millis() as u64
    }

    /// A desktop call is about to be made. Only the first one counts.
    pub fn step(&self) {
        let _ = self.first_step.set(self.ms());
    }

    /// The line of the activity log, for a run that ended `done` after the speech.
    fn line(&self, done: u64) -> String {
        let step = self.first_step.get().map(|at| format!("first step {at}, ")).unwrap_or_default();
        format!("time: heard {}, {step}done {done}", self.heard)
    }
}

/// The window in front of the person. Its title is left out on purpose: a web page picks its own
/// title, so it is outside text.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Front {
    pub app: String,
    /// The app's key, as a yes to it is stored.
    pub key: String,
    pub pid: u32,
    pub window_id: u64,
}

impl Front {
    /// What the model's copy of the message says about it.
    pub fn line(&self) -> String {
        format!(
            "\n\n[In front of the user: {} (pid {}, window_id {}). \"This\", \"here\" and \"it\" usually mean that window.]",
            self.app, self.pid, self.window_id
        )
    }
}

/// The window in front of the person now.
#[cfg(windows)]
pub fn foreground_window() -> Option<u64> {
    use windows_sys::Win32::UI::WindowsAndMessaging::GetForegroundWindow;

    // SAFETY: the call only reads.
    let window_id = unsafe { GetForegroundWindow() } as usize as u64;
    (window_id != 0).then_some(window_id)
}

#[cfg(not(windows))]
pub fn foreground_window() -> Option<u64> {
    None
}

/// The window in front, unless it is Poiesis's own or an app the desktop guards refuse. It reads the
/// process list, so it does not belong on an async thread.
fn front_window() -> Option<Front> {
    front_of(foreground_window()?)
}

/// The same for a window we know the id of: `None` when it is gone too.
#[cfg(windows)]
fn front_of(window_id: u64) -> Option<Front> {
    use crate::agent::desktop::{app_of, Procs};

    let mut procs = sysinfo::System::new();
    Procs::refresh(&mut procs);
    let pid = procs.window_pid(window_id)?;
    let app = app_of(&mut procs, (pid, Some(window_id)), std::process::id()).ok()?;
    Some(Front { app: app.name, key: app.key, pid, window_id })
}

#[cfg(not(windows))]
fn front_of(_: u64) -> Option<Front> {
    None
}

/// The person starts to speak to the bar: what is in front now is what "this" means.
pub fn look(app: &AppHandle) {
    // A ring was about what they asked before (`VC-12`).
    bar::unpoint(app);
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let front = front_window();
        app.state::<VoiceControl>().lock().front = Some(front);
    });
}

/// When the speech of the words that just arrived ended, as the hearing saw it.
#[cfg(feature = "voice")]
fn speech_ended(app: &AppHandle) -> Option<Instant> {
    app.state::<crate::runtime::voice_session::VoiceSessions>().get().and_then(|s| s.take_ended())
}

#[cfg(not(feature = "voice"))]
fn speech_ended(_: &AppHandle) -> Option<Instant> {
    None
}

/// `VC-19`: whether the live model listens, so words start no turn here.
#[cfg(feature = "voice")]
fn live_listens(app: &AppHandle) -> bool {
    app.state::<crate::runtime::voice_session::VoiceSessions>().get().is_some_and(|s| s.is_live())
}

#[cfg(not(feature = "voice"))]
fn live_listens(_: &AppHandle) -> bool {
    false
}

/// `VC-9`: start the driver while the person says their first words. A run that has the desktop
/// now has its own, and there is only ever one.
fn warm_up(app: &AppHandle, driver: Driver) {
    desktop::keep(&driver.0);
    if desktop::in_use() {
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let (db, runtimes) = (app.state::<Db>(), app.state::<RuntimeManager>().runtimes_dir());
        let mut pool = driver.pool().lock().await;
        if let Err(e) = desktop::ensure_driver(&mut pool, &db, &runtimes).await {
            // The first call tries again and says why.
            eprintln!("voice control: {e}");
        }
    });
}

/// `VC-10`: one simple command, done without a model. The chat is held, so the next words wait.
#[allow(clippy::too_many_arguments)]
async fn do_instant(
    app: AppHandle,
    chat: String,
    text: String,
    command: instant::Instant,
    front: Front,
    driver: Driver,
    cancel: CancelFlag,
    clock: Option<Clock>,
    turn: ChatGuard,
    channel: Channel<AgentEvent>,
    phone: bool,
) {
    let (db, control) = (app.state::<Db>(), app.state::<VoiceControl>());
    let plain = match PlainTurn::begin(&db, &chat, &text, channel) {
        Ok(plain) => plain,
        Err(e) => {
            control.lock().instant = None;
            return eprintln!("voice control: {e}");
        }
    };
    let call_id = format!("voice_instant_{}", uuid::Uuid::new_v4().simple());
    let env = desktop::Env {
        db: &db,
        perms: &app.state::<PermissionManager>(),
        sink: plain.sink(),
        cancel: &cancel,
        conversation_id: &chat,
        run_id: "voice-instant",
        call_id: &call_id,
        headless: false,
        remote: phone,
        phone,
        on: desktop::switched_on(&db, &chat),
        own: std::process::id(),
        patience: desktop::PATIENCE,
        front: foreground_window(),
        quick: true,
    };
    let runtimes = app.state::<RuntimeManager>().runtimes_dir();
    // No picture is kept, so nothing is written there.
    let data_dir = app.path().app_data_dir().unwrap_or_default();
    let (tool, mut args) = command.call(&front);
    let mut run = desktop::DesktopRun::default();
    let mut done = desktop::call(&env, &mut run, driver.pool(), &runtimes, &data_dir, tool, &args, false).await;
    if done.as_ref().is_err_and(|e| e.contains(desktop::BACKGROUND_UNAVAILABLE)) {
        // The window is in front already, so this takes nothing from the person.
        args["delivery_mode"] = "foreground".into();
        done = desktop::call(&env, &mut run, driver.pool(), &runtimes, &data_dir, tool, &args, false).await;
    }
    drop(run);
    let line = match &done {
        Ok(_) => command.line().to_string(),
        Err(e) => instant::refusal(e, cancel.is_cancelled()),
    };
    if let Some(clock) = clock {
        let _ = db.log_activity(Some(&chat), ACTIVITY, &format!("instant: {tool} {}", clock.ms()));
    }
    {
        let mut inner = control.lock();
        // The bar may have been closed, and opened again, meanwhile.
        if inner.chat.as_deref() == Some(&chat) {
            inner.instant = None;
            if done.is_ok() {
                inner.last = Some((Instant::now(), command));
            }
        }
    }
    // Free before the last word goes out, as for a run.
    drop(turn);
    plain.finish(&db, &line);
}

/// `VC-5`: Escape twice. It is read, not taken as a shortcut, so the app in front still gets it.
#[derive(Default)]
struct Taps {
    down: bool,
    last: Option<u64>,
}

impl Taps {
    /// One look at the key at `now_ms`. `true` on the second press.
    fn sample(&mut self, down: bool, now_ms: u64) -> bool {
        let pressed = down && !std::mem::replace(&mut self.down, down);
        self.down = down;
        if !pressed {
            return false;
        }
        let twice = self.last.is_some_and(|last| now_ms.saturating_sub(last) <= TWICE_WITHIN_MS);
        self.last = (!twice).then_some(now_ms);
        twice
    }
}

#[cfg(windows)]
fn escape_down() -> bool {
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{GetAsyncKeyState, VK_ESCAPE};

    // SAFETY: the call only reads. The high bit says the key is down now.
    (unsafe { GetAsyncKeyState(i32::from(VK_ESCAPE)) }) < 0
}

#[cfg(not(windows))]
fn escape_down() -> bool {
    false
}

/// Watches for Escape twice while the chat works, and ends with the run.
fn watch_escape(app: AppHandle, chat: String) {
    tauri::async_runtime::spawn(async move {
        let (mut taps, began) = (Taps::default(), Instant::now());
        while app.state::<Fleet>().chat_busy(&chat) {
            if taps.sample(escape_down(), began.elapsed().as_millis() as u64) {
                app.state::<VoiceControl>().stop(&app);
                break;
            }
            tokio::time::sleep(ESCAPE_EVERY).await;
        }
    });
}

fn turn_input(conversation_id: String, text: String, on: ResolvedModel, control: Control) -> TurnInput {
    TurnInput {
        conversation_id,
        text,
        action: None,
        attachments: Vec::new(),
        refs: Vec::new(),
        pending_actions: Vec::new(),
        last_time: None,
        spoken: true,
        model: on.model,
        target: on.target,
        // At the computer not `remote`: the person sits there. From a phone it is, so code, mail
        // and files still ask every time.
        options: RunOptions { remote: control.phone, control: Some(control), ..Default::default() },
        tools_enabled: true,
        saved: None,
    }
}

// ---------------------------------------------------------------------------
// The state
// ---------------------------------------------------------------------------

/// What came of the person's words.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum Said {
    /// A turn started.
    Started,
    /// A run works: the words went into it.
    Steered,
    /// It was a stop.
    Stopped,
    /// They answered the open question.
    Answered,
    /// A spoken yes where only a click counts. The question stays.
    NeedsClick,
}

/// Why nothing can start. `text` is one plain line for the bar; `kind` picks its button.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Problem {
    /// `no-model` | `tier` | `other`
    pub kind: &'static str,
    pub text: String,
}

impl Problem {
    fn other(text: impl Into<String>) -> Self {
        Problem { kind: "other", text: text.into() }
    }
}

#[derive(Debug, Serialize)]
pub struct View {
    pub open: bool,
    /// `light` or `dark`, as the main window has it.
    pub mode: &'static str,
    /// Answers are also said out loud.
    pub speak: bool,
    pub problem: Option<Problem>,
    /// The shortcut in the settings, and why it does not work (`VC-UI-5`).
    pub shortcut: String,
    pub shortcut_error: Option<String>,
    /// Set while the bar shows what a phone does (`VC-UI-12`).
    pub from: Option<phone::From>,
    /// There is an OpenRouter key, so the live model can be picked (`VC-UI-13`).
    pub live_key: bool,
}

#[derive(Default)]
struct Inner {
    /// The bar is open for the person at this computer.
    open: bool,
    /// A phone has the session (Part VI). There is only ever one, this or `open`.
    phone: Option<phone::Phone>,
    /// The chat of this opening. Made by the first words, or when a phone opens.
    chat: Option<String>,
    /// The shortcut the system holds for us.
    bound: Option<String>,
    /// Why the shortcut does not work, for the settings.
    shortcut_error: Option<String>,
    dark: bool,
    /// The questions of this chat that wait, the oldest first.
    asked: Vec<Asked>,
    /// The window in front when the person started to speak (`VC-3`).
    front: Option<Option<Front>>,
    /// The bar's desktop driver (`VC-9`).
    driver: Driver,
    /// Set while a simple command runs, to stop it (`VC-10`).
    instant: Option<CancelFlag>,
    /// The last simple command and when it was done, for "again".
    last: Option<(Instant, instant::Instant)>,
    /// `VC-20`: stops what the live model does in an app. Once set, nothing more is done for it
    /// until the person says something new.
    live_stop: CancelFlag,
    /// A reply of the live model holds the chat, and no run.
    live_reply: bool,
    /// The step the chat's run is at, and the answer of its last one, for the live model.
    doing: Option<String>,
    done: Option<String>,
}

impl Inner {
    /// Everything an opening of the bar held. Gives back its chat.
    fn forget(&mut self) -> Option<String> {
        self.asked.clear();
        self.front = None;
        self.last = None;
        if let Some(cancel) = self.instant.take() {
            cancel.cancel();
        }
        std::mem::take(&mut self.live_stop).cancel();
        self.live_reply = false;
        self.doing = None;
        self.done = None;
        // The driver ends here, or with the run that still holds it.
        self.driver = Driver::default();
        self.chat.take()
    }

    /// The simple command `text` is, in the program in front.
    fn instant_for(&self, text: &str, app: &str) -> Option<instant::Instant> {
        match instant::parse(text, app)? {
            instant::Instant::Again => {
                let (at, last) = self.last?;
                (at.elapsed() <= AGAIN_WITHIN && last.works_in(app)).then_some(last)
            }
            command => Some(command),
        }
    }
}

#[derive(Default)]
pub struct VoiceControl(Mutex<Inner>);

/// What to do with the system-wide shortcut.
#[derive(Debug, PartialEq, Eq)]
enum ShortcutStep {
    Keep,
    Free,
    Bind(String),
}

/// The shortcut the person picked, else the one we start with.
fn wanted_shortcut(setting: Option<&str>) -> &str {
    setting.map(str::trim).filter(|s| !s.is_empty()).unwrap_or(DEFAULT_HOTKEY)
}

/// The shortcut is taken from other programs only while the experiment is on.
fn shortcut_step(experiment_on: bool, setting: Option<&str>, bound: Option<&str>) -> ShortcutStep {
    let want = wanted_shortcut(setting);
    match (experiment_on, bound) {
        (false, None) => ShortcutStep::Keep,
        (false, Some(_)) => ShortcutStep::Free,
        (true, Some(has)) if has == want => ShortcutStep::Keep,
        (true, _) => ShortcutStep::Bind(want.to_string()),
    }
}

/// What a turn with a model is made of.
struct Spoken {
    text: String,
    task: Option<String>,
    front: Option<Front>,
    clock: Option<Clock>,
    /// The live model heard it.
    listened: bool,
}

/// Where the next words go.
enum Next {
    Steer(Arc<RunHandle>),
    /// A turn is starting or ending, so there is no run to talk to.
    Wait,
    Start,
}

fn next(fleet: &Fleet, chat: Option<&str>) -> Next {
    let Some(chat) = chat else { return Next::Start };
    // A run that was stopped is still there while it winds down. Words given to it would be lost.
    if let Some(run) = fleet.roots_of(chat).into_iter().find(|r| !r.cancel.is_cancelled()) {
        Next::Steer(run)
    } else if fleet.chat_busy(chat) {
        Next::Wait
    } else {
        Next::Start
    }
}

/// The questions a turn's event opens or closes. A helper's events come wrapped in `sub`.
fn note_question(asked: &mut Vec<Asked>, event: &Value) {
    let word = |v: &Value| v.as_str().unwrap_or_default().to_string();
    match event["type"].as_str() {
        Some("sub") => note_question(asked, &event["event"]),
        Some("permission") => asked.push(Asked::Permission {
            id: word(&event["request"]["id"]),
            kind: word(&event["request"]["capability"]),
        }),
        Some("question") => asked.push(Asked::Question { id: word(&event["id"]), run_id: word(&event["run_id"]) }),
        Some("permission_gone" | "question_gone") => asked.retain(|a| event["id"] != a.id()),
        Some("turn_finalized") => asked.clear(),
        _ => {}
    }
}

/// The chat of this opening: an ordinary one, with the desktop on. Opening the bar was the yes.
fn new_chat(db: &Db, text: &str) -> Result<String, String> {
    let title = session::title_from(text).unwrap_or_else(|| "Voice control".into());
    let chat = db.create_conversation(&title, None, false).map_err(|e| e.to_string())?.id;
    db.set_conversation_desktop_on(&chat, true).map_err(|e| e.to_string())?;
    Ok(chat)
}

/// The model the bar's turns run on: its own setting, else the default chat model.
async fn turn_model(app: &AppHandle) -> Result<ResolvedModel, Problem> {
    let (db, mgr) = (app.state::<Db>(), app.state::<RuntimeManager>());
    let own = db.get_setting(MODEL_KEY).ok().flatten().filter(|s| !s.trim().is_empty());
    let found = match own {
        Some(id) => model::turn_model(&db, &mgr, id.trim()).await,
        None => model::default_turn_model(&db, &mgr).await,
    };
    let found = found.map_err(|line| {
        if line == model::NO_DEFAULT {
            Problem { kind: "no-model", text: "No default model is set.".into() }
        } else {
            Problem::other(line)
        }
    })?;
    if !crate::commands::agent::tier_of(&mgr, &db, &found.target).await.is_full() {
        return Err(Problem { kind: "tier", text: "This model can't use apps.".into() });
    }
    Ok(found)
}

impl VoiceControl {
    fn lock(&self) -> MutexGuard<'_, Inner> {
        self.0.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn is_open(&self) -> bool {
        self.lock().open
    }

    pub fn chat(&self) -> Option<String> {
        self.lock().chat.clone()
    }

    pub fn shortcut_error(&self) -> Option<String> {
        self.lock().shortcut_error.clone()
    }

    fn mode(&self) -> &'static str {
        if self.lock().dark {
            "dark"
        } else {
            "light"
        }
    }

    /// The main window changed between light and dark.
    pub fn set_mode(&self, app: &AppHandle, mode: &str) {
        self.lock().dark = mode == "dark";
        if self.is_open() || self.has_phone(None) {
            self.tell(app, false);
        }
    }

    fn tell(&self, app: &AppHandle, ask_close: bool) {
        let from = self.phone_view_of_bar();
        let _ = app.emit(EVENT, json!({ "open": self.is_open(), "mode": self.mode(), "ask_close": ask_close, "from": from }));
    }

    /// Take the shortcut `spec` from the system in place of the one we have. When that fails, the
    /// old one is taken again and the reason is kept.
    ///
    /// The lock is not held over a call to the plugin: each waits for the main thread, which may be
    /// waiting for the lock.
    pub fn bind(&self, app: &AppHandle, spec: &str) -> Result<(), String> {
        if spec.parse::<Shortcut>().is_err() {
            let why = format!("{spec} can't be a shortcut here. Pick a different one.");
            self.lock().shortcut_error = Some(why.clone());
            return Err(why);
        }
        let shortcuts = app.global_shortcut();
        let take = |spec: &str| {
            shortcuts.on_shortcut(spec, |app, _, event| {
                if event.state == ShortcutState::Pressed {
                    // This is the main thread, where a window must not be built.
                    let app = app.clone();
                    std::thread::spawn(move || toggle(&app));
                }
            })
        };
        let old = self.lock().bound.take();
        if let Some(old) = &old {
            let _ = shortcuts.unregister(old.as_str());
        }
        let taken = take(spec).map_err(|_| format!("Another program uses {spec}. Pick a different shortcut."));
        let bound = match &taken {
            Ok(()) => Some(spec.to_string()),
            Err(_) => old.filter(|old| take(old).is_ok()),
        };
        let mut inner = self.lock();
        inner.bound = bound;
        inner.shortcut_error = taken.clone().err();
        taken
    }

    /// Bring the shortcut and the bar in step with the experiment. Called at startup and after each
    /// switch of an experiment.
    pub fn refresh(&self, app: &AppHandle) {
        let db = app.state::<Db>();
        let on = crate::experiments::is_on(&db, EXPERIMENT);
        crate::tray::sync_voice(app, on);
        let setting = db.get_setting(HOTKEY_KEY).ok().flatten();
        let bound = self.lock().bound.clone();
        match shortcut_step(on, setting.as_deref(), bound.as_deref()) {
            ShortcutStep::Keep => {}
            ShortcutStep::Free => {
                let old = self.lock().bound.take();
                if let Some(old) = old {
                    let _ = app.global_shortcut().unregister(old.as_str());
                }
            }
            ShortcutStep::Bind(spec) => {
                let _ = self.bind(app, &spec);
            }
        }
        if !on {
            self.lock().shortcut_error = None;
            close(app);
        }
    }

    /// The person picked another shortcut. It is kept only when it works.
    pub fn set_shortcut(&self, app: &AppHandle, spec: &str) -> Result<(), String> {
        let db = app.state::<Db>();
        if crate::experiments::is_on(&db, EXPERIMENT) {
            self.bind(app, spec)?;
        }
        db.set_setting(HOTKEY_KEY, spec).map_err(|e| e.to_string())
    }

    /// The chat of this opening, made now when it has none. `None` when the bar or the phone was
    /// closed meanwhile: nobody sees what would happen.
    fn chat_for(&self, db: &Db, text: &str) -> Result<Option<String>, String> {
        let mut inner = self.lock();
        if !inner.open && inner.phone.is_none() {
            return Ok(None);
        }
        // The person may have deleted the chat in the main window.
        let kept = inner.chat.take().filter(|id| db.get_conversation(id).is_ok_and(|c| c.is_some()));
        let chat = match (kept, &inner.phone) {
            (Some(chat), _) => chat,
            (None, Some(phone)) => phone.new_chat(db)?,
            (None, None) => new_chat(db, text)?,
        };
        inner.chat = Some(chat.clone());
        Ok(Some(chat))
    }

    /// The person said something, to the bar or with `line` to their phone. For the bar it returns
    /// as soon as it is under way; for a phone when what it started is over, as its events go out
    /// on the phone's stream.
    pub async fn say(&self, app: &AppHandle, text: String, line: Option<&phone::Line>) -> Result<Said, Problem> {
        let text = text.trim().to_string();
        if text.is_empty() {
            return Err(Problem::other("I did not catch that."));
        }
        // `VC-19`: the live model hears them itself. The ring it may draw stays.
        let listens = live_listens(app);
        if !listens {
            bar::unpoint(app);
        }
        let open = self.open_question(app);
        let mut answered = false;
        match words::what_to_do(open.as_ref(), &text, line.is_some()) {
            Words::Command => {}
            Words::Stop => {
                self.stop(app);
                return Ok(Said::Stopped);
            }
            Words::NeedsClick => return Ok(Said::NeedsClick),
            Words::Decide(decision) => {
                self.answer(app, open.as_ref().map_or("", Asked::id), decision);
                return Ok(Said::Answered);
            }
            Words::DenyAndTell => {
                self.answer(app, open.as_ref().map_or("", Asked::id), Decision::Deny);
                answered = true;
            }
            Words::Answer => {
                if let Some(Asked::Question { id, run_id }) = &open {
                    let answer = Answer { choices: Vec::new(), text: Some(text) };
                    if app.state::<Fleet>().get(run_id).is_some_and(|run| run.answer(id, answer)) {
                        self.gone(app, id);
                        return Ok(Said::Answered);
                    }
                    self.gone(app, id);
                    return Err(Problem::other("That question is not waiting any more. Say it again."));
                }
            }
        }
        if listens {
            return Ok(if answered { Said::Answered } else { Said::Started });
        }
        let clock = speech_ended(app).map(Clock::new);
        // What was in front when they started to speak is what "this" means.
        let seen = self.lock().front.take();
        let front = match (line, seen) {
            // A phone means the window it has a picture of, else the one in front.
            (Some(_), seen) => {
                let worked = self.chat().and_then(|chat| desktop::panel_of(&chat)).and_then(|p| p.window);
                let find = move || worked.and_then(front_of).or_else(|| seen.flatten()).or_else(front_window);
                tauri::async_runtime::spawn_blocking(find).await.ok().flatten()
            }
            (None, Some(front)) => front,
            (None, None) => tauri::async_runtime::spawn_blocking(front_window).await.ok().flatten(),
        };
        let quick = front.as_ref().and_then(|f| Some((self.lock().instant_for(&text, &f.app)?, f.clone())));
        let (db, fleet) = (app.state::<Db>(), app.state::<Fleet>());
        let began = Instant::now();
        let mut on: Option<ResolvedModel> = None;
        loop {
            match next(&fleet, self.chat().as_deref()) {
                Next::Steer(run) => {
                    run.steer(Steer::user(text));
                    return Ok(if answered { Said::Answered } else { Said::Steered });
                }
                Next::Start if quick.is_some() => {
                    let (command, front) = quick.clone().expect("just checked");
                    let Some(chat) = self.chat_for(&db, &text).map_err(Problem::other)? else {
                        return Err(Problem::other("Voice control is closed."));
                    };
                    if let Some(turn) = fleet.enter_chat(&chat, line.is_some()) {
                        let cancel = CancelFlag::new();
                        let driver = {
                            let mut inner = self.lock();
                            inner.instant = Some(cancel.clone());
                            inner.driver.clone()
                        };
                        let (app_, chat_) = (app.clone(), chat.clone());
                        let to = match line {
                            Some(line) => line.channel(app, &chat),
                            None => channel(app, chat.clone()),
                        };
                        let phone = line.is_some();
                        let job = do_instant(app_, chat_, text, command, front, driver, cancel, clock, turn, to, phone);
                        watch_escape(app.clone(), chat);
                        match line {
                            Some(_) => job.await,
                            None => drop(tauri::async_runtime::spawn(job)),
                        }
                        return Ok(Said::Started);
                    }
                }
                Next::Start => {
                    let Some(model) = on.take() else {
                        // Finding the model can take a moment, so look again after it.
                        on = Some(turn_model(app).await?);
                        continue;
                    };
                    let Some(chat) = self.chat_for(&db, &text).map_err(Problem::other)? else {
                        return Err(Problem::other("Voice control is closed."));
                    };
                    if let Some(turn) = fleet.enter_chat(&chat, line.is_some()) {
                        let words = Spoken { text, task: None, front, clock, listened: false };
                        let job = self.turn_job(app, chat, words, model, line, turn);
                        match line {
                            Some(_) => job.await,
                            None => drop(tauri::async_runtime::spawn(job)),
                        }
                        return Ok(Said::Started);
                    }
                    on = Some(model);
                }
                Next::Wait => {}
            }
            if began.elapsed() > PATIENCE {
                return Err(Problem::other("I am still busy with your last words. Say that again in a moment."));
            }
            tokio::time::sleep(LOOK_EVERY).await;
        }
    }

    /// One turn with a model, said to the bar or with `line` to a phone. The job runs it, and the
    /// chat is held until it ends.
    fn turn_job(
        &self,
        app: &AppHandle,
        chat: String,
        said: Spoken,
        model: ResolvedModel,
        line: Option<&phone::Line>,
        turn: ChatGuard,
    ) -> impl std::future::Future<Output = ()> + Send + 'static {
        let driver = {
            let mut inner = self.lock();
            // "Again" is about a simple command, and this is not one.
            inner.last = None;
            inner.done = None;
            inner.driver.clone()
        };
        let Spoken { text, task, front, clock, listened } = said;
        let screen = Screen(Some(app.clone()));
        let control = Control { front, driver, clock: clock.clone(), phone: line.is_some(), screen, task };
        let input = turn_input(chat.clone(), text, model, control);
        let out = match line {
            Some(line) => {
                line.note(&app.state::<Db>(), &chat, &input.text);
                line.channel(app, &chat)
            }
            None => channel(app, chat.clone()),
        };
        watch_escape(app.clone(), chat.clone());
        let to = app.clone();
        async move {
            run_from_rust(&to, input, out, turn).await;
            let db = to.state::<Db>();
            let answer = db.list_messages(&chat).ok().and_then(|all| all.into_iter().rev().find(|m| m.role == "assistant"));
            to.state::<VoiceControl>().keep_answer(&chat, answer.map(|m| m.content));
            if let Some(clock) = clock {
                // `VC-22`: the report compares both ways of listening.
                let times = format!("{}{}", if listened { "live: " } else { "" }, clock.line(clock.ms()));
                let _ = db.log_activity(Some(&chat), ACTIVITY, &times);
            }
        }
    }

    /// A turn of the bar's chat sent this event.
    pub(crate) fn heard(&self, chat: &str, event: &Value) {
        let mut inner = self.lock();
        if inner.chat.as_deref() == Some(chat) {
            note_question(&mut inner.asked, event);
            match event["type"].as_str() {
                Some("step_start") => {
                    let word = |name: &str| event[name].as_str().unwrap_or_default().to_string();
                    inner.doing = Some(format!("{} {}", word("verb"), word("target")));
                }
                Some("turn_finalized") => inner.doing = None,
                _ => {}
            }
        }
    }

    /// The answer of a run that is over, unless another chat has begun since.
    fn keep_answer(&self, chat: &str, answer: Option<String>) {
        let mut inner = self.lock();
        if inner.chat.as_deref() == Some(chat) {
            inner.done = answer;
        }
    }

    /// The oldest question that still waits.
    fn open_question(&self, app: &AppHandle) -> Option<Asked> {
        let perms = app.state::<PermissionManager>();
        let mut inner = self.lock();
        inner.asked.retain(|a| !matches!(a, Asked::Permission { id, .. } if !perms.is_pending(id)));
        inner.asked.first().cloned()
    }

    /// An answer to a permission card of the bar's chat, by a click in the bar or by voice. The
    /// bar answers no other card.
    pub fn answer(&self, app: &AppHandle, id: &str, decision: Decision) {
        if self.lock().asked.iter().any(|a| matches!(a, Asked::Permission { id: open, .. } if open == id)) {
            app.state::<PermissionManager>().resolve(id, decision);
            self.gone(app, id);
        }
    }

    /// A question is over, whoever ended it: every window takes it off.
    fn gone(&self, app: &AppHandle, id: &str) {
        let (chat, kind) = {
            let mut inner = self.lock();
            let question = inner.asked.iter().any(|a| matches!(a, Asked::Question { id: open, .. } if open == id));
            inner.asked.retain(|a| a.id() != id);
            (inner.chat.clone(), if question { "question_gone" } else { "permission_gone" })
        };
        if let Some(chat) = chat {
            let gone = json!({ "type": kind, "id": id });
            let _ = app.emit(TURN_EVENT, json!({ "conversation_id": chat, "event": gone, "control": true }));
        }
    }

    /// A question was answered in the main window, or by a button of the bar that answers the
    /// model: the bar stops saying there is one.
    pub fn answered_at_desktop(&self, app: &AppHandle, id: &str) {
        self.gone(app, id);
    }

    /// What stops the live model's acts. A call keeps the one it was made under.
    pub(crate) fn live_stop(&self) -> CancelFlag {
        self.lock().live_stop.clone()
    }

    /// The person said something new, so the live model may act again.
    pub(crate) fn live_go(&self) {
        let mut inner = self.lock();
        if inner.live_stop.is_cancelled() {
            inner.live_stop = CancelFlag::new();
        }
    }

    /// Stop what works in the bar's chat. The bar stays open.
    pub fn stop(&self, app: &AppHandle) {
        let (chat, open, instant, live_reply) = {
            let inner = self.lock();
            inner.live_stop.cancel();
            let open = inner.asked.iter().map(|a| a.id().to_string()).collect::<Vec<_>>();
            (inner.chat.clone(), open, inner.instant.clone(), inner.live_reply)
        };
        bar::unpoint(app);
        // A stopped run takes its questions with it.
        open.iter().for_each(|id| self.gone(app, id));
        match (instant, chat) {
            // A simple command has no run to cancel.
            (Some(cancel), _) => cancel.cancel(),
            // No run is being put together while a live reply holds the chat. Waiting for one
            // would stop the next thing they ask for.
            (None, Some(chat)) if live_reply => drop(stop_now(&app.state::<Fleet>(), &chat)),
            (None, Some(chat)) => stop_chat(app, chat),
            (None, None) => {}
        }
    }

    pub async fn view(&self, app: &AppHandle) -> View {
        let problem = turn_model(app).await.err();
        let db = app.state::<Db>();
        let speak = db.get_setting(SPEAK_KEY).ok().flatten().is_some_and(|v| v == "on");
        let shortcut = wanted_shortcut(db.get_setting(HOTKEY_KEY).ok().flatten().as_deref()).to_string();
        let shortcut_error = self.shortcut_error();
        let from = self.phone_view_of_bar();
        let live_key = crate::cloud::has_key(crate::cloud::Provider::OpenRouter);
        View { open: self.is_open(), mode: self.mode(), speak, problem, shortcut, shortcut_error, from, live_key }
    }
}

/// The channel a turn writes to: every window hears each event, as of a phone's turn. `control`
/// tells the bar that the turn is its own.
fn channel(app: &AppHandle, conversation_id: String) -> Channel<AgentEvent> {
    channel_of(app, conversation_id, false)
}

/// `live` says that it is a reply of the live model, which has said its own words.
fn channel_of(app: &AppHandle, conversation_id: String, live: bool) -> Channel<AgentEvent> {
    let app = app.clone();
    Channel::new(move |body: InvokeResponseBody| {
        if let InvokeResponseBody::Json(text) = body {
            if let Ok(event) = serde_json::from_str::<Value>(&text) {
                app.state::<VoiceControl>().heard(&conversation_id, &event);
                let told = json!({ "conversation_id": conversation_id, "event": event, "control": true, "live": live });
                let _ = app.emit(TURN_EVENT, told);
            }
        }
        Ok(())
    })
}

/// Stop the runs of a chat and what they started. A turn that is still being put together has no run
/// yet, so that one is stopped as soon as it has.
fn stop_chat(app: &AppHandle, chat: String) {
    if stop_now(&app.state::<Fleet>(), &chat) {
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        while app.state::<Fleet>().chat_busy(&chat) && !stop_now(&app.state::<Fleet>(), &chat) {
            tokio::time::sleep(LOOK_EVERY).await;
        }
    });
}

/// Stops the runs a chat has now. `false` when it had none.
fn stop_now(fleet: &Fleet, chat: &str) -> bool {
    let runs = fleet.roots_of(chat);
    runs.iter().for_each(|run| fleet.cancel_tree(&run.id));
    !runs.is_empty()
}

// ---------------------------------------------------------------------------
// Opening and closing
// ---------------------------------------------------------------------------

/// Opens the bar with a new chat. Not on the main thread (`bar::open`).
pub fn open(app: &AppHandle) -> Result<(), String> {
    if !crate::experiments::is_on(&app.state::<Db>(), EXPERIMENT) {
        return Err("Turn on Voice control in Experiments first.".into());
    }
    let control = app.state::<VoiceControl>();
    // `D16`: the person at the computer goes first. The bar that showed the phone stays, as theirs.
    phone::end(app, None, Some(phone::ENDED_HERE));
    let driver = {
        let mut inner = control.lock();
        if inner.open {
            return Ok(());
        }
        inner.open = true;
        inner.forget();
        inner.driver.clone()
    };
    // A voice conversation in the main window ends: there is one live session for both.
    control.tell(app, false);
    bar::open(app).map_err(|e| {
        control.lock().open = false;
        control.tell(app, false);
        e.to_string()
    })?;
    warm_up(app, driver);
    Ok(())
}

/// Closes the bar, the mic with it, and stops what it started.
pub fn close(app: &AppHandle) {
    // The bar showed a phone's session: closing it ends that.
    if phone::drop_session(app, None, Some(phone::ENDED_HERE)) {
        return;
    }
    let control = app.state::<VoiceControl>();
    let chat = {
        let mut inner = control.lock();
        if !std::mem::take(&mut inner.open) {
            return;
        }
        inner.forget()
    };
    if let Some(chat) = chat {
        stop_chat(app, chat);
    }
    #[cfg(feature = "voice")]
    app.state::<crate::runtime::voice_session::VoiceSessions>().replace(None);
    bar::unpoint(app);
    bar::close(app);
    control.tell(app, false);
}

/// The shortcut: closed opens, open closes. While I work, the bar asks first.
fn toggle(app: &AppHandle) {
    let control = app.state::<VoiceControl>();
    if !control.is_open() {
        if let Err(e) = open(app) {
            eprintln!("voice control: {e}");
        }
    } else if control.chat().is_some_and(|chat| app.state::<Fleet>().chat_busy(&chat)) {
        control.tell(app, true);
    } else {
        close(app);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent::turn::TurnModel;
    use crate::commands::agent::ChatTarget;
    use crate::runtime::proxy::CancelFlag;

    fn model() -> ResolvedModel {
        ResolvedModel {
            model: TurnModel { name: "Tiny".into(), provenance: "cloud".into(), vision: true, ctx_size: None },
            target: ChatTarget::default(),
            local_path: None,
        }
    }

    /// `VC-9`: nothing else holds the driver once the bar has let go, so its process ends.
    #[test]
    fn closing_the_bar_ends_the_driver() {
        let mut inner = Inner { chat: Some("c".into()), ..Default::default() };
        let held = Arc::downgrade(&inner.driver.0);
        let cancel = CancelFlag::new();
        inner.instant = Some(cancel.clone());
        assert_eq!(inner.forget().as_deref(), Some("c"));
        assert!(held.upgrade().is_none());
        assert!(cancel.is_cancelled(), "a simple command stops with it");
    }

    /// `VC-20`: Stop holds back what the live model asked for before it, and whatever it still asks
    /// for after it, until the person says something new.
    #[test]
    fn stop_holds_the_live_model_back_until_the_next_words() {
        let control = VoiceControl::default();
        let (first, second) = (control.live_stop(), control.live_stop());
        control.live_go();
        assert!(!first.is_cancelled(), "new words stop nothing");
        control.lock().live_stop.cancel();
        assert!(first.is_cancelled() && second.is_cancelled(), "both calls of one reply");
        assert!(control.live_stop().is_cancelled(), "and a call made after it");
        control.live_go();
        assert!(!control.live_stop().is_cancelled(), "they said something new");
        assert!(first.is_cancelled(), "an old call stays stopped");

        let last = control.live_stop();
        control.lock().forget();
        assert!(last.is_cancelled(), "closing stops it too");
        assert!(!control.live_stop().is_cancelled(), "the next opening starts free");
    }

    #[test]
    fn the_answer_of_an_old_run_is_not_told_in_a_new_session() {
        let control = VoiceControl::default();
        control.lock().chat = Some("new".into());
        control.keep_answer("old", Some("The poem is written.".into()));
        assert_eq!(control.lock().done, None);
        control.keep_answer("new", Some("It is bold.".into()));
        assert_eq!(control.lock().done.as_deref(), Some("It is bold."));
    }

    #[test]
    fn again_repeats_the_last_command_for_a_while() {
        use instant::Instant::*;
        let mut inner = Inner::default();
        assert_eq!(inner.instant_for("again", "chrome"), None, "nothing to repeat");
        inner.last = Some((Instant::now(), NewTab));
        assert_eq!(inner.instant_for("Again.", "chrome"), Some(NewTab));
        assert_eq!(inner.instant_for("again", "Notepad"), None, "not in that app");
        inner.last = Instant::now().checked_sub(AGAIN_WITHIN + Duration::from_secs(1)).map(|at| (at, NewTab));
        assert_eq!(inner.instant_for("again", "chrome"), None, "too long ago");
        assert_eq!(inner.instant_for("scroll down", "chrome"), Some(ScrollDown));
    }

    #[test]
    fn the_times_of_a_turn_are_one_line() {
        let ended = Instant::now().checked_sub(Duration::from_millis(600)).unwrap();
        let clock = Clock::new(ended);
        assert!(clock.line(7400).starts_with("time: heard 6"), "{}", clock.line(7400));
        assert!(clock.line(7400).ends_with(", done 7400") && !clock.line(7400).contains("first step"));
        clock.step();
        let first = clock.first_step.get().copied();
        std::thread::sleep(Duration::from_millis(2));
        clock.step();
        assert_eq!(clock.first_step.get().copied(), first, "only the first one");
        assert!(clock.line(7400).contains(", first step "));
    }

    #[test]
    fn the_shortcut_is_bound_only_while_the_experiment_is_on() {
        let bind = |s: &str| ShortcutStep::Bind(s.into());
        assert_eq!(shortcut_step(false, None, None), ShortcutStep::Keep);
        assert_eq!(shortcut_step(false, Some("Ctrl+Alt+V"), Some("Ctrl+Alt+V")), ShortcutStep::Free);
        assert_eq!(shortcut_step(true, None, None), bind("Ctrl+Alt+Space"));
        assert_eq!(shortcut_step(true, Some("  "), None), bind("Ctrl+Alt+Space"));
        assert_eq!(shortcut_step(true, None, Some("Ctrl+Alt+Space")), ShortcutStep::Keep);
        assert_eq!(shortcut_step(true, Some("Ctrl+Alt+V"), Some("Ctrl+Alt+Space")), bind("Ctrl+Alt+V"));
        assert!(DEFAULT_HOTKEY.parse::<Shortcut>().is_ok());
    }

    #[test]
    fn words_while_it_works_steer_and_do_not_start_a_second_turn() {
        let fleet = Fleet::new();
        assert!(matches!(next(&fleet, None), Next::Start), "the first words");
        assert!(matches!(next(&fleet, Some("c")), Next::Start), "at rest");

        let turn = fleet.enter_chat("c", false).unwrap();
        assert!(matches!(next(&fleet, Some("c")), Next::Wait), "the turn has no run yet");

        let run = fleet.open("c", CancelFlag::new(), None, 0, false);
        match next(&fleet, Some("c")) {
            Next::Steer(to) => assert_eq!(to.id, run.id),
            _ => panic!("a working run takes the words"),
        }
        fleet.cancel_tree(&run.id);
        assert!(matches!(next(&fleet, Some("c")), Next::Wait), "a stopped run would lose them");
        fleet.close(&run.id);
        drop(turn);
        assert!(matches!(next(&fleet, Some("c")), Next::Start));
    }

    #[test]
    fn a_voice_turn_is_not_remote() {
        let front = Front { app: "Notepad".into(), key: "notepad.exe".into(), pid: 4242, window_id: 1312 };
        let control = Control { front: Some(front.clone()), ..Default::default() };
        let input = turn_input("c".into(), "make it bold".into(), model(), control);
        assert!(!input.options.remote);
        assert!(input.spoken && input.tools_enabled);
        assert_eq!(input.options.control.and_then(|c| c.front), Some(front));
    }

    #[test]
    fn the_chat_has_the_desktop_on() {
        let db = Db::open_in_memory().unwrap();
        let id = new_chat(&db, "  open   Notepad ").unwrap();
        let chat = db.get_conversation(&id).unwrap().unwrap();
        assert!(chat.desktop_on);
        assert_eq!(chat.title, "open Notepad");
    }

    #[test]
    fn one_opening_is_one_chat_and_a_closed_bar_makes_none() {
        let db = Db::open_in_memory().unwrap();
        let control = VoiceControl::default();
        assert_eq!(control.chat_for(&db, "hello").unwrap(), None);
        control.lock().open = true;
        let first = control.chat_for(&db, "hello").unwrap().unwrap();
        assert_eq!(control.chat_for(&db, "and now").unwrap().as_ref(), Some(&first));
        db.delete_conversation(&first).unwrap();
        assert_ne!(control.chat_for(&db, "again").unwrap().unwrap(), first, "deleted in the main window");
    }

    #[test]
    fn two_presses_count_and_one_long_press_does_not() {
        // (key down, time) as the watcher reads it.
        let run = |samples: &[(bool, u64)]| {
            let mut taps = Taps::default();
            samples.iter().filter(|(down, at)| taps.sample(*down, *at)).count()
        };
        assert_eq!(run(&[(true, 0), (false, 50), (true, 300)]), 1);
        assert_eq!(run(&[(true, 0), (true, 25), (true, 500), (true, 2000)]), 0, "held down");
        assert_eq!(run(&[(true, 0), (false, 50), (true, 700)]), 0, "too far apart");
        assert_eq!(run(&[(true, 0), (false, 50), (true, 700), (false, 750), (true, 1000)]), 1, "the late one counts again");
        assert_eq!(run(&[(true, 0), (false, 50), (true, 300), (false, 350), (true, 500)]), 1, "three presses are one stop");
    }

    #[test]
    fn a_turns_events_open_and_close_its_questions() {
        let mut asked = Vec::new();
        let card = json!({ "type": "permission", "request": { "id": "p1", "capability": "desktop" } });
        note_question(&mut asked, &json!({ "type": "sub", "run_id": "child", "event": card }));
        note_question(&mut asked, &json!({ "type": "question", "id": "q1", "run_id": "r1" }));
        assert_eq!(
            asked,
            vec![
                Asked::Permission { id: "p1".into(), kind: "desktop".into() },
                Asked::Question { id: "q1".into(), run_id: "r1".into() }
            ]
        );
        note_question(&mut asked, &json!({ "type": "permission_gone", "id": "p1" }));
        assert_eq!(asked.len(), 1);
        note_question(&mut asked, &json!({ "type": "turn_finalized" }));
        assert!(asked.is_empty());
    }

    #[test]
    fn the_front_window_line_has_no_title() {
        let line = Front { app: "Notepad".into(), key: "notepad.exe".into(), pid: 4242, window_id: 1312 }.line();
        assert_eq!(
            line,
            "\n\n[In front of the user: Notepad (pid 4242, window_id 1312). \"This\", \"here\" and \"it\" usually mean that window.]"
        );
    }
}
