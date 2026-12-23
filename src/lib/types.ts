// Shared domain types for the Poiesis frontend. These mirror the Rust backend's
// serde models; keep field names in sync as backend phases land.

export type Provenance = "local" | "cloud" | "endpoint";

/** What a model can carry (`TIER-3`). Decided in Rust from the model's facts;
 * the window only shows it. */
export type ModelTier = "full" | "basic" | "chat";

export interface Model {
  id: string;
  name: string;
  provenance: Provenance;
  /** Short qualifier shown in the picker, e.g. "fast", "Anthropic". */
  meta?: string;
  /** Whether the model supports image/PDF vision input. */
  vision?: boolean;
  /** Whether the model can be given tools at all. Absent means "assume yes" —
   * only the cloud catalog reports this, and only OpenRouter reports it
   * per-model. A model with `false` here can still chat; it just can't run the
   * agent loop's tools. */
  tools?: boolean;
  /** True if a local model is downloaded and ready, or a cloud key is present. */
  available?: boolean;
  /** Cloud routing (CLD-3): the provider id and provider-side model id. For an
   * `"endpoint"` model, `provider` carries the endpoint id instead. */
  provider?: string;
  cloudModel?: string;
  /** Endpoint-only: which connected server this model came from, and how
   * much context to send it (`/v1/models` doesn't report a context window,
   * so this is whatever the user set when they added the endpoint). */
  endpointId?: string;
  endpointLabel?: string;
  ctxSize?: number;
  /** What sending a message to this model produces (`PIK-1`). Absent = chat. */
  modality?: "chat" | "image" | "video";
  /** Media only: the backend that serves it, and its price tag. */
  backendId?: string;
  backendLabel?: string;
  priceLabel?: string;
  supportsEdit?: boolean;
  supportedAspectRatios?: string[];
  /** `PIK-4`: the option lists the advanced disclosure is built from, so an
   * unsupported combination is never offered rather than offered and then
   * silently remapped. */
  supportedResolutions?: string[];
  maxDurationSecs?: number;
  /** `PICK-4`: OpenRouter's intelligence score, a hint where a model has one. */
  score?: number;
  /** Cloud chat only: USD per million tokens in / out, when known. */
  promptPerMtok?: number;
  outputPerMtok?: number;
  /** `TIER-3`: the tier a turn on this model runs at. Absent means Full. */
  tier?: ModelTier;
  /** What the rule gives with no choice from the user, and the user's choice
   * (`null` is Auto). Both come from Rust. */
  autoTier?: ModelTier;
  tierSet?: ModelTier | null;
  /** Tokens the model can hold, when known. For a local model, what it loads
   * with next time; `autoWindow` is what it would load with on Auto and
   * `windowSet` the user's choice. `trainedCtx` is what it was trained for. */
  window?: number;
  autoWindow?: number;
  windowSet?: number | null;
  trainedCtx?: number;
}

export type Role = "user" | "assistant";

