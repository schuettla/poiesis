// Typed wrappers over Tauri's `invoke` + streaming channels. The frontend can
// also run in a plain browser (vite dev without Tauri) for fast UI iteration;
// `inTauri()` lets callers fall back to mock data in that case.

import { Channel, invoke as tauriInvoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { relaunch } from "@tauri-apps/plugin-process";
import type { AgentStep, ModelTier, Provenance } from "./types";
import { trackDownload, type AppUpdateInfo, type DownloadEvent } from "./updates";
import { follow } from "./progress";
import type { JsonPatchOp } from "./jsonPatch";

export function inTauri(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

async function invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  if (!inTauri()) {
    throw new Error(`Tauri command "${cmd}" called outside the desktop app`);
  }
  return tauriInvoke<T>(cmd, args);
}

/** A command that downloads: listed in the status bar for as long as it runs.
 * `quiet` lists it only if something really is downloaded. */
function downloading<T>(
  title: string,
  cmd: string,
  args: Record<string, unknown>,
  onProgress: (p: DownloadProgress) => void,
  quiet = false
): Promise<T> {
  return follow({ kind: "download", title, quiet }, (report) => {
    const ch = new Channel<DownloadProgress>();
    ch.onmessage = (p) => {
      report(p.label, p.total ? p.received / p.total : null, { done: p.received, total: p.total });
      onProgress(p);
    };
    return invoke<T>(cmd, { ...args, onProgress: ch });
  });
}

/** A folder being read. Its progress is the backend's to tell (`runningReads`);
 * this only keeps a failure for the status bar. */
function reading(
  title: string,
  cmd: string,
  args: Record<string, unknown>,
  onProgress: (p: IndexProgress) => void
): Promise<IndexRootView> {
  return follow({ kind: "reading", title, quiet: true }, () => {
    const ch = new Channel<IndexProgress>();
    ch.onmessage = onProgress;
    return invoke<IndexRootView>(cmd, { ...args, onProgress: ch });
  });
}

// ---- backend row shapes (snake_case, as serialized by serde) ----

export interface DbConversation {
  id: string;
  title: string;
  model_id: string | null;
  persona_id: string | null;
  overrides_json: string | null;
  workspace: boolean;
  created_at: number;
  updated_at: number;
  /** Rolling summary of the older turns (CTX-3), or null before compaction. */
  summary: string | null;
  /** Newest message covered by `summary`; later turns are sent verbatim. */
  summary_upto_message_id: string | null;
  /** When the agent last reflected on this conversation (REF-2), or null. */
  reflected_at: number | null;
  /** The real folder on disk this conversation works in, or null. */
  folder_path: string | null;
  /** How much the agent may change inside it: read-only | confirm | auto. */
  folder_trust: string;
  /**
   * `SUB-3`: set when this conversation is a delegated child's workspace. The
   * Rail keeps these out of the top-level list — they belong to the turn that
   * started them, not beside it.
   */
  parent_conversation_id: string | null;
  /**
   * `PRJ-1`: the project this conversation belongs to, or null for a loose
   * chat. When it is set the project owns the folder and the trust level, and
   * the two fields above are the fallback rather than the answer.
   */
  project_id?: string | null;
  /** `RTE-5`: this chat keeps external agent apps out. */
  engines_off?: boolean;
  /** `CU-5`: I may use the apps on the desktop in this chat. */
  desktop_on?: boolean;
  /** `WRK-3`: how this chat works, as a preset's slug. Null is Ad hoc. */
  style?: string | null;
  /** `TEAM-1`: who leads this chat: `poiesis`, `persona:<id>` or `team:<slug>`. Null: nobody chose. */
  leader?: string | null;
  /** `REM-UI-3`: the name of the phone (or account) that last spoke in this chat from outside. */
  remote_sender?: string | null;
  /** `phone` | `telegram`, with `remote_sender`. */
  remote_transport?: string | null;
}

/** `PRJ-1`: a working directory and the sessions that happened in it. */
export interface DbProject {
  id: string;
  name: string;
  /** Canonical, and unique across projects. Null when the project is not
   * about a directory (`PRJ-1a`). */
  root_path: string | null;
  /** `PRJ-7`: free text carried into every session in this project. */
  instructions: string | null;
  /** read-only | confirm | auto, granted once for the folder. */
  trust: string;
  /** `COD-7`: off | ask | allow, or inherit for the Settings default. */
  exec_policy: string;
  /** `COD-1` detection result, as stored JSON. */
  card_json: string | null;
  card_built_at: number | null;
  /** `COD-7`/`COD-8`: what "always allow" was said to in this project. */
  allow_json?: string | null;
  /** `SHL-17`'s scope seam: the open tab set for this project. */
  tabs_json: string | null;
  archived: boolean;
  created_at: number;
  updated_at: number;
}

export interface DbAttachment {
  id: string;
  kind: string;
  name: string;
  path: string;
  /** The artifact this attachment renders, when one backs it (`ART-2`). */
  artifact_id?: string | null;
}
export interface DbMessage {
  id: string;
  conversation_id: string;
  role: "user" | "assistant";
  content: string;
  model_name: string | null;
  model_provenance: string | null;
  steps_json: string | null;
  /** `HRN-3`: why the run behind this turn stopped. Null on user turns and on
   * anything written before the column existed, both of which read as done. */
  stop_reason: StopReason | null;
  /** `PLN-UI-5`: the plan the run behind this turn worked to, as stored JSON.
   * Null for a turn that never wrote one, which is most of them. */
  plan_json: string | null;
  /** `VTN-7`: this turn was spoken. */
  spoken?: boolean;
  /** `TEAM-3`: who spoke this reply (`poiesis`, `persona:<id>`). Null before v47. */
  author?: string | null;
  /** `TEAM-17`: the member of a team the person spoke to with this message (its role). */
  addressed?: string | null;
  created_at: number;
  attachments?: DbAttachment[];
}

// ---- meta ----

export const getAppVersion = () => invoke<string>("app_version");

/** The version facts a problem report carries — nothing from the user's data. */
export type ProblemFacts = { app_version: string; windows: string; schema_version: number };
export const getProblemFacts = () => invoke<ProblemFacts>("problem_facts_cmd");

// ---- self-update (AUTOUPDATE_PLAN UPD-4) ----

/** Resolves null when already current. Rejects with `"network"`,
 * `"signature"` or `"other"` — see `describeUpdateError`. No-op in the browser. */
export async function checkForUpdate(): Promise<AppUpdateInfo | null> {
  if (!inTauri()) return null;
  return invoke<AppUpdateInfo | null>("update_check_cmd");
}

/** Downloads, verifies and installs the update `checkForUpdate` found. On
 * Windows the installer takes over and the app exits before this resolves;
 * `onFinished` is the last thing the UI hears. */
export async function installUpdate(
  onProgress: (downloaded: number, total: number | null) => void,
  onFinished: () => void
): Promise<void> {
  if (!inTauri()) return;
  await follow({ kind: "download", title: "Poiesis update" }, (report) => {
    const ch = new Channel<DownloadEvent>();
    ch.onmessage = trackDownload(
      (downloaded, total) => {
        report("Downloading", total ? downloaded / total : null, { done: downloaded, total });
        onProgress(downloaded, total);
      },
      () => {
        report("Installing", null);
        onFinished();
      }
    );
    return invoke<void>("update_install_cmd", { onEvent: ch });
  });
}

export const restartApp = () => (inTauri() ? relaunch() : Promise.resolve());

// ---- conversations & messages (Phase 2) ----

export const listConversations = () => invoke<DbConversation[]>("list_conversations_cmd");

export const createConversation = (title?: string, modelId?: string, workspace?: boolean) =>
  invoke<DbConversation>("create_conversation_cmd", { title, modelId, workspace });

export const renameConversation = (id: string, title: string) =>
  invoke<void>("rename_conversation_cmd", { id, title });

/** Context window of the loaded local engine, or null when none is loaded (CTX-1). */
export const getContextBudget = () => invoke<number | null>("get_context_budget_cmd");

export const setConversationWorkspace = (id: string, workspace: boolean) =>
  invoke<void>("set_conversation_workspace_cmd", { id, workspace });

export const deleteConversation = (id: string) =>
  invoke<void>("delete_conversation_cmd", { id });

export const listMessages = (conversationId: string) =>
  invoke<DbMessage[]>("list_messages_cmd", { conversationId });

export const appendMessage = (args: {
  conversationId: string;
  role: "user" | "assistant";
  content: string;
  modelName?: string;
  modelProvenance?: Provenance;
  stepsJson?: string;
  attachments?: { kind: string; name: string; path: string; artifact_id?: string }[];
  /** `VTN-7`: a turn the user spoke, or a reply that will be read out. */
  spoken?: boolean;
}) =>
  invoke<DbMessage>("append_message_cmd", {
    conversationId: args.conversationId,
    role: args.role,
    content: args.content,
    modelName: args.modelName,
    modelProvenance: args.modelProvenance,
    stepsJson: args.stepsJson,
    attachments: args.attachments,
    spoken: args.spoken,
  });

export const finalizeMessage = (
  id: string,
  content: string,
  stepsJson?: string,
  contextJson?: string,
  stopReason?: StopReason,
  /** `PLN-UI-5`: the plan this turn worked to, so it survives a reload. */
  planJson?: string
) =>
  invoke<void>("finalize_message_cmd", {
    id,
    content,
    stepsJson,
    contextJson,
    stopReason,
    planJson,
  });

/** One conversation's best-matching message. The matched words in `snippet`
 * are fenced by ``…``; see `splitSnippet`. */
export interface MessageHit {
  conversation_id: string;
  snippet: string;
}

export const searchMessages = (query: string) =>
  invoke<MessageHit[]>("search_messages_cmd", { query });

export const listArtifacts = (conversationId: string) =>
  invoke<Artifact[]>("list_artifacts_cmd", { conversationId });

/** Every artifact, newest first, `content` cut to a preview (a picture or clip keeps its path). */
export const listAllArtifacts = () => invoke<Artifact[]>("list_all_artifacts_cmd");

// ---- the Library's two lists, one page at a time ----

export interface Page<T> {
  items: T[];
  /** How many match in all. */
  total: number;
}

export interface ArtifactQuery {
  search: string;
  /** `image`, `video`, `docs`, or one kind such as `markdown`. */
  kind?: string;
  since?: number;
  /** A project's id, or `none`. */
  project?: string;
  sort: string;
  offset: number;
  limit: number;
}

export interface SessionQuery {
  search: string;
  /** `chats`, `helpers` or `all`. */
  scope: string;
  since?: number;
  project?: string;
  leader?: string;
  /** `artifacts` or `files`. */
  has?: string;
  sort: string;
  offset: number;
  limit: number;
}

export interface SessionRow {
  id: string;
  title: string;
  created_at: number;
  updated_at: number;
  project_id: string | null;
  parent_conversation_id: string | null;
  parent_title: string | null;
  leader: string;
  messages: number;
  artifacts: number;
  files_changed: number;
  snippet: string | null;
}

export const libraryArtifacts = (query: ArtifactQuery) =>
  invoke<Page<Artifact>>("library_artifacts_cmd", { query });

export const librarySessions = (query: SessionQuery) =>
  invoke<Page<SessionRow>>("library_sessions_cmd", { query });

/** What the Rail's hover card says about a session; counts only, read when asked. */
export interface SessionCard {
  created_at: number;
  user_messages: number;
  assistant_messages: number;
  /** The newest artifacts (at most 20), without their content, and how many there are in all. */
  artifacts: { title: string; kind: string; saved_path: string | null; path: string | null }[];
  artifact_count: number;
  files_changed: number;
  helpers: number;
}
/** `OVR-5`: what one card of the control center shows, from what the session saved. */
export interface BoardCard {
  id: string;
  asked: string;
  line: string;
  stop_reason: StopReason | null;
  model: string | null;
  finished_at: number | null;
  plan_done: number;
  plan_total: number;
  plan_waits: boolean;
  helpers: number;
  apps: { id: string; name: string; logo: string | null }[];
  made: number;
  files: number;
  working_ms: number;
  cost_usd: number | null;
  check: { text: string; ok: boolean } | null;
}

export const sessionBoard = (ids: string[]) => invoke<BoardCard[]>("session_board_cmd", { ids });

export const sessionCard = (conversationId: string) =>
  invoke<SessionCard>("session_card_cmd", { conversationId });

/** `DBG-2`: everything recorded about one chat, as `agent::inspect` serialises it. */
export interface SessionReport {
  generated_at: number;
  schema_version: number;
  app_version: string;
  os: string;
  data_dir: string;
  conversation: DbConversation;
  /** The session id of the agent app this chat runs on, when it has one. */
  engine_session: string | null;
  project: DbProject | null;
  folder: string | null;
  folder_trust: string;
  totals: {
    user_messages: number;
    assistant_messages: number;
    runs: number;
    events: number;
    tool_calls: number;
    tool_errors: number;
    prompt_tokens: number;
    output_tokens: number;
    cost_usd: number | null;
    /** Tokens of the chats below this one, not counted above. */
    helper_tokens: number;
    artifacts: number;
    files_changed: number;
    compactions: number;
  };
  runs: SessionRun[];
  messages: SessionMessage[];
  events: SessionLogRow[];
  helpers: SubagentRun[];
  posts: TeamPost[];
  decisions: DecisionEntry[];
  tool_counts: { tool_name: string; ok: number; total: number }[];
  tool_fixes: { tool_name: string; failed_args: string; error: string; fixed_args: string }[];
  skills: { skill_name: string; tool_failures: number; corrected: boolean; created_at: number }[];
  activity: ActivityEntry[];
}

export interface SessionRun {
  run_id: string;
  started_at: number;
  ended_at: number | null;
  /** Null while it runs, or when it was cut off with the app. */
  stop_reason: string | null;
  live: boolean;
  steps: number | null;
  model: string | null;
  provenance: string | null;
  cost_usd: number | null;
  usage: { prompt_tokens: number; output_tokens: number; turns: number; paid_by: string | null }[];
  /** How the run was set up; null for a run made before this was recorded. */
  setup: Record<string, unknown> | null;
  prompt_seq: number | null;
  prompt_messages: number;
  prompt_chars: number;
  tool_calls: {
    id: string;
    name: string;
    args: string;
    /** Null when no result was logged. */
    ok: boolean | null;
    result: string | null;
    call_seq: number;
    result_seq: number | null;
  }[];
  steers: string[];
}

export interface SessionMessage {
  id: string;
  role: string;
  created_at: number;
  model_name: string | null;
  model_provenance: string | null;
  stop_reason: string | null;
  spoken: boolean;
  author: string | null;
  addressed: string | null;
  attachments: number;
  chars: number;
  preview: string;
  /** What of memory and instructions reached this answer. */
  context: unknown;
}

export interface SessionLogRow {
  seq: number;
  at: number;
  kind: string;
  run_id: string | null;
  bytes: number;
  preview: string;
}

export const sessionReport = (conversationId: string, full = false) =>
  invoke<SessionReport>("session_report_cmd", { conversationId, full });
/** One row of a chat's log, whole, as readable JSON. */
export const sessionEvent = (conversationId: string, seq: number) =>
  invoke<string | null>("session_event_cmd", { conversationId, seq });

/** Per chat: `[artifacts made, files changed]`. One read for the whole list. */
export const sessionOutputs = () => invoke<Record<string, [number, number]>>("session_outputs_cmd");
/** `PAR-11`: per chat, how its newest answer ended, for chats where it did not finish. */
export const sessionOutcomes = () => invoke<Record<string, StopReason>>("session_outcomes_cmd");

export const getSetting = (key: string) => invoke<string | null>("get_setting_cmd", { key });
export const setSetting = (key: string, value: string) =>
  invoke<void>("set_setting_cmd", { key, value });

// ---- remote (REM-3, REM-UI-1) ----

/** One paired phone (or, later, Telegram account), as the gateway keeps it. */
export interface RemoteSender {
  /** `phone` | `telegram`. */
  transport: string;
  id: string;
  label: string;
  paired_at: number;
  /** Epoch ms. */
  last_seen: number;
  level: string;
  conversation_id?: string | null;
}
export interface RemoteStatus {
  enabled: boolean;
  /** A link from a paired sender is open right now. */
  connected: boolean;
  senders: RemoteSender[];
}
/** The one-time code the desktop shows, and when it stops working (epoch ms). */
export interface RemotePairingCode {
  code: string;
  expires_at: number;
  /** The same as a QR image, as an SVG string, for the phone to scan. */
  svg: string;
  /** What the QR holds, for a phone that cannot scan. */
  text: string;
}
export const remoteStatus = () => invoke<RemoteStatus>("remote_status_cmd");
export const remoteSetEnabled = (on: boolean) => invoke<RemoteStatus>("remote_set_enabled_cmd", { on });
export const remoteNewCode = () => invoke<RemotePairingCode>("remote_new_code_cmd");
/** The pairing dialog closed: the code stops working at once. */
export const remoteCancelCode = () => invoke<void>("remote_cancel_code_cmd");
export const remoteRemoveSender = (transport: string, id: string) =>
  invoke<boolean>("remote_remove_sender_cmd", { transport, id });
/** `VC-13`: may this phone use the apps on this computer? Only this window says so. */
export const remoteSetControl = (id: string, on: boolean) => invoke<RemoteStatus>("remote_set_control_cmd", { id, on });
/** The Telegram bot, as the Remote tab shows it (REM-UI-10). */
export interface RemoteTelegramStatus {
  /** `...last4` of the token. Never the token itself. */
  token_hint: string | null;
  /** `@name`, once Telegram has said whose token it is. */
  bot: string | null;
  /** What Telegram last said when it refused, in its words. */
  error: string | null;
  /** The bot is listening. */
  polling: boolean;
}
export interface RemoteTelegramCode {
  code: string;
  expires_at: number;
}
export const remoteTelegramStatus = () => invoke<RemoteTelegramStatus>("remote_telegram_status_cmd");
/** Checks the token with Telegram, then keeps it in the credential store. The error is Telegram's own words. */
export const remoteTelegramConnect = (token: string) =>
  invoke<RemoteTelegramStatus>("remote_telegram_connect_cmd", { token });
export const remoteTelegramDisconnect = () => invoke<RemoteTelegramStatus>("remote_telegram_disconnect_cmd");
/** A one-time code to send to the bot. Needs remote to be on. */
export const remoteTelegramCode = () => invoke<RemoteTelegramCode>("remote_telegram_code_cmd");
/** Whether Poiesis starts when the person signs in (REM-1). */
export const autostartStatus = () => invoke<boolean>("autostart_status_cmd");
export const autostartSet = (on: boolean) => invoke<boolean>("autostart_set_cmd", { on });
/** `{enabled, connected}`, sent whenever the switch or a link changes. */
export const REMOTE_EVENT = "poiesis-remote";

// ---- runtime (Phase 1) ----

export interface GpuInfo {
  vendor: string;
  name: string;
  vram_mb: number | null;
  driver_version: string | null;
}
export interface HardwareProfile {
  cpu: { brand: string; physical_cores: number; avx2: boolean; avx512: boolean };
  ram_mb: number;
  gpus: GpuInfo[];
}
export interface RuntimeSelection {
  backend: string;
  alternates: string[];
  rationale: string;
  build_tag: string;
}
export interface EngineStatus {
  running: boolean;
  port: number | null;
  model_path: string | null;
  /** GRM-1/2: engine enforces structured tool calls natively (`--jinja`). */
  structured_tool_output?: boolean;
  /** HEAL-1: times the watchdog restarted this engine since launch. */
  restarts_session?: number;
  /** HEAL-1: self-repair hit its rolling-hour limit and stopped trying. */
  self_heal_gave_up?: boolean;
}
export interface DownloadProgress {
  received: number;
  total: number | null;
  label: string;
}

export const detectHardware = () => invoke<HardwareProfile>("detect_hardware_cmd");
export const recommendRuntime = () => invoke<RuntimeSelection>("recommend_runtime_cmd");
export const runtimeStatus = () => invoke<EngineStatus>("runtime_status_cmd");
export const stopEngine = () => invoke<void>("stop_engine_cmd");

// ---- engine view (runtime management) ----

export interface BackendOption {
  backend: string;
  label: string;
  recommended: boolean;
  installed: boolean;
}
export interface RuntimeOverview {
  hardware: HardwareProfile;
  recommended: RuntimeSelection;
  active_backend: string;
  override_backend: string | null;
  installed: boolean;
  install_path: string | null;
  engine: EngineStatus;
  options: BackendOption[];
}
export interface UpdateInfo {
  current: string;
  latest: string;
  update_available: boolean;
}

export const runtimeOverview = () => invoke<RuntimeOverview>("runtime_overview_cmd");
export const setBackendOverride = (backend: string | null) =>
  invoke<void>("set_backend_override_cmd", { backend });
export const checkRuntimeUpdate = () => invoke<UpdateInfo>("check_runtime_update_cmd");

export function startEngine(onProgress: (p: DownloadProgress) => void): Promise<EngineStatus> {
  return downloading<EngineStatus>("Runtime", "start_engine_cmd", {}, onProgress, true);
}

export function ensureRuntime(onProgress: (p: DownloadProgress) => void): Promise<string> {
  return downloading<string>("Runtime", "ensure_runtime_cmd", {}, onProgress, true);
}

export function loadModel(
  args: { modelPath: string; ctxSize?: number; nGpuLayers?: number },
  onProgress: (p: DownloadProgress) => void
): Promise<EngineStatus> {
  return downloading<EngineStatus>(
    "Runtime",
    "load_model_cmd",
    { modelPath: args.modelPath, ctxSize: args.ctxSize, nGpuLayers: args.nGpuLayers },
    onProgress, true
  );
}

// ---- marketplace + library (Phase 3) ----

export type Fit = "great" | "slow" | "wont-fit";

/** Shared by both catalogs — the same verdict, worded the same way, whether
 * the download is a GGUF or a diffusion checkpoint. */
export const FIT_LABEL: Record<Fit, string> = {
  great: "Runs great",
  slow: "Runs slowly",
  "wont-fit": "Too big for this PC",
};

export interface CatalogEntry {
  id: string;
  name: string;
  description: string;
  quant: string;
  size_mb: number;
  vision: boolean;
  /** `EYE-10`: the vision file that downloads with the model, and its size. */
  mmproj_url?: string | null;
  mmproj_mb?: number;
  url: string;
  source: string;
  license: string | null;
  fit: Fit;
  speed: string;
}

export interface HfModelSummary {
  id: string;
  downloads: number | null;
  likes: number | null;
}

export interface ModelEntry {
  id: string;
  name: string;
  path: string;
  quant: string | null;
  size_bytes: number | null;
  /** `EYE-10`: it has a vision file on disk, and the engine took it. */
  vision: boolean;
  mmproj_path?: string | null;
  /** `EYE-9`: the last load could not start with the vision file. */
  vision_failed?: boolean;
  /** `EYE-10`: downloaded before vision files came with it; its own can be fetched (MB). */
  vision_download_mb?: number | null;
  /** "chat" | "embed" | "rerank" (schema v7) — one library, three engines. */
  role: string;
  is_default: boolean;
  added_at: number;
  /** `TIER-2b`/`TIER-3`: worked out in Rust on the way out of the listing.
   * Absent on an entry that did not come from it (a fresh download). */
  trained_ctx?: number | null;
  /** `TIER-3`: false when the model's chat template has no place for tools. */
  tools?: boolean;
  window?: number;
  auto_window?: number;
  window_set?: number | null;
  tier?: ModelTier;
  auto_tier?: ModelTier;
  tier_set?: ModelTier | null;
}

export const recommendedCatalog = () => invoke<CatalogEntry[]>("recommended_catalog_cmd");
export const searchHuggingface = (query: string) =>
  invoke<HfModelSummary[]>("search_huggingface_cmd", { query });
export const listRepoFiles = (repo: string) =>
  invoke<CatalogEntry[]>("list_repo_files_cmd", { repo });
export const listGithubModels = (ownerRepo: string) =>
  invoke<CatalogEntry[]>("list_github_models_cmd", { ownerRepo });

export const listModels = () => invoke<ModelEntry[]>("list_models_cmd");
export const deleteModelEntry = (id: string) => invoke<void>("delete_model_cmd", { id });
export const setDefaultModel = (id: string) => invoke<void>("set_default_model_cmd", { id });
/** `EYE-10`: give a library model a vision file, or `null` to unlink it. */
export const setModelVisionFile = (id: string, path: string | null) =>
  invoke<ModelEntry>("set_model_vision_file_cmd", { id, path });
export const addLocalModel = (path: string, name: string, quant?: string) =>
  invoke<ModelEntry>("add_local_model_cmd", { path, name, quant });

/** `EYE-10`: fetch the vision file of a model downloaded before it came with the download. */
export function fetchVisionFile(id: string, onProgress: (p: DownloadProgress) => void): Promise<ModelEntry> {
  return downloading<ModelEntry>("Vision file", "fetch_vision_file_cmd", { id }, onProgress);
}

export function downloadModel(
  args: { url: string; name: string; quant?: string; mmprojUrl?: string },
  onProgress: (p: DownloadProgress) => void
): Promise<ModelEntry> {
  return downloading<ModelEntry>(
    args.name,
    "download_model_cmd",
    { url: args.url, name: args.name, quant: args.quant, mmprojUrl: args.mmprojUrl },
    onProgress
  );
}

// ---- streaming chat (Phase 1 proxy ↔ Phase 2 persistence) ----

export type StreamEvent =
  | { type: "token"; text: string }
  | { type: "toolcall"; raw: string }
  | { type: "done" }
  | { type: "error"; message: string }
  | { type: "cancelled" };

export type ContentPart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string } };

export interface ChatTurnMessage {
  role: "system" | "user" | "assistant";
  /** Plain string, or content-part array for multimodal/vision input. */
  content: string | ContentPart[];
}

