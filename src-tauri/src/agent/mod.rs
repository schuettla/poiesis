//! Agentic loop & built-in toolsets (PRD §7.5, §4.3). The backend owns the loop:
//! it inspects each model turn for tool calls, executes them (with permission),
//! and feeds results back until the model produces a final answer — emitting a
//! visible timeline of steps as it goes (CHT-9).

pub mod artifacts;
pub mod aside;
pub mod autocheck;
pub mod background;
pub mod board;
pub mod branch;
pub mod browser;
pub mod browser_step;
pub mod changes;
pub mod checkup;
pub mod classify;
pub mod codeexec;
pub mod coderun;
pub mod commands;
pub mod app_calls;
pub mod connector_gate;
pub mod credit;
pub mod context;
pub mod context_sizes;
pub mod decide;
pub mod desktop;
mod context_golden;
pub mod diagnostics;
pub mod diff;
pub mod duplicates;
pub mod episode;
pub mod evolve;
pub mod export;
pub mod filesystem;
pub mod fleet;
pub mod goal;
pub mod golden;
pub mod habit;
pub mod imagegen;
pub mod index;
pub mod leader;
pub mod inspect;
pub mod integrity;
pub mod ledger;
pub mod log;
pub mod mail;
pub mod mail_sync;
pub mod memory_skill;
pub mod patch;
pub mod phash;
pub mod plan;
pub mod present;
pub mod preview;
pub mod project;
pub mod projectsetup;
pub mod recall;
pub mod results;
pub mod rewind;
pub mod retrieval;
pub mod run;
pub mod selfmodel;
pub mod sentences;
pub mod sandbox;
pub mod screen;
pub mod skillpack;
pub mod subagents;
pub mod team;
pub mod team_folder;
pub mod team_voices;
pub mod symbols;
pub mod tier;
pub mod timeline;
pub mod toolsets;
pub mod toolrpc;
pub mod trash;
pub mod turn;
pub mod untrusted;
pub mod verify;
pub mod views;
pub mod websearch;
pub mod work;

use serde::{Deserialize, Serialize};

use crate::permissions::PermissionRequest;

/// One choice in an `ask_user` question.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct QuestionOption {
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

/// `CLI-UI-2`: what the Fleet row shows for a child that an agent app runs.
#[derive(Debug, Clone, Serialize)]
pub struct EngineBadge {
    pub id: String,
    /// "Claude Code".
    pub name: String,
    /// `XA-5`: the file in `public/agent-logos/`. Absent: the UI shows a letter.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub logo: Option<String>,
    /// `plan` | `api-key` | `own`.
    pub paid_by: Option<String>,
    /// The rule it cited (`U2`), or `asked`.
    pub because: Option<String>,
    /// That rule's words, for the hover.
    pub because_text: Option<String>,
    /// The app can take a message while it works. When it cannot, the steer box
    /// says it will be passed on at the next step.
    pub can_steer: bool,
    /// `USE-13`: a quick decision matched the message to this rule before the lead
    /// ran, and how sure it was. The Fleet row's dot.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub matched: Option<f32>,
}