/** A single visible step in an agent run timeline (CHT-9). */
export interface AgentStep {
  id: string;
  /** Plain past-tense verb, e.g. "searched", "read", "edited". */
  verb: string;
  /** Concrete target, e.g. "src/client.rs", "crates.io". */
  target: string;
  /** Optional trailing result, e.g. "— 3 matches". */
  result?: string;
  /** Provenance for a recall step (RCL-UI): what was found, and where. */
  matches?: import("./api").SearchHit[];
  /** The snippet behind a Code Execution step (`DAT-UI-1`), shown only on
   * demand through the same `⌄` disclosure `matches` uses. */
  code?: { language: string; code: string };
  /** Outside content this step fed to the model, wrapped rather than trusted
   * (`TRU-1`/`TRU-2`). One entry per source a call wrapped — a retrieval call
   * can wrap several file excerpts in one step. Drives the `◇ from outside`
   * chip and its disclosure (`TRU-UI-1`). */
  untrusted?: {
    label: string;
    risk: number;
    flags: string[];
    text: string;
    /** `USE-8`: how likely the quick decision model found it that this text
     * tries to instruct the assistant, 0 to 1. Set only when it did; arrives
     * after the text went to the model, so it marks the step and blocks nothing. */
    readsAsInstructions?: number;
  }[];
  /** `HAB-UI-1`: lessons that spoke up at this step, as one plain line each. Shown
   * only in the step's expanded detail, never in the stream. */
  fired?: { lesson: string; line: string }[];
  /** `HRN-UI-2`: the batch of steps this one is running alongside. Steps that
   * share a group are drawn as one "3 things at once" band, because that is
   * what actually happened — a stack that fills one row at a time would show
   * concurrent work as sequential. */
  parallelGroup?: string;
  /** `RPC-1`: the step this one happened inside. A snippet in the sandbox can
   * call tools itself, and forty of those arriving as ordinary rows would read
   * as forty things the agent decided to do. Drawn indented under their step,
   * they read as what they are: the work of the one step above. */
  nestedUnder?: string;
  /** `WRK-2`: this is not a step but the place an item of the plan ended, drawn
   * as a thin line with these words ("Done: Export function"). */
  divider?: string;
  /** `WRK-5`: with a divider that marks a fresh start, the handover note the
   * run wrote itself. A click on the line opens it. */
  note?: string;
  /** `HRN-8`/`HRN-UI-4`: this step's output was too big to paste, so it was
   * kept on disk. The model saw a preview; this is the whole thing. */
  kept?: { reference: string; bytes: number; text: string };
  /** `COD-UI-2`: a project task this step ran. Live while it runs (the newest
   * line it printed), then the outcome and its diagnostics. */
  task?: {
    name: string;
    argv: string[];
    cwd: string;
    kind: import("./api").TaskKind;
    lastLine?: string;
    outcome?: string;
    exitCode?: number | null;
    durationMs?: number;
    diagnostics?: import("./api").Diagnostic[];
    tail?: string;
  };
  /** `UI-4`: when the step began and ended, in ms. Set as the events arrive, so a step read
   * back from a saved message has neither, and the timeline shows no time for it. */
  startedAt?: number;
  endedAt?: number;
  status: "running" | "done" | "error";
}

/** One delegated child agent, as the Fleet card and Agents tab see it
 * (`SUB-UI-1`). Assembled live from `sub_spawned` / `sub` / `sub_ended`, and
 * rehydrated from `subagent_runs` after a reload.
 *
 * `steps` and `text` are the child's *own* — a child's step never lands in the
 * lead's timeline, which is the whole reason its events arrive wrapped. */
export interface SubRun {
  runId: string;
  /** The child's own conversation: its transcript, artifacts and blocks. */
  conversationId: string;
  /** The conversation whose turn started it. */
  parentConversationId: string;
  /** The answer message of that turn, when the run was read back from the database: the turn's
   * `subRunIds` are made from it whichever of the two arrives first. */
  parentMessageId?: string;
  /** The agent type: a persona name, or "general". For a team member, its role. */
  agent: string;
  /** `TEAM-14`: the role of the team place this run is, and the plan item (from 1) it has. */
  member?: string;
  item?: number;
  /** A member's run that has not left the team's queue yet (`member_started` clears it). */
  waiting?: boolean;
  task: string;
  status: import("./api").SubRunStatus;
  /** Why it ended, once it has (`HRN-3`'s vocabulary). */
  stopReason?: import("./api").StopReason;
  steps: AgentStep[];
  /** The child's prose so far, and at the end its whole report. */
  text: string;
  startedAt: number;
  endedAt?: number;
  /** Elapsed milliseconds as the backend measured them, once it has ended. */
  ms?: number;
  /** True while a steer sent to this child has not been picked up yet. */
  /** `HRN-UI-2`: step ids this child announced as one parallel batch, mapped
   * to their group, so its timeline bands them the same way the lead's does. */
  parallelPending?: Record<string, string>;
  steerPending?: boolean;
  /** `CLI-UI-2`: set when an agent app does this child's work. */
  engine?: import("./api").EngineBadge;
  /** The agent's own session id, for **Continue there** (`CLI-UI-5`). */
  engineSession?: string;
  /** `PRF-2`: what the job changed and how the project's check went. */
  evidence?: import("./api").RunEvidence;
  /** `PRF-5`: why it waits for a place to change, while it does. */
  queuedBecause?: string;
  /** `MCPS-2`: what the agent put on its card with `present` (a table, a bar). */
  blocks?: BlockView[];
  /** `RUN-1b`: what it used, and what that cost. `costUsd` is `undefined` while
   * it has not said, and `null` once it has said it cannot be priced — the run
   * bar tells those apart, and never sums over a `null`. */
  usage?: import("./api").TurnUsage;
  costUsd?: number | null;
}