/** Stream a completion from the loaded local engine, invoking `onEvent` per chunk. */
export function chat(
  messages: ChatTurnMessage[],
  onEvent: (e: StreamEvent) => void,
  temperature?: number
): Promise<void> {
  const ch = new Channel<StreamEvent>();
  ch.onmessage = onEvent;
  return invoke<void>("chat_cmd", { messages, temperature, onEvent: ch });
}

/** `PAR-1`: stops one chat's run. Other chats carry on. */
export const stopChat = (conversationId: string) => invoke<void>("stop_chat_cmd", { conversationId });

// ---- agent loop + permissions (Phase 4) ----

/** Why a run stopped (`HRN-3`). Anything but `completed` means the answer is
 * what the run had in hand, not what it set out to say. */
/** `interrupted` (`VTN-6`) is a spoken reply the user cut off: what was saved is
 * only what they heard. */
/** `budget` (`TEAM-12`): the team task spent its money or its minutes, so every member stopped. */
export type StopReason = "completed" | "aborted" | "timeout" | "max_steps" | "stuck" | "error" | "interrupted" | "budget" | "plan_limit";

/** What a run cost, when the provider reported it (`OBS-1`). */
export interface TurnUsage {
  prompt_tokens: number;
  output_tokens: number;
}

export type AgentEvent =
  /** `parent` is `RPC-1`: the step this one happened *inside*. A script running
   * in the sandbox can make tool calls of its own, and they belong under the
   * step that ran the script rather than beside it. */
  | { type: "step_start"; id: string; verb: string; target: string; parent?: string }
  | { type: "step_done"; id: string; result: string | null }
  | { type: "step_error"; id: string; error: string }
  | { type: "token"; text: string }
  | { type: "artifact"; id: string; title: string; kind: string; content: string; meta_json: string | null }
  | { type: "block"; id: string; message_id: string | null; kind: string; title: string; data: unknown }
  /** The new data whole, or `patch`: changes to the data the window holds (`WIRE-2`). */
  | { type: "block_update"; id: string; title: string; data?: unknown; patch?: JsonPatchOp[] }
  | { type: "state_update"; state: unknown }
  | { type: "permission"; request: PermissionRequest }
  | {
      type: "memory_write";
      op: string;
      name: string;
      description: string;
      collection: string;
      undo_token: string;
      /** `VLT-14`: the turn had read outside content when it wrote this. */
      from_outside?: boolean;
    }
  | { type: "recall"; id: string; matches: SearchHit[] }
  | { type: "fired"; id: string; lesson: string; line: string }
  | { type: "code"; id: string; language: string; code: string }
  /** `COD-UI-2`: a project task started, finished, or printed a line. */
  | {
      type: "task_started";
      id: string;
      task: string;
      argv: string[];
      cwd: string;
      kind: TaskKind;
      timeout_secs: number;
    }
  | { type: "task_output"; id: string; line: string }
  | {
      type: "task_ended";
      id: string;
      outcome: string;
      exit_code: number | null;
      timed_out: boolean;
      cancelled: boolean;
      duration_ms: number;
      diagnostics: Diagnostic[];
      tail: string;
    }
  | { type: "untrusted"; id: string; label: string; risk: number; flags: string[]; text: string }
  | { type: "untrusted_flag"; id: string; label: string; p: number }
  | { type: "proposal"; id: string; target: string; rationale: string }
  | { type: "file_changed"; op: string; path: string; undo_token: string }
  | { type: "browser"; state: BrowserPanelState }
  /** `CU-UI-4`: the Desktop panel, replaced whole like the Browser's. */
  | { type: "desktop"; state: DesktopPanelState }
  /** `CU-12`: the person let me use the desktop in this chat from a question in the run. */
  | { type: "desktop_on"; on: boolean }
  | { type: "mail_sent"; to: string }
  /** `HRN-4`/`HRN-UI-2`: these steps are running at the same time, in this
   * order. Arrives before their `step_start`s. */
  | { type: "steps_parallel"; ids: string[] }
  /** `HRN-8`: this step's output was kept on disk instead of pasted into the
   * transcript. The model got a preview; the user gets all of it. */
  | { type: "kept_result"; id: string; reference: string; bytes: number; text: string }
  /** A chunk of the model's thinking. Never the answer, and never appended to
   * the message — it exists so a reasoning model's long silence reads as work
   * rather than as a hang. */
  | { type: "thinking"; run_id: string; text: string }
  /** The model is writing a long tool call, such as a report into a document. `label` is its
   * title or file name once written; `words` is about how much so far. */
  | { type: "writing"; run_id: string; label: string | null; words: number }
  | {
      type: "run_started";
      run_id: string;
      max_steps: number;
      context_window: number | null;
      /** `TIER-4`: what the turn really ran at. */
      tier?: ModelTier;
      /** `PAR-8`: the run is on this PC's model. */
      local?: boolean;
    }
  /** `PAR-5`: a run waits for a folder another chat is changing (`reason` says which),
   * or the wait is over (`null`). */
  | { type: "held"; run_id: string; reason: string | null }
  | {
      type: "run_progress";
      run_id: string;
      step: number;
      max_steps: number;
      ms: number;
      /** `OBS-3`: an estimate of what this turn is about to send. */
      context_tokens: number;
      /** `RUN-1`: what the run has used so far. Absent until a provider says. */
      usage?: TurnUsage | null;
      /** `RUN-1`: `usage` priced. `null` is unknown (local, unreported or no
       * price), which is never the same as free. */
      cost_usd?: number | null;
    }
  | {
      type: "run_ended";
      run_id: string;
      stop_reason: StopReason;
      steps: number;
      ms: number;
      usage: TurnUsage | null;
      /** `RUN-1a`: priced by the side that knows the run's model. */
      cost_usd?: number | null;
      /** `PLN-5`: the plan as it stood when the run ended, so a run that
       * stopped at its budget can say which items it never reached. */
      plan: PlanView | null;
    }
  /** `PLN-1`: the run wrote or revised its plan. Carries the whole plan, not a
   * patch — it is a handful of short strings, and a card rebuilt from the
   * current state cannot drift out of step with the model's copy. */
  | { type: "plan"; run_id: string; plan: PlanView }
  | { type: "steered"; run_id: string; text: string }
  /** `WRK-3`: how this run works. `source` is `chat` (what the chat is set to) or
   * `message` (a `/style` for this message alone), or `switch` when it changed in the middle
   * of the run (`WRK-13`). */
  | { type: "style_set"; run_id: string; preset: string; name: string; source: "chat" | "message" | "switch" }
  | { type: "leader_set"; leader: string; source: "chat" | "default" | "message" | "none" }
  /** `WRK-2`: an item began. The plan event carries the same fact; this is for
   * what wants the moment itself. */
  | { type: "item_started"; run_id: string; item: number; text: string; done_when: string | null }
  /** `WRK-2`: an item is over. The timeline draws a divider from it. */
  | { type: "item_ended"; run_id: string; item: number; text: string; outcome: "done" | "dropped"; why: string | null }
  /** `WRK-1`: a way of working did something (`mv` is the move's slug). `from`
   * is where its rule comes from, `since` when it was learned. */
  | {
      type: "move";
      run_id: string;
      item: number | null;
      mv: string;
      rule: string;
      text: string;
      from: string;
      since: string;
      state: string;
    }
  /** `WRK-4`: someone who never saw the work is looking at an item. A send-back
   * always has its reason. */
  | { type: "review"; run_id: string; item: number; state: "checking" | "checked" | "sent_back"; reason: string | null }
  /** `WRK-5`: the run forgot on purpose and went on from a handover note. */
  | { type: "fresh_start"; run_id: string; note: string }
  /** `WRK-6`: two ways of doing an item are being tried, each in its own copy. */
  | { type: "branched"; run_id: string; item: number; id: string }
  /** `WRK-6`: one of the two was kept. */
  | { type: "branch_kept"; run_id: string; item: number; id: string; kept: "a" | "b"; reason: string }
  /** `WRK-1`: a check failed, so the line is stopped until it passes. */
  | { type: "line_stopped"; run_id: string; check: string; rule: string; text: string }
  | { type: "line_cleared"; run_id: string; check: string }
  /** `USE-4`: a quick decision left these tool groups off this turn's menu.
   * `p` is how likely the model thought each was needed. */
  | { type: "tools_held"; run_id: string; units: HeldTool[] }
  /** `SEE-2`: what the quick decisions understood before the first word. The
   * whole thing every time, so a strip rebuilt from it cannot drift. */
  | { type: "thought"; run_id: string; thought: Thought }
  /** `USE-4`: some of them are back. `by` is `model` or `you`. */
  | { type: "tools_back"; run_id: string; units: string[]; by: "model" | "you" }
  /** `AGC-4`: I did something to my own session (cleared old tool output). The
   * backend has already written the `command` row; this is for the transcript
   * and the Orb. */
  | { type: "harness_command"; run_id: string; name: string; outcome: string; note: string | null }
  /** `AGC-4`: I ask to change something that is yours. The run does not wait. */
  | {
      type: "harness_proposal";
      run_id: string;
      id: string;
      name: "switch_mode" | "schedule" | "compact";
      reason: string;
      payload: { mode?: string; style?: boolean; leader?: boolean; name?: string; auto?: boolean; when?: string; task?: string };
    }
  /** `AGC-2`: one of your slash commands would clearly help. */
  | { type: "suggestion"; run_id: string; command: string; reason: string }
  /** `AGC-3`: the run is waiting for you to decide something. */
  | {
      type: "question";
      run_id: string;
      id: string;
      question: string;
      options: { label: string; detail?: string }[];
      multi: boolean;
      /** `TEAM-12`: the cost card has its own heading and a checkbox beside the buttons. */
      title?: string;
      check?: string;
      /** `ASK-1`: when Poiesis stops waiting for an answer, in ms since 1970. */
      expires_at_ms?: number;
    }
  | {
      type: "sub_spawned";
      run_id: string;
      conversation_id: string;
      agent: string;
      task: string;
      index: number;
      /** `CLI-UI-2`: set when an agent app does this child's work. */
      engine?: EngineBadge;
      /** `TEAM-14`: set when the run is a team member: its role, and the plan item (from 1) it has. */
      member?: string;
      item?: number;
    }
  /** A question on the panel is no longer wanted (the agent hung up, or Stop). */
  | { type: "permission_gone"; id: string }
  /** `MCPS-2`: a question an agent app put to you is no longer wanted. */
  | { type: "question_gone"; id: string }
  /** One event from a delegated child, tagged with whose it is (`SUB-2`). */
  | { type: "sub"; run_id: string; event: AgentEvent }
  | {
      type: "sub_ended";
      run_id: string;
      status: SubRunStatus;
      stop_reason: StopReason;
      summary: string;
      steps: number;
      ms: number;
      evidence?: RunEvidence;
    }
  /** `PRF-5`: a helper waits for another to finish changing the same place (`because` says which),
   * or has its place now (no `because`). */
  | { type: "sub_waiting"; run_id: string; because?: string }
  /** `TEAM-10`: a team member's run began / ended. `item` is the plan item it has, when it has one. */
  | { type: "member_started"; run_id: string; member: string; item?: number }
  | { type: "member_ended"; run_id: string; member: string; item?: number }
  /** `TEAM-15`: something passed between the people of a team (a post on the Board). */
  | { type: "posted"; post: TeamPost }
  /** `HRW-1`: the rows a turn saved. First event of a turn. `user_message_id` is
   * null for a resume, which has no user row. */
  | { type: "turn_saved"; user_message_id: string | null; assistant_message_id: string }
  /** `HRW-5`: the turn's timeline as the row holds it. Last event of a turn. */
  | { type: "turn_finalized"; message_id: string; steps_json: string | null }
  /** `HRW-2`: older turns were summarized so this one fits. */
  | { type: "compacted"; conversation_id: string; summary: string; summary_upto_message_id: string }
  | { type: "done" }
  | { type: "cancelled" }
  | { type: "error"; message: string };

/** A workspace block row as persisted by the backend (Generative UI). */
export interface DbBlock {
  id: string;
  conversation_id: string;
  message_id: string | null;
  kind: string;
  title: string;
  data_json: string;
  state_json: string | null;
  created_at: number;
  updated_at: number;
}

export interface Artifact {
  id: string;
  conversation_id: string | null;
  title: string;
  kind: string;
  content: string;
  created_at: number;
  /** Set once the user saved this artifact into the working folder. From then on
   * it lives in the tree as a real file rather than under "Made in this chat". */
  saved_path: string | null;
  /** `OVR-2`: the helper that made it, when the chat itself did not. */
  by?: string | null;
  /** Provider/cost/dimensions for a generated image or video (Phase 13), as a
   * JSON string — parse with `JSON.parse` where needed. Absent on artifacts
   * built from a streamed event rather than fetched from the backend. */
  meta_json?: string | null;
  /** The artifact this one was refined from, if any. */
  parent_id?: string | null;
  /** The assistant turn that produced this artifact, so a reloaded
   * conversation can still show its inline chip in the message stream. */
  message_id?: string | null;
}

/** One hit from the agent's search over its own past (RCL-1), or — once
 * retrieved by meaning (SEM, RET) — over durable memory or an attached
 * folder. */
export interface SearchHit {
  source: "chat" | "memory" | "file";
  conversation_id: string | null;
  /** Conversation title, memory entry name, or filename. */
  title: string;
  created_at: number;
  snippet: string;
  /** Set only for `source: "memory"` — labels a lesson differently from a
   * fact (SEM-UI-1/2). `"lesson"` is exact; a
   * fact carries its own on-disk kind instead (`preference`, `decision`,
   * `project`, …), which all read as "remembered". */
  kind?: "lesson" | (string & {});
  /** Absolute file path, set only for `source: "file"` (RET-UI-1) — lets a
   * match open in the Workbench viewer instead of switching conversation. */
  path?: string | null;
  /** `CUE-2`: why a recalled memory came, in words ("same project", "you named
   * Anna"). Set only on what recall brought into a turn. */
  why?: string | null;
}

export interface PermissionRequest {
  id: string;
  summary: string;
  path: string;
  mode: "read" | "read-write";
  /** A diff or content excerpt to review, for in-folder operation confirms. */
  diff?: string;
  /** True when this confirms an operation inside the attached working folder
   * rather than asking to widen scope — the panel shows Allow / Deny / Don't
   * ask again instead of the four-way Once / Chat / Forever choice. */
  in_folder: boolean;
  /** `BRW-3`/`SYS-1`: set for a non-filesystem capability request —
   * `"domain"` | `"screen"` | `"open-app"` — instead of a folder request.
   * `path` carries the domain/app name. */
  capability?: "domain" | "screen" | "open-app" | "task" | "command" | "app" | "engine" | "handover" | "page" | "risk" | "step" | "payment" | "vault" | "desktop" | "desktop-on" | "takeover";
  /** `CU-UI-3`: the desktop window a question is about, and where in its picture. */
  window?: {
    app: string;
    title: string;
    picture?: string | null;
    width: number;
    height: number;
    mark?: { x: number; y: number; w: number; h: number } | null;
  };
  /** `USE-12`: one line a quick decision found worth saying about the call, shown
   * under the question: `Flagged: this is not what you asked for`. Words only (`SEE-4`).
   * A `risk` card is one that decision added before a tool ran; `tool` names the tool and
   * `diff` its arguments. */
  reason?: string;
  /** `SEE-4`: the hover on that line, with the number the quick decision gave. */
  reason_hover?: string;
  /** `WRK-11`: what was asked for before this was put to you, one line, shown above
   * what would change: "I asked first: your notes say /old is a backup folder." */
  advice?: string;
  /** `ASK-1`: when Poiesis stops waiting for an answer and says no, in ms since 1970. */
  expires_at_ms?: number;
  /** `USE-11`: for a `page` card, the page that stopped the browser: where it is,
   * what the quick check took it for (`wall`), the screenshot's path and a line
   * saying what was seen and how sure. */
  page?: { host: string; wall: "login" | "captcha" | "unsure"; screenshot?: string; note: string };
  /** `CLI-6`: the agent app that is asking ("Claude Code"), for `engine` and `handover`. */
  engine?: string;
  /** The agent's own word for what it wants to do (`Bash`, `Edit`). */
  tool?: string;
  /** `RTE-4`: for a `handover` card, the rule that makes the lead think this fits.
   * `matched` (`USE-13`): a quick decision matched the message to it before the lead
   * ran, and how sure it was. `doubt`: the lead cited it and that decision had scored
   * it low, in words. */
  rule?: { label: string; text: string; matched?: number; doubt?: string };
  /** `MCG-UI-1`: for an `"app"` request, what the call does. A send is drawn in
   * the outbound colour. `path` is the app's name, `diff` its arguments as JSON. */
  call_kind?: CallKind;
  /** For a send: how many a day "always" covers, so the button can say so. */
  cap?: number;
  /** `COD-UI-4`: for a task or command, the exact program and arguments. */
  argv?: string[];
  /** The project it runs in. */
  project?: string;
  /** How long it may run before it is stopped. */
  timeout_secs?: number;
  /** What "always allow" remembers: a task's name, or a `command argv[0]` pair. */
  remember?: string;
  /** `MCG-7`: for a Composio `"app"` request, the app tools it runs, so a wrong
   * guess about what one does can be corrected here. Applies from the next call. */
  tools?: AppTool[];
}

/** One app tool an approval names, with what the gate holds it to. */
export interface AppTool {
  connector_id: string;
  app: string;
  app_name: string;
  name: string;
  kind: CallKind;
  auto_kind: CallKind;
  overridden: boolean;
}

export type Decision = "deny" | "once" | "chat" | "forever";

export interface Grant {
  id: string;
  path: string;
  mode: string;
  created_at: number;
}

/** `BRW-3`/`SYS-1`: a persisted "Always allow" answer to a domain or app
 * consent prompt. */
export interface CapabilityGrant {
  id: string;
  kind: "domain" | "open-app" | "vault-login" | "desktop-app";
  value: string;
  created_at: number;
}

/** `BRW-UI-1`: the Workbench Browser panel's live state. */
export interface BrowserPanelState {
  title: string;
  domain: string;
  screenshot: string | null;
  trail: string[];
  /** The session has ended — the panel keeps the trail and says so, rather
   *  than disappearing as if the browsing never happened. */
  closed: boolean;
  /** `VLT-11`: the website of a login the person typed in the window they were handed, offered to the Vault. */
  login_offer?: string | null;
  /** `EYE-UI-2`: the picture the model was last given, whether it reads the page
   *  instead, and whether it turned a picture down. */
  seen?: string | null;
  reading?: boolean;
  refused?: boolean;
}

/** `BRW-1`: a session closed itself after ten idle minutes. Nothing is
 *  streaming at that point, so it arrives as an app event, not a run event. */
export interface BrowserClosedEvent {
  conversationId: string;
}

export interface ActivityEntry {
  id: string;
  conversation_id: string | null;
  kind: string;
  detail: string;
  created_at: number;
}

/** Run an agentic turn, streaming step + token events to `onEvent`. */
export interface ChatTarget {
  provenance: "local" | "cloud" | "endpoint";
  provider?: string;
  model?: string;
}

/** The model the window picked, as far as a turn needs to know it. */
export interface TurnModel {
  name: string;
  provenance: Provenance;
  vision: boolean;
  /** A connected server's own window, which `/v1/models` does not report. */
  ctxSize?: number;
}

/** What a resumed run needs beyond its conversation. A typed turn carries the
 * same things inside `TurnInput`. */
export interface RunOptions {
  toolsEnabled?: boolean;
  target?: ChatTarget;
  model: TurnModel;
  /** `REG-5`: what the user decided about this turn only. */
  turn?: TurnRunOptions;
}

/** `HRW-1`: what the user typed and chose for one turn. The rows, the model's
 * copy of the message, the prompt and the history are made in Rust. */
export interface TurnInput {
  conversationId: string;
  text: string;
  /** A block or surface action: the recall query in place of `text`. */
  action?: string;
  attachments: { kind: string; name: string; path: string; dataUri?: string }[];
  refs: { kind: "conversation" | "artifact" | "file"; id: string; label: string }[];
  /** `W2`: workspace interactions since the last reply, already worded. */
  pendingActions: string[];
  lastTime?: { at: number; conversationId: string; digest: string; skill: string | null };
  spoken: boolean;
  model: TurnModel;
  target: ChatTarget;
  options?: TurnRunOptions;
  toolsEnabled: boolean;
  /** The rows `saveTurn` already wrote for this turn. */
  saved?: SavedTurn;
}

/** A turn's two rows, once saved. */
export interface SavedTurn {
  userMessageId: string;
  assistantMessageId: string;
}

/** `REG-5`: the composer's modifier chips, as the backend's `RunOptions`. */
export interface TurnRunOptions {
  /** `off | low | medium | high | provider`, for this turn only. */
  effort?: string;
  /** Step budget for this turn only (1-50). */
  maxSteps?: number;
  /** `SKC-2`: a skill the user named with `/name`, loaded before the first token. */
  skill?: string;
  skillArgs?: string;
  /** `CLI-UI-6`: the agent the user named with `/delegate <agent> ...`. */
  delegateTo?: string;
  /** `XA-13`: the outside session `/resume` picked; the first task for `delegateTo` continues it. */
  resumeSession?: string;
  /** `PLF`: may read, may not change; writes a plan and stops for approval. */
  planFirst?: boolean;
  /** `PLF-4`: the plan the user approved. The run starts from it, unrestricted. */
  approvedPlan?: PlanView;
  /** `SEE-3`: Web search for this message alone. */
  web?: boolean;
  /** `SEE-3`: no handover rule is matched; the lead does it itself. */
  noHandover?: boolean;
  /** `WRK-3`: a preset for this message alone (`/style lean <message>`). */
  style?: string;
  /** `TEAM-1`: who leads this message alone (`/lead mira <message>`): `poiesis` or `persona:<id>`. */
  leader?: string;
  /** `TEAM-17`: the member of the team that leads the chat to speak to with this message (its role). */
  addressed?: string;
  /** `TEAM-18`: with `addressed`, a reply nobody asked for: no user row is saved and `text` is only what
   * the persona is told. Set by the window after a reply, never from the composer. */
  unasked?: boolean;
  /** `WRK-12`: what done means, said up front (`/goal ... until ...`): agreed, so not asked. */
  criteria?: string[];
}

/** `SEE-3`: the one line the composer may show under what is typed. */
export interface ComposerHint {
  kind: "stop" | "handover" | "web";
  /** The line, in words. */
  text: string;
  /** The hover: the same, with the number. */
  title: string;
  /** The button's label. */
  action: string;
  /** The decision that said it, for the label a click writes. */
  decision: string;
  p: number;
}

export function composerHint(conversationId: string, text: string, runId?: string): Promise<ComposerHint | null> {
  return invoke<ComposerHint | null>("composer_hint_cmd", { conversationId, text, runId: runId ?? null });
}

/** `EPI-UI-1`: a finished conversation of the same kind of work, offered while the
 * first message of a new one is typed. */
export interface LastTime {
  conversation_id: string;
  /** When that conversation was last worked on, in ms. */
  at: number;
  goal: string;
  /** The first sentence of the digest: what I did. */
  line: string;
  /** The whole digest, for the turn when the user takes it up. */
  digest: string;
  skill: string | null;
}

export function lastTime(conversationId: string, text: string): Promise<LastTime | null> {
  return invoke<LastTime | null>("last_time_cmd", { conversationId, text });
}

export function composerHintLabel(decisionId: string, kind: ComposerHint["kind"], taken: boolean): Promise<void> {
  return invoke<void>("composer_hint_label_cmd", { decisionId, kind, taken });
}

/**
 * `HRW-1`: run one user turn, streaming step + token events to `onEvent`. The
 * first event, `turn_saved`, carries the real ids of the rows Rust saved; the
 * last, `turn_finalized`, carries the timeline as the row holds it.
 */
/** Save a turn's two rows before the engine starts, so the message outlives a
 * failed or abandoned start. `runTurn` then gets the ids in `input.saved`. */
export const saveTurn = (input: TurnInput) =>
  invoke<SavedTurn>("save_turn_cmd", { input: { ...input, options: input.options ?? {} } });

export function runTurn(input: TurnInput, onEvent: (e: AgentEvent) => void): Promise<void> {
  const ch = new Channel<AgentEvent>();
  ch.onmessage = onEvent;
  return invoke<void>("run_turn_cmd", { input: { ...input, options: input.options ?? {} }, onEvent: ch });
}

/**
 * `HRN-UI-5`: pick an interrupted run back up with its tool results intact.
 *
 * The transcript is rebuilt in Rust from the session log (`CTX-2`), not from
 * what is on screen — the screen has the prose, the log has the work. Resolves
 * `false` when there is nothing to resume, which is a fact about the run and
 * not a failure: the answer row says so itself.
 */
export function resumeRun(
  conversationId: string,
  onEvent: (e: AgentEvent) => void,
  opts: RunOptions
): Promise<boolean> {
  const ch = new Channel<AgentEvent>();
  ch.onmessage = onEvent;
  return invoke<boolean>("resume_run_cmd", {
    conversationId,
    model: opts.model,
    toolsEnabled: opts.toolsEnabled ?? false,
    target: opts.target,
    runOptions: opts.turn,
    onEvent: ch,
  });
}

/** `VTN-6`: the user cut a spoken reply off. The row keeps what they heard, and the
 * whole of it beside the timeline. */
export const setHeard = (messageId: string, heard: string) =>
  invoke<boolean>("set_heard_cmd", { messageId, heard });

/** `REG-4`: one command that left a trace, as the log keeps it. */
export interface CommandTrace {
  name: string;
  args: string;
  by: "user" | "agent";
  outcome: string;
  note?: string | null;
  /** The user message a skill command was sent as. */
  messageId?: string | null;
}

export interface CommandRecord extends CommandTrace {
  /** When it was written, epoch ms. */
  at: number;
}

/** `REG-4`: write a command's trace. Never reaches the model. */
export const recordCommandTrace = (conversationId: string, trace: CommandTrace) =>
  invoke<void>("record_command_cmd", { conversationId, trace });

