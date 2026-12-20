//! Live (Part VII of plans/VOICE_CONTROL_PLAN.md): a model that hears and sees all the time, over
//! OpenRouter's Realtime API, an alpha. This file is the connection (`VC-19`) and the question
//! whether a key may use it (`VC-18`). What the model may do is in `voice_control/live_tools.rs`.
//!
//! The socket is opened here, so the key never reaches a page or the phone. It costs by the minute,
//! also in silence, so it closes in silence and the speech detector on this computer opens it again.

use std::collections::{HashSet, VecDeque};
use std::sync::Arc;
use std::time::Duration;

use async_tungstenite::tungstenite::client::IntoClientRequest;
use async_tungstenite::tungstenite::{self, Message};
use base64::Engine as _;
use futures_util::future::BoxFuture;
use futures_util::StreamExt;
use serde_json::{json, Value};
use tokio::sync::mpsc::{unbounded_channel, UnboundedReceiver};
use tokio::time::Instant;

use super::voice_session::VoiceEvent;

/// `D20`: the one model that hears, sees, calls tools and gives back the words as text.
pub const MODEL: &str = "google/gemini-live-duplex-1";
const API: &str = "openrouter.ai/api/alpha/realtime";
pub const NO_ACCESS: &str = "Your OpenRouter key can't use live models yet.";
/// What its sound comes as.
pub const SOUND_RATE: u32 = 24_000;

/// Sound kept while the connection is closed, so the first words are not cut: 2 s of 16 kHz PCM16.
const PREROLL_BYTES: usize = 2 * 32_000;
/// Sound kept while it connects, which took 2.4 to 3.6 s in a test by someone else.
const WAIT_BYTES: usize = 20 * 32_000;
const CONNECT_WITHIN: Duration = Duration::from_secs(20);

pub fn socket_url() -> String {
    format!("wss://{API}?model={MODEL}")
}

pub fn models_url() -> String {
    format!("https://{API}/models")
}

// ---------------------------------------------------------------------------
// May this key use it? (`VC-18`)
// ---------------------------------------------------------------------------

/// Asks for the key's live models. Gives the price for a minute, when the answer names one.
pub async fn check(client: &reqwest::Client, url: &str, key: &str) -> Result<Option<f64>, String> {
    let asked = client.get(url).bearer_auth(key).timeout(Duration::from_secs(15)).send().await;
    let reply = asked.map_err(|_| "I couldn't reach OpenRouter. Try again.".to_string())?;
    let status = reply.status();
    if status.as_u16() == 401 || status.as_u16() == 403 {
        return Err(NO_ACCESS.to_string());
    }
    if !status.is_success() {
        return Err(format!("OpenRouter answered {}. Try again.", status.as_u16()));
    }
    let body: Value = reply.json().await.map_err(|_| "I couldn't read OpenRouter's answer. Try again.".to_string())?;
    let model = body["data"].as_array().and_then(|all| all.iter().find(|m| m["id"] == MODEL));
    Ok(per_minute(model.ok_or(NO_ACCESS)?))
}

/// The smallest price for a minute in the model's data. The alpha does not document the field, so
/// every one that speaks of a minute is read.
fn per_minute(value: &Value) -> Option<f64> {
    let smallest = |a: Option<f64>, b: Option<f64>| match (a, b) {
        (Some(a), Some(b)) => Some(a.min(b)),
        (a, b) => a.or(b),
    };
    match value {
        Value::Object(fields) => fields.iter().fold(None, |found, (name, v)| {
            let here = name.to_ascii_lowercase().contains("minute").then(|| number(v)).flatten().filter(|p| *p > 0.0);
            smallest(found, smallest(here, per_minute(v)))
        }),
        Value::Array(all) => all.iter().fold(None, |found, v| smallest(found, per_minute(v))),
        _ => None,
    }
}

fn number(value: &Value) -> Option<f64> {
    value.as_f64().or_else(|| value.as_str()?.parse().ok())
}

/// What the question before switching Live on says about the price (`VC-UI-13`).
pub fn price_line(per_minute: Option<f64>) -> String {
    match per_minute {
        Some(price) => format!("It costs about ${price:.2} a minute, and more while it looks."),
        None => "It costs money for each minute, and more while it looks.".to_string(),
    }
}

// ---------------------------------------------------------------------------
// What the connection tells, and what it is told
// ---------------------------------------------------------------------------