/** `RUN-3`: what the run bar remembers about the latest run in a conversation.
 * In memory only, per conversation; the next send replaces it. */
export interface RunSummary {
  runId: string;
  startedAt: number;
  /** True while the run is still working. */
  live: boolean;
  /** Paths the run changed so far, deduplicated. After the run the bar reads
   * the Changes view instead, so the two always agree. */
  files: string[];
  /** The lead's own cost. `null` when unknown; local runs say so separately. */
  costUsd: number | null;
  localRun: boolean;
  stopReason?: import("./api").StopReason;
  plan?: import("./api").PlanView;
  /** `USE-4`: tool groups a quick decision left off this run's menu, and which
   * of them came back since. Absent when nothing was held back. */
  held?: { units: import("./api").HeldTool[]; back: string[] };
  /** `WRK-3`: how this run worked, when it said. */
  style?: { preset: string; name: string };
  /** `WRK-1`: the check that stopped the line, while it is stopped. */
  stopped?: { check: string };
  /** `WRK-4`: the item someone is taking a second look at, while they do. */
  looking?: { item: number };
  /** `WRK-6`: the item being tried two ways, while it is. */
  branching?: { item: number; id: string };
  /** `WRK-13`: a way of working asked for in the middle of the run, which starts at the end
   * of the item in hand. Cleared when the run says it has switched. */
  switching?: { to: string; name: string };
  /** `WRK-8`: when the last item ended and when the run last started fresh
   * (epoch ms), for the header mark to pulse and fade on. */
  pulsedAt?: number;
  freshAt?: number;
  /** When the run ended (epoch ms), for the mark's one slow breath. */
  endedAt?: number;
  /** `PAR-5`: what the turn waits for, while another chat holds the folder it must change. */
  waitingOn?: string;
}

/** The typed workspace-block kinds the renderer understands (Generative UI).
 * "surface" is reserved: the conversation's live composed interface tree. */
export type BlockKind =
  | "comparison"
  | "collection"
  | "plan"
  | "form"
  | "progress"
  | "document"
  | "table"
  | "diagnostics"
  | "connect"
  | "classify"
  | "surface";

/** One node of the agent-composed interface tree (the dynamic Workspace
 * surface). `type` selects a primitive (stack, grid, section, text, metric,
 * badge, progress, link, item, choice, input, toggle, button, divider); all
 * other fields are primitive-specific and treated leniently by the renderer. */
export interface UINode {
  type: string;
  id?: string;
  children?: UINode[];
  [key: string]: unknown;
}

/** A typed, interactive block rendered inline in an assistant turn. `data` and
 * `state` are kind-specific and treated leniently by the renderer. `messageId`
 * anchors it to the assistant message it belongs to. */
export interface BlockView {
  id: string;
  kind: BlockKind;
  title: string;
  data: unknown;
  state?: unknown;
  messageId?: string | null;
}

export interface Attachment {
  id: string;
  kind: "image" | "pdf" | "video";
  name: string;
  /** Filesystem path (file-picker / native drop). Empty for inline data. */
  path: string;
  /** Inline data URI for clipboard-paste / browser-drop images (no path). */
  dataUri?: string;
  /** The artifact this attachment renders, for the action row (Refine, Save, …). */
  artifactId?: string;
  width?: number;
  height?: number;
  durationSecs?: number;
}