/** `REG-4`: a conversation's traced commands, oldest first. */
export const conversationCommands = (conversationId: string) =>
  invoke<CommandRecord[]>("conversation_commands_cmd", { conversationId });

/** `UCM-2`: `/fork`. A new conversation holding this one up to `messageId`, with
 * the persona, model, working folder and trust of the original. */
export const forkConversation = (conversationId: string, messageId: string) =>
  invoke<DbConversation>("fork_conversation_cmd", { conversationId, messageId });

/** `RWD-1`: what going back to before a turn did. */
export interface Rewound {
  /** What the turn said, to put back in the box. */
  prompt: string;
  files_undone: number;
  /** Files that could not be put back, by name. */
  files_failed: string[];
}

/** `RWD-1`: go back to before one of your turns, in the same chat: it and what
 * followed are removed, plus (when asked) the files I changed since are put back.
 * `retry` says the same message is about to be sent again. */
export const rewindConversation = (conversationId: string, messageId: string, undoFiles: boolean, retry: boolean) =>
  invoke<Rewound>("rewind_cmd", { conversationId, messageId, undoFiles, retry });

/** `RWD-2`: how many files a rewind to before this turn would put back. */
export const changesSince = (conversationId: string, messageId: string) =>
  invoke<number>("changes_since_cmd", { conversationId, messageId });

/** `BTW-1`: ask on the side. The answer streams as `token` events and nothing is
 * kept anywhere unless the caller keeps it. */
export function sideQuestion(
  conversationId: string,
  question: string,
  onEvent: (e: AgentEvent) => void,
  target?: ChatTarget
): Promise<void> {
  const ch = new Channel<AgentEvent>();
  ch.onmessage = onEvent;
  return invoke<void>("side_question_cmd", { conversationId, question, target, onEvent: ch });
}

/** `BTW-UI-1`: Dismiss. Stops the answer that is streaming. */
export const cancelSideQuestion = () => invoke<void>("cancel_side_question_cmd");

/** `UCM-9`: the conversation as Markdown. Nothing is written until it is saved. */
export const exportConversation = (conversationId: string) =>
  invoke<string>("export_conversation_cmd", { conversationId });

/** `CHK-1`: one line of the checkup, in my voice. */
export interface CheckupLine {
  area: "engine" | "provider" | "embedding" | "connector" | "tools" | "behaviour";
  state: "fine" | "needs_you" | "off";
  text: string;
  action: { label: string; target: "runtime" | "embedding" | "providers" | "connectors" | "health" } | null;
}

export const checkup = (target?: ChatTarget) =>
  invoke<{ lines: CheckupLine[] }>("checkup_cmd", { target });

/**
 * Say something to a run that is already working (`HRN-2`). The text is picked
 * up at the top of the run's next iteration, so it lands between tool calls
 * rather than in the middle of one.
 *
 * Resolves `false` when the run finished between the keystroke and the send —
 * the caller then sends it as an ordinary next message instead.
 */
/** `USE-4`: one tool group a quick decision left off the menu. */
export interface HeldTool {
  id: string;
  label: string;
  p: number;
}

/** `SEE-2`: a tool group left off that the person had turned on, in words, with
 * the words of the click that puts it back. */
export interface LeftOut {
  id: string;
  words: string;
  action: string;
}

/** `SEE-2`: what the quick decisions understood about a turn, in the person's terms. */
export interface Thought {
  /** `on the web`, `in your files`, `in Google Calendar`. */
  looking: string[];
  /** The menu was asked about and the message needs nothing off it. */
  direct: boolean;
  left_out: LeftOut[];
  /** Every group left off, with what its specs would have cost the prompt. */
  held: { id: string; tokens: number }[];
  handover: { agent: string; rule: string } | null;
  ms: number;
  /** The decision engine was not there to ask: `cold` (installed, not running yet), `cpu`
   * (running on the processor, which a turn does not wait for) or `unavailable` (none set up). */
  engine: "cold" | "cpu" | "unavailable" | null;
}

/** `USE-UI-1`: put these held-back groups back on a run's menu. Returns how
 * many came back (0 when the run is over). */
export const restoreTools = (runId: string, units: string[]): Promise<number> =>
  invoke<number>("restore_tools_cmd", { runId, units });

/** `USE-5`: what a quick decision read a message to a running agent as. */
export type SteerKind = "stop" | "redirect" | "add" | "question";

export interface SteerRead {
  kind: SteerKind;
  /** How likely the winning class is. */
  p: number;
  /** A fitted, sure stop: the message was held back to ask "Stop the run?". */
  ask_stop: boolean;
  /** For the label the answer writes. */
  decision: string;
}

/** `queued`: the run reads it at its next step. `held`: it waits for the answer
 * to "Stop the run?". `gone`: the run ended before the send. */
export interface SteerOutcome {
  status: "queued" | "held" | "gone";
  read?: SteerRead;
}

/** `alreadyRead` skips the read, for a message the user just answered "Keep
 * going" to. */
export const steerRun = (runId: string, text: string, alreadyRead?: boolean): Promise<SteerOutcome> =>
  invoke<SteerOutcome>("steer_run_cmd", alreadyRead ? { runId, text, alreadyRead } : { runId, text });

/** `USE-UI-2`: the answer to "Stop the run?", as the label the decision learns from. */
export const steerAnswer = (decisionId: string, stopped: boolean) =>
  invoke<void>("steer_answer_cmd", { decisionId, stopped });

/** `USE-UI-3`: reopen a ringed plan tick in the stored plan and label the
 * decision wrong. `false` when there was nothing to reopen. */
export const reopenPlanItem = (messageId: string, index: number) =>
  invoke<boolean>("reopen_plan_item_cmd", { messageId, index });

/** `AGC-3`: what the user answered to a question a run is waiting on. */
export interface QuestionAnswer {
  choices: string[];
  text?: string;
}

/** `false` when the run is gone or the question was already answered. */
export const answerQuestion = (runId: string, questionId: string, answer: QuestionAnswer): Promise<boolean> =>
  invoke<boolean>("answer_question_cmd", { runId, questionId, answer });

// ---- delegation (`SUB-9`) ----

/** How a child run ended, as the row records it. `queued` is `SUB-12`: it was
 * started in the background and is waiting for a free slot in the pool. */
export type SubRunStatus = "queued" | "running" | "done" | "stopped" | "error";

/** Is this child still to come? Queued and working are one thing to every
 * reader — neither is a result — and the only difference is whether it has
 * begun. One predicate so no surface can accidentally read a waiting agent as
 * a finished one. */
export const stillWorking = (status: SubRunStatus): boolean =>
  status === "running" || status === "queued";

/**
 * One delegated child run. Its *work* lives in `child_conversation_id`, which
 * is an ordinary conversation — the Agents tab opens it with the same
 * `listMessages` / artifact calls any conversation uses.
 */
export interface SubagentRun {
  id: string;
  parent_conversation_id: string;
  parent_message_id: string | null;
  child_conversation_id: string;
  agent: string;
  task: string;
  status: SubRunStatus;
  stop_reason: StopReason | null;
  result: string | null;
  steps: number;
  started_at: number;
  ended_at: number | null;
  /** `CLI-4`: set when an agent app did the work. */
  engine_id: string | null;
  /** The rule it cited (`U2`), or `asked`. */
  because: string | null;
  paid_by: EnginePaidBy | null;
  /** `TEAM-10`: the role of a team it was done as (`api`), else null. */
  member: string | null;
  /** `TEAM-11`: the plan item (from 1) it was for, when the coordinator said. */
  item?: number | null;
  /** The agent's own session id, for **Continue there**. */
  engine_session: string | null;
  /** `PRF-2`: what the job changed and how the project's check went, when it changed files. */
  evidence?: RunEvidence | null;
  /** `PRF-5`: why it waits for a place to change, while it does. */
  queued_because?: string | null;
}

/** `PRF-2`: what an agent app's job changed and what Poiesis saw of the project's check. The
 * words are built from this (`evidenceLine`), so the backend and the screen say the same. */
export interface RunEvidence {
  changed: number;
  /** The check the line names: the one it ran, or else the one it should have. */
  check: string | null;
  state: "passed" | "failed" | "before-last" | "not-run" | "none";
  /** `PRF-3`: what the change left open, as short items. */
  left?: string[];
}

/** An agent type the lead may hand a job to: `general`, plus spawnable personas. */
export interface AgentType {
  name: string;
  description: string;
  persona_id: string | null;
  engine_id?: string;
}

/**
 * `TEAM-15`: one thing that passed between the people of a team in a session. Never a chat message:
 * the Coordination view's Board lists them and the chart's lines widen with them.
 */
export interface TeamPost {
  id: string;
  conversation_id: string;
  /** The run that wrote it, when a run did. */
  run_id: string | null;
  /** A role, `coordinator` or `you`. */
  from_member: string;
  /** A role, `coordinator`, `you` or `all`. */
  to_member: string;
  kind: "hand-over" | "result" | "review" | "sent-back" | "ask" | "answer" | "report" | "note";
  /** The plan item (from 1), when there is one. */
  item: number | null;
  reply_to: string | null;
  text: string;
  created_at: number;
  delivered_at: number | null;
}

/**
 * `TEAM-18`: after a reply in a session a team leads, who (if anyone) would add something the person
 * needs, and what to tell them. `null` is nobody, and is also any failure. The rules run first, so a chat
 * where nobody may chime in costs no model call.
 */
export const teamNextVoice = (conversationId: string, target: ChatTarget) =>
  invoke<{ role: string; nudge: string } | null>("team_next_voice_cmd", { conversationId, target });

export const listPosts = (conversationId: string) => invoke<TeamPost[]>("list_posts_cmd", { conversationId });

export const listSubagentRuns = (conversationId: string) =>
  invoke<SubagentRun[]>("list_subagent_runs_cmd", { conversationId });

export const getSubagentRun = (id: string) =>
  invoke<SubagentRun | null>("get_subagent_run_cmd", { id });

/**
 * Stop one child and everything it started, keeping what it has (`SUB-7`).
 * Resolves `false` when the run had already finished.
 */
export const stopRun = (runId: string) => invoke<boolean>("stop_run_cmd", { runId });

/** Say something to a child that is already working (`SUB-6`). */
export const steerSubagent = (runId: string, text: string) =>
  invoke<boolean>("steer_subagent_cmd", { runId, text });

export const listAgentTypes = () => invoke<AgentType[]>("list_agent_types_cmd");

/** One thing `/delegate` can name in a chat (`CLI-UI-6`). */
export interface DelegateTarget {
  /** What is typed after `/delegate`: `claude-code`, `opencode`, a persona's name. */
  slug: string;
  name: string;
  kind: "general" | "persona" | "engine";
  engine_id: string | null;
  hint: string;
  /** Why it cannot be chosen in this chat, in a few words. */
  disabled_reason: string | null;
}

export const listDelegateTargets = (conversationId: string | null) =>
  invoke<DelegateTarget[]>("list_delegate_targets_cmd", { conversationId });

/** A Claude Code or Codex session made outside Poiesis in this chat's folder, for
 * `/resume` (`XA-13`). */
export interface OutsideSession {
  engine_id: string;
  /** What `/delegate` calls this agent. */
  agent: string;
  name: string;
  session_id: string;
  title: string;
  last_at_ms: number;
  /** The one word that picks it: `cc-` or `cx-` and the last 8 characters of its id. */
  token: string;
}

export const listOutsideSessions = (conversationId: string) =>
  invoke<OutsideSession[]>("outside_sessions_cmd", { conversationId });

/** One line of the Usage panel (`OBS-2`): a day, a model, or a conversation. */
export interface UsageBucket {
  /** A UTC day start in epoch ms, a model name, or a conversation id. */
  key: string;
  /** A conversation's title, when it still exists. */
  label: string | null;
  provenance: "local" | "cloud" | "endpoint" | string;
  prompt_tokens: number;
  output_tokens: number;
  runs: number;
  /** `RUN-1d`: how many of `runs` were an agent's, folded in from a child chat. */
  agents_runs?: number;
  /** `null` means the price is unknown, which is never the same as free. */
  cost_usd: number | null;
  /** `CGP-8`: the run used the person's ChatGPT plan. It has tokens and no price, by design. */
  on_plan?: boolean;
}

/** `XA-10`: what an agent app last said about the person's plan. */
export interface PlanUsageView {
  /** One per window of the plan: `name` is ready to show ("5 hours", "week", "month"). */
  windows: { name: string; used: number; resets_at_ms: number | null }[];
  /** Shut out right now, as of when it was read. */
  reached: boolean;
  resets_at_ms: number | null;
  /** When the app said it. */
  at_ms: number;
}

/** `CLI-UI-7`: what one agent app did for me over the range. Not part of any total. */
export interface AgentAppUsage {
  name: string;
  runs: number;
  prompt_tokens: number;
  output_tokens: number;
  duration_ms: number;
  /** What the app says the jobs would have cost at list prices; `null` when it never says. */
  notional_usd: number | null;
  /** Who paid, `mixed` when the jobs differ. */
  paid_by: EnginePaidBy | "mixed" | null;
  /** `XA-10`: what the app last said about the plan, when it ever did. */
  plan?: PlanUsageView | null;
}

export interface PricedUsage {
  total: UsageBucket;
  by_day: UsageBucket[];
  by_model: UsageBucket[];
  by_conversation: UsageBucket[];
  /** Jobs done by agent apps (Claude Code, Codex...), listed apart from the totals. */
  agent_apps?: AgentAppUsage[];
  /** `VC-22`: the live voice model, listed apart from the totals. */
  live?: { sessions: number; duration_ms: number; cost_usd: number | null };
  /** At least one model has no price, so the total is a floor, not a figure. */
  some_prices_unknown: boolean;
}

export const usageSummary = (days = 30) => invoke<PricedUsage>("usage_summary_cmd", { days });

/** `HRN-UI-4`: write a kept result into the chat's working folder. Returns the
 * path it landed at; rejects when the chat has no folder. */
export const saveKeptResult = (conversationId: string, reference: string, text: string) =>
  invoke<string>("save_kept_result_cmd", { conversationId, reference, text });

/**
 * Fold every turn up to `uptoMessageId` into the conversation's summary and
 * return it (CTX-3). Only changes what is *sent* to the model — no message is
 * deleted or hidden.
 */
export const compactConversation = (
  conversationId: string,
  uptoMessageId: string,
  target?: ChatTarget,
  /** `UCM-3`: what to keep in particular — `/compact <focus>`. */
  focus?: string
) =>
  invoke<string>("compact_conversation_cmd", { conversationId, uptoMessageId, target, focus });

/** One compaction this conversation has been through (`CTX-5`). */
export interface Compaction {
  /** When it happened, epoch ms. */
  at: number;
  /** The summary as it was written at the time. */
  text: string;
  /** The first message it stands in for, if that could still be resolved. */
  from_message_id: string | null;
  /** The last message it stands in for. */
  upto_message_id: string;
  /** How many messages this pass replaced. */
  replaced: number;
  /** Whether it folded an earlier summary into itself. When true, the text has
   * been through a model twice and detail the first pass dropped is not
   * recoverable from this one. */
  merged_earlier: boolean;
}

/**
 * Every compaction this conversation has been through, oldest first (`CTX-5`).
 *
 * The conversation itself carries only the newest summary, because that is what
 * gets sent. This is the record of how it got there, which survives being
 * compacted again.
 */
export const conversationSummaries = (conversationId: string) =>
  invoke<Compaction[]>("conversation_summaries_cmd", { conversationId });

// ---- durable memory (MEM) ----

/** A durable entry — a fact or lesson — as stored on disk. */
/** `HAB-1`/`HAB-2`: the tool a lesson speaks at, words the call must carry, and a check. */
export interface LessonFires {
  on: string;
  when?: string | null;
  check?: string | null;
}

export interface Fact {
  name: string;
  description: string;
  kind: string;
  created: string;
  source_conversation: string | null;
  body: string;
  /** When this fact last actually reached a prompt (SEM-UI-4) — set only by
   * `listMemoryFacts`, not present on a lesson. */
  last_used_at?: number | null;
  /** `"global" | "topical" | null` (`SCP-1`) — facts only. `null` means not
   * yet classified, which reads as global until the backfill catches it. */
  scope: string | null;
  /** How many times reflection has drawn this same lesson again (`RPT-1`).
   * `null`/`undefined` reads as 1 — never written yet. Facts never set this. */
  recurrence?: number | null;
  /** YYYY-MM-DD of the most recent recurrence bump (`RPT-1`). */
  last_seen?: string | null;
  /** YYYY-MM-DD after which this fact is swept automatically (`TTL-1`).
   * `null` means it never expires. Lessons never set this. */
  expires_at?: string | null;
  /** `CPX-5`: where a lesson came from. `rewind` means the user went back on
   * work, and the Lessons tab says so. `outside` (`VLT-14`) is a fact saved in a
   * turn that had read outside content: the Memory tab says so until it is kept or edited. */
  origin?: string | null;
  /** `CUE-3`: the lesson's cue, `tool:<name>` or a few words. */
  cue?: string | null;
  /** `CUE-3`: `low | medium | high`; `null` reads as medium. */
  confidence?: string | null;
  /** `CUE-3`: `active | contested | superseded`; `null` reads as active. */
  status?: string | null;
  /** The entry this one replaced, and the one that replaced this one. */
  supersedes?: string | null;
  superseded_by?: string | null;
  /** `BLF-1`: the conversations that support this belief, oldest first. */
  evidence?: string[];
  /** `BLF-1`: YYYY-MM-DD from which it holds, when that is not `created`. */
  valid_from?: string | null;
  /** `HAB-1`: set on a lesson that fires at one tool instead of living in the index. */
  fires?: LessonFires | null;
  /** `TEAM-5`: the persona this was learned under (its id). `null` means everyone knows it. */
  persona?: string | null;
}

/** What gets prepended to every conversation (MEM-3). */
export interface MemoryContext {
  index: string;
  soul: string;
  /** PRO-6: the synthesized style profile's body, or "" when none exists yet. */
  about_you: string;
  fact_count: number;
}

/** `memory/PROFILE.md` (PRO-1) — SMP-5 gives this no name in the UI; it is
 * untitled prose at the top of the memory page, not a "profile" tab. */
export interface Profile {
  version: number;
  updated: string;
  source_count: number;
  edited: boolean;
  body: string;
}

export interface ChangeProposal {
  id: string;
  target: string;
  slug: string | null;
  proposed_text: string;
  /** Why the change is being asked for — for a critic-demoted lesson, the
   *  critic's objection. Shown while pending; never kept on the entry. */
  rationale: string;
  /** The entry's own one-line summary, kept if applied. Null for targets with
   *  no separate summary, and for rows written before schema v8. */
  description: string | null;
  status: string;
  created_at: number;
  /** `IMP-2`: set on an improvement. The problem in words, the form of the fix, the
   * group of rival fixes, what the replays showed (JSON) and how it held up later. */
  problem_cue?: string | null;
  form?: string | null;
  group_id?: string | null;
  rehearsal_json?: string | null;
  live_outcome?: string | null;
  /** `TEAM-19`: for an entry that waits for the person (`waiting-file`, `waiting-ask`): the chat
   *  that was working, the session it is found under, and who is waiting. */
  conversation_id?: string | null;
  session_id?: string | null;
  author?: string | null;
}

/** `IMP-5`: a rule of thumb about which kind of fix holds up. */
export interface ImproveRule {
  key: string;
  text: string;
  count: number;
  of: number;
}

export interface ImproveArea {
  area: string;
  agreed: number;
  total: number;
  streak: number;
  trusted: boolean;
}

export interface ImproveSummary {
  rules: ImproveRule[];
  areas: ImproveArea[];
  hold_rate: number | null;
  agreement_rate: number | null;
  tried: number;
}

export const improvementGroup = (groupId: string) =>
  invoke<ChangeProposal[]>("improvement_group_cmd", { groupId });
export const improveSummary = () => invoke<ImproveSummary>("improve_summary_cmd");
export const deleteImproveRule = (key: string) => invoke<void>("delete_improve_rule_cmd", { key });

export interface Consolidation {
  deletes: string[];
  edits: { name: string; text: string }[];
  merges: { keep: string; drop: string[]; text: string; collection?: string | null }[];
  /** `SLP-1`: lessons to let go. */
  lesson_deletes?: string[];
  /** `SLP-1`: candidates seen in 2 or more conversations, to be believed. */
  promotes?: { name: string; description: string; body: string; evidence: string[]; into?: string | null }[];
  /** `SLP-1`: sets of notes that disagree. */
  contests?: string[][];
}

/** `Not this one`: take a single row out of the pending tidy-up. `kind` is the row's
 * kind (`drop`, `let-go`, `edit`, `merge`, `promote`, `contest`) and `key` its name
 * (a contest's names joined with `|`). Resolves with what is left, if anything. */
export const dropPendingRow = (kind: string, key: string) =>
  invoke<Consolidation | null>("drop_pending_row_cmd", { kind, key });

/** The digest's Undo: put the memory back as it was before the last tidy-up. */
export const undoLastTidy = () => invoke<void>("undo_last_tidy_cmd");

/** The app is in use. `stop` for a key or a click (ends a daily pass that began on
 * its own), otherwise a turn is streaming (only holds one back). */
export const noteUserInput = (stop: boolean) => invoke<void>("note_user_input_cmd", { stop });

/** `SLP-1`: I am tidying my head (the mark's `tending` state). */
export interface TendingEvent {
  on: boolean;
}

export const getMemoryContext = () => invoke<MemoryContext>("get_memory_context_cmd");

/** What `recall_for` produces for one turn (SEM-3): the always-injected
 * index block, plus whatever lessons were actually retrieved by
 * meaning — shaped as `SearchHit`s so the timeline can render them through
 * the same provenance UI as `search_history` (SEM-5). */
export interface RecallResult {
  index: string;
  matches: SearchHit[];
  /** Names of the facts that actually reached the prompt this turn (WHY-2) —
   * what the character cap kept, not everything that was considered. */
  injected_facts: string[];
}

// ---- context manifest (WHY): what shaped one answer ----

/** The compact record `finalizeMessage`'s `contextJson` stores per assistant
 * message (WHY-2) — slugs and an id, never prompt text. Field names are
 * snake_case on purpose: this object is serialized as-is and read back by
 * `context_manifest_cmd`'s Rust struct of the same shape. */
export interface ContextRefs {
  persona_id: string | null;
  soul_present: boolean;
  /** PRO-6/WHY-2: whether the synthesized profile reached this turn's prompt. */
  about_you_present: boolean;
  facts: string[];
  lessons: string[];
  files: string[];
  /** `CRD-1`: why each retrieved entry reached this answer, by name. Empty until
   * recall can say; the chat window does not write it yet. */
  why?: Record<string, string>;
  /** `CRD-1`: lessons that fired at a tool call during this answer. */
  fired?: string[];
}

/** One labelled slice of what shaped an answer (WHY-1/3). `always_on` layers
 * (soul, persona, about you, notes, session) ride on every turn; the rest
 * were brought in for this question specifically. Empty `text` renders as
 * "nothing from here" (WHY-5), never omitted. */
export interface ContextLayer {
  label: string;
  text: string;
  sources: string[];
  always_on: boolean;
}

export interface ContextManifest {
  /** `false` only for a historical request whose message predates `WHY-2`
   * (or failed before finalizing) — the panel says so rather than guessing. */
  recorded: boolean;
  layers: ContextLayer[];
}

/** The live manifest when `messageId` is omitted (the composer chip); the
 * manifest recorded for that specific answer when it's given ("why this
 * answer?"). */
export const contextManifest = (conversationId: string, messageId?: string) =>
  invoke<ContextManifest>("context_manifest_cmd", { conversationId, messageId });

/** One answer's last request by part, in tokens (`context_sizes.rs`). The parts are
 * estimates; `prompt_tokens` and the rest are what the provider counted, when it did. */
export interface AnswerContext {
  message_id: string;
  instructions: number;
  memory: number;
  skills: number;
  tools: number;
  apps: number;
  summary: number;
  messages: number;
  files: number;
  results: number;
  window: number;
  prompt_tokens: number | null;
  output_tokens: number | null;
  cache_read: number | null;
  cache_prompt: number | null;
}

/** What the next message of a chat would carry, by part and thing by thing. */
export interface ContextPreview extends Omit<AnswerContext, "message_id"> {
  items: { part: string; label: string; tokens: number }[];
  /** Tokens of older messages that do not fit, and so are summarized or left out. */
  left_out: number;
}

/** `planned` is what a local model that is not loaded yet will run with. */
export const contextPreview = (
  conversationId: string,
  target: ChatTarget,
  model: TurnModel,
  toolsEnabled: boolean,
  planned: { window: number; tier: ModelTier } | null
) => invoke<ContextPreview>("context_preview_cmd", { conversationId, target, model, toolsEnabled, planned });

/** Every measured answer of a chat, oldest first. */
export const contextSizes = (conversationId: string) =>
  invoke<AnswerContext[]>("context_sizes_cmd", { conversationId });

export const listMemoryFacts = () => invoke<Fact[]>("list_memory_facts_cmd");

export const updateMemoryFact = (name: string, body: string, description?: string) =>
  invoke<void>("update_memory_fact_cmd", { name, body, description });

/** `VLT-14`: Keep on a fact learned while reading outside content. It stays, unmarked. */
export const keepMemoryFact = (name: string) => invoke<void>("keep_memory_fact_cmd", { name });

/** The user overriding a fact's scope by hand (`SCP-UI-1`) — they are the
 * final authority on their own standing instructions, classifier or not. */
export const setFactScope = (name: string, scope: "global" | "topical") =>
  invoke<void>("set_fact_scope_cmd", { name, scope });

/** `TEAM-5`: what a persona learned becomes something everyone knows. */
export const shareMemory = (collection: "facts" | "lessons", name: string) =>
  invoke<void>("share_memory_cmd", { collection, name });