/// What a new connection is given. Both hold until it closes.
#[derive(Debug, Clone, Default)]
pub struct Setup {
    pub instructions: String,
    /// `{name, description, parameters}` each.
    pub tools: Vec<Value>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Event {
    /// The connection is open: the live model listens.
    Open,
    /// The person's words so far, or with `done` all of them.
    Words { text: String, done: bool },
    /// The person began to speak: its voice stops.
    Cut,
    /// A piece of its answer as text.
    Answer(String),
    /// A piece of its voice: base64 of 16-bit samples at [`SOUND_RATE`].
    Sound(String),
    /// The reply is over.
    Replied,
    /// A connection closed: how long it was open and what was billed, as far as it said.
    Used { seconds: u64, cost: Option<f64>, input: u64, output: u64 },
    /// Live is not available. The hearing on this computer goes on.
    Lost,
}

/// The other side of the connection.
pub trait Host: Send + Sync + 'static {
    fn setup(&self) -> Setup;
    fn on(&self, event: Event);
    /// Runs one tool. What it says goes back to the model.
    fn call(self: Arc<Self>, name: String, args: Value) -> BoxFuture<'static, String>;
    /// A JPEG of the window it may see now, as base64.
    fn picture(self: Arc<Self>) -> BoxFuture<'static, Option<String>>;
    /// A run works, so silence does not close the connection.
    fn busy(&self) -> bool;
}

pub enum Cmd {
    /// 16 kHz mono 16-bit sound.
    Audio(Vec<u8>),
    /// The speech detector on this computer heard the person start.
    Speech,
    Close,
}

#[derive(Debug, Clone, Copy)]
pub struct Times {
    /// Nobody spoke and nothing works for this long: it closes.
    pub idle: Duration,
    /// No sound arrives for this long: the mic is muted, so it closes.
    pub muted: Duration,
    /// The alpha ends a session after 30 minutes.
    pub limit: Duration,
    /// Words with no more of them for this long are all there.
    pub words: Duration,
    /// A reply with nothing more for this long is over.
    pub reply: Duration,
    pub tick: Duration,
    pub picture: Duration,
}

impl Default for Times {
    fn default() -> Self {
        Times {
            idle: Duration::from_secs(60),
            muted: Duration::from_secs(3),
            limit: Duration::from_secs(29 * 60),
            words: Duration::from_millis(1200),
            reply: Duration::from_secs(10),
            tick: Duration::from_millis(200),
            picture: Duration::from_secs(1),
        }
    }
}

/// What the screen is told of an event. These are the events the hearing on this computer sends
/// too, so the bar, the phone and the sound output take both. `speak`: its voice is played (`D1`).
pub fn voice_event(event: &Event, seq: u32, speak: bool) -> Option<VoiceEvent> {
    match event {
        Event::Open => Some(VoiceEvent::Live { on: true }),
        Event::Lost => Some(VoiceEvent::Live { on: false }),
        Event::Cut => Some(VoiceEvent::Yield),
        // Its words come in pieces, so "stop" may only be the start of "stop the music". A stop
        // counts when the words are all there, at most a moment later.
        Event::Words { text, done: false } => Some(VoiceEvent::Partial { text: text.clone(), stop: false }),
        Event::Sound(pcm) if speak => Some(VoiceEvent::LiveAudio { seq, sample_rate: SOUND_RATE, pcm: pcm.clone() }),
        // The finished words go through the session, which knows their language.
        _ => None,
    }
}

// ---------------------------------------------------------------------------
// The connection
// ---------------------------------------------------------------------------

/// Why a connection ended.
#[derive(Debug, PartialEq, Eq)]
enum End {
    /// We closed it, for good.
    Closed,
    /// Silence, mute or its time limit: the next words open it again.
    Idle,
    Lost,
}

fn hold(held: &mut VecDeque<Vec<u8>>, sound: Vec<u8>, cap: usize) {
    held.push_back(sound);
    let mut size: usize = held.iter().map(Vec::len).sum();
    while size > cap {
        size -= held.pop_front().map_or(0, |b| b.len());
    }
}

/// Holds the connection from the start of a voice session to its end.
pub async fn run<H: Host>(url: String, key: String, host: Arc<H>, mut cmds: UnboundedReceiver<Cmd>, times: Times) {
    let mut held = VecDeque::new();
    loop {
        match connected(&url, &key, &host, &mut cmds, &mut held, times).await {
            End::Closed => return,
            End::Lost => return host.on(Event::Lost),
            End::Idle => {}
        }
        // Closed in silence, keeping the last moment of sound.
        loop {
            match cmds.recv().await {
                Some(Cmd::Audio(sound)) => hold(&mut held, sound, PREROLL_BYTES),
                Some(Cmd::Speech) => break,
                Some(Cmd::Close) | None => return,
            }
        }
    }
}

fn append(sound: &[u8]) -> Message {
    let audio = base64::engine::general_purpose::STANDARD.encode(sound);
    Message::text(json!({ "type": "input_audio_buffer.append", "audio": audio }).to_string())
}

fn session_update(setup: Setup) -> Message {
    let tools: Vec<Value> = setup
        .tools
        .into_iter()
        .map(|mut tool| {
            tool["type"] = json!("function");
            tool
        })
        .collect();
    let session = json!({
        "type": "realtime",
        "instructions": setup.instructions,
        "reasoning": { "effort": "low" },
        "audio": { "input": { "format": { "type": "audio/pcm", "rate": 16_000 } } },
        "tools": tools,
        "tool_choice": "auto",
    });
    // The id comes back on an error about it.
    Message::text(json!({ "type": "session.update", "event_id": "setup", "session": session }).to_string())
}