export interface Message {
  id: string;
  role: Role;
  /** For user turns: their text. For assistant turns: the prose conclusion. */
  text: string;
  /** Assistant turns carry the model used and its agent-run timeline. */
  model?: Pick<Model, "name" | "provenance">;
  steps?: AgentStep[];
  /** Typed workspace blocks the assistant produced in this turn (Generative UI). */
  blocks?: BlockView[];
  attachments?: Attachment[];
  /** `SKC-2`: the `/name` this user turn was sent as, so the bubble can show a
   * chip instead of making the message read as if the user typed a prompt. */
  command?: { name: string; args: string };
  /** Change proposals the agent raised during this turn (SOUL-UI-2). Ids only:
   *  the card reads the live proposal so it disappears once answered. */
  proposalIds?: string[];
  /** Artifact ids produced during this turn (CHT-6): rendered as clickable
   *  chips that open the Workbench on the right. */
  artifactIds?: string[];
  /** `file_trash` ids for files this turn changed on disk — rendered as rows
   * that open the file and offer Undo. In-memory only: after a reload the
   * Workbench's "Recent changes" strip is the durable record. */
  fileChangeIds?: string[];
  /** Set while a generation is in flight so the stream can hold a tile at the
   *  final aspect ratio instead of reflowing when the media lands (`STR-2`).
   *  Cleared the moment the attachment arrives — or the turn fails. */
  pendingMedia?: {
    modality: "image" | "video";
    aspectRatio?: string;
    startedAt: number;
    /** The background job (`JOB-1`), so the tile can offer Cancel. */
    jobId?: string;
  };
  /** True while the assistant turn is still streaming. */
  streaming?: boolean;
  /** `HRN-UI-1`: a user turn typed while the agent was already working.
   * `pending` until the run picks it up at the top of its next iteration,
   * `delivered` after. Nothing is queued for a later turn — the run reads it
   * mid-flight, which is why the mark says so. */
  midRun?: "pending" | "delivered" | "held";
  /** `USE-5`: what a quick decision read this mid-run message as. `held` turns
   * carry a sure stop and wait for "Stop the run?"; the rest show the class as a
   * tag. In memory only: it is about a moment, not about the conversation. */
  steer?: { kind: import("./api").SteerKind; p: number; decision: string };
  /** `HRN-3`: why an assistant turn stopped. Absent or `completed` means the
   * model finished; anything else means the text is what the run had in hand. */
  stopReason?: import("./api").StopReason;
  /** `VTN-7`: this turn was spoken: a user turn that was heard, or a reply that
   * was read out. */
  spoken?: boolean;
  /** `TEAM-3`: who gave this reply (`poiesis`, `persona:<id>`). Absent on user turns and
   * on replies from before it was kept. */
  author?: string;
  /** `TEAM-17`: on a user turn, the member of a team the person spoke to (its role). */
  addressed?: string;
  /** `VTN-6`: when the user cut a spoken reply off, `text` is only what they
   * heard and this is the whole written reply. */
  unspoken?: string;
  /** `SUB-UI-1`: run ids of the agents this turn handed work to, in the order
   * the lead asked for them. Drives the Fleet card. */
  subRunIds?: string[];
  /** `PLN-UI-1`: the plan the run behind this turn wrote and worked through.
   * Absent for a turn that never planned — most of them. Persisted with the
   * turn (`PLN-UI-5`), so reopening the conversation brings it back. */
  plan?: import("./api").PlanView;
  /** `PICK-6`: Auto is choosing the model for this answer. */
  choosing?: boolean;
  /** `PICK-6`: Auto chose it, and why. In memory only, like `thought`. */
  autoPick?: { level: import("./autoModel").Level; modelId: string; decision: string };
  /** `PICK-7`: a later message read as harder than the chat's level: the stronger model
   * offered under this answer. `taken` once the person switched to it. */
  autoOffer?: { level: import("./autoModel").Level; modelId: string; taken?: boolean };
  /** `SEE-2`: what the quick decisions understood before the first word, and, once
   * the run ended, the decisions behind the receipt. In memory only. */
  thought?: import("./thought").TurnThought;
  createdAt: number;
}