/** Moves the fact to trash and returns the trash filename, for undo. */
export const forgetMemoryFact = (name: string) =>
  invoke<string>("forget_memory_fact_cmd", { name });

/** `CUE-UI-1`, Outdated: what is right now replaces the fact, which stays as an
 * earlier version. Resolves with the new fact's name. */
export const outdateMemoryFact = (name: string, rightNow: string, conversationId: string | null) =>
  invoke<string>("outdate_memory_fact_cmd", { name, rightNow, conversationId });

/** `CUE-UI-1`, Not relevant here: counts against the entry for this answer. */
export const notRelevantMemory = (name: string, conversationId: string | null) =>
  invoke<void>("not_relevant_memory_cmd", { name, conversationId });

/** Facts a newer one replaced, newest first. */
export const listEarlierVersions = () => invoke<Fact[]>("list_earlier_versions_cmd");

/** `BLF-UI-1`, Unsure: contested facts, grouped by who disputes whom. */
export const listUnsure = () => invoke<Fact[][]>("list_unsure_cmd");

/** Settle a doubt: keep `keep` and let the others become earlier versions, or with
 * `both` keep every side as true in some situations only. */
export const resolveUnsure = (keep: string, both: boolean) =>
  invoke<void>("resolve_unsure_cmd", { keep, both });

/** The toast's Undo for a replace or a contest: `neu` is trashed, `old` stands. */
export const undoBeliefChange = (neu: string, old: string) =>
  invoke<void>("undo_belief_change_cmd", { new: neu, old });

/** One entry set aside in `.trash/` (G9). */
export interface LetGo {
  file: string;
  collection: string;
  name: string;
  description: string;
  at: number;
}
export const listLetGo = () => invoke<LetGo[]>("list_let_go_cmd");

/** One line of "Recent changes", already in the first person. */
export interface RecentChange {
  at: number;
  line: string;
  /** Which tab it belongs on. */
  collection: "facts" | "lessons";
}
export const listRecentChanges = (limit?: number) =>
  invoke<RecentChange[]>("list_recent_changes_cmd", { limit });

export const restoreMemoryFact = (file: string) =>
  invoke<void>("restore_memory_fact_cmd", { file });

export const setSoul = (text: string) => invoke<void>("set_soul_cmd", { text });

/** What `/remember` saved (`UCM-5`). `outcome` is what the relation check did
 * (`BLF-2`): `other` is the older entry it touched, for all but `new`. */
export interface RememberedFact {
  name: string;
  description: string;
  outcome: "new" | "merged" | "replaced" | "contested" | "reminder" | "schedule";
  /** For `reminder`, when it will fire in words; for `schedule`, the time as typed
   * (`INT-1`: a time is the schedule's, so nothing is saved). */
  other: string | null;
}

/** `INT-UI-1`: one thing I will do, with its trigger in words. */
export interface IntentionRow {
  name: string;
  task: string;
  when: string;
  state: "waiting" | "ready";
  created: string;
  /** `VLT-14`: saved in a turn that had read outside content, and not kept yet. */
  from_outside?: boolean;
}

/** `PRJ-S1`: another project this one looks like, whose instructions could be copied. */
export interface SimilarProject {
  project_id: string;
  /** In words: "both have \"taxes\" in the name". */
  why: string;
}

export const similarProject = (id: string) => invoke<SimilarProject | null>("similar_project_cmd", { id });

export const listIntentions = () => invoke<IntentionRow[]>("list_intentions_cmd");

/** `UCM-5`: the user writing a fact down themselves. Not behind the `facts`
 * autonomy rung — that rung is about what I may write unasked. */
export const rememberFact = (conversationId: string | null, text: string) =>
  invoke<RememberedFact>("remember_fact_cmd", { conversationId, text });

export const getProfile = () => invoke<Profile | null>("get_profile_cmd");

/** `PRO-2`/`PRO-4`: `force: false` is the automatic trigger (debounce, daily
 * tick) — it respects the volume gate and autonomy rung and resolves to
 * `null` when it decided not to act, never throwing for that. `force: true`
 * is the user's own `Rewrite this` (`PRO-UI-2`), which ignores both. */
export const rebuildProfile = (force: boolean) => invoke<Profile | null>("rebuild_profile_cmd", { force });

/** The user overwriting the synthesis with their own words (`PRO-UI-2`). */
export const editProfile = (text: string) => invoke<Profile>("edit_profile_cmd", { text });

/** `PRO-9`: undo the most recent rebuild. `null` if there's nothing to undo. */
export const undoProfileRebuild = () => invoke<Profile | null>("undo_profile_rebuild_cmd");

export const openMemoryDir = () => invoke<void>("open_memory_dir_cmd");

/** Zip the memory folder next to itself and reveal it. Returns the zip path. */
export const exportMemoryZip = () => invoke<string>("export_memory_zip_cmd");

export const listChangeProposals = () => invoke<ChangeProposal[]>("list_change_proposals_cmd");

/** `TEAM-19`: what runs nobody watched left for the person. */
export const listWaiting = () => invoke<ChangeProposal[]>("list_waiting_cmd");
/** Answer one entry. `accept` is yes to a change, or "I will answer" with `text`. Returns the
 *  sentence the session is told. */
export const resolveWaiting = (id: string, accept: boolean, text?: string) =>
  invoke<string>("resolve_waiting_cmd", { id, accept, text });
/** `TEAM-20`: sessions a run changed while nobody watched, not opened since. */
export const unreadSessions = () => invoke<string[]>("unread_sessions_cmd");
export const markSeen = (conversationId: string) => invoke<void>("mark_seen_cmd", { conversationId });
export const markAway = (conversationId: string) => invoke<void>("mark_away_cmd", { conversationId });
/** `PAR-10`: a chat that is not on screen asks something: said by the desktop, once per `id`. */
export const tellWaiting = (conversationId: string, id: string, line: string, agent?: string) =>
  invoke<void>("tell_waiting_cmd", { conversationId, id, line, agent });

/** `target` routes `GLD-2`'s before/after check the same way a chat turn is
 * routed, so a cloud-only setup is still guarded. */
export const resolveChangeProposal = (id: string, accept: boolean, target?: ChatTarget) =>
  invoke<void>("resolve_change_proposal_cmd", { id, accept, target });

/** `HAB-3`: the second button on a "check this before a tool" card. The lesson becomes
 * a standing instruction instead. */
export const makeStandingInstead = (id: string, target?: ChatTarget) =>
  invoke<void>("make_standing_instead_cmd", { id, target });

/** `MAIL-UI-2`'s `Edit`: rewrite a pending proposal's text before accepting it. */
export const updateChangeProposalText = (id: string, proposedText: string) =>
  invoke<void>("update_change_proposal_text_cmd", { id, proposedText });

/** Ask the model to propose a tidy-up. Nothing is applied until apply_consolidation. */
export const consolidateMemory = (target?: ChatTarget) =>
  invoke<Consolidation>("consolidate_memory_cmd", { target });

export const getPendingConsolidation = () =>
  invoke<Consolidation | null>("get_pending_consolidation_cmd");

export const applyConsolidation = (accept: boolean, target?: ChatTarget) =>
  invoke<void>("apply_consolidation_cmd", { accept, target });

// ---- the autopoietic layer: reflection, skills, vitality (Phase 11) ----

/** Subscribe to an app-level backend event — the self-maintenance processes
 * (reflection, healing) run outside any chat stream and announce themselves
 * this way rather than through an agent-run channel. No-op in the browser. */
export function onAppEvent<T>(name: string, handler: (payload: T) => void): void {
  if (!inTauri()) return;
  listen<T>(name, (e) => handler(e.payload)).catch(() => {
    /* the app still works without the announcement */
  });
}

/** [`onAppEvent`] for a screen that comes and goes: returns the way to stop
 * listening, so a closed screen does not keep reloading itself. */
export function listenAppEvent<T>(name: string, handler: (payload: T) => void): () => void {
  if (!inTauri()) return () => {};
  let off: (() => void) | null = null;
  let closed = false;
  listen<T>(name, (e) => handler(e.payload))
    .then((stop) => {
      if (closed) stop();
      else off = stop;
    })
    .catch(() => {
      /* the screen still works without the announcement */
    });
  return () => {
    closed = true;
    off?.();
  };
}

/** A durable-self write announced outside a chat stream (REF-3). Same shape as
 * the `memory_write` agent event. */
export interface MemoryWriteEvent {
  op: string;
  name: string;
  description: string;
  collection: string;
  undo_token: string;
}

/** The watchdog restarted (or failed to restart) the engine (HEAL-1). */
export interface HealedEvent {
  attempt: number;
  ok: boolean;
}

/** `FIX-1`: one reflection started (`on`) or ended. `learned` counts lessons
 * written, not proposed, and is only set when `on` is false. */
export interface ReflectingEvent {
  conversation_id: string;
  on: boolean;
  learned: number;
}

/** `TTL-2`: short-lived facts let go, at startup or overnight. */
export interface ExpirySweptEvent {
  count: number;
}

/** `GLD-2`: a self-change was checked against the golden set, found to make
 * things worse, and automatically reverted. */
export interface GoldenRevertedEvent {
  count: number;
}

/** A scheduled job (SCH) just claimed the one run slot. */
export interface JobStartedEvent {
  job_id: string;
  job_name: string;
}

/** A scheduled job finished, one way or another. */
export interface JobFinishedEvent {
  job_id: string;
  result: string;
  built_in: boolean;
}

/** A lesson the agent drew from a finished conversation (REF-2). */
export interface LessonDraft {
  name: string;
  description: string;
  body: string;
  confidence: string;
}

/** One tool's success record over a window (HEAL-2 / LOOP-UI-1). */
export interface ToolHealth {
  tool_name: string;
  ok: number;
  total: number;
}

/** How the organism is doing, in counts and words (ORG-1). */
export interface Vitality {
  facts: number;
  lessons: number;
  /** Agent Skills discoverable and switched on (`SKL-5`). */
  skills: number;
  /** How many times a skill has been read this install (`SKL-5`). */
  skill_uses: number;
  quarantined: string[];
  engine_restarts_session: number;
  pending_proposals: number;
  /** Facts in dispute (`contested`), `BLF-UI-1`. */
  unsure: number;
  last_reflection: number | null;
  tool_health: ToolHealth[];
  /** How finished conversations ended, per kind of work (`MET-1`). */
  kinds: KindStat[];
  /** How well the decision model's stated confidence held, per purpose (`MET-1`). */
  confidence: ConfidenceRow[];
  /** One or two sentences about how I do, rebuilt weekly; empty until a kind is judged (`MET-UI-1`). */
  portrait: string;
}

export interface KindStat {
  kind: string;
  done: number;
  partial: number;
  failed: number;
  abandoned: number;
  strength: "unknown" | "weak" | "steady" | "strong";
}

export interface ConfidenceRow {
  purpose: string;
  ece: number;
  labels: number;
  calibrated: boolean;
}

/** What one reflection pass produced. `saved` is in effect now; `proposed` is
 * waiting for the user (the `lessons` rung is set to ask-first). */
export interface Reflection {
  saved: LessonDraft[];
  proposed: LessonDraft[];
}

export const reflectConversation = (conversationId: string, target?: ChatTarget) =>
  invoke<Reflection>("reflect_conversation_cmd", { conversationId, target });

/** REF-3b: digest a few conversations that were left behind — closed with the
 * app, or abandoned before the leaving hook existed. Returns how many it read
 * back. Counted in the backend, which is the only side that knows how long each
 * conversation actually is. */
export const catchUpReflection = (target?: ChatTarget) =>
  invoke<number>("catch_up_reflection_cmd", { target });

export const listLessons = () => invoke<Fact[]>("list_lessons_cmd");

/** Moves the lesson to trash and returns the trash filename, for undo. */
export const forgetLesson = (name: string) => invoke<string>("forget_lesson_cmd", { name });

export const getVitality = (modelName?: string) =>
  invoke<Vitality>("get_vitality_cmd", { modelName });

/** `MEV-1`: the numbers that say whether I am learning. */
export interface LearningNumbers {
  repeat_mistakes: number;
  told_twice: number;
  always_on_chars: number;
  /** Of the entries that reached an answer, the share nobody pressed Outdated or Not
   * relevant on. `null` under 10 recalled entries in the window. */
  recall_precision: number | null;
  /** Outdated presses per 100 recalled facts. `null` under 10 recalled facts. */
  stale_per_100: number | null;
}

export interface LearningReport {
  current: LearningNumbers;
  previous: LearningNumbers | null;
  enough_history: boolean;
}

export const getLearningReport = () => invoke<LearningReport>("get_learning_report_cmd");

/** Omit `modelName` for a local model — the backend fills in the running one. */
export const getToolHealth = (modelName?: string) =>
  invoke<ToolHealth[]>("get_tool_health_cmd", { modelName });

/** The Health tab's Golden section (`GLD-UI-1`): did the last self-change
 * check find anything worse? */
export interface GoldenStatus {
  passed: number;
  total: number;
  failing: string[];
  checked_at: number;
}

/** The last recorded golden-set run, read passively (no run triggered). */
export const getGoldenStatus = () => invoke<GoldenStatus | null>("get_golden_status_cmd");

/** "Check me now" — always runs a fresh pass. */
export const checkGolden = (target?: ChatTarget) =>
  invoke<GoldenStatus>("check_golden_cmd", { target });

export const restoreQuarantined = (file: string) =>
  invoke<void>("restore_quarantined_cmd", { file });

export const deleteQuarantined = (file: string) =>
  invoke<void>("delete_quarantined_cmd", { file });

/** Seed a conversation's workspace surface from a skill's bundled template
 * (`SKL-5`, carrying `RCP-UI-2` forward). */
export const setSurface = (conversationId: string, treeJson: string) =>
  invoke<string>("set_surface_cmd", { conversationId, treeJson });

// ---- workspace blocks + session state (Generative UI) ----

export const listBlocks = (conversationId: string) =>
  invoke<DbBlock[]>("list_blocks_cmd", { conversationId });

export const updateBlockState = (id: string, stateJson: string) =>
  invoke<void>("update_block_state_cmd", { id, stateJson });

export const getSessionState = (conversationId: string) =>
  invoke<string | null>("get_session_state_cmd", { conversationId });

export const setSessionState = (conversationId: string, stateJson: string) =>
  invoke<void>("set_session_state_cmd", { conversationId, stateJson });

export const resolvePermission = (id: string, decision: Decision) =>
  invoke<void>("resolve_permission_cmd", { id, decision });

// ---- built-in toolsets (Phase 9A, TOOL-6). Renamed from "skills" (TSET-1) —
// that name now belongs to Agent Skills (SKL), a different concept: a
// prompt-level capability pack, not a tool group. Settings still calls these
// "Tools" (TSET-4); "toolset" is only the internal/wire name. ----

export interface ToolsetInfo {
  id: string;
  label: string;
  description: string;
  enabled: boolean;
  /** True if enabling sends data off the device or runs code — UI warns. */
  sensitive: boolean;
  /** `LRN-5`: why this switched-on tool is not being offered yet (no mail
   * account, no image model), in my words. Absent when nothing is missing. */
  needs?: string;
}

export const listToolsets = () => invoke<ToolsetInfo[]>("list_toolsets_cmd");
export const setToolsetEnabled = (id: string, enabled: boolean) =>
  invoke<void>("set_toolset_enabled_cmd", { id, enabled });

/** How reliably a toolset's tools ran this week (LOOP-UI-1). Absent when no data. */
export interface ToolsetReliability {
  skill_id: string;
  ok_percent: number;
  calls: number;
}
export const getToolStats = () => invoke<ToolsetReliability[]>("get_tool_stats_cmd");

// ---- local image generation setup (Phase 9F) ----

export interface ImageSetupStatus {
  engine_installed: boolean;
  engine_path: string | null;
  model_installed: boolean;
  model_path: string | null;
  toolset_enabled: boolean;
}

export const imageSetupStatus = () => invoke<ImageSetupStatus>("image_setup_status_cmd");

/** One-click: download the hardware-matched image engine + default model, then
 * enable the toolset. Streams download progress. */
export function setupImageGeneration(
  onProgress: (p: DownloadProgress) => void
): Promise<ImageSetupStatus> {
  return downloading<ImageSetupStatus>("Image generation", "setup_image_generation_cmd", {}, onProgress);
}

/** Install only the hardware-matched image engine (no model). */
export function installImageEngine(
  onProgress: (p: DownloadProgress) => void
): Promise<ImageSetupStatus> {
  return downloading<ImageSetupStatus>("Image engine", "install_image_engine_cmd", {}, onProgress);
}

export interface DesktopStatus {
  installed: boolean;
  version: string | null;
  size_mb: number;
}
export const desktopStatus = () => invoke<DesktopStatus>("desktop_status_cmd");
/** `CU-3`: download and install the desktop driver. Progress shows on the status bar. */
export function installDesktopDriver(
  onProgress: (p: DownloadProgress) => void
): Promise<DesktopStatus> {
  return downloading<DesktopStatus>("Desktop control", "install_desktop_driver_cmd", {}, onProgress);
}

export interface ImageModel {
  name: string;
  path: string;
  size_bytes: number;
  is_default: boolean;
}
/** Model families the local engine can drive. The single-file ones load with
 * `-m`; the rest are assembled from a directory of parts. */
export type ImageArchitecture = "sd1" | "sdxl" | "flux" | "z-image" | "qwen-image" | "ideogram4";

/** One file of a model, tagged with the role it plays (`diffusion`, `vae`,
 * `llm`, `clip_l`, `t5xxl`, `uncond_diffusion`, or `model` for single-file). */
export interface ImageComponent {
  role: string;
  url: string;
  filename: string;
  size_bytes: number;
}

/** The settings a model is actually driven at. Distilled models need a low
 * cfg and few steps; SDXL and newer need their native 1024px. Getting these
 * wrong is what makes a good model produce garbage, so they are shown. */
export interface ImageProfile {
  arch: ImageArchitecture;
  cfg_scale: number;
  steps: number;
  size: number;
  sampling: string | null;
  flow_shift: number | null;
}

export interface ImageCatalogEntry {
  id: string;
  name: string;
  note: string;
  size_label: string;
  arch: ImageArchitecture;
  components: ImageComponent[];
  total_bytes: number;
  profile: ImageProfile;
  /** How this model runs on the user's machine — judged on the transformer,
   * which is the part that has to be GPU-resident, not the whole download. */
  fit: Fit;
  vram_label: string;
}

export const imageCatalog = () => invoke<ImageCatalogEntry[]>("image_catalog_cmd");
export const listImageModels = () => invoke<ImageModel[]>("list_image_models_cmd");

/** A model in the "Images & video" picker group (`PIK-1`) — the one shape
 * every media backend, local or hosted, is normalised to. */
export interface MediaModel {
  id: string;
  name: string;
  backend_id: string;
  backend_label: string;
  modality: "image" | "video";
  price_label?: string | null;
  supports_edit: boolean;
  supported_aspect_ratios: string[];
  supported_resolutions: string[];
  max_duration_secs?: number | null;
}

export const listMediaModels = (modality?: "image" | "video") =>
  invoke<MediaModel[]>("list_media_models_cmd", { modality: modality ?? null });

/** The declared route (`PIK-2`): generate against an exact model id from the
 * picker, with optional references (`EDT-1`/`EDT-2`) and lineage. */
/** A background media generation (`JOB-1`). Both generation commands return
 * one of these as soon as the work is *accepted* — the artifact itself arrives
 * later on the `poiesis-media-job` event. */
export interface MediaJob {
  id: string;
  conversation_id: string | null;
  message_id: string | null;
  modality: "image" | "video";
  status: "running" | "done" | "failed" | "cancelled";
  prompt: string;
  model_id: string | null;
  aspect_ratio: string | null;
  started_at: number;
  finished_at: number | null;
  artifact_id: string | null;
  error: string | null;
}

/** A job changing state. `artifact` is present exactly when `status` is
 * `"done"`, so the stream can render the media without a second round trip. */
export interface MediaJobEvent {
  job_id: string;
  conversation_id: string | null;
  message_id: string | null;
  status: MediaJob["status"];
  artifact: Artifact | null;
  error: string | null;
}

/** `PIK-4`'s knobs are optional everywhere: a backend that can't honour one
 * reports it in `meta_json.ignored` rather than failing the generation. */
export const generateMedia = (args: {
  modelId: string;
  modality: "image" | "video";
  prompt: string;
  conversationId?: string | null;
  messageId?: string | null;
  aspectRatio?: string;
  resolution?: string;
  seed?: number;
  steps?: number;
  negative?: string;
  durationSecs?: number;
  references?: string[];
  parentArtifactId?: string;
}) =>
  invoke<MediaJob>("generate_media_cmd", {
    conversationId: args.conversationId ?? null,
    messageId: args.messageId ?? null,
    modelId: args.modelId,
    modality: args.modality,
    prompt: args.prompt,
    aspectRatio: args.aspectRatio ?? null,
    resolution: args.resolution ?? null,
    seed: args.seed ?? null,
    steps: args.steps ?? null,
    negative: args.negative ?? null,
    durationSecs: args.durationSecs ?? null,
    references: args.references ?? null,
    parentArtifactId: args.parentArtifactId ?? null,
  });

/** Generate an image directly (not via the chat model). Submits a job; the
 * artifact arrives on the event. The composer path and the `generate_image`
 * tool path converge on the same real artifact (`ART-2`). */
export const generateImage = (args: {
  prompt: string;
  conversationId?: string | null;
  messageId?: string | null;
  modelPath?: string;
  negative?: string;
  width?: number;
  height?: number;
  steps?: number;
  seed?: number;
}) =>
  invoke<MediaJob>("generate_image_cmd", {
    conversationId: args.conversationId ?? null,
    messageId: args.messageId ?? null,
    prompt: args.prompt,
    modelPath: args.modelPath ?? null,
    negative: args.negative ?? null,
    width: args.width ?? null,
    height: args.height ?? null,
    steps: args.steps ?? null,
    seed: args.seed ?? null,
  });

/** `STR-4`: a partial image mid-generation. Best-effort — a dropped one costs
 * nothing, and the finished picture always arrives on the job event. */
export interface MediaPartialEvent {
  job_id: string;
  data_uri: string;
}

/** `CST-2`: what media has cost. Derived from the artifacts themselves, so it
 * can't drift from what was actually made. No enforcement — just the number. */
export interface MediaSpend {
  usd: number;
  images: number;
  videos: number;
}
export interface MediaSpendReport {
  month: MediaSpend;
  all_time: MediaSpend;
}
export const mediaSpend = () => invoke<MediaSpendReport>("media_spend_cmd");

/** Stop a running generation. `false` means it had already finished. */
export const cancelMediaJob = (jobId: string) =>
  invoke<boolean>("cancel_media_job_cmd", { jobId });

/** Generations still in flight for a conversation, so a reload re-attaches to
 * them instead of showing a turn that looks abandoned. */
export const listRunningMediaJobs = (conversationId: string) =>
  invoke<MediaJob[]>("list_running_media_jobs_cmd", { conversationId });
export const setDefaultImageModel = (path: string) =>
  invoke<void>("set_default_image_model_cmd", { path });
export const deleteImageModel = (path: string) =>
  invoke<void>("delete_image_model_cmd", { path });

export function downloadImageModel(
  url: string,
  filename: string,
  onProgress: (p: DownloadProgress) => void
): Promise<void> {
  return downloading<void>(filename, "download_image_model_cmd", { url, filename }, onProgress);
}

/** Download a catalog entry by id. Multi-file models arrive as one directory
 * with a manifest, and report a single progress figure across all their parts,
 * so a four-file download still reads as one download. */
export function downloadImageCatalogModel(
  id: string,
  onProgress: (p: DownloadProgress) => void
): Promise<void> {
  return downloading<void>("Image model", "download_image_catalog_model_cmd", { id }, onProgress);
}

// ---- embedding model (Perception, EMB, EMR) ----

export interface EmbedSetupStatus {
  engine_installed: boolean;
  model_installed: boolean;
  model_name: string | null;
  model_path: string | null;
  running: boolean;
  /** What embeds now: this computer's engine, a provider, or an own server. */
  source_kind: "local" | "cloud" | "server";
  /** The space vectors are made in, e.g. "openai:text-embedding-3-small@768". */
  space_id: string | null;
  /** Why the last embedding failed, until one succeeds. */
  last_error: string | null;
  /** Who runs a remote model: "OpenRouter", "OpenAI" or the server's name. */
  source_label: string | null;
  /** Where the running engine listens, on this computer only. */
  port: number | null;
  loaded_path: string | null;
  /** The downloaded model setting up would take instead of downloading one. */
  on_disk: string | null;
}
/** One embedding model a provider offers (`EMR-5`). */
export interface CloudEmbedModel {
  /** What choosing it passes to `setEmbedSource`, without a size. */
  source: string;
  provider: "openrouter" | "openai";
  model: string;
  name: string;
  /** Tokens one text may hold; 0 when not said. */
  context: number;
  /** USD per million tokens; null is unknown, never free. */
  price_per_mtok: number | null;
  /** Takes a vector size, so its row offers sizes. */
  shortens: boolean;
  native_dims: number | null;
}
export interface EmbedCloudCatalog {
  models: CloudEmbedModel[];
  openrouter_key: boolean;
  openai_key: boolean;
  fetched_at: number | null;
  error: string | null;
  /** The remote source in use, with its size, if one is. */
  selected: string | null;
  /** The person's own servers that are switched on. */
  servers: EmbedServer[];
}
/** One of the person's own servers and the embedding models it offers. */
export interface EmbedServer {
  id: string;
  label: string;
  models: string[];
  reachable: boolean;
}
/** What a switch would throw away, counted before it happens (`EMR-6b`). */
export interface EmbedSwitchImpact {
  /** The target is what is in use now: nothing to ask. */
  same_space: boolean;
  notes: number;
  folders: { path: string; files: number; chunks: number }[];
  /** Every stored piece, past chats included. 0 is "nothing embedded yet". */
  pieces: number;
  approx_tokens: number;
  /** Null when the price isn't listed, which is not the same as free. */
  approx_usd: number | null;
  folders_usd: number | null;
}
export interface IndexEstimate {
  files: number;
  approx_tokens: number;
  approx_usd: number | null;
}
export interface EmbedCatalogEntry {
  name: string;
  note: string;
  size_label: string;
  url: string;
  filename: string;
  dim: number;
  quant: string;
  /** "English" or "Many languages". */
  languages: string;
  /** The window used: longer inputs are cut to fit it. */
  max_tokens: number;
  pooling: "mean" | "last";
  query_prefix: string;
  doc_prefix: string;
}