/// Why the socket failed, without anything of the request: that holds the key.
fn why(e: &tungstenite::Error) -> String {
    match e {
        tungstenite::Error::Http(reply) => format!("OpenRouter answered {}", reply.status().as_u16()),
        other => other.to_string(),
    }
}

async fn open_socket(
    url: &str,
    key: &str,
) -> Result<async_tungstenite::WebSocketStream<async_tungstenite::tokio::ConnectStream>, String> {
    let mut request = url.into_client_request().map_err(|e| why(&e))?;
    let bearer = format!("Bearer {key}").parse().map_err(|_| "the key has a character it can't have".to_string())?;
    request.headers_mut().insert("authorization", bearer);
    let connect = async_tungstenite::tokio::connect_async(request);
    match tokio::time::timeout(CONNECT_WITHIN, connect).await {
        Ok(Ok((socket, _))) => Ok(socket),
        Ok(Err(e)) => Err(why(&e)),
        Err(_) => Err("no answer".to_string()),
    }
}

/// What one connection keeps track of.
struct Talk {
    /// The words of the utterance that is being heard.
    words: String,
    words_at: Instant,
    /// Its id, and the ids whose words were given out before their end was told.
    item: String,
    given: HashSet<String>,
    /// Tool calls that have no answer yet.
    pending: HashSet<String>,
    /// A reply is expected or under way.
    replying: bool,
    /// The person's last words have no sign of a reply yet.
    due: bool,
    /// The response that runs has called a tool.
    called: bool,
    /// The last sign of the reply.
    output_at: Instant,
    /// The last sign of anybody.
    active_at: Instant,
    audio_at: Instant,
    cost: Option<f64>,
    input: u64,
    output: u64,
    unknown: HashSet<String>,
}

impl Talk {
    fn new() -> Self {
        let now = Instant::now();
        Talk {
            words: String::new(),
            words_at: now,
            item: String::new(),
            given: HashSet::new(),
            pending: HashSet::new(),
            replying: false,
            due: false,
            called: false,
            output_at: now,
            active_at: now,
            audio_at: now,
            cost: None,
            input: 0,
            output: 0,
            unknown: HashSet::new(),
        }
    }

    /// The model says or does something.
    fn answering(&mut self) {
        self.replying = true;
        self.due = false;
        self.output_at = Instant::now();
        self.active_at = self.output_at;
    }

    /// The other side closed the connection as it may. The next words open it again, unless some
    /// are not dealt with: then the hearing here takes over, with them.
    fn let_go(&self) -> End {
        if self.due || !self.words.is_empty() {
            End::Lost
        } else {
            End::Idle
        }
    }

    /// The words of this utterance have had no end told, and none is waited for.
    fn give_words<H: Host>(&mut self, host: &Arc<H>) {
        let heard = std::mem::take(&mut self.words);
        if !self.item.is_empty() {
            self.given.insert(self.item.clone());
        }
        self.tell_words(host, &heard);
    }

    /// The model says an utterance is over, with all its words.
    fn words_done<H: Host>(&mut self, host: &Arc<H>, text: Option<&str>, item: &str) {
        // Given out already, when nothing more came.
        if self.given.remove(item) {
            return;
        }
        // The words of a later utterance stay.
        let mine = item.is_empty() || item == self.item;
        let heard = if mine { std::mem::take(&mut self.words) } else { String::new() };
        self.tell_words(host, text.unwrap_or(&heard));
    }

    fn tell_words<H: Host>(&mut self, host: &Arc<H>, text: &str) {
        let text = text.trim().to_string();
        if text.chars().any(char::is_alphanumeric) {
            host.on(Event::Words { text, done: true });
            // A reply is due.
            self.replying = true;
            self.due = true;
            self.output_at = Instant::now();
        }
    }
}