export interface Conversation {
  id: string;
  /** `SUB-3`: set when this conversation is a delegated child's workspace. The
   * Rail hides these — they belong to the turn that started them. */
  parentConversationId?: string | null;
  title: string;
  updatedAt: number;
  messages: Message[];
  /** Persona applied to this conversation (CHT-4), if any. */
  personaId?: string | null;
  /** `PICK-3`: the model this chat goes on with, `auto` when the person asked Auto to
   * choose for it, or `null` when nothing was decided. */
  modelId?: string | null;
  /** One-off per-conversation overrides (CHT-7). */
  overrides?: { temperature?: number };
  /** Pinned to workspace mode (W): the composed interface is this session's
   * primary surface, the message stream is a demoted log. */
  workspace?: boolean;
  /** Rolling summary standing in for the older turns when talking to the model
   * (CTX-3). Every message is still stored and still shown. */
  summary?: string | null;
  /** Newest message the summary covers; turns after it are sent verbatim. */
  summaryUptoMessageId?: string | null;
  /** When the agent last reflected on this conversation (REF-2), or null if
   * it hasn't yet. Drives the auto-reflection trigger on leaving. */
  reflectedAt?: number | null;
  /** Skill this conversation was started from (`SKL-5`, was RCP-UI-3). In-memory only —
   * a label on this session, not a fact worth persisting. */
  skillName?: string;
  /** The real folder on disk this conversation works in, if one is attached.
   * The agent's file tools resolve relative paths against it. */
  folderPath?: string | null;
  /** How much the agent may change inside that folder. Reads are always free. */
  folderTrust?: FolderTrust;
  /** `RTE-5`: keep external agent apps out of this chat. */
  enginesOff?: boolean;
  /** `CU-5`: I may use the apps on the desktop in this chat. */
  desktopOn?: boolean;
  /** `WRK-3`: how this chat works, as a preset's slug. `null` is Ad hoc. */
  style?: string | null;
  /** `TEAM-1`: who leads this chat (`poiesis`, `persona:<id>`); `null` when nobody chose
   * and where chats start decides. `personaId` above is what the turn code reads. */
  leader?: string | null;
  /** `REM-UI-3`: who started or last spoke in this chat from outside: a phone's name. */
  remoteSender?: string | null;
  /** `phone` | `telegram`, with `remoteSender`. */
  remoteTransport?: string | null;
  /** `PRJ-1`: the project this session belongs to, or null for a loose chat.
   * With one set, the project owns the folder and the trust level and the two
   * fields above are only the fallback. */
  projectId?: string | null;
}

/** Per-conversation file-access level, chosen in the Workbench panel. */
export type FolderTrust = "read-only" | "confirm" | "auto";

/** `PRJ-1`: a named group of sessions that share a context.
 *
 * A working directory is something a project may *have* (`PRJ-1a`), not what
 * it is — a project about a book, a job or a person is as real as one about a
 * repository, and none of those live in a folder.
 *
 * Nobody has to create one either way. Attaching a folder to a loose chat
 * creates or joins the project for that folder, so the user who never thinks
 * about projects still gets one — and gets the trust they granted back, the
 * second time they open that folder. */
export interface Project {
  id: string;
  name: string;
  /** Canonical, and unique across projects. `null` for a project that is not
   * about a directory (`PRJ-1a`), which is most of them. */
  rootPath: string | null;
  /** `PRJ-7`: free text carried into every session in this project. */
  instructions?: string | null;
  trust: FolderTrust;
  /** `COD-7`: the project's own policy, or `inherit` for the Settings default. */
  execPolicy: "off" | "ask" | "allow" | "inherit";
  /** `COD-1` detection result, as stored JSON. The header reads the parsed
   * card through `projectCards` instead. */
  cardJson?: string | null;
  /** `PRJ-UI-2`: the open tab set for this project, filling `SHL-17`'s scope
   * seam. Kept in memory so switching projects swaps what is open without a
   * round trip to the database. */
  tabsJson?: string | null;
  /** Hidden from the Rail. Nothing on disk is ever touched — there is no
   * delete, because the word would be read as "delete my code". */
  archived: boolean;
  updatedAt: number;
}

/** What the Workbench viewer is showing. Files are identified by path;
 * artifacts by id — two origins, one selection. */
export interface WorkbenchSelection {
  kind: "file" | "artifact";
  id: string;
}

/** One single thing open as a tab in the header strip (`SHL-22`). `file` and
 * `artifact` mirror `WorkbenchSelection` — the same two origins, one
 * selection, able to sit open as more than one at a time. `run` is one child
 * agent, not the fleet. An overview of many of them is never an item: it is a
 * `DockView`, navigated inside the sidebar.
 *
 * An open item remembers the chat it belongs to: `conversationId` is stamped
 * when the tab opens, and the strip only shows the live chat's items, since
 * the strip stands over that chat's sidebar. Callers opening something in the
 * current chat can leave it out. */
export type ItemRef = (
  /** `line` is where to scroll (`COD-UI-2`). It is not part of the item's
   * identity: a second click on another line of the same file refocuses the
   * one tab and moves it. */
  | { kind: "file"; id: string; line?: number }
  | { kind: "artifact"; id: string }
  | { kind: "run"; id: string }
  /** `PRJ-UI-3`: one file's patch, full width. The id is the file's absolute
   * path, which still means something after a reload: the change set is
   * rebuilt from the item's own chat. */
  | { kind: "diff"; id: string }
) & { conversationId?: string };