export const embedEngineStatus = () => invoke<EmbedSetupStatus>("embed_setup_status_cmd");

/** One-click: ensure the shared llama.cpp binary is present, then download
 * the default embedding model. */
export function installEmbedEngine(
  onProgress: (p: DownloadProgress) => void
): Promise<EmbedSetupStatus> {
  return downloading<EmbedSetupStatus>("Embedding model", "install_embed_engine_cmd", {}, onProgress);
}

/** Stop the running engine. The next thing that needs it starts it again. */
export const stopEmbedServer = () => invoke<void>("stop_embed_server_cmd");
/** What switching to `target` (`local:<id or catalog name>` or a remote source)
 * would cost; `null` is removing the model in use. */
export const embedSwitchImpact = (target: string | null) =>
  invoke<EmbedSwitchImpact>("embed_switch_impact_cmd", { target });

export const embedCatalog = () => invoke<EmbedCatalogEntry[]>("embed_catalog_cmd");
export const listEmbedModels = () => invoke<ModelEntry[]>("list_embed_models_cmd");
/** Switch what embeds: `local:<library id>`, or a provider/own-server source
 * such as `openrouter:openai/text-embedding-3-small@768`. A remote one is
 * probed first; resolves to the new space id with its real size. */
export const setEmbedSource = (source: string) => invoke<string>("set_embed_source_cmd", { source });
export const embedCloudCatalog = (refresh?: boolean) =>
  invoke<EmbedCloudCatalog>("embed_cloud_catalog_cmd", { refresh });
/** What reading a folder would send, asked before a cloud model reads it: the
 * one attached to a conversation, or one already read, by its path. */
export const estimateIndex = (ask: { conversationId?: string; path?: string }) =>
  invoke<IndexEstimate>("estimate_index_cmd", ask);
export const deleteEmbedModel = (id: string) => invoke<void>("delete_embed_model_cmd", { id });

export function downloadEmbedModel(
  args: { url: string; name: string; filename: string },
  onProgress: (p: DownloadProgress) => void
): Promise<ModelEntry> {
  return downloading<ModelEntry>(
    args.name,
    "download_embed_model_cmd",
    { url: args.url, name: args.name, filename: args.filename },
    onProgress
  );
}

// ---- reranking engine (Perception, RRK) ----
// "Re-reads the closest matches before answering. A little slower, and
// another 540 MB." Optional, off by default — never mention *reranker*,
// *bi-encoder* or *cross-encoder* on screen (SMP-3b/SMP-8a).

export interface RerankSetupStatus {
  engine_installed: boolean;
  model_installed: boolean;
  model_name: string | null;
  model_path: string | null;
  running: boolean;
  enabled: boolean;
  /** Where the running engine listens, on this computer only. */
  port: number | null;
  loaded_path: string | null;
}
export interface RerankCatalogEntry {
  name: string;
  note: string;
  size_label: string;
  url: string;
  filename: string;
}

export const rerankEngineStatus = () => invoke<RerankSetupStatus>("rerank_setup_status_cmd");

/** One-click: ensure the shared llama.cpp binary is present, then download
 * the default re-read model. Installing does not turn it on — see
 * `setRerankEnabled`. */
export function installRerankEngine(
  onProgress: (p: DownloadProgress) => void
): Promise<RerankSetupStatus> {
  return downloading<RerankSetupStatus>("Re-check model", "install_rerank_engine_cmd", {}, onProgress);
}

export const stopRerankServer = () => invoke<void>("stop_rerank_server_cmd");

/** RRK-UI-2's toggle / SMP-3's `Sharper` choice. */
export const setRerankEnabled = (enabled: boolean) => invoke<void>("set_rerank_enabled_cmd", { enabled });

export const rerankCatalog = () => invoke<RerankCatalogEntry[]>("rerank_catalog_cmd");
export const listRerankModels = () => invoke<ModelEntry[]>("list_rerank_models_cmd");
export const setDefaultRerankModel = (id: string) => invoke<void>("set_default_rerank_model_cmd", { id });
export const deleteRerankModel = (id: string) => invoke<void>("delete_rerank_model_cmd", { id });

export function downloadRerankModel(
  args: { url: string; name: string; filename: string },
  onProgress: (p: DownloadProgress) => void
): Promise<ModelEntry> {
  return downloading<ModelEntry>(
    args.name,
    "download_rerank_model_cmd",
    { url: args.url, name: args.name, filename: args.filename },
    onProgress
  );
}

// ---- decision model (`DEC`): quick decisions ----

export type DecideState = "idle" | "starting" | "ready" | "failed";

/** `DEC-UI-2`'s status line. */
export interface DecideStatus {
  state: DecideState;
  model_installed: boolean;
  model_name: string | null;
  /** On the graphics card, when it is running. */
  gpu: boolean | null;
  vision: boolean | null;
  median_ms: number | null;
  error: string | null;
}

/** Where a model would run beside what is loaded now. */
export type DecideFit = "gpu" | "cpu" | "wont-fit";

/** `DEC-UI-1`: one decision model in the catalog. */
export interface DecideModelRow {
  name: string;
  note: string;
  size_label: string;
  size_mb: number;
  /** The library row when it is installed. */
  id: string | null;
  installed: boolean;
  is_default: boolean;
  fit: DecideFit;
}

export interface DecideModels {
  models: DecideModelRow[];
  /** The chat model loaded now, for "next to Qwen3.5-4B". */
  chat_model: string | null;
  placement: DecidePlacement;
}

export type DecidePlacement = "auto" | "gpu" | "cpu";

/** One row of the read-only table under Advanced. */
export interface DecidePolicyRow {
  purpose: string;
  label: string;
  background: boolean;
  skipped_if_not_ready: boolean;
  deadline_s: number;
  /** `CTL-1`: how far a decision is trusted on its own. */
  mode: "reflex" | "assisted" | "verify" | "gate";
  impact: "cheap" | "visible" | "costly" | "irreversible";
  escalate: "none" | "evidence" | "slow" | "user";
  /** The bar once a fit backs the numbers, and the one in force until then. */
  act_at_calibrated: number;
  act_at_uncalibrated: number;
  /** What happens below the bar, in words. */
  below: string;
  experiment: string | null;
  /** `cloud` when the person allowed this purpose to use the cloud by name. */
  backend_override: "cloud" | null;
}

/** `CTL-4`: what one purpose's calibration says. */
export interface CalibrationFit {
  t: number;
  ece: number;
  n: number;
  fitted_at: number;
}

export interface CalibrationReport {
  purpose: string;
  label: string;
  fit: CalibrationFit | null;
  calibrated: boolean;
  /** The error before the fit, set by a run that just happened. */
  ece_before: number | null;
  /** Labels written since the fit, which a refit would use. */
  new_labels: number;
}

/** One row of the "Calibrate now" run. `done` and `total` count the whole run; `label`
 * is the question being measured. */
export interface CalibrateProgress {
  purpose: string;
  label: string;
  done: number;
  total: number;
}

/** `CTL-UI-1`: one decision, as the Activity screen shows it. */
export interface DecisionLabel {
  label: "right" | "wrong" | "weak_right" | "weak_wrong" | "corrected";
  value: string | null;
  source: string;
}

export interface DecisionEntry {
  id: string;
  conversation_id: string | null;
  run_id: string | null;
  purpose: string;
  /** The words the screen uses for the question (`Purpose::label`). */
  label: string;
  /** Runs without the user asking: the screen groups these by the hour. */
  background: boolean;
  /** The experiment the purpose belongs to, for the filter chips. */
  experiment: string | null;
  /** `local:<model name>`. */
  backend: string;
  model: string;
  ms: number;
  calibrated: boolean;
  /** Each answer: `{ p }`, `{ choice, probs, confidence }` or `{ score, probs, confidence }`. */
  answers: Record<string, DecisionAnswer>;
  input_tokens: number;
  state_preview: string;
  /** `acted`, `default`, `escalated:slow`, `budget:decisions`, `blocked`, or null. */
  action: string | null;
  at: number;
  /** `SEE-2`: what the decision changed, in words, when it acted or was shown. */
  note?: string | null;
  outcomes: unknown[];
  labels: DecisionLabel[];
}

export interface DecisionAnswer {
  p?: number;
  choice?: string;
  score?: number;
  probs?: ([string, number] | number)[];
  confidence?: number;
}

export const decideStatus = () => invoke<DecideStatus>("decide_status_cmd");
export const decideModels = () => invoke<DecideModels>("decide_models_cmd");
export const decidePolicy = () => invoke<DecidePolicyRow[]>("decide_policy_cmd");
export const decisionsList = (limit = 200, purpose?: string) =>
  invoke<DecisionEntry[]>("decisions_list_cmd", { limit, purpose: purpose ?? null });
/** `USE-UI-5`: the answer a person picked for a row of a sorted list. Resolves to
 * `right` when it is the model's own answer and `corrected` when it is another. */
export const classifyCorrect = (decisionId: string, answer: string) =>
  invoke<"right" | "corrected">("classify_correct_cmd", { decisionId, answer });
/** `SEE-2`: the receipt of one turn: its decisions and the unattached ones made
 * while it ran. A decision with a `note` acted or was shown. */
export const runDecisions = (conversationId: string, runId: string, fromMs: number, toMs: number) =>
  invoke<DecisionEntry[]>("run_decisions_cmd", { conversationId, runId, fromMs, toMs });
/** `SEE-2`: "That was wrong" on a receipt row. `value` is the tool group the person
 * says was needed, for the tool-menu row. */
export const receiptWrong = (decisionId: string, value?: string) =>
  invoke<boolean>("receipt_wrong_cmd", { decisionId, value: value ?? null });
/** `SEE-2`: the strip's Start, for a decision engine that is not running. */
export const decideStart = () => invoke<void>("decide_start_cmd");
export const decideCalibration = () => invoke<CalibrationReport[]>("decide_calibration_cmd");
/** Whether the last "Calibrate now" stopped before its end; the next one continues it. */
export const decideCalibrationUnfinished = () => invoke<boolean>("decide_calibration_unfinished_cmd");
export function calibrateDecide(onProgress: (p: CalibrateProgress) => void): Promise<CalibrationReport[]> {
  const ch = new Channel<CalibrateProgress>();
  ch.onmessage = onProgress;
  return invoke<CalibrationReport[]>("calibrate_decide_cmd", { onProgress: ch });
}
export const setDefaultDecideModel = (id: string) => invoke<void>("set_default_decide_model_cmd", { id });
export const deleteDecideModel = (id: string) => invoke<void>("delete_decide_model_cmd", { id });
export const setDecidePlacement = (placement: DecidePlacement) =>
  invoke<void>("set_decide_placement_cmd", { placement });

// ---- the cloud half of the decision model (`DEC-5`, `DEC-5a`) ----

/** What one Test found out about a cloud model. */
export interface CloudProbe {
  at: number;
  ok: boolean;
  ms: number;
  /** Whether a picture was read. `null`: not tried (a text-only model). */
  vision: boolean | null;
  error: string | null;
}

/** `DEC-UI-1`: one decision model in OpenRouter's catalog. */
export interface CloudDecisionModel {
  id: string;
  /** What is pinned: a dated version when the model has one. */
  slug: string;
  name: string;
  /** Tokens, 0 when the catalog does not say. */
  context: number;
  images: boolean;
  /** USD per million input tokens. Output is free. */
  price_per_mtok: number | null;
  free: boolean;
  /** Some provider of it keeps nothing. Without one the model is greyed. */
  zdr: boolean;
  /** The local catalog entry with the same weights, if any. */
  same_as_local: string | null;
  featured: boolean;
  selected: boolean;
  probe: CloudProbe | null;
}

export interface CloudDecisionCatalog {
  key_set: boolean;
  models: CloudDecisionModel[];
  fetched_at: number | null;
  error: string | null;
  selected: string;
  backend: "local" | "cloud";
}

export type CloudState = "ready" | "no-key" | "key" | "credits" | "overloaded" | "no-endpoint";

/** `DEC-UI-2`'s cloud line. */
export interface CloudDecisionStatus {
  backend: "local" | "cloud";
  model: string;
  key_set: boolean;
  state: CloudState;
  /** Epoch ms when a stop ends. */
  until: number | null;
  median_ms: number | null;
}

/** `CTL-UI-2`: answered decisions by where they were asked. */
export interface DecisionUsageRow {
  backend: "local" | "openrouter";
  model: string;
  count: number;
  cost_usd: number;
  input_tokens: number;
  avg_ms: number;
}

export const decideCloudCatalog = (refresh = false) =>
  invoke<CloudDecisionCatalog>("decide_cloud_catalog_cmd", { refresh });
export const decideCloudProbe = (slug: string) => invoke<CloudProbe>("decide_cloud_probe_cmd", { slug });
export const decideCloudSelect = (slug: string) => invoke<void>("decide_cloud_select_cmd", { slug });
export const setDecideBackend = (backend: "local" | "cloud") => invoke<void>("set_decide_backend_cmd", { backend });
export const setDecidePurposeCloud = (purpose: string, allow: boolean) =>
  invoke<void>("set_decide_purpose_cloud_cmd", { purpose, allow });
/** `PICK-2`: how hard a chat's first message is. No `level` means it could not choose. */
export interface ModelPick {
  level: "quick" | "everyday" | "deep" | null;
  /** Whether the pick is kept for the chat. */
  sure: boolean;
  decision: string | null;
}
/** `later`: a message in a chat under way, asked to see whether it got harder (`PICK-7`). */
export const pickModel = (conversationId: string, text: string, files: number, pictures: boolean, later = false) =>
  invoke<ModelPick>("pick_model_cmd", { conversationId, text, files, pictures, later });
export const modelPickWarm = () => invoke<void>("model_pick_warm_cmd");
/** `PICK-6`: whether Auto can be asked: no decision model, one too slow to answer in time
 * (on this computer, off the graphics card), or ready. */
export type PickReady = "none" | "slow" | "ready";
export const modelPickReady = () => invoke<PickReady>("model_pick_ready_cmd");
export const modelPickLabel = (decisionId: string, tooWeak: boolean) =>
  invoke<void>("model_pick_label_cmd", { decisionId, tooWeak });
export const setConversationModel = (id: string, modelId: string | null) =>
  invoke<void>("set_conversation_model_cmd", { id, modelId });
export const decideCloudStatus = () => invoke<CloudDecisionStatus>("decide_cloud_status_cmd");
export const decideUsage = (days: number) => invoke<DecisionUsageRow[]>("decide_usage_cmd", { days });

/** Download a catalog model and its picture reader, then check that it can make
 * decisions. A file that can't is removed again and the promise rejects with
 * the words to show. */
export function downloadDecideModel(
  name: string,
  onProgress: (p: DownloadProgress) => void
): Promise<ModelEntry> {
  return downloading<ModelEntry>(name, "download_decide_model_cmd", { name }, onProgress);
}

// ---- experiments (`EXP`): the registry is the backend's, mirrored here ----

export type ExperimentStage = "early" | "beta";

/** One thing an experiment needs, and whether this computer has it. */
export interface ExperimentRequirement {
  kind:
    | "decision-model"
    | "vision"
    | "provider"
    | "experiment"
    | "mail-account"
    | "desktop-system"
    | "desktop-driver"
    | "mac-accessibility"
    | "mac-screen"
    | "hearing";
  label: string;
  met: boolean;
  /** The settings view that fixes it, when there is one. */
  fix_view: string | null;
}

export interface ExperimentInfo {
  id: string;
  title: string;
  summary: string;
  what_changes: string[];
  records: string;
  stage: ExperimentStage;
  graduation: string;
  on: boolean;
  requires: ExperimentRequirement[];
  /** Every requirement is met, so the switch may be turned on. */
  can_turn_on: boolean;
  /** Not seen on the Experiments screen yet. */
  is_new: boolean;
  /** What this computer can't do here, said under the summary. */
  note: string | null;
}

/** `CU-18`: let macOS ask for a permission and open its page in System Settings. */
export const askMacPermission = (which: "accessibility" | "screen") =>
  invoke<void>("ask_mac_permission_cmd", { which });

export const experimentsList = () => invoke<ExperimentInfo[]>("experiments_list_cmd");
/** Turning on is checked again by the backend and rejects with the words to show. */
export const setExperiment = (id: string, on: boolean) =>
  invoke<ExperimentInfo[]>("set_experiment_cmd", { id, on });
export const experimentsSeen = () => invoke<void>("experiments_seen_cmd");

/** `EXP-4`: what an experiment did in the last 30 days. */
export interface ExperimentReport {
  days: number;
  /** Short facts, joined with a dot on the card. Empty when nothing happened. */
  lines: string[];
  /** What "Reset its data" would remove. Zero: there is nothing to reset. */
  records: number;
}
export const experimentReport = (id: string) => invoke<ExperimentReport>("experiment_report_cmd", { id });
/** Forgets what the experiment recorded; the switch stays. Answers with the report after. */
export const resetExperiment = (id: string) => invoke<ExperimentReport>("experiment_reset_cmd", { id });

// ---- folder indexing (Perception, IDX) ----

export interface SkippedFile {
  path: string;
  reason: string;
}
export interface IndexRootView {
  path: string;
  /** idle | building | stale */
  state: string;
  file_count: number;
  chunk_count: number;
  skipped: SkippedFile[];
  size_bytes: number;
  updated_at: number;
  /** The space it was read in, e.g. "openai:text-embedding-3-small@768". */
  model: string;
  /** Why it is stale: read with an earlier embedding model, a read after a
   * switch that stopped partway, or files changed. */
  stale_reason: "model" | "unfinished" | "files" | null;
  /** Only set when the files are the reason (IDX-UI-3). */
  changed_count: number | null;
}
export interface IndexProgress {
  files_done: number;
  files_total: number;
}

/** `null` when no folder is attached, or it's never been read. */
export const indexStatus = (conversationId: string) =>
  invoke<IndexRootView | null>("index_status_cmd", { conversationId });

export function buildIndex(
  conversationId: string,
  onProgress: (p: IndexProgress) => void,
  folder?: string
): Promise<IndexRootView> {
  const title = folder ? `Reading ${folderName(folder)}` : "Reading a folder";
  return reading(title, "build_index_cmd", { conversationId }, onProgress);
}

/** SMP-4a: true when attaching this folder should start reading it straight
 * away — never built, never stopped (SMP-4d), and folder reading is on. */
export const shouldAutoIndex = (conversationId: string) =>
  invoke<boolean>("should_auto_index_cmd", { conversationId });

export const cancelIndex = (conversationId: string) =>
  invoke<boolean>("cancel_index_cmd", { conversationId });

export const forgetIndex = (path: string) => invoke<void>("forget_index_cmd", { path });

/** Read a folder again that was read before, whichever chat is open. */
export function rereadIndex(path: string, onProgress: (p: IndexProgress) => void): Promise<IndexRootView> {
  return reading(`Reading ${folderName(path)}`, "reread_index_cmd", { path }, onProgress);
}

export const folderName = (path: string) => path.split(/[\\/]/).filter(Boolean).pop() ?? path;

export interface RunningRead extends IndexProgress {
  path: string;
}
/** The folders being read right now, however the read was started. */
export const runningReads = () => invoke<RunningRead[]>("running_index_cmd");

export const listIndexRoots = () => invoke<IndexRootView[]>("list_index_roots_cmd");

// ---- duplicate detection (Perception, PHS) ----

export interface DuplicateGroup {
  kind: "image" | "document";
  /** "identical" | "near-duplicate" (images); "similar" (documents). */
  relation: string;
  files: string[];
}

/** `Tree.tsx`'s folder-level "Find duplicates" (`PHS-UI-1`). `path` is the
 * folder to scan — any folder in the tree, not only the attached root. */
export const findDuplicates = (conversationId: string, path: string) =>
  invoke<DuplicateGroup[]>("find_duplicates_cmd", { conversationId, path });

/** Sends one file from a duplicate group to the same trash `RecentChanges.tsx`
 * already renders, so removing a duplicate is undoable like any other change. */
export const trashFile = (conversationId: string, path: string) =>
  invoke<void>("trash_file_cmd", { conversationId, path });

// ---- personas (Phase 9B, CHT-4 / CHT-7) ----

export interface Persona {
  id: string;
  name: string;
  system_prompt: string;
  model_id: string | null;
  params_json: string | null;
  is_default: boolean;
  created_at: number;
  updated_at: number;
  /** `PER-1`: JSON array of allowed toolset ids, or `null` for every enabled toolset. */
  tools_json: string | null;
  /** `SKL-6`: JSON array of allowed Agent Skill names, or `null` for every enabled skill. */
  skills_json: string | null;
  /** `SUB-3`: one line saying when to hand this agent a job. The lead reads it. */
  description: string | null;
  /** `SUB-3`: may the agent delegate work to this one. Off by default. */
  spawnable: boolean;
  /** `CLI-UI-4`: the agent app this persona runs on, or `null` for Poiesis. */
  engine_id?: string | null;
  /** `TEAM-4`: the glyph, JSON `{"letter":"M","hue":3}`; `null` means it is made from the name. */
  look?: string | null;
  /** `TEAM-4`: one line under the name. */
  line?: string | null;
  /** `TEAM-5`: does it remember across chats. Missing reads as yes. */
  remembers?: boolean;
}

export const listPersonas = () => invoke<Persona[]>("list_personas_cmd");
export const createPersona = (args: {
  name: string;
  systemPrompt: string;
  modelId?: string | null;
  paramsJson?: string | null;
  toolsJson?: string | null;
  skillsJson?: string | null;
  description?: string | null;
  spawnable?: boolean;
  engineId?: string | null;
}) =>
  invoke<Persona>("create_persona_cmd", {
    engineId: args.engineId ?? null,
    name: args.name,
    systemPrompt: args.systemPrompt,
    modelId: args.modelId ?? null,
    paramsJson: args.paramsJson ?? null,
    toolsJson: args.toolsJson ?? null,
    skillsJson: args.skillsJson ?? null,
    description: args.description ?? null,
    spawnable: args.spawnable ?? false,
  });
export const updatePersona = (persona: Persona) =>
  invoke<void>("update_persona_cmd", { persona });
export const deletePersona = (id: string) => invoke<void>("delete_persona_cmd", { id });
export const setDefaultPersona = (id: string) =>
  invoke<void>("set_default_persona_cmd", { id });
/** `TEAM-1`: who leads a chat and how that came to be. `chat`: somebody chose it for
 * this chat. `default`: where chats start says so. `none`: Poiesis, nothing says otherwise. */
export interface Led {
  leader: string;
  source: "chat" | "default" | "none";
}
export const conversationLeader = (id: string) => invoke<Led | null>("conversation_leader_cmd", { id });
/** Hand a chat to `poiesis` or `persona:<id>`. `null` gives the choice back: where chats start decides. */
export const setConversationLeader = (id: string, leader: string | null) =>
  invoke<void>("set_conversation_leader_cmd", { id, leader });
/** Who leads the chats that start at a place: `global`, `project:<id>`, `kind:<kind>`. `null` takes it away. */
export const setLeaderDefault = (scope: string, leader: string | null) =>
  invoke<void>("leader_default_set_cmd", { scope, leader });
export const setConversationPersona = (
  conversationId: string,
  personaId: string | null,
  overridesJson: string | null
) =>
  invoke<void>("set_conversation_persona_cmd", {
    conversationId,
    personaId,
    overridesJson,
  });

export const listPermissions = () => invoke<Grant[]>("list_permissions_cmd");
export const addPermission = (path: string, mode: "read" | "read-write") =>
  invoke<Grant>("add_permission_cmd", { path, mode });
export const revokePermission = (id: string) => invoke<void>("revoke_permission_cmd", { id });

/** `CU-UI-4`: what the Desktop panel shows for one chat. */
export interface DesktopPanelState {
  app: string;
  title: string;
  picture: string | null;
  trail: string[];
  live: boolean;
  /** The model reads the window's controls; it is shown no pictures. */
  reading: boolean;
}
export const desktopState = (conversationId: string) =>
  invoke<DesktopPanelState | null>("desktop_state_cmd", { conversationId });

export const browserState = (conversationId: string) =>
  invoke<BrowserPanelState | null>("browser_state_cmd", { conversationId });
export const stopBrowser = (conversationId: string) =>
  invoke<void>("stop_browser_cmd", { conversationId });
/** Forget a finished session's record, so it stops coming back on re-open. */
export const forgetBrowserSession = (conversationId: string) =>
  invoke<void>("forget_browser_session_cmd", { conversationId });
export const listCapabilityGrants = () => invoke<CapabilityGrant[]>("list_capability_grants_cmd");
export const revokeCapabilityGrant = (id: string) =>
  invoke<void>("revoke_capability_grant_cmd", { id });
// ---- the Vault (`VLT-6`, `VLT-UI-2`) ----

/** What state the Vault is in. `closed` says why, in words naming the system's store. */
export type VaultHealth = { state: "empty" } | { state: "open" } | { state: "closed"; reason: string };

/** A saved login as the window sees it. Never the password. */
export interface VaultLogin {
  id: string;
  name: string;
  origin: string;
  host: string;
  username: string;
  has_totp: boolean;
  created_at: number;
  updated_at: number;
  last_used_at: number | null;
  signs_in_without_asking: boolean;
}
export interface VaultState {
  health: VaultHealth;
  logins: VaultLogin[];
}
/** The form. On an edit, an empty `password` keeps the old one, and `totp` of `null` keeps the
 * key while `""` removes it. */