/// One event of the model. `Some` when the connection is over.
fn handle<H: Host>(
    event: &Value,
    talk: &mut Talk,
    host: &Arc<H>,
    calls: &tokio::sync::mpsc::UnboundedSender<(String, String)>,
) -> Option<End> {
    let text = |name: &str| event[name].as_str().unwrap_or_default();
    match text("type") {
        "input_audio_buffer.speech_started" => {
            talk.active_at = Instant::now();
            host.on(Event::Cut);
        }
        "conversation.item.input_audio_transcription.delta" => {
            talk.item = text("item_id").to_string();
            talk.words.push_str(text("delta"));
            talk.words_at = Instant::now();
            talk.active_at = talk.words_at;
            host.on(Event::Words { text: talk.words.trim().to_string(), done: false });
        }
        "conversation.item.input_audio_transcription.completed" => {
            talk.active_at = Instant::now();
            talk.words_done(host, event["transcript"].as_str(), text("item_id"));
        }
        // The GA names, and the older ones.
        "response.output_audio.delta" | "response.audio.delta" => {
            talk.answering();
            host.on(Event::Sound(text("delta").to_string()));
        }
        "response.output_audio_transcript.delta" | "response.audio_transcript.delta" | "response.output_text.delta" => {
            talk.answering();
            host.on(Event::Answer(text("delta").to_string()));
        }
        "response.function_call_arguments.done" => {
            // What they said is what the call is about.
            if !talk.words.is_empty() {
                talk.give_words(host);
            }
            talk.answering();
            talk.called = true;
            let id = text("call_id").to_string();
            talk.pending.insert(id.clone());
            let args = serde_json::from_str::<Value>(text("arguments")).unwrap_or(Value::Null);
            let (call, calls) = (host.clone().call(text("name").to_string(), args), calls.clone());
            tokio::spawn(async move {
                let _ = calls.send((id, call.await));
            });
        }
        "openrouter.tool_call.cancelled" => {
            for id in event["call_ids"].as_array().into_iter().flatten().filter_map(Value::as_str) {
                talk.pending.remove(id);
            }
        }
        "response.done" => {
            let response = &event["response"];
            let usage = &response["usage"];
            talk.input += usage["input_tokens"].as_u64().unwrap_or(0);
            talk.output += usage["output_tokens"].as_u64().unwrap_or(0);
            if let Some(cost) = number(&usage["cost"]) {
                talk.cost = Some(talk.cost.unwrap_or(0.0) + cost);
            }
            if !talk.words.is_empty() {
                talk.give_words(host);
            }
            talk.output_at = Instant::now();
            // After a tool call the model goes on in a response of its own.
            if !std::mem::take(&mut talk.called) && talk.pending.is_empty() && std::mem::take(&mut talk.replying) {
                host.on(Event::Replied);
            }
        }
        "error" => {
            let code = event["error"]["code"].as_str().unwrap_or_default();
            eprintln!("live: {code}: {}", event["error"]["message"].as_str().unwrap_or_default());
            if ["idle_timeout", "max_session_duration", "reservation_expired", "server_restart"].contains(&code) {
                return Some(talk.let_go());
            }
            const FATAL: &[&str] = &[
                "client_frame_rejected",
                "provider_unavailable",
                "relay_error",
                "authorization_unavailable",
                "budget_exhausted",
                "access_revoked",
                "rate_limited",
                "buffer_overflow",
                "session_limit_reached",
                "invalid_session",
                "unknown_parameter",
            ];
            // Without its instructions and tools it must not listen.
            let setup = event["error"]["event_id"] == "setup";
            if setup || FATAL.contains(&code) {
                return Some(End::Lost);
            }
        }
        // Known, and nothing to do.
        "session.created"
        | "session.updated"
        | "response.created"
        | "response.output_item.added"
        | "response.output_item.done"
        | "response.content_part.added"
        | "response.content_part.done"
        | "response.output_audio.done"
        | "response.output_audio_transcript.done"
        | "response.output_text.done"
        | "response.function_call_arguments.delta"
        | "conversation.item.added"
        | "conversation.item.created"
        | "conversation.item.done"
        | "input_audio_buffer.speech_stopped"
        | "input_audio_buffer.committed"
        | "rate_limits.updated"
        | "openrouter.keepalive" => {}
        // `D21`: there was no trial, so every name I do not know is written down.
        other => {
            if talk.unknown.insert(other.to_string()) {
                eprintln!("live: unknown event {other}");
            }
        }
    }
    None
}