/** The right sidebar's sub-views (`SHL-21`): the overviews it navigates from
 * its own row, the way Settings navigates its sections. `changes` is
 * `PRJ-UI-3`: every file the agent changed, as patches. */
export type DockView = "files" | "artifacts" | "agents" | "browser" | "desktop" | "changes";

/** Every route, as a value rather than only a type.
 *
 * `View` used to be a hand-written union with no runtime counterpart, so
 * nothing could *check* a string against it. The list stays derived from the
 * same source as the type, which is what keeps `HUB_VIEWS` — and anything else
 * that enumerates routes — from drifting away from the routes that exist. */
export const ALL_VIEWS = [
  "chat",
  // The first-steps screen: what is needed to chat, and one button that does it.
  "firststeps",
  "models",
  "providers",
  "engines",
  "runtime",
  // `VOC-UI-6`: how I hear, how I sound, and voice control.
  "voice",
  "apps",
  "settings",
  "library",
  // `OVR-6`: every session on one page, to review what came out of them.
  "control",
  "self",
  // `TEAM-4`: who can lead a chat, and what each of them is.
  "personas",
  "tasks",
  "activity",
  "skills",
  "workingdir",
  "mail",
  // `REM-UI-1`: reaching me from a phone.
  "remote",
  // `VLT-UI-2`: the logins I sign in to websites with.
  "vault",
  "tools",
  "usage",
  "experiments",
  "about",
  // `PRJ-UI-4`: the project view. A route rather than a window takeover, so it
  // opens beside your chats and closes without losing them. Which project it
  // shows is `activeProjectId`, the same way `chat` reads
  // `activeConversationId` — a route names a surface, not an instance.
  "project",
  // The projects overview: every project as a card, reached from the Rail's
  // "Projects" button. `project` (above) is one project's own page; this is
  // the list you land on before picking one.
  "projects",
] as const;

export type View = (typeof ALL_VIEWS)[number];

/** The settings hub's sections: everything reached from the cog.
 *
 * Data, so it lives here rather than with the component that draws it — the
 * store needs it too (to collapse the whole hub onto one route tab) and
 * importing a route module from the store would drag every settings panel into
 * its module graph. `SettingsHub` re-exports this as `HUB_TABS`. */
export type HubGroup = "basics" | "models" | "capabilities" | "poiesis" | "insight";

/** The groups the settings nav is split into, in order. An empty label draws
 * the group without a heading. `firststeps` has no
 * group: it is drawn apart, at the bottom, under a divider. `about` has none
 * either: it closes the list above it. */
export const HUB_GROUPS: { id: HubGroup; label: string }[] = [
  { id: "basics", label: "" },
  { id: "models", label: "Models & agents" },
  { id: "capabilities", label: "Capabilities" },
  { id: "poiesis", label: "Poiesis" },
  { id: "insight", label: "Insight" },
];

export const HUB_SECTIONS: { view: View; label: string; icon: string; group?: HubGroup }[] = [
  // Basics: the app itself.
  { view: "settings", label: "General", icon: "⚙", group: "basics" },
  // Models & agents: what runs the thinking.
  { view: "models", label: "Models", icon: "▤", group: "models" },
  { view: "providers", label: "Providers", icon: "⌁", group: "models" },
  { view: "runtime", label: "Runtime", icon: "◧", group: "models" },
  { view: "engines", label: "External agents", icon: "⇄", group: "models" },
  // Capabilities: what I can reach and do.
  { view: "tools", label: "Tools", icon: "⚒", group: "capabilities" },
  { view: "skills", label: "Skills", icon: "▦", group: "capabilities" },
  { view: "apps", label: "Apps", icon: "◇", group: "capabilities" },
  { view: "vault", label: "Vault", icon: "⚿", group: "capabilities" },
  { view: "mail", label: "Mail", icon: "✉", group: "capabilities" },
  { view: "voice", label: "Voice", icon: "∿", group: "capabilities" },
  { view: "remote", label: "Remote", icon: "⇆", group: "capabilities" },
  // Poiesis: who I am and how I work.
  { view: "self", label: "Self", icon: "", group: "poiesis" },
  { view: "personas", label: "Personas & teams", icon: "◎", group: "poiesis" },
  { view: "tasks", label: "Tasks", icon: "◷", group: "poiesis" },
  // `EXP-UI-1`: the last of the Poiesis group.
  { view: "experiments", label: "Experiments", icon: "⚗", group: "poiesis" },
  // Insight: what has happened.
  { view: "activity", label: "Activity", icon: "≡", group: "insight" },
  { view: "usage", label: "Usage", icon: "◔", group: "insight" },
  { view: "workingdir", label: "Working dir", icon: "▥", group: "insight" },
  { view: "about", label: "About", icon: "ⓘ" },
  { view: "firststeps", label: "First steps", icon: "⚑" },
];