export interface VaultInput {
  name: string;
  website: string;
  username: string;
  password: string;
  totp: string | null;
}
export interface VaultUse {
  id: string;
  item_id: string;
  at: number;
  action: "sign-in" | "code" | "show" | "copy" | "save" | "import" | "edit" | "grant";
  /** `handed`: the page asked for a code the Vault does not keep, so the sign-in went to the person. */
  outcome: "done" | "failed" | "refused" | "handed";
  conversation_id: string | null;
  detail: string | null;
  chat_title: string | null;
}
export const vaultState = () => invoke<VaultState>("vault_state_cmd");
export const vaultAdd = (input: VaultInput) => invoke<VaultLogin>("vault_add_cmd", { input });
export const vaultUpdate = (id: string, input: VaultInput) => invoke<VaultLogin>("vault_update_cmd", { id, input });
export const vaultDelete = (id: string) => invoke<void>("vault_delete_cmd", { id });
/** The password, to show. Logged. */
export const vaultShow = (id: string) => invoke<string>("vault_show_cmd", { id });
/** The password, for the clipboard. Logged. */
export const vaultCopy = (id: string) => invoke<string>("vault_copy_cmd", { id });
/** The authenticator code right now, or `null` when the login has no key. */
export const vaultCode = (id: string) => invoke<string | null>("vault_code_cmd", { id });
/** What the edit form shows: the password and the authenticator key as saved. Logged. */
export const vaultEditLoad = (id: string) => invoke<{ password: string; totp: string | null }>("vault_edit_load_cmd", { id });
export const vaultUses = (id: string) => invoke<VaultUse[]>("vault_uses_cmd", { id });
/** `VLT-11`: keep the login the person typed in the browser window. */
export const saveOfferedLogin = (conversationId: string) =>
  invoke<VaultLogin>("save_offered_login_cmd", { conversationId });
/** `VLT-11`: not now. */
export const dismissLoginOffer = (conversationId: string) =>
  invoke<void>("dismiss_login_offer_cmd", { conversationId });
/** What importing a password manager's CSV would do: counts and names, never a value. */
export interface VaultImportPreview {
  format: string;
  count: number;
  skipped: number;
  already: number;
  names: string[];
}
export interface VaultImported {
  added: number;
  keys_added: number;
  already: number;
  skipped: number;
}
export const vaultImportPreview = (path: string) => invoke<VaultImportPreview>("vault_import_preview_cmd", { path });
export const vaultImport = (path: string) => invoke<VaultImported>("vault_import_cmd", { path });
/** The browser forgets every site it is signed in to. Saved logins stay. */
export const vaultForgetSignins = () => invoke<void>("vault_forget_signins_cmd");
export const vaultSetAuto = (id: string, on: boolean) => invoke<void>("vault_set_auto_cmd", { id, on });

export const listActivity = (limit?: number) =>
  invoke<ActivityEntry[]>("list_activity_cmd", { limit });

// ---- cloud providers (Phase 7, BYOK) ----

/** One card on the Providers page (`PRV-2`), built by the backend: chat
 * providers and media-only backends alike, so no provider is hard-coded here. */
export interface ProviderInfo {
  id: string;
  name: string;
  /** "cloud" is a chat provider (its key may unlock media too); "media" is
   * a media-only backend with its own key. */
  kind: "cloud" | "media" | string;
  key_set: boolean;
  key_hint: string;
  console_url: string;
  /** Any of "chat", "image", "video". */
  unlocks: string[];
  /** The last real request's account problem (bad key, no credit), if any. */
  last_error: string | null;
  /** How this account connects: with a pasted key, or by signing in (`CGP-1`). */
  auth: "key" | "sign-in" | string;
  /** The signed-in account's email, while one is. Sign-in providers only. */
  account: string | null;
}
export interface CloudModel {
  id: string;
  name: string;
  provider: string;
  model: string;
  vision: boolean;
  /** Whether the provider will accept a `tools` array for this model. False
   * means the agent loop can't call tools on it — OpenRouter answers such a
   * request with a bare 404. */
  tools: boolean;
  /** USD per million tokens, when known (`MOD-5`). Null is unknown, not free. */
  prompt_per_mtok: number | null;
  output_per_mtok: number | null;
  /** `PICK-4`: OpenRouter's intelligence score, where it gives one. */
  score?: number | null;
  /** `TIER-3`: tokens the model can hold, when known, and its tier. */
  window?: number | null;
  tier?: ModelTier;
  auto_tier?: ModelTier;
  tier_set?: ModelTier | null;
}

export const listProviders = () => invoke<ProviderInfo[]>("list_providers_cmd");
export const setProviderKey = (provider: string, key: string) =>
  invoke<void>("set_provider_key_cmd", { provider, key });
/** `PRV-3`: check the key with the provider and save it only if it works.
 * Rejects with the sentence to show when it doesn't. */
export const verifyProviderKey = (provider: string, key: string) =>
  invoke<void>("verify_provider_key_cmd", { provider, key });
export const clearProviderKey = (provider: string) =>
  invoke<void>("clear_provider_key_cmd", { provider });
export const listCloudModels = () => invoke<CloudModel[]>("list_cloud_models_cmd");
/** Where a person sees and caps what apps use of their ChatGPT plan. */
export const CHATGPT_USAGE_URL = "https://chatgpt.com/settings/usage";
/** `CGP-3`: Continue with ChatGPT. Opens the browser and waits; resolves with the email. */
export const chatgptSignIn = () => invoke<string>("chatgpt_sign_in_cmd");
/** Stop waiting for the browser (the sign-in call then rejects with "Sign-in cancelled."). */
export const chatgptSignInCancel = () => invoke<void>("chatgpt_sign_in_cancel_cmd");
/** Revoke at OpenAI and forget here. A rejection is a sentence: it did sign out here. */
export const chatgptSignOut = () => invoke<void>("chatgpt_sign_out_cmd");

// ---- your own model servers (Ollama / LM Studio) ----

export interface EndpointInfo {
  id: string;
  label: string;
  base_url: string;
  ctx_size: number;
  enabled: boolean;
  key_set: boolean;
}
export interface EndpointModel {
  id: string;
  endpoint_id: string;
  endpoint_label: string;
  name: string;
  model: string;
  vision: boolean;
  tools: boolean;
  ctx_size: number;
  /** `TIER-3` */
  window?: number | null;
  tier?: ModelTier;
  auto_tier?: ModelTier;
  tier_set?: ModelTier | null;
}
export interface EndpointProbe {
  ok: boolean;
  /** `ok` with zero models is a real state: LM Studio answers `/v1/models`
   * as soon as its server runs, before a model is loaded into it. */
  model_count: number;
  error: string | null;
  /** Set when the typed address failed but a `127.0.0.1` rewrite worked (the
   * Windows `localhost` → `::1` gotcha). Store this, not what was typed. */
  resolved_base_url: string | null;
}

export const listEndpoints = () => invoke<EndpointInfo[]>("list_endpoints_cmd");
export const addEndpoint = (label: string, baseUrl: string, apiKey?: string, ctxSize?: number) =>
  invoke<EndpointInfo>("add_endpoint_cmd", { label, baseUrl, apiKey, ctxSize });
export const updateEndpoint = (
  id: string,
  label: string,
  baseUrl: string,
  ctxSize: number,
  apiKey?: string
) => invoke<void>("update_endpoint_cmd", { id, label, baseUrl, ctxSize, apiKey });
export const setEndpointEnabled = (id: string, enabled: boolean) =>
  invoke<void>("set_endpoint_enabled_cmd", { id, enabled });
export const deleteEndpoint = (id: string) => invoke<void>("delete_endpoint_cmd", { id });
/** `endpointId` lets an already-saved endpoint be tested with its stored key,
 * which never leaves the credential store and so can't be passed back here.
 * A typed `apiKey` wins, so the add form can test a key before saving it. */
export const testEndpoint = (baseUrl: string, apiKey?: string, endpointId?: string) =>
  invoke<EndpointProbe>("test_endpoint_cmd", { baseUrl, apiKey, endpointId });
export const listEndpointModels = () => invoke<EndpointModel[]>("list_endpoint_models_cmd");

// ---- external agent apps (CLI engines, `CLI-12`) ----

export type EngineKind = "claude-code" | "codex" | "acp" | "ag-ui";
/** Who pays: the user's plan, an API key they chose, or the agent's own provider. */
export type EnginePaidBy = "plan" | "api-key" | "own" | "free";
export type EngineTested = "yes" | "newer" | "older" | "unknown";
export type EngineTrust = "read-only" | "confirm" | "auto";

/** Everything Settings → External agents shows about one agent. The API key is
 * never in it: `has_key` says only whether one is saved. */
export interface EngineInfo {
  /** `XA-10`: what it last said about the plan. Claude Code and Codex only. */
  plan?: PlanUsageView | null;
  id: string;
  kind: EngineKind;
  name: string;
  /** In the bundled catalog, as opposed to added by hand. */
  builtin: boolean;
  found: boolean;
  /** An npm `.cmd` wrapper. */
  shim: boolean;
  /** The path the user set; null = auto-detect. */
  program: string | null;
  found_path: string | null;
  version: string | null;
  tested: EngineTested;
  signed_in: boolean | null;
  paid_by: EnginePaidBy | null;
  last_error: string | null;
  last_probe_at: number | null;
  enabled: boolean;
  payment: "plan" | "api-key";
  trust_ceiling: EngineTrust;
  headless: boolean;
  memory_tools: boolean;
  /** `CAP-14`: may use my connected apps through Poiesis. */
  app_tools: boolean;
  model: string | null;
  extra_args: string[];
  env: Record<string, string>;
  args: string[];
  has_key: boolean;
  /** `AGU-1`: the address of an agent on a server. Null for an agent that is a program. */
  url: string | null;
  supports_api_key: boolean;
  can_pick_model: boolean;
  install_url: string | null;
  /** `XA-2`: file in `public/agent-logos/`. Null: show the first letter. */
  logo: string | null;
  /** `XA-2`: what a person types to install it. Shown, never run. */
  install_line: string | null;
  /** Found for the first time since the section was last opened. */
  is_new: boolean;
  /** `RTE-1`: when the lead may use it. */
  use_mode: EngineUseMode;
  /** `RTE-3`: conditions checked in Rust, whatever the model says. */
  guards: EngineGuards;
  /** `RTE-2`: the user's rules, with the labels the lead cites. */
  rules: EngineRule[];
  /** I can hand this kind of agent a job today. Others are configurable only. */
  delegate_ready: boolean;
  /** `XA-4`: I make it ask before it acts (OpenCode only). Other ACP agents follow their own settings. */
  forced_asking: boolean;
  /** `MCPS-2`: this kind of agent can be given my own tools (memory and the rest). */
  memory_ready: boolean;
  /** `CLI-10`: how its recent jobs went. */
  diagnostics: EngineDiagnostics;
}

export type EngineUseMode = "on_request" | "suggest" | "auto";

/** `CLI-UI-2`: what the Fleet row shows for a child that an agent app runs. */
export interface EngineBadge {
  id: string;
  name: string;
  /** `XA-5`: file in `public/agent-logos/`. Absent or null: show the first letter. */
  logo?: string | null;
  paid_by: EnginePaidBy | null;
  /** The rule it cited (`U2`), or `asked`. */
  because: string | null;
  /** That rule's words, for the hover. */
  because_text: string | null;
  /** It can take a message while it works. */
  can_steer: boolean;
  /** `USE-13`: a quick decision matched the message to this rule before the lead
   * ran, and how sure it was. Live only: it is not saved with the job. */
  matched?: number | null;
}

export interface EngineGuards {
  code_projects_only: boolean;
  min_trust: EngineTrust;
  max_per_conversation: number;
  not_in_projects: string[];
}

/** One line of the user's rules for an agent app (`RTE-2`). */
export interface EngineRule {
  id: string;
  engine_id: string;
  kind: "use" | "avoid";
  text: string;
  enabled: boolean;
  /** "Always for this": a handover that cites it starts without asking. */
  auto: boolean;
  position: number;
  source: "default" | "user" | "proposed";
  /** Handovers that cited it. */
  hits: number;
  /** Times the user said no to one that cited it. */
  overrides: number;
  /** `U1`, `A2`...: what the lead cites. */
  label: string;
}

export interface EngineDiagnostics {
  runs: number;
  failed: number;
  unknown_events: number;
  last_error: string | null;
  last_stderr: string;
}

/** `RTE-7`: what the lead would do with a request. */
export interface EngineRoutePreview {
  agent: string | null;
  label: string | null;
  rule_text: string | null;
  consequence: "ask" | "start" | "only_when_asked" | null;
  blocked: string | null;
  /** `USE-UI-10`: how long the quick decision took, when it answered. `null`
   * means my chat model was asked. */
  quick_ms?: number | null;
}

/** `USE-UI-10`: how a rule fared when a quick decision matched it before I ran. */
export interface PrematchCount {
  /** `<agent id>:<label>`, for example `claude-code:U2`. */
  rule: string;
  /** You said Hand it over or Always for this. */
  matched: number;
  /** You said Do it yourself. */
  declined: number;
}

/** Any subset of the editable settings. An empty string clears a text value. */
export interface EnginePatch {
  use_mode?: EngineUseMode;
  guards?: EngineGuards;
  enabled?: boolean;
  program?: string;
  payment?: "plan" | "api-key";
  trust_ceiling?: EngineTrust;
  headless?: boolean;
  memory_tools?: boolean;
  app_tools?: boolean;
  model?: string;
  extra_args?: string[];
  env?: Record<string, string>;
  /** Custom agents only. */
  display_name?: string;
  args?: string[];
  /** `AGU-2`: an agent on a server. */
  url?: string;
}

export interface EngineTryResult {
  ok: boolean;
  reply: string;
  seconds: number;
  paid_by: EnginePaidBy | null;
  model: string | null;
  error: string | null;
  needs_sign_in: boolean;
}

export interface EngineModel {
  id: string;
  name: string;
  is_default: boolean;
}

/** What is known now, without searching or probing. */
export const listEngines = () => invoke<EngineInfo[]>("engines_list_cmd");
/** Search for the agents and probe those that are due. `force` probes all. */
export const detectEngines = (force: boolean) => invoke<EngineInfo[]>("engines_detect_cmd", { force });
export const markEnginesSeen = () => invoke<void>("engines_mark_seen_cmd");
export const probeEngine = (id: string) => invoke<EngineInfo[]>("engines_probe_cmd", { id });
export const updateEngineSettings = (id: string, patch: EnginePatch) =>
  invoke<EngineInfo[]>("engines_update_cmd", { id, patch });
export const addAcpEngine = (displayName: string, program: string, args: string[]) =>
  invoke<EngineInfo[]>("engines_add_acp_cmd", { displayName, program, args });
/** `AGU-2`: add an agent on a server. The token is write-only. */
export const addAgUiEngine = (displayName: string, url: string, token: string) =>
  invoke<EngineInfo[]>("engines_add_agui_cmd", { displayName, url, token });
export const removeEngine = (id: string) => invoke<EngineInfo[]>("engines_remove_cmd", { id });
/** Write-only: nothing returns the key. */
export const setEngineKey = (id: string, key: string) => invoke<EngineInfo[]>("engines_set_key_cmd", { id, key });
export const clearEngineKey = (id: string) => invoke<EngineInfo[]>("engines_clear_key_cmd", { id });
/** Opens a terminal running the agent's own sign-in; we never see the credentials. */
export const openEngineLogin = (id: string) => invoke<void>("engines_open_login_cmd", { id });
/** One tiny tool-free turn, to prove the whole path works. */
export const testEngine = (id: string) => invoke<EngineTryResult>("engines_test_cmd", { id });
export const listEngineModels = (id: string) => invoke<EngineModel[]>("engines_models_cmd", { id });

// ---- when I hand work over (`RTE-2`..`RTE-7`) ----

export const addEngineRule = (engineId: string, kind: "use" | "avoid", text: string) =>
  invoke<EngineInfo[]>("engines_rule_add_cmd", { engineId, kind, text });
export const updateEngineRule = (
  ruleId: string,
  patch: { text?: string; kind?: "use" | "avoid"; enabled?: boolean; auto?: boolean },
) => invoke<EngineInfo[]>("engines_rule_update_cmd", { ruleId, patch });
export const deleteEngineRule = (ruleId: string) => invoke<EngineInfo[]>("engines_rule_delete_cmd", { ruleId });
export const reorderEngineRules = (engineId: string, ids: string[]) =>
  invoke<EngineInfo[]>("engines_rules_reorder_cmd", { engineId, ids });
export const resetEngineRules = (engineId: string) => invoke<EngineInfo[]>("engines_rules_reset_cmd", { engineId });
/** `RTE-5`: keep agent apps out of one chat. */
export const setConversationEnginesOff = (id: string, off: boolean) =>
  invoke<void>("set_conversation_engines_off_cmd", { id, off });

/** `CU-5`: let me use the desktop in this chat, or stop. */
export const setConversationDesktopOn = (id: string, on: boolean) =>
  invoke<void>("set_conversation_desktop_on_cmd", { id, on });
/** `WRK-7`: "Not this time": skip a way of working's move the next time it would
 * happen in this run, once. `false` when the run is over. */
export const skipMove = (runId: string, ruleId: string) => invoke<boolean>("skip_move_cmd", { runId, ruleId });

/** `WRK-13`: work another way from the next item on. `false` when the run is over. */
export const switchRunStyle = (runId: string, preset: string) =>
  invoke<boolean>("switch_run_style_cmd", { runId, preset });

/** `WRK-6`: both ways of an item that was tried two ways, as they were kept. */
export interface BranchView {
  kept: "a" | "b";
  reason: string;
  text: string;
  /** What each helper said it did, `[a, b]`. */
  ways: string[];
  /** What each changed, as a patch, `[a, b]`. */
  patches: string[];
  files: number[];
  children: string[];
}
export const branchView = (id: string) => invoke<BranchView | null>("branch_view_cmd", { id });

/** `WRK-3`: one preset, as the `/style` menu and the chip draw it. */
export interface PresetView {
  slug: string;
  name: string;
  /** The second line: what it means here, in a sentence. */
  line: string;
  /** Which glyph draws it. */
  glyph: string;
  built_in: boolean;
  locked: boolean;
  version: number;
  /** What it switches on, as sentences, for the hover. */
  rules: string[];
  /** "from Lean, Nov 7": where it comes from, when it came from somewhere (`WRK-20`). */
  lineage?: string | null;
  /** The preset it branched off, when evolution made it. */
  parent?: string | null;
}
export const presetsList = () => invoke<PresetView[]>("presets_list_cmd");
/** How one chat works. `null` puts it back to Ad hoc; resolves to the slug kept. */
export const setConversationStyle = (id: string, preset: string | null) =>
  invoke<string | null>("set_conversation_style_cmd", { id, preset });

// ---- Self → How I work (`WRK-16`, `WRK-17`) ----

export interface WaysChoice {
  value: string;
  label: string;
}
export interface WayEvidence {
  id: string;
  title: string;
}
export type WayStatus = "always" | "learned" | "trying" | "retired";
export interface WayView {
  slug: string;
  /** "When a check fails, I fix that before anything else." */
  text: string;
  when: string;
  move: string;
  scope: string;
  scope_label: string;
  status: WayStatus;
  /** `shipped`, `you`, or what proposed it. */
  origin: string;
  since: string;
  evidence: WayEvidence[];
  /** While it is being tried out (`WRK-19`). */
  trial?: { done: number; tasks: number; days_left: number } | null;
}
/** A change evolution would like to make, waiting for an answer (`WRK-19`). */
export interface WayProposal {
  id: string;
  action: string;
  lead: string;
  quote: string;
  why: string;
  /** What can be answered, in order, as `[answer, label]`. */
  answers: [string, string][];
}
/** One day there is a copy of how I worked to go back to (`WRK-21`). */
export interface WayMoment {
  id: string;
  at: number;
  /** `YYYY-MM-DD`. */
  date: string;
  label: string;
}
/** One line of a preset's history (`WRK-20`). */
export interface PresetHistoryEntry {
  seq: number;
  at: number;
  by: string;
  what: "original" | "version" | "back" | "locked" | "unlocked" | string;
  why: string;
  version: number;
  added: string[];
  removed: string[];
  rules: string[];
  current: boolean;
}
/** One rule of the preset being shown. A built-in's rule that was switched off is
 * still listed with `on: false`, so it can be switched on again. */
export interface WayRuleView {
  when: string;
  move: string;
  text: string;
  on: boolean;
  /** The preset shipped with it; on and not original means it was added. */
  original: boolean;
}
export interface WayDefaultView {
  scope: string;
  label: string;
  preset: string;
  preset_name: string;
}
/** `TEAM-5b`: one place that says who leads and in which style a new chat starts. */
export interface StartView {
  scope: string;
  label: string;
  /** A style's slug. */
  style: string | null;
  /** `poiesis`, `persona:<id>` or `team:<slug>`. */
  leader: string | null;
}
export interface WaysView {
  narrative: string;
  ways: WayView[];
  presets: PresetView[];
  /** The preset the tab shows. */
  preset: string;
  rules: WayRuleView[];
  /** What new chats start with everywhere unless a place says otherwise. */
  global_default: string;
  defaults: WayDefaultView[];
  /** Where chats start, place by place: who leads and in which style. */
  starts: StartView[];
  deleted: { file: string; name: string; at: number }[];
  proposals: WayProposal[];
  moments: WayMoment[];
  /** What evolution did lately; `undoable` when it did it on its own. */
  recent: { id: string; said: string; undoable: boolean }[];
  triggers: WaysChoice[];
  moves: WaysChoice[];
  scopes: WaysChoice[];
  kinds: WaysChoice[];
}
export interface RuleRef {
  when: string;
  move: string;
}
export const waysView = (preset?: string | null) => invoke<WaysView>("ways_view_cmd", { preset: preset ?? null });
export const addWay = (when: string, move: string, scope: string) =>
  invoke<string>("way_add_cmd", { when, move, scope });
export const updateWay = (
  slug: string,
  change: { when?: string; move?: string; scope?: string; status?: WayStatus }
) =>
  invoke<void>("way_update_cmd", {
    slug,
    when: change.when ?? null,
    move: change.move ?? null,
    scope: change.scope ?? null,
    status: change.status ?? null,
  });
export const setPresetRule = (slug: string, rule: RuleRef, on: boolean) =>
  invoke<void>("preset_rule_cmd", { slug, rule, on });
/** A preset of your own: from another (`from`), from nothing, or from a run (`from` is
 * what it worked under, `add` what fired on top). Resolves to its slug. */
export const createPreset = (args: {
  name: string;
  line: string;
  from?: string | null;
  add?: RuleRef[];
  locked?: boolean;
}) =>
  invoke<string>("preset_create_cmd", {
    name: args.name,
    line: args.line,
    from: args.from ?? null,
    // Only what a run kept is sent: its being there is what says "from a chat".
    add: args.add ?? null,
    locked: args.locked ?? true,
  });
export const updatePreset = (slug: string, change: { name?: string; line?: string; locked?: boolean }) =>
  invoke<void>("preset_update_cmd", {
    slug,
    name: change.name ?? null,
    line: change.line ?? null,
    locked: change.locked ?? null,
  });
/** Without `confirmed`: says where the preset is in use and deletes nothing when it is. */
export const deletePreset = (slug: string, confirmed: boolean) =>
  invoke<{ deleted: boolean; used_by: string[] }>("preset_delete_cmd", { slug, confirmed });
export const restorePreset = (file: string) => invoke<string>("preset_restore_cmd", { file });
export const presetHistory = (slug: string) => invoke<PresetHistoryEntry[]>("preset_history_cmd", { slug });
/** Go back to the original (`to` absent) or to the version at that place in the history. */
export const presetBack = (slug: string, to?: number | null) => invoke<void>("preset_back_cmd", { slug, to: to ?? null });
/** `TEAM-8`: a team, as `memory/ways/teams/<slug>.md` says. */
export type TeamShape = "hub" | "pipeline" | "review" | "open";
export type TeamReport = "each-item" | "end" | "problems";
export type TeamFolder = "copies" | "owners";
export type TeamLineKind = "hands-over" | "reviews" | "asks" | "reports" | "talks";
export interface TeamMember {
  /** Unique in the team: small letters, digits, `-` and `_`. Not `coordinator`, `you` or `all`. */
  role: string;
  /** `persona:<id>` or `helper`. */
  persona: string;
  job: string;
  /** Only used when the folder is `owners`. */
  owns: string[];
}
/** `from kind to`; each end is a role, `coordinator` or `you`. */
export interface TeamLine {
  kind: TeamLineKind;
  from: string;
  to: string;
}
export interface TeamLimits {
  /** 1 to 5. */
  at_once: number;
  /** Euros. */
  budget: number;
  minutes: number;
  rounds: number;
  ask_cost: boolean;
}
export interface Team {
  /** Empty for a team that is not saved yet. */
  slug: string;
  name: string;
  line: string;
  /** `poiesis` or `persona:<id>`. */
  coordinator: string;
  /** A style slug; empty: the usual order decides. */
  style: string;
  member_style: string;
  shape: TeamShape;
  report: TeamReport;
  limits: TeamLimits;
  folder: TeamFolder;
  locked: boolean;
  version: number;
  members: TeamMember[];
  /** Always includes `coordinator reports you` and `you talks coordinator`. */
  lines: TeamLine[];
}
/** A team read from its file, and what the reader had to skip (plain sentences). */
export interface TeamRead {
  team: Team;
  problems: string[];
}
export interface TeamHistoryEntry {
  seq: number;
  at: number;
  by: string;
  what: "original" | "version" | "back" | "locked" | "unlocked" | string;
  why: string;
  version: number;
  /** In the words of the file: `docs: helper`, `verifier reviews api`, `shape: hub`. */
  added: string[];
  removed: string[];
  team: Team;
  current: boolean;
}
/** A team that is not made yet: a Hub with the usual limits. The one place those are said. */
export const teamBlank = () => invoke<Team>("team_blank_cmd");
/** `TEAM-22`: the New team "Keep these helpers as a team" starts from; null when the session used
 *  fewer than two helpers or a team already leads it. */