/// One connection, from opening it to its end.
async fn connected<H: Host>(
    url: &str,
    key: &str,
    host: &Arc<H>,
    cmds: &mut UnboundedReceiver<Cmd>,
    held: &mut VecDeque<Vec<u8>>,
    times: Times,
) -> End {
    let opening = open_socket(url, key);
    tokio::pin!(opening);
    let socket = loop {
        tokio::select! {
            opened = &mut opening => match opened {
                Ok(socket) => break socket,
                Err(e) => {
                    eprintln!("live: {e}");
                    return End::Lost;
                }
            },
            cmd = cmds.recv() => match cmd {
                Some(Cmd::Audio(sound)) => hold(held, sound, WAIT_BYTES),
                Some(Cmd::Speech) => {}
                Some(Cmd::Close) | None => return End::Closed,
            },
        }
    };
    let (mut to, mut from) = socket.split();
    if to.send(session_update(host.setup())).await.is_err() {
        return End::Lost;
    }
    for sound in held.drain(..) {
        if to.send(append(&sound)).await.is_err() {
            return End::Lost;
        }
    }
    host.on(Event::Open);

    let opened = Instant::now();
    let mut talk = Talk::new();
    let (calls, mut answers) = unbounded_channel::<(String, String)>();
    let (pictured, mut pictures) = unbounded_channel::<Option<String>>();
    let (mut picturing, mut picture_at) = (false, opened);
    let mut tick = tokio::time::interval(times.tick);

    let end = loop {
        let sent = tokio::select! {
            cmd = cmds.recv() => match cmd {
                Some(Cmd::Audio(sound)) => {
                    talk.audio_at = Instant::now();
                    to.send(append(&sound)).await
                }
                Some(Cmd::Speech) => {
                    talk.active_at = Instant::now();
                    Ok(())
                }
                Some(Cmd::Close) | None => break End::Closed,
            },
            message = from.next() => match message {
                Some(Ok(Message::Text(line))) => {
                    let event = serde_json::from_str::<Value>(line.as_str()).unwrap_or(Value::Null);
                    match handle(&event, &mut talk, host, &calls) {
                        Some(end) => break end,
                        None => Ok(()),
                    }
                }
                Some(Ok(Message::Close(frame))) => {
                    let code = frame.map_or(1005, |f| u16::from(f.code));
                    // Its time was up, or the server starts again. The next words open it.
                    if code == 1000 || code == 1012 {
                        break talk.let_go();
                    }
                    eprintln!("live: closed with {code}");
                    break End::Lost;
                }
                Some(Ok(_)) => Ok(()),
                Some(Err(e)) => {
                    eprintln!("live: {}", why(&e));
                    break End::Lost;
                }
                None => break End::Lost,
            },
            Some((id, output)) = answers.recv() => {
                talk.answering();
                if talk.pending.remove(&id) {
                    let item = json!({ "type": "function_call_output", "call_id": id, "output": output });
                    to.send(Message::text(json!({ "type": "conversation.item.create", "item": item }).to_string())).await
                } else {
                    Ok(())
                }
            }
            Some(picture) = pictures.recv() => {
                picturing = false;
                match picture {
                    Some(video) if talk.audio_at.elapsed() < times.muted => {
                        to.send(Message::text(json!({ "type": "input_video_buffer.append", "video": video }).to_string())).await
                    }
                    _ => Ok(()),
                }
            }
            _ = tick.tick() => {
                let now = Instant::now();
                if !talk.words.is_empty() && now.duration_since(talk.words_at) >= times.words {
                    talk.give_words(host);
                }
                if talk.replying && talk.pending.is_empty() && now.duration_since(talk.output_at) >= times.reply {
                    talk.replying = false;
                    host.on(Event::Replied);
                }
                // A muted mic sends nothing, and then nothing is looked at either.
                let muted = now.duration_since(talk.audio_at) >= times.muted;
                if !muted && !picturing && now >= picture_at {
                    picturing = true;
                    picture_at = now + times.picture;
                    let (look, pictured) = (host.clone().picture(), pictured.clone());
                    tokio::spawn(async move {
                        let _ = pictured.send(look.await);
                    });
                }
                let waiting = !talk.pending.is_empty() || talk.replying || !talk.words.is_empty();
                // A tool may wait for the person's click for as long as they like. It is not paid
                // for: the act goes on without the connection.
                let silent = now.duration_since(talk.output_at);
                if muted && (!waiting || silent >= times.reply) {
                    break End::Idle;
                }
                let quiet = (!waiting || silent >= times.idle) && !host.busy();
                if quiet && (now.duration_since(talk.active_at) >= times.idle || now.duration_since(opened) >= times.limit) {
                    break End::Idle;
                }
                Ok(())
            }
        };
        if let Err(e) = sent {
            eprintln!("live: {}", why(&e));
            break End::Lost;
        }
    };
    // What was said and answered is written down. When the connection is lost, the hearing on this
    // computer goes on with what is open, so nothing is told to be over.
    if end != End::Lost {
        if !talk.words.is_empty() {
            talk.give_words(host);
        }
        host.on(Event::Replied);
    }
    host.on(Event::Used { seconds: opened.elapsed().as_secs(), cost: talk.cost, input: talk.input, output: talk.output });
    let _ = tokio::time::timeout(Duration::from_secs(1), to.send(Message::Close(None))).await;
    end
}

#[cfg(test)]
mod tests {
    use std::sync::Mutex;

    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;
    use tokio::sync::mpsc::UnboundedSender;

    use super::*;

    const KEY: &str = "sk-or-secret-key";

    #[derive(Default)]
    struct Fake {
        events: Mutex<Vec<Event>>,
        calls: Mutex<Vec<(String, Value)>>,
        /// Its tools wait for a click that does not come.
        asks: bool,
        looked: std::sync::atomic::AtomicUsize,
    }