/** What a project is called before the user names it (`PRJ-UI-1a`). Also the
 * signal that the project view should open with the name selected for typing.
 * Mirrors the same literal in `commands/projects.rs`, which is where a project
 * created in the desktop app gets its fallback name. */
export const NEW_PROJECT_NAME = "New project";

const HUB_VIEWS = new Set<View>(HUB_SECTIONS.map((t) => t.view));

/** Does this view belong to the hub?
 *
 * `App` used to answer this with its own hand-written list of the same view
 * names, which meant every new section had to be added in two places. Usage
 * was added to the sections and not to that list, so choosing it rendered
 * *nothing* — no hub, no nav, no content, just an empty window — for as long
 * as the section had existed. Derived, so the two cannot drift again. */
export function isHubView(view: View): boolean {
  return HUB_VIEWS.has(view);
}

/* `routeTabFor` and `isView` lived here to serve a persisted list of open route
   tabs. `SHL-24` removed that list — a route is a destination again — and with
   it the only thing that ever needed to validate a view name read off disk. */
export type Mode = "light" | "dark";
/** Shared by the picker and the Models page (`MOD-6`), so choosing "On this
 * PC" in one place holds in both. */
export type ModelFilter = "all" | "local" | "cloud";

/** The Runtime page's tabs (`RTM-8`). `servers` is the deep link used by the
 * picker and the Models page's "Your server" groups. */
export type RuntimeTab = "chat" | "images" | "servers" | "embedding" | "voice";

/** `CMP-6`: what the user decided about the next message only. Cleared after
 * every send, so a chip never silently outlives the message it was for.
 * `effort` is one of `off | low | medium | high | provider`. */
export interface TurnModifiers {
  effort?: string;
  maxSteps?: number;
  /** `PLF`: the next run may read but not change anything, writes a plan, and
   * stops for approval. Not "plan mode": that is the setting for whether the
   * plan tool is offered at all. */
  planFirst?: boolean;
  /** `DEF-5`: the chip is there because it is my default, not because it was
   * asked for. Removing it means not this time and never changes the setting. */
  planFirstIsDefault?: boolean;
  /** `SEE-3`: Web search is on for this message, whatever the setting says. Never a default. */
  web?: boolean;
  /** `SEE-3`: do this one yourself; no handover rule is matched. Never a default. */
  noHandover?: boolean;
  /** `SEE-3`: what I say to the working run is an addition, not a stop. Never a default,
   * and spent by the send to the run, not by a new turn. */
  asAddition?: boolean;
  /** `EPI-UI-1`: do it the way a finished conversation did it. Its digest and skill go
   * into this message's copy for the model. Never a default. */
  lastTime?: { conversationId: string; at: number; digest: string; skill: string | null };
  /** `WRK-3`: work this one message the way a preset says (`/style lean <message>`).
   * The chat's own setting does not change. Never a default. */
  style?: string;
  /** `TEAM-1`: let this persona lead this one message (`/lead mira <message>`): `persona:<id>`
   * or `poiesis`. The chat's own leader does not change. Never a default. */
  leader?: string;
  /** `TEAM-17`: speak to this member of the team that leads the chat (its role) with the next
   * message. The member answers it alone; the team keeps leading. Never a default. */
  addressed?: string;
  /** `WRK-12`: what done means, when `/goal ... until ...` said it up front. Agreed, so the
   * run does not ask. For this message alone. Never a default. */
  criteria?: string[];
}

/** `REG-4`: how a traced command ended. Only `done` and `failed` exist until the
 * agent can propose commands (`AGC`). */