export const teamFromSession = (conversationId: string) =>
  invoke<Team | null>("team_from_session_cmd", { conversationId });
/** `TEAM-23`: the person tried to speak to a member they have no line to. Said once for each chat and
 *  member, so that after three chats Poiesis can offer to draw the line. Never throws: it must not get
 *  in the way of the message. Resolves to whether it was remembered. */
export const teamAsked = (conversationId: string, role: string) =>
  invoke<boolean>("team_asked_cmd", { conversationId, role }).catch(() => false);
export const teamsList = () => invoke<TeamRead[]>("teams_list_cmd");
export const teamGet = (slug: string) => invoke<TeamRead | null>("team_get_cmd", { slug });
/** Without a slug it is a new team (it starts locked). Resolves to the team as saved. */
export const teamSave = (team: Team) => invoke<Team>("team_save_cmd", { team });
export const teamDelete = (slug: string) => invoke<void>("team_delete_cmd", { slug });
export const teamHistory = (slug: string) => invoke<TeamHistoryEntry[]>("team_history_cmd", { slug });
/** Go back to the original (`to` absent) or to the version at that place in the history. */
export const teamBack = (slug: string, to?: number | null) => invoke<Team>("team_back_cmd", { slug, to: to ?? null });
/** The lines a team has when it starts from `shape` for `members` (the fixed two last). */
export const teamShapeLines = (shape: TeamShape, members: TeamMember[]) =>
  invoke<TeamLine[]>("team_shape_lines_cmd", { shape, members });
/** "Bring back into Lean": resolves to the parent's slug. */
export const presetMerge = (slug: string) => invoke<string>("preset_merge_cmd", { slug });
/** `answer` is what the card offered: `try`, `always`, `yes`, `keep`, `retire`, `keep-trying` or `no`. */
export const wayProposalAnswer = (id: string, answer: string) => invoke<void>("way_proposal_answer_cmd", { id, answer });
export const waysUndo = (id: string) => invoke<void>("ways_undo_cmd", { id });
export const waysGoBack = (id: string) => invoke<void>("ways_go_back_cmd", { id });
/** The organization's growth: a point for every change, and how many I made on my own (`WRK-21`). */
export const waysGrowth = () => invoke<{ moments: WayMoment[]; layers: number }>("ways_growth_cmd");
/** Which preset a place starts with: `global`, `project:<id>`, `persona:<id>`, `kind:<kind>`.
 * `null` takes its default away. */
export const setStyleDefault = (scope: string, preset: string | null) =>
  invoke<void>("style_default_set_cmd", { scope, preset });
/** What a chat starts with when nobody chose a preset for it (`null`: Ad hoc). */
export const conversationDefaultStyle = (id: string) =>
  invoke<string | null>("conversation_default_style_cmd", { id });
/** **Continue there**: opens a terminal in the job's folder, resuming its session.
 * Returns the command, so it can be copied whatever happens to the terminal. */
export const continueEngineJob = (runId: string) =>
  invoke<{ command: string; opened: boolean; error: string | null }>("engines_continue_cmd", { runId });
/** "This shouldn't have gone to Claude Code": stops it and counts a no on the rule. */
export const undoEngineHandover = (runId: string) => invoke<boolean>("engines_undo_handover_cmd", { runId });
export const prematchCounts = () => invoke<PrematchCount[]>("engines_prematch_counts_cmd");
/** **Try a request**: one cheap call on the chosen model. Guards are applied in Rust. */
export const previewEngineRoute = (text: string, target?: ChatTarget) =>
  invoke<EngineRoutePreview>("engines_route_preview_cmd", { text, target: target ?? null });

// ---- MCP connectors (Phase 6) ----

export interface McpTool {
  name: string;
  description: string;
  input_schema: unknown;
}
/** `MCG-2`: what a connector's tool does to the world. */
export type CallKind = "read" | "change" | "send";
/** A tool plus what the gate holds it to. */
export interface ToolView extends McpTool {
  /** What the gate holds it to now: the person's override, else `auto_kind`. */
  kind: CallKind;
  /** What its name and the server's hint say, before any override. */
  auto_kind: CallKind;
  overridden: boolean;
}
/** `MCG-UI-2`: what a connector's tools may do without asking. */
export interface ConnectorPolicy {
  read_policy: "run" | "ask";
  change_policy: "ask" | "allow";
  send_policy: "ask" | "allow";
  send_cap: number;
  /** Sends that ran today, against `send_cap`. */
  sent_today: number;
}
export interface ConnectorView {
  id: string;
  name: string;
  url: string | null;
  transport: string;
  enabled: boolean;
  has_auth: boolean;
  tools: ToolView[];
  created_at: number;
  policy: ConnectorPolicy;
}
export interface ConnectorStatus {
  ok: boolean;
  tool_count: number;
  error: string | null;
}

export const listConnectors = () => invoke<ConnectorView[]>("list_connectors_cmd");
export const addConnector = (
  name: string,
  url: string,
  token?: string,
  transport?: "http" | "stdio"
) => invoke<ConnectorView>("add_connector_cmd", { name, url, token, transport });
export const exportConnectors = () => invoke<string>("export_connectors_cmd");
export const importConnectors = (json: string) =>
  invoke<number>("import_connectors_cmd", { json });
export const testConnector = (id: string) => invoke<ConnectorStatus>("test_connector_cmd", { id });
export const setConnectorEnabled = (id: string, enabled: boolean) =>
  invoke<void>("set_connector_enabled_cmd", { id, enabled });
export const deleteConnector = (id: string) => invoke<void>("delete_connector_cmd", { id });
export const setConnectorPolicy = (
  id: string,
  policy: Omit<ConnectorPolicy, "sent_today">,
  /** A Composio app's slug when the policy is one app's. */
  app?: string
) =>
  invoke<void>("set_connector_policy_cmd", {
    id,
    app,
    readPolicy: policy.read_policy,
    changePolicy: policy.change_policy,
    sendPolicy: policy.send_policy,
    sendCap: policy.send_cap,
  });
/** `MCG-7`: treat one tool as read, change or send; `null` goes back to its name.
 * `app` is a Composio app's slug when the tool is one of that app's. */
export const setToolKind = (id: string, tool: string, kind: CallKind | null, app?: string) =>
  invoke<void>("set_tool_kind_cmd", { id, tool, kind, app });

// ---- Composio: hundreds of apps through one key (`CAP`) ----

/** `INITIATED` and `INITIALIZING` are waiting for the person to finish signing in. */
export type AccountStatus =
  | "ACTIVE"
  | "INITIALIZING"
  | "INITIATED"
  | "FAILED"
  | "EXPIRED"
  | "INACTIVE"
  | "REVOKED"
  | string;
export interface AppAccount {
  id: string;
  app: string;
  app_name: string;
  label: string | null;
  status: AccountStatus;
}
export interface AppPolicy {
  app: string;
  policy: ConnectorPolicy;
}
/**
 * Which kind of Composio key is saved (`CAP-C1`): `connect` is the person's own
 * `ck_` key from Composio Connect, `project` a developer `ak_` key. `null` when
 * there is no key.
 */
export type ComposioMode = "connect" | "project" | null;
/** Never carries the key, the user id, the session id or a sign-in address. */
export interface ComposioStatus {
  configured: boolean;
  mode: ComposioMode;
  connector_id: string | null;
  enabled: boolean;
  tool_count: number;
  checked_at: number | null;
  last_error: string | null;
  accounts: AppAccount[];
  policies: AppPolicy[];
}
export interface CatalogApp {
  slug: string;
  name: string;
  logo?: string;
  description: string;
  categories: string[];
  /** Composio can sign the person in without their own setup. */
  managed: boolean;
}
export interface Catalog {
  apps: CatalogApp[];
  /** Composio has more apps than it sent; search to reach the rest. */
  partial: boolean;
  /** `bundled` is the list that ships with the app. */
  source: "composio" | "bundled";
  note: string | null;
  /** How many apps there are in all, before the search. */
  total: number;
}
export interface PersonaAppGrant {
  connector_id: string;
  /** `""` is the explicit "no apps". */
  app: string;
  /** `*`, or a JSON list of tool names. */
  tools: string;
}
export interface AppUsage {
  app: string;
  app_name: string;
  calls: number;
}

/** An account is usable only while Composio says it is active. */
export const accountWaiting = (a: Pick<AppAccount, "status">) =>
  a.status === "INITIATED" || a.status === "INITIALIZING";
/** A sign-in that worked and stopped. Only this raises the hub dot (`CAP-C-F2`). */
export const accountExpired = (a: Pick<AppAccount, "status">) => a.status === "EXPIRED";
/** A sign-in that was never finished: abandoned, or refused. */
export const accountFailed = (a: Pick<AppAccount, "status">) => a.status === "FAILED";
export const accountBroken = (a: Pick<AppAccount, "status">) => accountExpired(a) || accountFailed(a);

export const composioStatus = () => invoke<ComposioStatus>("composio_status_cmd");
/** Checks the key with Composio before keeping it. */
export const composioSaveKey = (key: string) => invoke<ComposioStatus>("composio_save_key_cmd", { key });
export const composioRemoveKey = () => invoke<ComposioStatus>("composio_remove_key_cmd");
export const composioRefresh = () => invoke<ComposioStatus>("composio_refresh_cmd");
/**
 * `refresh` asks Composio first; the sign-in card polls with it. With a Connect
 * key Composio has no account list, so `apps` narrows the question to the apps
 * being watched (omitted: every app I know of).
 */
export const composioAccounts = (refresh: boolean, apps?: string[]) =>
  invoke<AppAccount[]>("composio_accounts_cmd", { refresh, apps });
/**
 * Starts a sign-in and opens it in the browser; the address never comes back
 * here. An app that is connected already comes back `ACTIVE` and opens nothing.
 * A `label` adds one more account under that name (Add account).
 */
export const composioConnect = (app: string, label?: string) =>
  invoke<AppAccount>("composio_connect_cmd", { app, label });
/** Makes a sign-in that stopped working again and opens it. */
export const composioReconnect = (accountId: string) =>
  invoke<AppAccount>("composio_reconnect_cmd", { accountId });
/** Gives up on a sign-in that is still open, so it does not linger half made. */
export const composioCancel = (accountId: string) => invoke<void>("composio_cancel_cmd", { accountId });
/** Removes the sign-in at Composio (with a Connect key, every account of the app
 * when it has one, else only this account), then stops listing it. */
export const composioDisconnect = (accountId: string) =>
  invoke<AppAccount[]>("composio_disconnect_cmd", { accountId });
export const composioCatalog = (query?: string) => invoke<Catalog>("composio_catalog_cmd", { query });
/** Gives one account a new name, at Composio too (Connect keys only). */
export const composioRename = (accountId: string, label: string) =>
  invoke<AppAccount[]>("composio_rename_cmd", { accountId, label });
/** `MCG-7`: one app's tools I can name (those that ran, those given a kind). */
export const composioAppTools = (app: string) => invoke<ToolView[]>("composio_app_tools_cmd", { app });
export const getPersonaAppGrants = (personaId: string) =>
  invoke<PersonaAppGrant[]>("get_persona_app_grants_cmd", { personaId });
export const setPersonaAppGrants = (personaId: string, grants: PersonaAppGrant[]) =>
  invoke<void>("set_persona_app_grants_cmd", { personaId, grants });
export const composioUsage = (days: number) => invoke<AppUsage[]>("composio_usage_cmd", { days });

/** A prompt a connected server offers. In the menu it is a command. */
export interface McpPromptView {
  connector_id: string;
  connector_name: string;
  name: string;
  title: string | null;
  description: string;
  arguments: { name: string; description: string; required: boolean }[];
}
export const listMcpPrompts = () => invoke<McpPromptView[]>("list_mcp_prompts_cmd");
/** The text the server builds for a prompt, with its arguments filled in. */
export const getMcpPrompt = (connectorId: string, name: string, args: Record<string, string>) =>
  invoke<string>("get_mcp_prompt_cmd", { connectorId, name, arguments: args });

// ---- working folder + Workbench ----

/** How much the agent may change inside the attached folder. */
export type FolderTrust = "read-only" | "confirm" | "auto";

/** One row in the Workbench tree. */
export interface FileNode {
  name: string;
  path: string;
  is_dir: boolean;
  size: number;
  modified: number;
}

/** One reversible file operation, listed in "Recent changes". */
export interface TrashEntry {
  id: string;
  conversation_id: string;
  op: string;
  path: string;
  prev_path: string | null;
  blob_path: string | null;
  created_at: number;
  undone: boolean;
}

/** Open the folder picker. Resolves to null if the user cancelled; rejects with
 * a plain-language reason if the folder is one Poiesis refuses to work in. */
export const pickFolder = () => invoke<string | null>("pick_folder_cmd");
/** Pick attachment files. Routed through Rust so the choice counts as consent. */
export const pickFiles = () => invoke<string[]>("pick_files_cmd");
/** Keep a file dropped on the composer and get back a path the backend will read.
 * Sent as a raw body so the file is not turned into a JSON array. */
export async function stashDroppedFile(bytes: Uint8Array, ext: string): Promise<string> {
  if (!inTauri()) throw new Error(`Tauri command "stash_dropped_file_cmd" called outside the desktop app`);
  return tauriInvoke<string>("stash_dropped_file_cmd", bytes, { headers: { "x-file-ext": ext } });
}
/** Pick a single `.zip` archive (`Add from zip…`, `SKL-4`). */
export const pickZipFile = () => invoke<string | null>("pick_zip_file_cmd");

export const setConversationFolder = (id: string, path: string | null) =>
  invoke<void>("set_conversation_folder_cmd", { id, path });
export const setConversationTrust = (id: string, trust: FolderTrust) =>
  invoke<void>("set_conversation_trust_cmd", { id, trust });

// ---- projects (`PRJ-1`/`PRJ-3`) ----

export const listProjects = (includeArchived?: boolean) =>
  invoke<DbProject[]>("list_projects_cmd", { includeArchived });
/** Both arguments optional (`PRJ-1a`): most projects are not about a
 * directory. A folder that is already a project comes back rather than
 * erroring. */
export const createProject = (rootPath?: string | null, name?: string) =>
  invoke<DbProject>("create_project_cmd", { rootPath, name });
/** `PRJ-7`: the instructions every session in this project carries. */
export const setProjectInstructions = (id: string, instructions: string | null) =>
  invoke<void>("set_project_instructions_cmd", { id, instructions });
/** `PRJ-3a`: give a project a folder, or with `null` take it away. Removing it
 * leaves the project and all its sessions in place. */
export const setProjectRoot = (id: string, rootPath: string | null) =>
  invoke<DbProject>("set_project_root_cmd", { id, rootPath });
export const renameProject = (id: string, name: string) =>
  invoke<void>("rename_project_cmd", { id, name });
export const setProjectTrust = (id: string, trust: FolderTrust) =>
  invoke<void>("set_project_trust_cmd", { id, trust });
/** Hides the project and its sessions. Nothing on disk is touched, ever. */
export const setProjectArchived = (id: string, archived: boolean) =>
  invoke<void>("set_project_archived_cmd", { id, archived });
export const setProjectTabs = (id: string, tabsJson: string | null) =>
  invoke<void>("set_project_tabs_cmd", { id, tabsJson });
export const setConversationProject = (conversationId: string, projectId: string | null) =>
  invoke<void>("set_conversation_project_cmd", { conversationId, projectId });

export const readDirTree = (path: string, conversationId?: string, showHidden?: boolean) =>
  invoke<FileNode[]>("read_dir_tree_cmd", { path, conversationId, showHidden });
/** Every file under the chat's working folder, as paths relative to it, for `@`. */
export const listFolderFiles = (conversationId: string) =>
  invoke<string[]>("list_folder_files_cmd", { conversationId });
export const readTextFile = (path: string, conversationId?: string, maxBytes?: number) =>
  invoke<string>("read_text_file_cmd", { path, conversationId, maxBytes });

/** A file opened in an editable tab. `read_only` is a reason, not a flag, so
 * the tab can say *why* it won't take an edit. */
export interface EditableFile {
  content: string;
  /** Epoch millis, handed back on save to detect a write underneath us. */
  modified: number;
  read_only: string | null;
}
/** Unlike `readTextFile` this never truncates — a clipped buffer saved back
 * would write the clip over the file. Big files are refused instead. */
export const readFileForEdit = (path: string, conversationId?: string) =>
  invoke<EditableFile>("read_file_for_edit_cmd", { path, conversationId });
export const writeTextFile = (
  path: string,
  content: string,
  conversationId?: string,
  expectedModified?: number
) =>
  invoke<EditableFile>("write_text_file_cmd", {
    path,
    content,
    conversationId,
    expectedModified,
  });
export const openPath = (path: string, conversationId?: string) =>
  invoke<void>("open_path_cmd", { path, conversationId });
export const revealPath = (path: string, conversationId?: string) =>
  invoke<void>("reveal_path_cmd", { path, conversationId });
/** The name of the app the OS opens this file with, or null when it names none. */
export const defaultApp = (path: string, conversationId?: string) =>
  invoke<string | null>("default_app_cmd", { path, conversationId });
/** Save a copy of a file to a destination picked in the native save dialog. */
export const copyFile = (path: string, dest: string, conversationId?: string) =>
  invoke<void>("copy_file_cmd", { path, dest, conversationId });

// ---- app-data overview (Settings -> Working dir) ----

/** One top-level item under the app-data folder. */
export interface DataDirEntry {
  name: string;
  is_dir: boolean;
  size_bytes: number;
}

export interface DataDirOverview {
  path: string;
  total_bytes: number;
  entries: DataDirEntry[];
}

export const dataDirOverview = () => invoke<DataDirOverview>("data_dir_overview_cmd");