    impl Host for Fake {
        fn setup(&self) -> Setup {
            Setup {
                instructions: "Listen.".into(),
                tools: vec![json!({ "name": "click", "parameters": { "type": "object" } })],
            }
        }
        fn on(&self, event: Event) {
            self.events.lock().unwrap().push(event);
        }
        fn call(self: Arc<Self>, name: String, args: Value) -> BoxFuture<'static, String> {
            self.calls.lock().unwrap().push((name, args));
            if self.asks {
                return Box::pin(std::future::pending());
            }
            Box::pin(async { "Clicked.".to_string() })
        }
        fn picture(self: Arc<Self>) -> BoxFuture<'static, Option<String>> {
            self.looked.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            let picture = self.asks.then(|| "jpeg".to_string());
            Box::pin(async { picture })
        }
        fn busy(&self) -> bool {
            false
        }
    }

    type Socket = async_tungstenite::WebSocketStream<async_tungstenite::tokio::TokioAdapter<tokio::net::TcpStream>>;

    async fn listener() -> (TcpListener, String) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("ws://{}", listener.local_addr().unwrap());
        (listener, url)
    }

    async fn accept(listener: &TcpListener) -> Socket {
        let (stream, _) = listener.accept().await.unwrap();
        async_tungstenite::tokio::accept_async(stream).await.unwrap()
    }

    /// The next message of the client, as JSON. `None` when it closed.
    async fn read(socket: &mut Socket) -> Option<Value> {
        let next = tokio::time::timeout(Duration::from_secs(5), socket.next()).await.expect("the client says nothing");
        match next {
            Some(Ok(Message::Text(line))) => serde_json::from_str(line.as_str()).ok(),
            _ => None,
        }
    }

    async fn say(socket: &mut Socket, event: Value) {
        socket.send(Message::text(event.to_string())).await.unwrap();
    }

    /// Waits until the host has heard an event that `wanted` accepts.
    async fn heard(host: &Arc<Fake>, wanted: impl Fn(&Event) -> bool) {
        for _ in 0..500 {
            if host.events.lock().unwrap().iter().any(&wanted) {
                return;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("not heard: {:?}", host.events.lock().unwrap());
    }

    fn quick() -> Times {
        Times {
            idle: Duration::from_secs(60),
            muted: Duration::from_secs(60),
            limit: Duration::from_secs(600),
            words: Duration::from_millis(100),
            reply: Duration::from_millis(300),
            tick: Duration::from_millis(20),
            picture: Duration::from_secs(60),
        }
    }

    fn start(url: String, times: Times) -> (Arc<Fake>, UnboundedSender<Cmd>, tokio::task::JoinHandle<()>) {
        start_with(Fake::default(), url, times)
    }

    fn start_with(host: Fake, url: String, times: Times) -> (Arc<Fake>, UnboundedSender<Cmd>, tokio::task::JoinHandle<()>) {
        let host = Arc::new(host);
        let (cmds, receive) = unbounded_channel();
        let task = tokio::spawn(run(url, KEY.to_string(), host.clone(), receive, times));
        (host, cmds, task)
    }

    #[tokio::test]
    async fn live_and_local_send_the_same_events() {
        let (listener, url) = listener().await;
        let (host, cmds, _task) = start(url, quick());
        let mut server = accept(&listener).await;
        let setup = read(&mut server).await.unwrap();
        assert_eq!(setup["type"], "session.update");
        assert_eq!(setup["session"]["instructions"], "Listen.");
        assert_eq!(setup["session"]["reasoning"]["effort"], "low");
        assert_eq!(setup["session"]["tools"][0]["type"], "function");

        cmds.send(Cmd::Audio(vec![1, 2])).unwrap();
        assert_eq!(read(&mut server).await.unwrap()["type"], "input_audio_buffer.append");

        let delta = "conversation.item.input_audio_transcription.delta";
        say(&mut server, json!({ "type": "input_audio_buffer.speech_started" })).await;
        say(&mut server, json!({ "type": delta, "item_id": "i1", "delta": "scroll " })).await;
        say(&mut server, json!({ "type": delta, "item_id": "i1", "delta": "down" })).await;
        let done = "conversation.item.input_audio_transcription.completed";
        say(&mut server, json!({ "type": done, "item_id": "i1", "transcript": "Scroll down." })).await;
        say(&mut server, json!({ "type": "response.output_audio.delta", "delta": "AAA=" })).await;
        say(&mut server, json!({ "type": "response.output_audio_transcript.delta", "delta": "Done." })).await;
        say(&mut server, json!({ "type": "response.done", "response": { "usage": { "cost": 0.01 } } })).await;
        heard(&host, |e| *e == Event::Replied).await;

        let told: Vec<VoiceEvent> =
            host.events.lock().unwrap().iter().filter_map(|e| voice_event(e, 1, true)).collect();
        assert!(told.contains(&VoiceEvent::Live { on: true }));
        assert!(told.contains(&VoiceEvent::Yield));
        assert!(told.contains(&VoiceEvent::Partial { text: "scroll down".into(), stop: false }));
        assert!(told.iter().any(|e| matches!(e, VoiceEvent::LiveAudio { sample_rate: 24_000, .. })));
        assert!(host.events.lock().unwrap().contains(&Event::Words { text: "Scroll down.".into(), done: true }));
        // Without spoken answers its voice is not played.
        assert_eq!(voice_event(&Event::Sound("AAA=".into()), 1, false), None);

        cmds.send(Cmd::Close).unwrap();
        heard(&host, |e| matches!(e, Event::Used { cost: Some(c), .. } if *c == 0.01)).await;
    }

    #[tokio::test]
    async fn a_late_end_of_old_words_keeps_the_new_ones() {
        let (listener, url) = listener().await;
        let (host, cmds, _task) = start(url, quick());
        let mut server = accept(&listener).await;
        read(&mut server).await.unwrap();
        let delta = "conversation.item.input_audio_transcription.delta";
        let done = "conversation.item.input_audio_transcription.completed";
        let said = |text: &str| Event::Words { text: text.into(), done: true };

        // The first words are given out in the silence after them.
        say(&mut server, json!({ "type": delta, "item_id": "i1", "delta": "open the file" })).await;
        heard(&host, |e| *e == said("open the file")).await;
        // The next ones are on their way when the first ones' end is told.
        say(&mut server, json!({ "type": delta, "item_id": "i2", "delta": "and save it" })).await;
        say(&mut server, json!({ "type": done, "item_id": "i1", "transcript": "Open the file." })).await;
        heard(&host, |e| *e == said("and save it")).await;
        assert!(!host.events.lock().unwrap().contains(&said("Open the file.")), "told once");
        cmds.send(Cmd::Close).unwrap();
    }

    #[tokio::test]
    async fn a_tool_call_is_answered_and_the_reply_goes_on() {
        let (listener, url) = listener().await;
        let (host, cmds, _task) = start(url, quick());
        let mut server = accept(&listener).await;
        read(&mut server).await.unwrap();

        // Words with no end of their own are all there before the call.
        let delta = "conversation.item.input_audio_transcription.delta";
        say(&mut server, json!({ "type": delta, "item_id": "i1", "delta": "click OK" })).await;
        let call = "response.function_call_arguments.done";
        say(&mut server, json!({ "type": call, "call_id": "c1", "name": "click", "arguments": "{\"a\":1}" })).await;
        say(&mut server, json!({ "type": "response.done", "response": {} })).await;

        let answer = read(&mut server).await.unwrap();
        assert_eq!(answer["item"], json!({ "type": "function_call_output", "call_id": "c1", "output": "Clicked." }));
        assert_eq!(host.calls.lock().unwrap().as_slice(), [("click".to_string(), json!({ "a": 1 }))]);
        let events = host.events.lock().unwrap().clone();
        assert!(events.contains(&Event::Words { text: "click OK".into(), done: true }));
        assert!(!events.contains(&Event::Replied), "the model has not said its last word");

        say(&mut server, json!({ "type": "response.done", "response": {} })).await;
        heard(&host, |e| *e == Event::Replied).await;
        cmds.send(Cmd::Close).unwrap();
    }

    #[tokio::test]
    async fn silence_closes_the_connection() {
        let (listener, url) = listener().await;
        let times = Times { idle: Duration::from_millis(200), ..quick() };
        let (host, cmds, _task) = start(url, times);
        let mut server = accept(&listener).await;
        read(&mut server).await.unwrap();
        assert_eq!(read(&mut server).await, None, "it closed");
        assert!(!host.events.lock().unwrap().contains(&Event::Lost));

        // The sound of the first words is kept until the connection is open again.
        cmds.send(Cmd::Audio(vec![7, 7])).unwrap();
        cmds.send(Cmd::Speech).unwrap();
        let mut server = accept(&listener).await;
        assert_eq!(read(&mut server).await.unwrap()["type"], "session.update");
        let first = read(&mut server).await.unwrap();
        assert_eq!(first["audio"], base64::engine::general_purpose::STANDARD.encode([7, 7]));
    }

    #[tokio::test]
    async fn a_muted_mic_closes_the_connection() {
        let (listener, url) = listener().await;
        let times = Times { muted: Duration::from_millis(200), ..quick() };
        let (_host, _cmds, _task) = start(url, times);
        let mut server = accept(&listener).await;
        read(&mut server).await.unwrap();
        assert_eq!(read(&mut server).await, None);
    }

    /// Mute means no pictures and no bill, also while a question waits for a click.
    #[tokio::test]
    async fn a_muted_mic_closes_the_connection_while_a_question_is_open() {
        let (listener, url) = listener().await;
        let times = Times { muted: Duration::from_millis(150), picture: Duration::from_millis(20), ..quick() };
        let (host, _cmds, _task) = start_with(Fake { asks: true, ..Fake::default() }, url, times);
        let mut server = accept(&listener).await;
        read(&mut server).await.unwrap();
        let call = json!({ "type": "response.function_call_arguments.done", "call_id": "c1", "name": "click", "arguments": "{}" });
        say(&mut server, call).await;
        let mut pictures = 0;
        while let Some(message) = read(&mut server).await {
            assert_eq!(message["type"], "input_video_buffer.append", "the call is not answered");
            pictures += 1;
        }
        assert!(pictures > 0, "it looked while the mic was on");
        // The connection stays open for 300 ms more, which would be twice as many.
        assert!(pictures <= 9, "{pictures} pictures in 150 ms");
        let looked = host.looked.load(std::sync::atomic::Ordering::SeqCst);
        assert!(looked <= 9, "{looked} looks: none after the mute");
        assert!(!host.events.lock().unwrap().contains(&Event::Lost), "the next words open it again");
    }

    /// Nobody answers the question: it is not paid for by the minute.
    #[tokio::test]
    async fn an_open_question_does_not_keep_a_silent_connection() {
        let (listener, url) = listener().await;
        let times = Times { idle: Duration::from_millis(200), ..quick() };
        let (_host, _cmds, _task) = start_with(Fake { asks: true, ..Fake::default() }, url, times);
        let mut server = accept(&listener).await;
        read(&mut server).await.unwrap();
        let call = json!({ "type": "response.function_call_arguments.done", "call_id": "c1", "name": "click", "arguments": "{}" });
        say(&mut server, call).await;
        while read(&mut server).await.is_some() {}
    }

    /// The server closes as it may, but a command is open: it is not left lying.
    #[tokio::test]
    async fn a_command_that_is_still_due_goes_on_locally() {
        let (listener, url) = listener().await;
        let times = Times { reply: Duration::from_secs(60), ..quick() };
        let (host, _cmds, task) = start(url, times);
        let mut server = accept(&listener).await;
        read(&mut server).await.unwrap();
        let done = "conversation.item.input_audio_transcription.completed";
        say(&mut server, json!({ "type": done, "item_id": "i1", "transcript": "Scroll down." })).await;
        say(&mut server, json!({ "type": "error", "error": { "code": "server_restart" } })).await;
        heard(&host, |e| *e == Event::Lost).await;
        task.await.unwrap();
        assert!(!host.events.lock().unwrap().contains(&Event::Replied), "nothing came of it yet");
    }

    #[tokio::test]
    async fn a_lost_connection_goes_on_locally() {
        let (listener, url) = listener().await;
        let (host, _cmds, task) = start(url.clone(), quick());
        let mut server = accept(&listener).await;
        read(&mut server).await.unwrap();
        drop(server);
        heard(&host, |e| *e == Event::Lost).await;
        task.await.unwrap();

        // An error that ends the session does the same.
        let (host, _cmds, task) = start(url, quick());
        let mut server = accept(&listener).await;
        read(&mut server).await.unwrap();
        say(&mut server, json!({ "type": "error", "error": { "code": "budget_exhausted" } })).await;
        heard(&host, |e| *e == Event::Lost).await;
        task.await.unwrap();
    }

    /// An HTTP server that gives one answer to whatever is asked.
    async fn answers(status: &'static str, body: &'static str) -> String {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("127.0.0.1:{}", listener.local_addr().unwrap().port());
        tokio::spawn(async move {
            while let Ok((mut stream, _)) = listener.accept().await {
                let mut asked = [0; 4096];
                let _ = stream.read(&mut asked).await;
                let reply = format!(
                    "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = stream.write_all(reply.as_bytes()).await;
            }
        });
        url
    }

    #[tokio::test]
    async fn a_key_without_access_keeps_this_computer() {
        let client = reqwest::Client::new();
        let models = |url: String| format!("http://{url}/models");
        let refused = models(answers("403 Forbidden", "{}").await);
        assert_eq!(check(&client, &refused, KEY).await, Err(NO_ACCESS.to_string()));
        let without = models(answers("200 OK", r#"{"data":[{"id":"openai/gpt-realtime-2.1"}]}"#).await);
        assert_eq!(check(&client, &without, KEY).await, Err(NO_ACCESS.to_string()));
        let with = models(
            answers(
                "200 OK",
                r#"{"data":[{"id":"google/gemini-live-duplex-1","endpoints":[{"pricing":{"audio_per_minute":"0.09","video_per_minute":0.2,"prompt":"0.000001"}}]}]}"#,
            )
            .await,
        );
        assert_eq!(check(&client, &with, KEY).await, Ok(Some(0.09)));
        assert_eq!(price_line(Some(0.09)), "It costs about $0.09 a minute, and more while it looks.");

        // The socket refuses such a key too, and the session goes on locally.
        let socket = format!("ws://{}", answers("403 Forbidden", "{}").await);
        let (host, _cmds, task) = start(socket, quick());
        heard(&host, |e| *e == Event::Lost).await;
        task.await.unwrap();
    }

    #[tokio::test]
    async fn the_key_is_never_in_an_event() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("ws://{}", listener.local_addr().unwrap());
        let (host, cmds, task) = start(url, quick());
        let (stream, _) = listener.accept().await.unwrap();
        let sent = Arc::new(Mutex::new(String::new()));
        let seen = sent.clone();
        #[allow(clippy::result_large_err)]
        let look = move |request: &tungstenite::handshake::server::Request, reply| {
            let header = request.headers().get("authorization").and_then(|v| v.to_str().ok());
            *seen.lock().unwrap() = header.unwrap_or_default().to_string();
            Ok(reply)
        };
        let mut server = async_tungstenite::tokio::accept_hdr_async(stream, look).await.unwrap();
        let setup = read(&mut server).await.unwrap();
        cmds.send(Cmd::Close).unwrap();
        task.await.unwrap();

        assert_eq!(*sent.lock().unwrap(), format!("Bearer {KEY}"), "it travels in the header");
        assert!(!setup.to_string().contains(KEY));
        assert!(!format!("{:?}", host.events.lock().unwrap()).contains(KEY));
    }
}