export type CommandOutcome = "done" | "proposed" | "accepted" | "declined" | "failed";

/** One traced command, as the transcript shows it (`CommandNote`). */
export interface CommandNoteView {
  id: string;
  name: string;
  args: string;
  by: "user" | "agent";
  outcome: CommandOutcome;
  note?: string;
  /** Milliseconds since the epoch; places the note among the turns by time. */
  at: number;
  /** The user message a skill command was sent as, so its bubble can carry a
   * `/name` chip (`SKC-2`). */
  messageId?: string;
}

/** `BTW-UI-1`: the one side question on screen. It is not in the conversation
 * unless the user keeps it. */
export interface SideAnswer {
  convId: string;
  question: string;
  answer: string;
  /** `waiting` until the first word; the card says it is waiting on my engine. */
  status: "waiting" | "streaming" | "done" | "error";
  error?: string;
}

/** `CHK-UI-1`: a checkup that is running, or the last one's result. */
export type CheckupState = { convId: string; running: true } | null;

/** `AGC-3`: a question a run is waiting on. One at a time. */
export interface PendingQuestion {
  runId: string;
  id: string;
  convId: string;
  /** The assistant turn it belongs to, so its card sits in that turn. */
  messageId: string;
  question: string;
  options: { label: string; detail?: string }[];
  multi: boolean;
  /** `MCPS-2`: set when an agent app is the one asking ("Claude Code"). */
  agent?: string;
  /** `TEAM-12`: the card's own heading, and the words of a checkbox beside its buttons. */
  title?: string;
  check?: string;
  /** `ASK-1`: when Poiesis stops waiting for an answer, in ms since 1970. */
  expiresAtMs?: number;
}

/** `AGC-2`: the one suggestion on screen. Replaced, never stacked. */
export interface ActiveSuggestion {
  convId: string;
  runId: string;
  /** The command's name as the manifest has it, without the slash. */
  command: string;
  reason: string;
}

/** `AGC-4`: something I asked to change that is yours, waiting for your answer. */
export interface HarnessProposalView {
  id: string;
  runId: string;
  convId: string;
  /** The assistant turn it was asked in. */
  messageId: string;
  name: "switch_mode" | "schedule" | "compact";
  reason: string;
  /** `WRK-13`: `style` is set when `mode` is a way of working (a preset slug), not a composer mode.
   * `TEAM-7`: `leader` is set when `mode` is someone to hand the chat to (`persona:<id>`), with their `name`. */
  payload: { mode?: string; style?: boolean; leader?: boolean; name?: string; auto?: boolean; when?: string; task?: string };
}

/** `CMP-3`: something from elsewhere that the next message should be read
 * against. The model gets a line naming it and reads it with its own tools. */
export interface ContextRef {
  /** `file` is an `@` mention: `id` is its path under the working folder. */
  kind: "conversation" | "artifact" | "file";
  id: string;
  label: string;
}

/** What `sendMessage` accepts beyond the text. */
export interface SendOptions {
  /** `HRN-UI-5`: your message sent once more ("Try again"): the chat keeps its name. */
  again?: boolean;
  /** `SKC-2`: the skill the user named with `/name`. */
  skill?: string;
  skillArgs?: string;
  /** `CLI-UI-6`: the agent `/delegate <agent>` named; this message only. */
  delegateTo?: string;
  /** `XA-13`: the outside session `/resume` picked, for `delegateTo` to continue. */
  resumeSession?: string;
  refs?: ContextRef[];
  /** `PLF-4`: Go ahead. The plan the user approved; the run starts from it with
   * nothing restricted, and the Plan first chip is never sent with it. */
  approvedPlan?: import("./api").PlanView;
  /** `VTN-1`: the user spoke this turn and will hear the reply, so the prompt
   * says so and the reply is read out. */
  spoken?: boolean;
  /** A block or surface interaction sent as a turn: the sentence the person
   * would have said. `text` then holds that sentence plus the action fence. An
   * action takes no turn chips, names no chat, and is recalled against by its
   * sentence, not by the JSON. */
  action?: string;
  /** `OVR-9`: the chat it is for, when that is not the one on screen. */
  to?: string;
  /** `OVR-9`: told once, before the turn runs: null when the message is in the chat, else the
   * sentence why it is not. */
  taken?: (why: string | null) => void;
}