/// Events streamed to the UI during an agent run. The frontend renders Step*
/// events as the timeline and Token events as the prose conclusion.
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum AgentEvent {
    /// `HRW-1`: the turn's two rows are saved, before any slow step. The bubble
    /// takes these ids at once, so every later patch and every id a block or
    /// proposal is anchored to is the real one from the start. A resumed run has
    /// no user row, so `user_message_id` is `None` for it.
    TurnSaved { user_message_id: Option<String>, assistant_message_id: String },
    /// `HRW-2`: older turns were summarized before this one ran, so the window
    /// can update its copy of the conversation's summary.
    Compacted { conversation_id: String, summary: String, summary_upto_message_id: String },
    /// `HRW-5`: the assistant row is written, last of all. `steps_json` is the
    /// timeline Rust folded and saved (null when the turn had no steps); the
    /// window shows this in place of the one it drew while the run worked, so
    /// what it shows is what a reload would show.
    TurnFinalized { message_id: String, steps_json: Option<String> },
    /// A tool step began — render a running timeline row.
    StepStart {
        id: String,
        verb: String,
        target: String,
        /// `RPC-1`: the step this one happened *inside*, when it was not the
        /// model that asked for it. A script running in the sandbox can make
        /// tool calls of its own, and forty of them arriving as ordinary
        /// timeline rows would read as forty things the model decided to do.
        /// Nested, they read as what they are: the work of the one step above.
        #[serde(skip_serializing_if = "Option::is_none")]
        parent: Option<String>,
    },
    /// A tool step finished — settle the row and show its result.
    StepDone { id: String, result: Option<String> },
    /// A tool step failed.
    StepError { id: String, error: String },
    /// A chunk of the final assistant prose.
    Token { text: String },
    /// A chunk of the model's *thinking*, which is not the answer (`HRN-UI-3`).
    ///
    /// Deliberately a separate event from `Token`, and it never reaches the
    /// message body. A reasoning model can spend minutes here before its first
    /// word of prose, and with nothing on this channel the run looked hung —
    /// the app's own timer ticking beside an empty screen.
    Thinking { run_id: String, text: String },
    /// The model is writing a long tool call, such as a whole report into a
    /// document. That can take minutes with no thinking and no prose, and the
    /// screen showed a frozen "Thinking" line. `label` is the call's `title` or
    /// `path` once the model has written it; `words` is about how much so far.
    /// Sent a few times a second at most (`agent::run::Writing`).
    Writing { run_id: String, label: Option<String>, words: usize },
    /// The assistant emitted an artifact to render in the Canvas panel (CHT-6).
    /// `meta_json` is the artifact's stored metadata — `None` for every kind
    /// but media, where it is what lets the stream render the same block the
    /// composer's direct path produces: provider, dimensions, cost (`STR-1`).
    Artifact {
        id: String,
        title: String,
        kind: String,
        content: String,
        meta_json: Option<String>,
    },
    /// The assistant emitted a typed, interactive workspace block to render inline
    /// in the assistant turn (Generative UI). `message_id` anchors it to the
    /// assistant message it belongs to; may be null if that row wasn't persisted.
    Block {
        id: String,
        message_id: Option<String>,
        kind: String,
        title: String,
        data: serde_json::Value,
    },
    /// An in-place update of an existing block (e.g. mark plan steps done, refresh
    /// a progress meter). The renderer patches the block matching `id`. Exactly
    /// one of `data` (the whole block) and `patch` (RFC 6902 changes to what the
    /// window holds) is set.
    BlockUpdate {
        id: String,
        title: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        data: Option<serde_json::Value>,
        #[serde(skip_serializing_if = "Option::is_none")]
        patch: Option<serde_json::Value>,
    },
    /// The per-conversation durable session state changed (Phase C `remember`).
    StateUpdate { state: serde_json::Value },
    /// The agent needs a capability — show the consent side panel (§5.4.4).
    Permission { request: PermissionRequest },
    /// A durable self entry was written/updated/forgotten (MEM-6 / REF-3).
    /// `collection` is "facts" | "lessons".
    MemoryWrite {
        op: String,
        name: String,
        description: String,
        collection: String,
        /// For `forget`, the trash filename that undoes it via `restore_trash`.
        /// Empty for `save` (undo = forget the new entry) and other ops.
        undo_token: String,
        /// `VLT-14`: the turn had read outside content when it wrote this. The toast
        /// then asks Keep or Undo and stays until the person answers.
        #[serde(default)]
        from_outside: bool,
    },
    /// Recall search results with provenance, for the expandable timeline step.
    Recall {
        id: String,
        matches: Vec<crate::db::SearchHit>,
    },
    /// `HAB-UI-1`: a lesson spoke up at this tool step. One plain line for the
    /// step's expanded detail, nothing in the stream itself.
    Fired { id: String, lesson: String, line: String },
    /// The Code Execution toolset ran a snippet (`DAT-UI-1`): the source, for the
    /// timeline step's on-demand disclosure — the same `⌄` control `Recall`
    /// uses, so the code is available without ever being dumped into the
    /// answer itself.
    Code {
        id: String,
        language: String,
        code: String,
    },
    /// `COD-UI-2`: a project task started. Hangs off the step matching `id`,
    /// like `Code`. `kind` is the task's `TaskKind`; a free-form command is
    /// `other`.
    TaskStarted {
        id: String,
        task: String,
        argv: Vec<String>,
        cwd: String,
        kind: project::TaskKind,
        timeout_secs: u64,
    },
    /// The latest line a running task printed, so a long build shows what it
    /// is doing. Throttled: not every line, just the newest one now and then.
    TaskOutput { id: String, line: String },
    /// A task finished, however it finished. The diagnostics come first in
    /// the step's disclosure, the raw tail below them (`COD-10`).
    TaskEnded {
        id: String,
        outcome: String,
        exit_code: Option<i32>,
        timed_out: bool,
        cancelled: bool,
        duration_ms: u64,
        diagnostics: Vec<diagnostics::Diagnostic>,
        tail: String,
    },
    /// One piece of outside text was marked untrusted (`TRU-1`/`TRU-2`) and fed
    /// to the model wrapped, not refused. Hangs off the step matching `id` the
    /// same way `Code`/`Recall` do — a call that wraps more than one source
    /// (e.g. several retrieved file excerpts) emits one of these per source,
    /// and the UI accumulates them (`TRU-UI-1`).
    Untrusted {
        id: String,
        /// User-facing provenance, e.g. "email from bob@x.com", "page at
        /// example.com", "file README.md".
        label: String,
        /// 0–3, `untrusted::Scan::risk`.
        risk: u8,
        flags: Vec<String>,
        /// The raw (unwrapped) text, for the step's on-demand disclosure.
        text: String,
    },
    /// The quick decision model says outside text a step read reads like an
    /// instruction to the assistant (`USE-8`). It arrives after the text went to
    /// the model, so it only marks the step; nothing is blocked. `p` is the
    /// probability, 0 to 1.
    UntrustedFlag {
        id: String,
        label: String,
        p: f32,
    },
    /// The agent proposed a self-change (SOUL-2 / RCP-2); `target` as in
    /// `change_proposals`. Never applied without the user saying yes.
    Proposal {
        id: String,
        target: String,
        rationale: String,
    },
    /// A file on disk changed. The Workbench marks the row, refreshes the branch
    /// it lives in, and adds an undo affordance. `undo_token` is a `file_trash`
    /// id; empty when the operation left nothing to reverse.
    FileChanged {
        op: String,
        path: String,
        undo_token: String,
    },
    /// The Browser toolset's live session changed (`BRW-UI-1`) — the panel
    /// replaces its state wholesale rather than patching, since every field
    /// (title, domain, screenshot, trail) can change on any one action.
    Browser { state: browser::BrowserPanelState },
    /// `CU-UI-4`: the Desktop panel, replaced whole like the Browser's.
    Desktop { state: desktop::DesktopPanelState },
    /// `VC-12`: rings for a phone to draw on its picture of the window.
    Point { items: Vec<desktop::Spotted> },
    /// `CU-12`: the person let me use the desktop in this chat from a question in the run.
    DesktopOn { on: bool },
    /// A message actually left the machine at the `auto` rung (`MAIL-3`) —
    /// there is no undo, so this is a receipt, not a write with an undo
    /// affordance like `MemoryWrite`. Not emitted for an `email` proposal's
    /// accept, which the disappearing card already announces.
    MailSent { to: String },
    /// `HRN-4`/`HRN-UI-2`: these steps are running at the same time, in this
    /// order. Emitted before their `StepStart`s, so the timeline can group them
    /// as one "3 things at once" band rather than stacking them one by one and
    /// making concurrent work look sequential.
    StepsParallel { ids: Vec<String> },
    /// `HRN-8`: this step's output was too big to paste into the transcript, so
    /// it was kept on disk and the model got a preview plus a handle. The user
    /// gets the whole thing, because the point is that they can read what the
    /// model chose not to.
    KeptResult {
        /// The tool call id, so this hangs off that step like `Code` does.
        id: String,
        /// The handle the model was given, e.g. `res_7f3a`.
        reference: String,
        bytes: usize,
        text: String,
    },
    /// `SUB-2`: a delegated child run started. `index` is its position in the
    /// `delegate` call, so the Fleet card can order rows the way the lead asked
    /// for them rather than the way they happen to finish.
    SubSpawned {
        run_id: String,
        conversation_id: String,
        agent: String,
        task: String,
        index: usize,
        /// `CLI-UI-2`: set when an agent app does this child's work.
        #[serde(skip_serializing_if = "Option::is_none")]
        engine: Option<EngineBadge>,
        /// `TEAM-14`: the role of the team member this run is, so the Coordination view can tie
        /// the run to a place on the chart; `item` is the plan item it was handed (from 1).
        #[serde(skip_serializing_if = "Option::is_none")]
        member: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        item: Option<usize>,
    },
    /// A question put on the permission panel is no longer wanted: the agent
    /// app hung up, or the run was stopped. The panel drops it.
    PermissionGone { id: String },
    /// One event from a child run, tagged with whose it is. Deliberately wraps
    /// rather than flattens: a permission prompt, an artifact or a browser
    /// state from a child reaches the UI already attributed, with no per-variant
    /// work and no chance of a child's step landing in the lead's own timeline.
    Sub { run_id: String, event: Box<AgentEvent> },
    /// A child finished. `status` is `done` | `stopped` | `error` (what the row
    /// says), `stop_reason` is why the loop ended (what the lead is told).
    SubEnded {
        run_id: String,
        status: String,
        stop_reason: String,
        summary: String,
        steps: usize,
        ms: u64,
        /// `PRF-2`: what an agent app's job changed and how the check went, when it changed files.
        #[serde(skip_serializing_if = "Option::is_none")]
        evidence: Option<serde_json::Value>,
    },
    /// `PAR-5`: a run waits for another chat to finish with the working folder (`reason` says
    /// which), or the wait is over (`None`).
    Held {
        run_id: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        reason: Option<String>,
    },
    /// `PRF-5`: a helper waits for another to finish changing the same place (`because` says
    /// which), or has its place now (`None`).
    SubWaiting {
        run_id: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        because: Option<String>,
    },
    /// `TEAM-10`: a team member's run began (it left the queue). `member` is its role in the
    /// team and `item` the plan item it was handed, when it was handed one.
    MemberStarted {
        /// The member's run, so a view can tell which of a role's runs it is.
        run_id: String,
        member: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        item: Option<usize>,
    },
    /// `TEAM-10`: a team member's run ended, however it ended.
    MemberEnded {
        /// The member's run, so a view can tell which of a role's runs it is.
        run_id: String,
        member: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        item: Option<usize>,
    },
    /// `TEAM-15`: something passed between the people of a team (the Board's rows, the chart's
    /// line widths). Sent as it is written, from the coordinator's turn and from member runs.
    Posted { post: crate::db::Post },
    /// The loop has a run id (`HRN-1`). Emitted once, before the first model
    /// call, so the UI can steer this run (`steer_run_cmd`) and size its meter.
    RunStarted {
        run_id: String,
        max_steps: usize,
        /// `OBS-3`: how much the model can hold. `None` when the provider does
        /// not say, in which case the meter shows no percentage rather than a
        /// made-up one.
        context_window: Option<usize>,
        /// `TIER-4`: what the turn really ran at. Can be lower than the listing
        /// said if the engine was restarted with less memory.
        tier: tier::ModelTier,
        /// `PAR-8`: the run is on this PC's model, of which there is one.
        local: bool,
    },
    /// One iteration of the loop began (`HRN-UI-3`'s meter). `step` is
    /// 1-based; `ms` is elapsed wall clock for the whole run so far.
    RunProgress {
        run_id: String,
        step: usize,
        max_steps: usize,
        ms: u64,
        /// `OBS-3`: an estimate of what this turn is about to send, against
        /// `context_window`. An estimate, and named as one — the exact number
        /// is the provider's tokenizer's business.
        context_tokens: usize,
        /// `RUN-1`: what this run has used so far, summed over its turns. `None`
        /// until a provider reports usage.
        usage: Option<crate::runtime::proxy::Usage>,
        /// `RUN-1`: `usage` priced for this run's model. `None` for a local run
        /// and for a model with no price: unknown is not free, so the run bar
        /// shows nothing rather than a zero.
        cost_usd: Option<f64>,
    },
    /// The loop finished, however it finished. Always emitted, immediately
    /// before the matching `Done`/`Cancelled`/`Error`, so the UI can tell a
    /// finished answer from what a run had in hand when its budget ran out.
    RunEnded {
        run_id: String,
        /// `completed` | `aborted` | `timeout` | `max_steps` | `error`.
        stop_reason: String,
        steps: usize,
        ms: u64,
        /// `OBS-1`: what the run cost, when the provider said. Null means
        /// unknown, which is not the same as free.
        usage: Option<crate::runtime::proxy::Usage>,
        /// `RUN-1a`: `usage` priced by the side that knows this run's model, so a
        /// child on a different model than its lead still arrives priced.
        cost_usd: Option<f64>,
        /// `PLN-5`: the plan as it stood when the run ended. A run that stopped
        /// at its step cap can then say which items it never reached, which is
        /// the honest version of "I stopped at my step limit". `None` for a run
        /// that never wrote one.
        plan: Option<plan::Plan>,
    },
    /// `PLN-1`/`PLN-UI-1`: the run wrote or revised its plan. Sent on every
    /// change, carrying the whole plan rather than a patch — a plan is a handful
    /// of short strings, and a card that rebuilds itself from the current state
    /// cannot drift out of step with the model's copy the way a patched one can.
    Plan {
        run_id: String,
        plan: plan::Plan,
    },
    /// A mid-run instruction was picked up and is now part of the transcript
    /// (`HRN-2`). The UI settles its optimistic "sent mid-run" mark on this.
    Steered { run_id: String, text: String },
    /// `WRK-3`: how this run works. `preset` is the slug, `source` is where the
    /// choice came from: `chat` (what the chat is set to) or `message` (a
    /// `/style` for this message alone). Sent once, before the first request.
    StyleSet { run_id: String, preset: String, name: String, source: String },
    /// `TEAM-3`: who answers this turn (`poiesis`, `persona:<id>`) and where that came
    /// from: `chat` (chosen for it), `default` (where chats start says so), `message`
    /// (`/lead x <message>`, this turn alone) or `none` (Poiesis, nothing says otherwise).
    /// The window learns a default it never saw, and stamps the reply with its author.
    LeaderSet { leader: String, source: String },
    /// `WRK-2`: the loop began an item. `item` is its place in the plan, 0-based.
    ItemStarted { run_id: String, item: usize, text: String, done_when: Option<String> },
    /// `WRK-2`: an item is over. `outcome` is `done` or `dropped`. The timeline
    /// draws the divider from this, so it is still there after a reload.
    ItemEnded { run_id: String, item: usize, text: String, outcome: String, why: Option<String> },
    /// `WRK-1`: a way of working did something. `mv` is the move's slug, `rule`
    /// the id of the rule behind it, `text` that rule as a sentence (what the
    /// hover will say), `from` where the rule comes from (`always`, `preset`,
    /// `learned`, `trying`) and `since` when it was learned. `state` is `fired`,
    /// or `skipped` when the person said "not this time" to it.
    Move {
        run_id: String,
        item: Option<usize>,
        mv: String,
        rule: String,
        text: String,
        from: String,
        since: String,
        state: String,
    },
    /// `WRK-4`: someone who never saw the work is looking at an item. `state` is
    /// `checking`, `checked` or `sent_back`; a send-back always has its `reason`.
    Review { run_id: String, item: usize, state: String, reason: Option<String> },
    /// `WRK-5`: the run forgot on purpose. The old transcript is gone; `note` is
    /// what the new start was handed. The timeline draws a divider that opens it.
    FreshStart { run_id: String, note: String },
    /// `WRK-6`: two ways of doing an item are being tried, each in its own copy.
    Branched { run_id: String, item: usize, id: String },
    /// `WRK-6`: one of them was kept. `kept` is `a` or `b`.
    BranchKept { run_id: String, item: usize, id: String, kept: String, reason: String },
    /// `WRK-1`: a check failed and the line is stopped until it passes.
    LineStopped { run_id: String, check: String, rule: String, text: String },
    /// `WRK-1`: the check that stopped the line passes again.
    LineCleared { run_id: String, check: String },
    /// `USE-4`: a quick decision left these tool groups off this turn's menu.
    /// `p` is how likely the model thought each was needed. Sent once, before the
    /// first request.
    ToolsHeld { run_id: String, units: Vec<decide::tools::HeldView> },
    /// `USE-4`: some of them are back on the menu. `by` is `model` (it asked, or
    /// called one) or `you` (the chip).
    ToolsBack { run_id: String, units: Vec<String>, by: String },
    /// `SEE-2`: what the quick decisions understood before the slow model's first
    /// word: where it will look, what it left out, who takes it. The whole thing
    /// each time, so the strip rebuilt from it cannot drift. Not sent when there is
    /// nothing to say.
    Thought { run_id: String, thought: decide::thought::Thought },
    /// `AGC-4`: the agent did something to its own session — cleared old tool
    /// output, say. The same shape as a user's traced command, so one
    /// `CommandNote` speaks for either. The backend has already written the
    /// `command` row; this is for the transcript and the Orb.
    HarnessCommand {
        run_id: String,
        name: String,
        outcome: String,
        note: Option<String>,
    },
    /// `AGC-4`: the agent asks the user to let it change something that belongs
    /// to the user's session (a mode, a schedule). The run does not wait: the
    /// user answers when they like, and the effect happens on the frontend.
    /// Named apart from `Proposal`, which is a self-change (soul, skill).
    HarnessProposal {
        run_id: String,
        id: String,
        /// `switch_mode` | `schedule` | `compact`.
        name: String,
        reason: String,
        payload: serde_json::Value,
    },
    /// `AGC-2`: one of the user's slash commands would clearly help. The
    /// frontend keeps one suggestion at a time.
    Suggestion { run_id: String, command: String, reason: String },
    /// `AGC-3`: the run is waiting for the user to decide something.
    Question {
        run_id: String,
        id: String,
        question: String,
        options: Vec<QuestionOption>,
        multi: bool,
        /// `TEAM-12`: a card with its own heading ("Shop team is about to start") and a
        /// checkbox beside the buttons. The cost question is the one that has them.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        title: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        check: Option<String>,
        /// `ASK-1`: when Poiesis stops waiting for an answer (ms since 1970). The
        /// lead's own questions wait for as long as it takes and have none.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        expires_at_ms: Option<i64>,
    },
    /// `MCPS-2`: a question an agent app put to the person is no longer wanted
    /// (it hung up, was stopped, or nobody answered), so its card comes off.
    QuestionGone { id: String },
    /// The run completed normally.
    Done,
    /// The run was cancelled by the user.
    Cancelled,
    /// The run ended with an error.
    Error { message: String },
}