export function formatDiskSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(1)} MB`;
  return `${(mb / 1024).toFixed(1)} GB`;
}

/** Materialise an artifact into the working folder. Returns the written path. */
export const saveArtifactToFolder = (
  conversationId: string,
  artifactId: string,
  dest: string
) => invoke<string>("save_artifact_to_folder_cmd", { conversationId, artifactId, dest });

// ---- the coding half (`CODING_PLAN`) ----

export type TaskKind = "build" | "check" | "test" | "lint" | "other";

/** One task a project declares (`COD-1`). */
export interface ProjectTask {
  name: string;
  argv: string[];
  cwd: string;
  kind: TaskKind;
  source: string;
}

export interface ProjectCard {
  languages: string[];
  manifests: string[];
  package_managers: string[];
  tasks: ProjectTask[];
  git: boolean;
  branch: string | null;
  instructions_file: string | null;
  readme: boolean;
}

export type ExecPolicy = "off" | "ask" | "allow";

export interface ProjectAllow {
  tasks: string[];
  commands: string[];
  run_command: boolean;
}

/** `COD-UI-1`: what the project header shows. */
export interface ProjectCardView {
  card: ProjectCard;
  policy: ExecPolicy;
  policy_is_own: boolean;
  allow: ProjectAllow;
  tasks_enabled: boolean;
  card_built_at: number | null;
}

/** `COD-10`: one finding from a build, check or test run. */
export interface Diagnostic {
  file: string;
  line: number | null;
  col: number | null;
  severity: "error" | "warning" | "failure";
  message: string;
  code: string | null;
}

export interface DiffLine {
  kind: "context" | "added" | "removed";
  text: string;
  old_no: number | null;
  new_no: number | null;
}

export interface Hunk {
  old_start: number;
  old_lines: number;
  new_start: number;
  new_lines: number;
  lines: DiffLine[];
}

/** `PRJ-UI-3`: one file the agent changed. */
export interface FileChange {
  path: string;
  display: string;
  status: "added" | "modified" | "deleted" | "moved";
  from: string | null;
  added: number;
  removed: number;
  hunks: Hunk[];
  binary: boolean;
  too_large: boolean;
  entry_ids: string[];
  last_at: number;
  /** `OVR-1`: the helpers that changed it, by name. */
  by?: string[];
  /** `OVR-3`: no copy from before, so there is no patch and no Undo. */
  no_undo?: boolean;
}

export interface ChangeSet {
  files: FileChange[];
  added: number;
  removed: number;
  since: number;
  this_run: boolean;
}

/** `COD-UI-5`: what running a code artifact produced. */
export interface CodeRun {
  language: string;
  output: string;
  exit_code: number | null;
  timed_out: boolean;
  outcome: string;
  diagnostics: Diagnostic[];
  duration_ms: number;
}

export const projectCard = (id: string, refresh?: boolean) =>
  invoke<ProjectCardView | null>("project_card_cmd", { id, refresh });
export const setProjectExecPolicy = (id: string, policy: ExecPolicy | "inherit") =>
  invoke<void>("set_project_exec_policy_cmd", { id, policy });
export const setProjectTaskAllowed = (id: string, task: string, allowed: boolean) =>
  invoke<void>("set_project_task_allowed_cmd", { id, task, allowed });
export const setProjectCommands = (id: string, runCommand: boolean, forget?: string) =>
  invoke<void>("set_project_commands_cmd", { id, runCommand, forget });
export const conversationChanges = (conversationId: string) =>
  invoke<ChangeSet>("conversation_changes_cmd", { conversationId });
/** Put files back: one `path`, or every changed file when it is left out. */
export const undoChanges = (conversationId: string, path?: string) =>
  invoke<void>("undo_changes_cmd", { conversationId, path });
export const keepChanges = (conversationId: string) =>
  invoke<void>("keep_changes_cmd", { conversationId });
export const runCodeArtifact = (id: string) => invoke<CodeRun>("run_code_artifact_cmd", { id });

export const listTrash = (conversationId: string, limit?: number) =>
  invoke<TrashEntry[]>("list_trash_cmd", { conversationId, limit });
export const undoFileOp = (id: string) => invoke<void>("undo_file_op_cmd", { id });

// ---- multimodal attachments (Phase 5) ----

export const readImageDataUri = (path: string, conversationId?: string) =>
  invoke<string>("read_image_data_uri_cmd", { path, conversationId });

/** Save a Canvas artifact to disk (CHT-6 download). `content` is the artifact's
 * source path for the `image` kind, its raw text otherwise. */
export const saveArtifactFile = (dest: string, kind: string, content: string) =>
  invoke<void>("save_artifact_cmd", { dest, kind, content });

/** One line an artifact's live preview printed (`ART-5`). `level` is a console
 * method name, or `uncaught` for a thrown error the page never handled. */
export type ConsoleEntry = {
  level: "log" | "info" | "warn" | "error" | "debug" | "uncaught";
  text: string;
  /** `file:line:col`, when the webview says where. */
  source?: string;
};

/** Hand the preview's console output to the agent side, so `read_artifact` can
 * return it. Fire-and-forget: a dropped log line must never break a preview. */
export const recordArtifactConsole = (artifactId: string, entries: ConsoleEntry[]) =>
  invoke<void>("record_artifact_console_cmd", { artifactId, entries });

/** Forget what a preview printed — it reloaded, so those lines are about code
 * that is no longer running. */
export const clearArtifactConsole = (artifactId: string) =>
  invoke<void>("clear_artifact_console_cmd", { artifactId });

/** `ART-6`: the loopback origin html artifacts are served from, or `null` if
 * the server didn't start (the Canvas then renders the source inline, as it
 * used to). Asked for once per session — the port and token don't change. */
let previewBase: Promise<string | null> | null = null;
export function previewBaseUrl(): Promise<string | null> {
  if (!previewBase) {
    previewBase = inTauri()
      ? invoke<string | null>("preview_base_url_cmd").catch(() => null)
      : Promise.resolve(null);
  }
  return previewBase;
}

/** A stable short key for a string, so an updated artifact gets a URL the
 * webview treats as new. Without it the iframe keeps showing the old page:
 * same src, no reload. */
export function contentVersion(s: string): string {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
  return (h >>> 0).toString(36);
}

// ---- scheduler (SCH): the quiet night shift ----

export type Cadence = "hourly" | "six-hourly" | "daily" | "weekly";

export interface ScheduledJob {
  id: string;
  name: string;
  prompt: string;
  cadence: Cadence;
  /** Folder this job's tools may reach, if any. Null for the built-in job. */
  scope: string | null;
  enabled: boolean;
  next_run_at: number;
  last_run_at: number | null;
  last_result: string | null;
  /** True only for the seeded nightly-reflection job: it can be turned off
   *  but not deleted, and has no editable prompt or scope. */
  built_in: boolean;
  /** The chat this task was made out of, if it was made from one. */
  source_conversation_id: string | null;
  /** The last few runs, newest first. */
  runs: JobRun[];
  /** `USE-7`: "only run if …", in plain words. Absent when there is none. */
  run_if?: string | null;
  /** `WRK-18`: the preset (a slug) the task runs under. Absent is Ad hoc. */
  style?: string | null;
  /** `TEAM-20`: who does it (`poiesis`, `persona:<id>` or `team:<slug>`). Absent is Poiesis. */
  leader?: string | null;
}

/** One entry of a task's history. A completed run is a real conversation in the
 *  rail — open it to read what the task actually did, rather than trusting a
 *  summary line. A skipped one (`skipped` set) has no conversation. */
export interface JobRun {
  conversation_id: string;
  at: number;
  summary: string;
  /** `USE-7`: the condition was judged not to hold, with this probability, so
   *  nothing ran. */
  skipped?: number;
}

export interface ScheduledJobInput {
  name: string;
  prompt: string;
  cadence: Cadence;
  scope: string | null;
  enabled: boolean;
  source_conversation_id?: string | null;
  run_if?: string | null;
  style?: string | null;
  leader?: string | null;
}

/** What the Rail shows while a job runs (SCH-UI-4). */
export interface RunningJob {
  job_id: string;
  job_name: string;
  started_at: number;
}

/** The most recent nightly first-person summary (SCH-UI-1/2). */
export interface Digest {
  text: string;
  created_at: number;
  unread: boolean;
  /** The pass applied changes on its own and the snapshot before them is there. */
  undoable?: boolean;
}

export const listScheduledJobs = () => invoke<ScheduledJob[]>("list_scheduler_jobs_cmd");
export const createScheduledJob = (input: ScheduledJobInput) =>
  invoke<ScheduledJob>("create_scheduler_job_cmd", { input });
export const updateScheduledJob = (id: string, input: ScheduledJobInput) =>
  invoke<ScheduledJob>("update_scheduler_job_cmd", { id, input });
export const deleteScheduledJob = (id: string) => invoke<void>("delete_scheduler_job_cmd", { id });
/** SCH-UI-3's "Run now" — runs outside the ticker but through the same
 *  concurrency-1 guard, so it rejects if another job is already running. */
export const runScheduledJobNow = (id: string) => invoke<string>("run_scheduler_job_now_cmd", { id });
export const schedulerStatus = () => invoke<RunningJob | null>("scheduler_status_cmd");
export const stopScheduledJob = () => invoke<boolean>("stop_scheduler_job_cmd");
export const getSchedulerDigest = () => invoke<Digest | null>("get_scheduler_digest_cmd");
export const markDigestRead = () => invoke<void>("mark_digest_read_cmd");

// ---- mail accounts (MAIL-UI-1) ----

export type MailSecurity = "tls" | "starttls";

export interface MailAccount {
  id: string;
  label: string;
  email: string;
  imap_host: string;
  imap_port: number;
  smtp_host: string;
  smtp_port: number;
  username: string;
  auth: string;
  /** "tls" (implicit, 993/465) | "starttls" (upgrade, 143/587, local bridges). */
  security: MailSecurity;
  enabled: boolean;
  created_at: number;
}

export interface MailTestResult {
  ok: boolean;
  message_count: number | null;
  error: string | null;
}

export const listMailAccounts = () => invoke<MailAccount[]>("list_mail_accounts_cmd");
export const addMailAccount = (args: {
  label: string;
  email: string;
  imapHost: string;
  imapPort: number;
  smtpHost: string;
  smtpPort: number;
  username: string;
  password: string;
  security: MailSecurity;
}) => invoke<MailAccount>("add_mail_account_cmd", args);
export const testMailAccount = (id: string) => invoke<MailTestResult>("test_mail_account_cmd", { id });
export const setMailAccountEnabled = (id: string, enabled: boolean) =>
  invoke<void>("set_mail_account_enabled_cmd", { id, enabled });
export const deleteMailAccount = (id: string) => invoke<void>("delete_mail_account_cmd", { id });

// ---- the small inbox (USE-6a, USE-UI-4) ----

/** One message of the Inbox and what the check said about it. A part the model was
 * not sure of is null, and the screen shows nothing for it. */
export interface InboxRow {
  account_id: string;
  account_label: string;
  uid: number;
  from: string;
  subject: string;
  date: string;
  /** When it was sent, in ms; when it was fetched if the date could not be read. */
  sent_at: number | null;
  unread: boolean;
  /** A check looked at it, even when it found nothing to show. */
  checked: boolean;
  category: string | null;
  category_p: number | null;
  /** 1 (can wait) to 4 (urgent). */
  urgency: number | null;
  urgency_p: number | null;
  /** The probability that a reply is wanted, when it is a likely yes. */
  reply: number | null;
  /** The person set the kind themselves. */
  retagged: boolean;
}

export interface InboxLastLook {
  at: number;
  fetched: number;
  triaged: number;
  /** One line for each account that could not be read. */
  errors: string[];
}

export interface InboxView {
  /** Mail triage is on. */
  on: boolean;
  /** A decision model is installed. Without one nothing gets a tag. */
  decision_model: boolean;
  rows: InboxRow[];
  last: InboxLastLook | null;
  every_minutes: number;
  /** A look is running now. */
  syncing: boolean;
  categories: string[];
}

export interface MailCategories {
  categories: string[];
  defaults: string[];
}

/** Told to the screen when a look found mail or a check wrote a tag. */
export const MAIL_INBOX_EVENT = "poiesis-mail-inbox";

export const mailInbox = (accountId?: string | null) =>
  invoke<InboxView>("mail_inbox_cmd", { accountId: accountId ?? null });
/** Look now. Null when Mail triage is off or a look is already running. */
export const mailSyncNow = () => invoke<InboxLastLook | null>("mail_sync_now_cmd");
/** Set, change or clear (null) the kind of one message. The change is a label the
 * calibration reads. Rejects with the words to show. */
export const mailRetag = (accountId: string, uid: number, category: string | null) =>
  invoke<InboxRow>("mail_retag_cmd", { accountId, uid, category });
export const mailCategories = () => invoke<MailCategories>("mail_categories_cmd");
/** An empty list puts the default one back. */
export const setMailCategories = (categories: string[]) =>
  invoke<MailCategories>("set_mail_categories_cmd", { categories });

// ---- verify an answer (`USE-10`) ----

/** What a check found about one claim. `unchecked` is a claim nothing was said about.
 * `undone` (`SEE-1`) is a sentence that says the assistant did something and no step
 * of the run did it. */
export type Finding = "supported" | "refuted" | "insufficient" | "conflicting" | "unchecked" | "undone";

export interface VerifyPassage {
  text: string;
  /** A site, a page title or a file name. */
  source: string;
  url: string | null;
  /** The date the source gives, `YYYY-MM-DD`. */
  date: string | null;
  retrieved_at: number;
  /** `read` is something the turn read that is not a page or a file (mail, an app, an
   * agent's report); `run` is the run's own steps (`SEE-1`). */
  via: "cited" | "folder" | "web" | "read" | "run";
}

export interface VerifyClaim {
  id: string;
  /** One sentence that states one fact. */
  text: string;
  /** The words of the answer that state it, as plain text. Empty when not found. */
  quote: string;
  source: string | null;
  /** 1 to 3: how much the answer leans on it. */
  importance: number;
  kind: string;
  finding: Finding;
  /** How sure the quick verdict was of its own answer. */
  p: number | null;
  how: "fast" | "reviewed" | "none" | "ledger";
  /** The finding stands: the model was sure of it, or a review made it. */
  settled: boolean;
  fast: Finding | null;
  slow: Finding | null;
  reason: string | null;
  passages: VerifyPassage[];
  decision: string | null;
  mark: "right" | "wrong" | null;
}

/** What an automatic check counted (`SEE-1`), for the trust line and the receipt. */
export interface CheckSummary {
  /** Final sentences the check took. */
  sentences: number;
  /** Sentences it asked the decision model about, and the ones that answered. */
  asked: number;
  answered: number;
  /** Sentences past the 40 it takes. */
  over: number;
  /** Passages this turn read, and the sources they came from. */
  pool: number;
  sources: number;
  /** With nothing read: sentences that read like a fact and were left unchecked. */
  factual: number;
}

export interface VerifyCheck {
  message_id: string;
  conversation_id: string;
  created_at: number;
  claims: VerifyClaim[];
  note: string | null;
  /** Opinions left out. */
  skipped: number;
  /** `auto` is the check every answer gets while it streams; `deep` is the one asked for. */
  mode: "auto" | "deep";
  summary: CheckSummary | null;
}

export type VerifyProgress =
  | { phase: "reading" }
  | { phase: "checking"; done: number; total: number }
  | { phase: "reviewing"; done: number; total: number }
  /** `SEE-1`: the automatic check, sentence by sentence as the answer arrives. */
  | { phase: "auto"; done: number; total: number };

/** `SEE-1`: what the automatic check tells the screen over the app event
 * `poiesis-autocheck`, because it outlives the run's own stream. */
export type AutoCheckEvent =
  | { type: "progress"; conversation_id: string; message_id: string; run_id: string; done: number; total: number }
  | { type: "claim"; conversation_id: string; message_id: string; run_id: string; claim: VerifyClaim }
  | { type: "done"; conversation_id: string; message_id: string; run_id: string; check: VerifyCheck | null };

export type VerifyEvent =
  | ({ type: "progress" } & VerifyProgress)
  | { type: "done"; check: VerifyCheck }
  | { type: "cancelled" }
  | { type: "error"; message: string };

/** Check one answer. Reports through `onEvent` and resolves when the check is over. */
export function verifyMessage(
  conversationId: string,
  messageId: string,
  onEvent: (e: VerifyEvent) => void,
  target?: ChatTarget
): Promise<void> {
  const ch = new Channel<VerifyEvent>();
  ch.onmessage = onEvent;
  return invoke<void>("verify_message_cmd", { conversationId, messageId, target, onEvent: ch });
}
export const verifyCancel = (conversationId: string) => invoke<void>("verify_cancel_cmd", { conversationId });
export const verifyList = (conversationId: string) => invoke<VerifyCheck[]>("verify_list_cmd", { conversationId });
/** "This is right" or "This is wrong". It is a label the calibration reads. */
export const verifyMark = (messageId: string, claimId: string, mark: "right" | "wrong") =>
  invoke<VerifyClaim>("verify_mark_cmd", { messageId, claimId, mark });
/** `SEE-1`, **Review this**: the slower model reads one marked sentence against the passages
 * it was judged on, and the claim comes back with what it said. */
export const verifyReview = (conversationId: string, messageId: string, claimId: string, target?: ChatTarget) =>
  invoke<VerifyClaim>("verify_review_cmd", { conversationId, messageId, claimId, target });
/** The words that ask for a corrected answer, written from what the check found. */
export const verifyRevise = (messageId: string) => invoke<string>("verify_revise_cmd", { messageId });

// ---- Agent Skills (SKL) ----

export interface SkillView {
  name: string;
  description: string;
  when_to_use: string | null;
  source: "personal" | "project" | "app";
  dir: string;
  enabled: boolean;
  unsupported: string[];
  /** `OUT-2`: every activation ever, and how many had a tool failure after. */
  used: number;
  rough: number;
  /** `SKL-4`: `TRU-1`'s reading of the body, 0–3. Shown before enabling, never
   * a block — a skill scoring 3 still installs. */
  risk: number;
  risk_flags: string[];
  /** `SKC-1`: what the `/` menu shows after the name. */
  argument_hint?: string | null;
  /** `false` for `disable-model-invocation: true` — only the user runs it, and
   * it is left out of the catalogue the model reads. */
  model_invocable?: boolean;
  /** `false` keeps it out of the `/` menu. Absent reads as true. */
  user_invocable?: boolean;
  /** `SKC-5`: `poiesis` for a skill I proposed, and the date it was written. */
  origin?: string | null;
  created?: string | null;
}

/** Where the user's own skills live (`~/.poiesis/skills/`), created if absent
 * so the path the Skills tab shows is always a real folder. */
export const personalSkillsDir = () => invoke<string>("personal_skills_dir_cmd");

/** One skill found in another agent's folder, offered for import (`SKL-4`).
 * Listing is not reading — nothing here reaches a prompt until it's copied. */
export interface ImportableSkill {
  agent: string;
  name: string;
  description: string;
  dir: string;
  risk: number;
  risk_flags: string[];
  already_have: boolean;
}

export const discoverableSkillImports = (extraRoots?: string[]) =>
  invoke<ImportableSkill[]>("discoverable_skill_imports_cmd", {
    extraRoots: extraRoots ?? null,
  });

/** Copy the chosen skills in. Resolves with the names that *failed*, so a
 * partial import can say which ones didn't make it. */
export const importSkills = (dirs: string[]) => invoke<string[]>("import_skills_cmd", { dirs });

/** `TRU-1`'s verdict on one piece of text. */
export interface TextScan {
  risk: number;
  flags: string[];
  snippet: string;
}

/** `SKL-UI-2`: score a proposed `SKILL.md` that isn't on disk yet, so the
 * install card can show the same risk line the Skills tab shows. */
export const scanSkillText = (text: string) =>
  invoke<TextScan>("scan_skill_text_cmd", { text });

export const listSkills = (workingFolder?: string | null) =>
  invoke<SkillView[]>("list_skills_cmd", { workingFolder: workingFolder ?? null });
export const setSkillEnabled = (
  source: string,
  name: string,
  enabled: boolean,
  target?: ChatTarget
) => invoke<void>("set_skill_enabled_cmd", { source, name, enabled, target });
export const createSkill = (name: string, description: string, whenToUse: string, body: string) =>
  invoke<SkillView>("create_skill_cmd", { name, description, whenToUse, body });
export const updateSkill = (name: string, description: string, whenToUse: string, body: string) =>
  invoke<SkillView>("update_skill_cmd", { name, description, whenToUse, body });
export const installSkill = (sourceDir: string) =>
  invoke<SkillView>("install_skill_cmd", { sourceDir });
export const installSkillZip = (archivePath: string) =>
  invoke<SkillView>("install_skill_zip_cmd", { archivePath });
/** A skill's bundled `assets/surface.json`, if it ships one (`SKL-5`). */
export const skillSurface = (name: string, workingFolder?: string | null) =>
  invoke<string | null>("skill_surface_cmd", { name, workingFolder: workingFolder ?? null });
/** A skill's full body markdown, for `View`/`Edit` (`SKL-UI-1`). */
export const skillBody = (name: string, workingFolder?: string | null) =>
  invoke<string>("skill_body_cmd", { name, workingFolder: workingFolder ?? null });

export const forgetSkill = (name: string) => invoke<void>("forget_skill_cmd", { name });

// ---- mapping helpers ----

/** `PLN-1`: where one item of a run's plan stands. `dropped` keeps the item
 * and its reason — a plan that quietly loses items cannot be trusted to have
 * been the plan. Mirrors `agent::plan::PlanStatus`. */
export type PlanItemStatus = "todo" | "doing" | "done" | "dropped";

export interface PlanItem {
  text: string;
  status: PlanItemStatus;
  /** Why a dropped item was dropped. Only ever set for `dropped`. */
  why?: string | null;
  /** True for an item added after the plan was first written. */
  added?: boolean;
  /** `USE-5`: a quick decision judged the item finished from the answer, with
   * this probability. Set only with `done`; shown as a ringed tick. */
  judged?: number | null;
  /** `WRK-2`: what has to be true for this item to count as done. */
  done_when?: string | null;
  /** `WRK-4`: the second look. A send-back always has its reason. */
  review?: { state: "checking" | "checked" | "sent_back"; reason?: string | null } | null;
  /** `WRK-6`: two ways were tried, and which one was kept. */
  branches?: { kept: "a" | "b"; reason: string; ways: string[]; id: string } | null;
  /** `WRK-14`: who has this item when it is not me: a helper, or an agent app's name. */
  by?: string | null;
}

/** `WRK-10`: one thing that has to be true for the task to count as done, agreed
 * before work starts. `met` is unset until the final check; one that was not met stays
 * open with its reason. */
export interface Criterion {
  text: string;
  met?: boolean | null;
  why?: string | null;
}

/** `WRK-7`: a move a way of working made, kept with the plan for the board's ⓘ. */
export interface MoveNote {
  item?: number | null;
  /** What it fired on, as a trigger slug. */
  when?: string;
  move: string;
  rule: string;
  /** The rule as a sentence: "When an item has failed twice, I try two ways." */
  text: string;
  from: "always" | "preset" | "learned" | "trying" | string;
  since?: string;
  state: "fired" | "skipped" | string;
}

/** One run's plan. `revisions` counts rewrites, not status changes — rewriting
 * the plan is the event worth announcing (`PLN-UI-3`); ticking an item off is
 * not. `previous` holds the earlier versions, oldest first. */
export interface PlanView {
  items: PlanItem[];
  revisions: number;
  previous?: string[][];
  /** `PLF-3`: written while planning first, so nothing has changed yet and it
   * waits for your approval. */
  awaiting_approval?: boolean;
  /** `WRK-2`: the preset (its slug) the run worked under, when not Ad hoc. */
  style?: string | null;
  /** `WRK-7`: what its way of working did, with the rule behind each move. */
  moves?: MoveNote[];
  /** `WRK-10`: what done means for the whole task. */
  criteria?: Criterion[];
}

/** Parse a stored `plan_json` back into the plan a run worked to (`PLN-UI-5`).
 * A row that will not parse reads as no plan rather than failing the reload —
 * one unreadable plan must not cost the user the conversation. */
export function parsePlan(planJson: string | null): PlanView | undefined {
  if (!planJson) return undefined;
  try {
    const plan = JSON.parse(planJson) as PlanView;
    // A plan of criteria alone, waiting for the yes, is a plan too.
    return plan?.items?.length || plan?.criteria?.length ? plan : undefined;
  } catch {
    return undefined;
  }
}

/** Parse a backend message row's steps_json into AgentStep[]. */
export function parseSteps(stepsJson: string | null): AgentStep[] | undefined {
  if (!stepsJson) return undefined;
  try {
    const parsed = JSON.parse(stepsJson) as AgentStep[] | { steps?: AgentStep[] };
    // A cut-off spoken reply stores `{ steps, unspoken }` (`VTN-6`).
    return Array.isArray(parsed) ? parsed : parsed.steps;
  } catch {
    return undefined;
  }
}

/** `VTN-6`: the whole written reply of a spoken turn the user cut off, when
 * only part of it was heard. */
export function parseUnspoken(stepsJson: string | null): string | undefined {
  if (!stepsJson) return undefined;
  try {
    const parsed = JSON.parse(stepsJson) as unknown;
    if (Array.isArray(parsed) || typeof parsed !== "object" || parsed === null) return undefined;
    const text = (parsed as { unspoken?: unknown }).unspoken;
    return typeof text === "string" && text ? text : undefined;
  } catch {
    return undefined;
  }
}

// ---- voice (VOC): everything runs on this machine ----

export interface VoiceHearingEntry {
  id: string;
  family: "parakeet" | "moonshine";
  name: string;
  note: string;
  size_label: string;
  languages: string[];
}
export interface VoiceChoice {
  id: string;
  name: string;
  sid: number;
  language: string;
  /** Language and region, such as `en_GB`. */
  locale: string;
}
export interface VoiceModelEntry {
  id: string;
  note: string;
  size_label: string;
  /** Short license of the voice data, such as "CC0". */
  license: string;
  voices: VoiceChoice[];
}
export interface VoiceCatalog {
  hearing: VoiceHearingEntry[];
  voices: VoiceModelEntry[];
}
export interface VoiceStatus {
  /** Id of an installed hearing, or null when Poiesis cannot listen yet. */
  hearing: string | null;
  /** Ids of every installed hearing. */
  hearings: string[];
  /** Ids of installed voice models. */
  voices: string[];
  loaded: boolean;
}
export interface VoiceSettings {
  hearing_model: string;
  voice_id: string;
  speed: number;
  language: string;
  cut_in: boolean;
  hotkey: string;
  threads: number;
}

export const voiceCatalog = () => invoke<VoiceCatalog>("voice_catalog_cmd");
export const voiceStatus = () => invoke<VoiceStatus>("voice_status_cmd");
export const voiceSettings = (uiLanguage = navigator.language) =>
  invoke<VoiceSettings>("voice_settings_cmd", { uiLanguage });

export function voiceDownload(
  kind: "hearing" | "voice",
  id: string,
  onProgress: (p: DownloadProgress) => void
): Promise<VoiceStatus> {
  return downloading<VoiceStatus>(
    kind === "voice" ? "Voice" : "Listening model",
    "voice_download_cmd",
    { kind, id },
    onProgress
  );
}
export const voiceDelete = (kind: "hearing" | "voice", id: string) =>
  invoke<VoiceStatus>("voice_delete_cmd", { kind, id });

/** A short sample in the given voice, as WAV bytes. */
export const voicePreview = (voiceId: string, text: string) =>
  invoke<ArrayBuffer>("voice_preview_cmd", { voiceId, text });

/** One stretch of 16 kHz mono 16-bit speech in, the words out. Sent as a raw
 * body so the audio is not turned into a JSON array. */
export async function voiceTranscribe(pcm: Uint8Array): Promise<string> {
  if (!inTauri()) throw new Error(`Tauri command "voice_transcribe_cmd" called outside the desktop app`);
  return tauriInvoke<string>("voice_transcribe_cmd", pcm, { headers: { "x-ui-language": navigator.language } });
}

// ---- live voice session (TRN, VTN) ----

/** What a live voice session tells the screen. Mirrors `VoiceEvent` in Rust. */
export type VoiceEvent =
  | { type: "floor"; state: "listening" | "user_speaking" | "thinking" | "speaking" }
  | { type: "partial"; text: string; stop?: boolean }
  /** Whether the live model listens (`VC-UI-14`). */
  | { type: "live"; on: boolean }
  /** The live model's voice. */
  | { type: "live_audio"; seq: number; sample_rate: number; pcm: string }
  /** What the live model answers while a run has the chat, so far. */
  | { type: "live_text"; text: string }
  | { type: "transcript"; text: string; language: string | null }
  | { type: "duck" }
  | { type: "unduck" }
  | { type: "yield" }
  | {
      type: "audio";
      generation: number;
      seq: number;
      sample_rate: number;
      /** 16-bit little-endian mono samples, base64. */
      pcm: string;
      /** What this piece says, as it was spoken. */
      text: string;
      /** A short spoken notice, not part of the reply. */
      notice: boolean;
    }
  | { type: "speech_done"; generation: number }
  | { type: "hint"; text: string }
  | { type: "error"; message: string };

/** Opens a live session. Rejects with one plain sentence when hearing is not
 * installed. Starting one closes any earlier one. */
export function voiceStart(
  onEvent: (e: VoiceEvent) => void,
  uiLanguage = navigator.language,
  /** `VC-4`: the words also come while the person speaks. */
  liveWords = false
): Promise<void> {
  const ch = new Channel<VoiceEvent>();
  ch.onmessage = onEvent;
  return invoke<void>("voice_start_cmd", { uiLanguage, liveWords, onEvent: ch });
}
export const voiceStop = () => invoke<void>("voice_stop_cmd");

/** One batch of mic audio: an 8-byte little-endian counter, then 16 kHz mono
 * 16-bit samples, as a raw body. */
export async function voicePushAudio(counter: number, pcm: Uint8Array): Promise<void> {
  if (!inTauri()) return;
  const body = new Uint8Array(8 + pcm.length);
  new DataView(body.buffer).setBigUint64(0, BigInt(counter), true);
  body.set(pcm, 8);
  await tauriInvoke<void>("voice_push_audio_cmd", body);
}

/** Poiesis began to make sound (`started`) or went silent (`finished`). */
export const voiceAssistant = (state: "started" | "finished", generation: number) =>
  invoke<void>("voice_assistant_cmd", { state, generation });

/** Streamed reply text to speak. `done` says no more text follows. */
export const voiceSpeak = (
  generation: number,
  text: string,
  done: boolean,
  opts: { notice?: boolean; language?: string } = {}
) => invoke<void>("voice_speak_cmd", { generation, text, done, notice: opts.notice, language: opts.language });

/** Stops speaking reply `generation` and anything older. */
export const voiceCancelSpeech = (generation: number) => invoke<void>("voice_cancel_speech_cmd", { generation });

// ---- voice control: the bar on top of other apps (`VC-2`, `VC-3`) ----

/** One event of a turn the window did not start: a phone's, or the voice control bar's. */
export interface RemoteTurnEvent {
  conversation_id: string;
  event: AgentEvent;
  /** The turn was said to the voice control bar. */
  control?: boolean;
  /** A reply of the live model, which has said its own words (`VC-19`). */
  live?: boolean;
}

export interface VoiceControlState {
  open: boolean;
  mode: "light" | "dark";
  /** Answers are also said out loud. */
  speak: boolean;
  /** Why nothing can start, or null. */
  problem: { kind: "no-model" | "tier" | "other"; text: string } | null;
  /** The shortcut that opens and closes the bar, and why it does not work. */
  shortcut: string;
  shortcut_error: string | null;
  /** Set while the bar shows what a phone does (`VC-UI-12`). */
  from?: VoiceControlFrom | null;
  /** There is an OpenRouter key, so the live model can be picked. */
  live_key?: boolean;
}

/** `VC-18`: whether the key may use the live model. Gives the sentence about its price. */
export const voiceControlLiveCheck = () => invoke<string>("voice_control_live_check_cmd");

export interface VoiceControlFrom {
  /** The phone's name. */
  label: string;
  chat: string | null;
  /** What was said to it last. */
  said: string;
}

export const voiceControlState = () => invoke<VoiceControlState>("voice_control_state_cmd");
export const voiceControlOpen = () => invoke<void>("voice_control_open_cmd");
/** Rejects with a plain line when the shortcut can't be had. */
export const voiceControlShortcut = (spec: string) => invoke<void>("voice_control_shortcut_cmd", { spec });
/** Rejects with `{kind, text}` when nothing can start. */
export type VoiceControlSaid = "started" | "steered" | "stopped" | "answered" | "needs-click";
export const voiceControlSay = (text: string) => invoke<VoiceControlSaid>("voice_control_say_cmd", { text });
/** A button of a permission card in the bar. */
export const voiceControlAnswer = (id: string, decision: Decision) =>
  invoke<void>("voice_control_answer_cmd", { id, decision });
export const voiceControlStop = () => invoke<void>("voice_control_stop_cmd");
export const voiceControlClose = () => invoke<void>("voice_control_close_cmd");
/** Bring the main window forward, on the bar's chat (`chat`) or another view. */
export const voiceControlShow = (view: string) => invoke<void>("voice_control_show_cmd", { view });
/** The bar follows the main window between light and dark. */
export const voiceControlMode = (mode: "light" | "dark") => invoke<void>("voice_control_mode_cmd", { mode });

/** `VC-12`: the rings to draw, in screen pixels from the top left of the monitor they are on. */
export interface VoicePoints {
  scale: number;
  mode: "light" | "dark";
  items: { label: string; x: number; y: number; w: number; h: number }[];
}
export const voiceControlPoints = () => invoke<VoicePoints | null>("voice_control_point_cmd");
