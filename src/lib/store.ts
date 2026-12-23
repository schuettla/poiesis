import { useMemo } from "react";
import { create } from "zustand";
import type {
  AgentStep,
  Attachment,
  BlockView,
  Conversation,
  DockView,
  FolderTrust,
  ItemRef,
  Message,
  Mode,
  Model,
  ModelFilter,
  Project,
  RuntimeTab,
  Provenance,
  ModelTier,
  SubRun,
  View,
  WorkbenchSelection,
  CommandNoteView,
  CommandOutcome,
  RunSummary,
  SendOptions,
  TurnModifiers,
  PendingQuestion,
  ActiveSuggestion,
  HarnessProposalView,
  SideAnswer,
} from "./types";
import { ALL_VIEWS, NEW_PROJECT_NAME } from "./types";
import type { DocQuote } from "./mdQuote";
import type { DetailLevel } from "./detail";
import { mockConversations, mockModels } from "./mockData";
import * as api from "./api";
import { applyPatch, type JsonPatchOp } from "./jsonPatch";
import {
  UPDATE_AUTOCHECK_KEY,
  UPDATE_LAST_SEEN_KEY,
  UPDATE_NOTIFIED_KEY,
  compareVersions,
  describeUpdateError,
  type AppUpdateInfo,
  type UpdateState,
} from "./updates";
import { save } from "@tauri-apps/plugin-dialog";
import { proposedDraft, type TaskDraft } from "./when";
import { markReadsAsInstructions } from "./untrusted";
import { KEEP_RECENT, KEEP_RECENT_WORKSPACE } from "./context";
import { setupTokens } from "./contextSizes";
import { workspaceAvailable } from "./experiments";
import type { VerifyEntry } from "./verify";
import { emptyThought, type TurnThought } from "./thought";
import { leaderOf } from "./leaders";
import { boardIds } from "./board";
import { NO_RAIL_FILTERS, RAIL_GROUPS, type RailFilters, type RailGroup } from "./railView";
import { getSpeechBridge } from "./voice/bridge";
import {
  anyBusy,
  busyIn,
  localModelNotice,
  openQuestions,
  questionOf,
  runOf,
  seatOf,
  type LiveRun,
  type Seat,
} from "./runs";
import {
  EMPTY_PREFS,
  PREF_KEYS,
  moveFavorite,
  normalizePrefs,
  parseIdList,
  parseLabels,
  prefsChanged,
  reorderFavorites,
  resolveChatModel,
  isChatModel,
  setDefault,
  skippedNotice,
  toggleFavorite,
  type FavoriteTab,
  type ModelPrefs,
} from "./modelPrefs";
import {
  askable,
  autoChoices,
  chatLevel,
  chatNeedsPick,
  LEVEL_EFFORT,
  pickChoice,
  strongerOffer,
  type Level as AutoLevel,
  type Needs,
} from "./autoModel";
// The same file the backend builds into its prompt (`agent/context.rs`).
import DEFAULT_SYSTEM_PROMPT from "../../shared/system-prompt.txt?raw";

const SYSTEM_PROMPT_KEY = "system_prompt";
const READING_SCALE_KEY = "reading_scale";
const MESSAGE_FONT_KEY = "message_font";
const CHAT_WIDTH_KEY = "chat_width";
const TELEMETRY_KEY = "telemetry_enabled";
const AUTOCOMPACT_KEY = "context.autocompact";
const MEMORY_ONBOARDED_KEY = "memory.onboarded";
const REFLECT_AUTO_KEY = "reflection.auto";
const SELF_BORN_KEY = "self.born";
const SELF_INTRODUCED_KEY = "self.introduced";
const DOCK_OPEN_KEY = "workbench.open";
const DOCK_WIDTH_KEY = "workbench.width";
const RAIL_WIDTH_KEY = "rail.width";
const RAIL_GROUP_KEY = "rail.group";
/** `SHL-17`: the header strip's open tabs, one set for the whole app. */
const TAB_SET_KEY = "shell.tabs";
const EXPERT_KEY = "ui.expert";
/** The setting keeps its old name, so a "Not now" given before the rename holds. */
const EMBED_DECLINED_KEY = "recall.declined";
/** SMP-4c: folder reading explains itself once, the first time it happens. */
const INDEX_EXPLAINED_KEY = "index.explained";
/** SMP-7a: keys the generalized `maybeFirstTime` helper tracks, each backed by
 * its own `onboarded.<key>` setting. `folder` (`SMP-4c`) and the original
 * memory-write explainer (`MEM-UI-4`, `memoryOnboarded`) predate this helper
 * and render inline where the ability itself is shown rather than as a toast
 * — left as they are rather than forced through a shared shell that doesn't
 * fit their context. */
const FIRST_TIME_KEYS = ["recall", "retrieval", "digest", "proposal", "koryphaios"] as const;
/** How long a first-time explanation toast stays up before clearing itself —
 * independent of whether it's still mounted, so it can never get stuck behind
 * a memory-write or heal toast that outlives it. */
const EXPLAIN_DWELL_MS = 6000;
/** Matches the `--dock-w` initial value in App.css. */
const DEFAULT_DOCK_WIDTH = 340;
/** Matches the `--rail-w` initial value in App.css. */
const DEFAULT_RAIL_WIDTH = 232;
const RAIL_MIN = 200;
const RAIL_MAX = 420;
const clampRail = (px: number) => Math.round(Math.min(RAIL_MAX, Math.max(RAIL_MIN, px)));
/** Below this, a conversation is too slight to have taught anything (REF-3). */
const REFLECT_MIN_MESSAGES = 8;
/** PRO-4: last calendar date the daily rebuild tick ran, so it fires at most
 * once per day the app is actually open — simpler than routing a per-user
 * fact-rebuild through `SCH`'s job scheduler, which is for named, editable
 * jobs, not internal maintenance ticks like this one. */
const PROFILE_CHECKED_KEY = "profile.checked_on";
/** PRO-4: how long to wait after a global fact changes before rebuilding —
 * long enough that a burst of edits (e.g. `Tidy up`) coalesces into one call. */
const PROFILE_DEBOUNCE_MS = 8000;
let profileDebounceTimer: ReturnType<typeof setTimeout> | null = null;

/** The self-change classes the Autonomy card offers (AUT-1). `fallback` mirrors
 * the backend's `AUTONOMY_DEFAULTS`; `rungs` hides options a class can't honour
 * — facts have no proposal UI, so they are auto-with-undo or off.
 *
 * `profile` deliberately has no entry here (it still defaults to `auto` in the
 * backend): SMP-5b says the synthesis never appears as "a settings entry" —
 * adding a toggle here would be exactly that. */
export const AUTONOMY_CLASSES: {
  id: string;
  label: string;
  blurb: string;
  fallback: string;
  rungs: string[];
}[] = [
  {
    id: "facts",
    label: "Remembering facts about you",
    blurb: "What I save when you tell me something durable. Every save is undoable.",
    fallback: "auto",
    rungs: ["auto", "off"],
  },
  {
    id: "lessons",
    label: "Learning from my mistakes",
    blurb: "Lessons I draw from finished conversations. Also undoable.",
    fallback: "auto",
    rungs: ["auto", "ask", "off"],
  },
  {
    id: "soul",
    label: "Changing my standing instructions",
    blurb: "How I should always behave. I always ask first.",
    fallback: "ask",
    rungs: ["ask", "off"],
  },
  {
    id: "consolidate",
    label: "Tidying up my memory",
    blurb:
      "Merging duplicate notes, letting unused ones go, and keeping what I saw twice. Ask first: you review the tidy-up. Auto: my daily pass does it, with Undo.",
    fallback: "ask",
    rungs: ["auto", "ask", "off"],
  },
  {
    id: "email_send",
    label: "Sending mail on your behalf",
    blurb: "Mail leaving this machine. I can't unsend it, so I always ask first unless you turn this on.",
    fallback: "ask",
    rungs: ["auto", "ask", "off"],
  },
  {
    id: "app_send",
    label: "Sending through connected apps",
    blurb:
      "Posts, messages and payments an app makes for you. I can't take them back, so I ask first unless you allow it, and never past the daily limit you set under Apps.",
    fallback: "ask",
    rungs: ["auto", "ask", "off"],
  },
  {
    id: "skills",
    label: "Keeping Agent Skills",
    blurb: "New procedures I write for myself. I always ask first.",
    fallback: "ask",
    rungs: ["ask", "off"],
  },
  {
    id: "screen",
    label: "Taking screenshots",
    blurb: "A picture of your screen can contain anything, so I always ask first unless you turn this on.",
    fallback: "ask",
    rungs: ["auto", "ask", "off"],
  },
  // `CPX-1`: the four the harness tool reads (`AGC-1`). First person, like the rest.
  {
    id: "context",
    label: "Making room in my head during long work",
    blurb: "I clear old tool output I no longer need word for word. I can bring any of it back.",
    fallback: "auto",
    rungs: ["auto", "off"],
  },
  {
    id: "suggest",
    label: "Suggesting commands to you",
    blurb: "When one of your slash commands would clearly help, I say so, once. Off means I never do.",
    fallback: "auto",
    rungs: ["auto", "off"],
  },
  {
    id: "modes",
    label: "Switching modes (Workspace, Plan first)",
    blurb: "I can ask to turn a mode on. You decide.",
    fallback: "ask",
    rungs: ["auto", "ask", "off"],
  },
  {
    id: "schedule",
    label: "Scheduling work for later",
    blurb: "I can propose running something later or on a repeat. I always ask first.",
    fallback: "ask",
    rungs: ["ask", "off"],
  },
  // `WRK-19`: how I work. Ask: every change is a card in Self, How I work. Auto: I change it
  // and tell you there, with Undo. Off: I keep to what I have and learn nothing new about it.
  {
    id: "ways",
    label: "How I work",
    blurb:
      "My styles and their rules changing from what I see happen. Ask first: each change is a card in How I work. Auto: I change it and tell you, with Undo. Off: I keep to what I have.",
    fallback: "ask",
    rungs: ["auto", "ask", "off"],
  },
];
/** What the living mark is doing (`PRES-1`). `tending` is me working on myself
 * for a moment (making room, tidying, a checkup); `listening` is a run waiting
 * for your answer (`CPX-2`). Both sit under `active` rather than over it: one
 * motion at a time. */
export type Presence = "idle" | "active" | "reflecting" | "healing" | "tending" | "listening";

/** `WRK-17`: what the preset dialog is asked to do. */
export interface PresetDialogRequest {
  /** `new` makes a preset of your own; `rename` changes the name and line of one. */
  mode: "new" | "rename";
  /** The preset it starts from (a slug), or `null`/absent for nothing. */
  from?: string | null;
  /** The preset being renamed. */
  slug?: string;
  name?: string;
  line?: string;
  /** Moves that fired in a run, kept on top of `from` ("Keep this way of working"). */
  add?: api.RuleRef[];
  onDone?: (slug: string) => void;
}
export interface AppState {
  bootstrapped: boolean;
  /** True once the model lists (library, cloud, media) have actually come
   * back at least once. `bootstrapped` flips before they do, so anything
   * that reasons about "the user has no models and no keys" has to wait for
   * this instead — otherwise it judges an empty list that simply hasn't
   * loaded yet. */
  modelsLoaded: boolean;
  /** The voice control bar is open, so it has the microphone (`VC-UI-7`). */
  voiceBarOpen: boolean;

  // theme
  mode: Mode;
  setMode: (m: Mode) => void;

  // navigation
  view: View;
  setView: (v: View) => void;
  railCollapsed: boolean;
  toggleRail: () => void;
  /** The Ctrl+K palette: chats (titles and message text), projects, library
   * and commands in one place. The Rail's Search row opens it too. */
  paletteOpen: boolean;
  setPaletteOpen: (open: boolean) => void;

  // model picker + library
  models: Model[];
  libraryModels: api.ModelEntry[];
  cloudModels: api.CloudModel[];
  /** Images & video group (`PIK-1`) — every model any credentialed backend
   * offers, local and hosted together. */
  mediaModels: api.MediaModel[];
  providers: api.ProviderInfo[];
  /** A user's own connected model servers (Ollama, LM Studio, ...) and the
   * models they currently offer, for the picker's "Your own servers" group. */
  endpoints: api.EndpointInfo[];
  endpointModels: api.EndpointModel[];
  selectedModelId: string;
  /** The chat model to fall back to when "← Back to chat" is pressed, or a
   * media selection is cleared (`PIK-2`). Set whenever a chat model is chosen;
   * never a media one, so it always names something `run_agent` can use. */
  lastChatModelId: string;
  modelFilter: ModelFilter;
  engineReady: boolean;
  /** HEAL-1: the runtime died and self-repair did not bring it back. */
  engineFailed: boolean;
  /** Which library model the running engine currently holds (null = none). */
  loadedModelId: string | null;
  /** `TIER-UI-3`: the window the loaded model was meant to start with, so its
   * row can tell a change still waiting for a reload from a start that had to
   * use less memory. */
  loadedWindow: number | null;
  loadingModel: { id: string; label: string } | null;
  selectModel: (id: string) => void;
  /** `PICK-3`: the person picked a model by hand: this chat goes on with it. */
  pickModel: (id: string) => void;
  setConversationModel: (convId: string, modelId: string | null) => Promise<void>;
  /** `PICK-4`: make Auto the default for new chats. */
  setAutoDefault: () => Promise<void>;
  setAutoChoice: (level: AutoLevel, id: string) => Promise<void>;
  /** `PICK-6`: answer this turn again on another of Auto's models, which the chat keeps. */
  answerAgainWith: (messageId: string, modelId: string, tooWeak: boolean) => Promise<void>;
  /** `PICK-7`: switch this chat to the stronger model offered under an answer. */
  takeAutoOffer: (messageId: string) => Promise<void>;
  /** `PICK-7`: chats whose effort the person set by hand, which Auto's effort leaves alone.
   * Window memory only. */
  effortByHand: string[];
  markEffortByHand: (convId: string) => void;
  setModelFilter: (f: ModelFilter) => void;
  refreshLibrary: () => Promise<void>;
  refreshCloud: () => Promise<void>;
  refreshMediaModels: () => Promise<void>;
  /** What the Decision and Embedding tabs show, by key (`useKept`). */
  kept: Record<string, unknown>;
  keep: (key: string, value: unknown) => void;
  preloadModelTabs: () => Promise<void>;
  refreshEndpoints: () => Promise<void>;
  /** `TIER-UI-3`: the user's own Features choice for one model (`null` is Auto).
   * Stored as `models.tier.<id>`; Rust reads it when it places a turn. */
  setModelTier: (model: Model, tier: ModelTier | null) => Promise<void>;
  /** `TIER-UI-3`: the user's own memory window for one local model, in tokens
   * (`null` is Auto). Used the next time the model loads. */
  setModelWindow: (model: Model, tokens: number | null) => Promise<void>;
  /** `TIER-UI-2`: the model the Models page should bring into view. */
  focusedModelId: string | null;
  showModel: (id: string | null) => void;
  loadModelById: (id: string) => Promise<void>;
  /** `EYE-UI-3`: give a local model a vision file, or take it away (`null`). */
  setModelVisionFile: (id: string, path: string | null) => Promise<void>;
  stopEngine: () => Promise<void>;

  /** `MOD-3`/`MOD-4`: defaults across sources and the ordered favorites. */
  modelPrefs: ModelPrefs;
  modelPrefsLoaded: boolean;
  /** False until every model source has answered once at startup. Until
   * then the selection keeps re-resolving to the default, so a cloud default
   * isn't lost to a local model just because the library answered first. */
  selectionSettled: boolean;
  /** The composer's one-time line when the default couldn't be used. */
  modelNotice: string | null;
  modelNoticeFor: string | null;
  dismissModelNotice: () => void;
  loadModelPrefs: () => Promise<void>;
  settleSelection: () => void;
  /** `fallback` describes a model that isn't in `models` (a local image file
   * that isn't the active checkpoint yet). */
  setDefaultModelPref: (id: string, fallback?: Model, keepAuto?: boolean) => Promise<void>;
  /** `false` when refused (the default can't be unstarred). */
  toggleFavoriteModel: (id: string, fallback?: Model) => boolean;
  moveFavoriteModel: (tab: FavoriteTab, id: string, delta: -1 | 1) => void;
  reorderFavoriteModels: (tab: FavoriteTab, ids: string[]) => void;

  /** Deep links between Models, Providers and Runtime. `modelsSource` is a
   * source chip on Models (`MOD-6`): "local", "endpoint:<id>" or
   * "cloud:<provider>". */
  modelsSource: { source: string; label: string } | null;
  setModelsSource: (f: { source: string; label: string } | null) => void;
  openModelsFiltered: (f: { source: string; label: string }) => void;
  /** A tab of Models to land on (the Decision model tab, from Experiments and Runtime).
   * Models reads it once on arrival and clears it. */
  modelsTabRequest: "chat" | "media" | "decide" | "embed" | null;
  openModelsTab: (tab: "chat" | "media" | "decide" | "embed") => void;
  clearModelsTabRequest: () => void;
  runtimeTab: RuntimeTab | null;
  openRuntime: (tab?: RuntimeTab) => void;
  providerFocus: string | null;
  openProviders: (id?: string) => void;
  /** `CLI-UI-1`: external agent apps (Claude Code, Codex, ACP agents). */
  engines: api.EngineInfo[];
  /** One agent was found since the section was last opened: the hub tab wears a dot. */
  enginesNewlyFound: boolean;
  /** Arriving from a link (the Fleet card's gear, a permission panel) lands on
   * this agent with its settings open. */
  engineFocus: string | null;
  openEngines: (id?: string) => void;
  /** `TEAM-4`: arriving from a link lands on this persona (or `poiesis`) in Personas & teams. */
  personasFocus: string | null;
  /** `TEAM-22`: a team made from a session's helpers, handed to the Teams tab as a New team. */
  teamDraft: api.Team | null;
  openTeamDraft: (team: api.Team) => void;
  openPersonas: (id?: string) => void;
  /** `TEAM-6`: the sidebar lists only the chats this leader leads (`poiesis` or `persona:<id>`);
   * `null` lists them all. Not kept between sessions. */
  leaderFilter: string | null;
  setLeaderFilter: (leader: string | null) => void;
  /** A persona's "Mira's chats" link: the same filter, with the sidebar open to show it. */
  showChatsLedBy: (leader: string) => void;
  /** `EXP-1`: the backend's experiments with their state; `null` until read. */
  experiments: api.ExperimentInfo[] | null;
  /** `EXP-UI-1`: the filter Activity opens with, set by a card's Details link
   * and used once. */
  activityFilter: string | null;
  setActivityFilter: (filter: string | null) => void;
  loadExperiments: () => Promise<void>;
  /** Throws the backend's words when a requirement is missing. */
  setExperiment: (id: string, on: boolean) => Promise<void>;
  /** The Experiments screen was opened: its tab's dot goes away. */
  markExperimentsSeen: () => void;
  /** Read what is known; no searching, no probing. */
  loadEngines: () => Promise<void>;
  /** Search and probe what is due (`force`: everything). Keeps the old list if it fails. */
  detectEngines: (force?: boolean) => Promise<void>;
  /** Any edit, and the other commands that return the fresh list. Throws the
   * backend's message so the row can show it next to the control. */
  updateEngine: (id: string, patch: api.EnginePatch) => Promise<void>;
  /** Take a fresh list that another command returned (a key saved, an agent added). */
  adoptEngines: (engines: api.EngineInfo[]) => void;
  /** The user opened the section: the dot goes away. */
  markEnginesSeen: () => void;
  /** `CLI-UI-6`: what `/delegate` can name in the active chat, with the reason
   * one cannot be used. Read when the menu opens and when the command is sent. */
  delegateTargets: api.DelegateTarget[];
  loadDelegateTargets: () => Promise<api.DelegateTarget[]>;
  /** `XA-13`: the Claude Code and Codex sessions made outside Poiesis in the active
   * chat's folder, for `/resume`. Read when its menu opens and when it is sent. */
  outsideSessions: api.OutsideSession[];
  loadOutsideSessions: () => Promise<api.OutsideSession[]>;

  /** Catalog downloads in flight, keyed by catalog entry id — percent
   * complete, or "done" briefly while the library refreshes. Lives in the
   * store rather than the Models view's local state so leaving and returning
   * to that view shows the real state instead of a bare "Download" button
   * that invites a duplicate click (which used to add the same model to the
   * library a second time). */
  modelDownloads: Record<string, number | "done">;
  downloadCatalogModel: (entry: api.CatalogEntry) => Promise<void>;
  /** `EYE-10`: fetch the vision file of a model downloaded before it came with the
   *  download. Its progress is `modelDownloads["eyes:" + id]`. */
  fetchVisionFile: (id: string) => Promise<void>;
  /** The same for every such model, once per app session, without asking: a model
   *  that can see gets its eyes as a fresh download would. */
  fetchVisionFiles: () => void;

  // conversations
  conversations: Conversation[];
  activeConversationId: string | null;
  /** `PAR-6`: chats that are working, from the moment a send starts until its stream
   * ends, and where each one's model runs. Read through `lib/runs`. */
  busyChats: Record<string, Seat>;
  /** `HRN-1`, per chat: the run working in each chat right now. Its id is what mid-run
   * steering addresses. Cleared when the run ends, however it ends. */
  liveRuns: Record<string, LiveRun>;
  /** `PAR-11`: how each chat's last answer ended, when it did not finish. Read at start,
   * then kept by the runs this window sees. */
  outcomes: Record<string, api.StopReason>;
  refreshOutcomes: () => Promise<void>;
  /** `HRN-UI-1`: say something to the run that is already working in the chat on screen.
   * Returns false when there was no live run to say it to. */
  steerActiveRun: (text: string, opts?: { asAddition?: boolean; to?: string }) => Promise<boolean>;
  /** `USE-UI-2`: the answer to "Stop the run?" under a mid-run message a quick
   * decision held back as a sure stop. Stop is the ordinary Stop; Keep going sends
   * the message on to the run. Either way it is a label for the decision. */
  answerSteerStop: (messageId: string, stop: boolean) => Promise<void>;
  /** `USE-UI-3`: reopen a ringed plan tick: the stored plan changes and the
   * decision that ticked it is labelled wrong. */
  reopenPlanItem: (messageId: string, index: number) => Promise<void>;
  /** `SUB-UI-1`: every delegated child this session knows about, by run id.
   * Live children are folded in from the stream; finished ones are rehydrated
   * from `subagent_runs` when a conversation opens. */
  subRuns: Record<string, SubRun>;
  /** `TEAM-15`: what passed between the people of a team, by the session the team leads, oldest first. */
  posts: Record<string, api.TeamPost[]>;
  loadPosts: (convId: string) => Promise<void>;
  /** Load the children a conversation started, so they survive a reload. */
  loadSubRuns: (convId: string) => Promise<void>;
  /** `SUB-UI-1`: say something to a child that is still working. */
  steerSubRun: (runId: string, text: string) => Promise<boolean>;
  /** `SUB-7`: stop a child, keeping what it already has. */
  stopSubRun: (runId: string) => Promise<void>;
  /** `UI-3`: open the chat a helper's job came from and bring the turn that started it into view.
   * `revealMessageId` is what the stream scrolls to; it clears the message once it has. */
  openTurnOf: (runId: string) => Promise<void>;
  revealMessageId: string | null;
  clearReveal: () => void;
  /** `SUB-UI-4`: which agent asked for a pending permission, by request id.
   * Absent means the lead asked. */
  permissionAgents: Record<string, string>;
  /** `PAR-10`: the chat each open request came from. */
  permissionChats: Record<string, string>;
  systemPrompt: string;
  /** Whether built-in toolsets are offered to the model (TOOL-3, TOOL-6). */
  toolsEnabled: boolean;
  setToolsEnabled: (on: boolean) => void;
  /** Workspace mode: the chat view flips to the composed-interface layout —
   * the agent's UI is the interaction point, the message stream is a log. */
  /** `/focus`: the message stream shows the messages and nothing around them. */
  focusMode: boolean;
  setFocusMode: (on: boolean) => void;
  /** Steps, thinking and changed files are open without a click (`lib/detail`). */
  openSteps: boolean;
  /** Settings -> General -> Chat detail: sets focus, open steps and `expert` together. */
  setDetail: (level: DetailLevel) => void;
  workspaceMode: boolean;
  setWorkspaceMode: (on: boolean) => void;
  /** Mode and view are two things, as with voice: the mode is the chat's own
   * flag, this is only whether its canvas is on screen right now. False means
   * the standard message stream is showing, with the mode still on. */
  workspaceShown: boolean;
  setWorkspaceShown: (shown: boolean) => void;
  /** Chats whose composed interface changed while it was out of sight. Drives
   * the dot on the top bar's switch and the offer to open it. */
  surfaceUnseen: Record<string, boolean>;
  clearSurfaceUnseen: (conversationId: string) => void;

  // ---- commands (`COMMANDS_PLAN`) ----
  /** `CMP-6`: what the user decided about the next message only. Read and
   * cleared by `sendMessage` and `resumeLastRun`, so a chip never outlives the
   * message it was for. */
  turnModifiers: TurnModifiers;
  /** `EPI-UI-1`: the "Last time" line the composer is showing, if any. The empty chat
   * reads it so the introduction's ambient line yields (one line at a time). */
  lastTimeOffer: api.LastTime | null;
  setLastTimeOffer: (offer: api.LastTime | null) => void;
  setTurnModifier: (patch: Partial<TurnModifiers>) => void;
  clearTurnModifier: (key: keyof TurnModifiers) => void;
  /** `DEF-2`: turn a chip into the default. The chip stays for this message. */
  makeModifierDefault: (key: keyof TurnModifiers) => Promise<void>;
  /** Ask the composer to take this text and focus (`/` button, `Ctrl /`, a mode
   * chip's label). The nonce makes a second identical request register. */
  composerRequest: { text: string; nonce: number } | null;
  requestComposer: (text: string) => void;
  /** A passage picked out of a document, waiting for the composer to take it as a
   * quote chip. The composer clears it once taken, so a remount never re-adds it. */
  composerQuote: DocQuote | null;
  /** Hand a passage to the composer to comment on, and go back to the chat it is in. */
  quoteIntoComposer: (quote: DocQuote) => void;
  clearComposerQuote: () => void;
  /** `REG-4`: commands that changed something, by conversation, oldest first. */
  commandNotes: Record<string, CommandNoteView[]>;
  recordCommand: (
    conversationId: string | null,
    note: Omit<CommandNoteView, "id" | "at"> & { at?: number }
  ) => void;
  /** Ask the composer to run this text as a command, as if the user typed it
   * and pressed Enter (accepting a suggestion, `AGC-2`). */
  commandRequest: { text: string; nonce: number } | null;
  /** `AGC-3`: the question the run is waiting on, if any. A pending question
   * turns the next thing typed into its answer instead of a steer. */
  pendingQuestion: PendingQuestion | null;
  /** `MCPS-2`: questions from agent apps that arrived while another waited. */
  queuedQuestions: PendingQuestion[];
  /** Answer it with a choice, several, your own words, or a mix. `false` when
   * the run is gone, so the caller can send the words as a message instead. */
  /** `PAR-10`: answers the question named, else the one that has waited longest. */
  answerQuestion: (answer: api.QuestionAnswer, id?: string) => Promise<boolean>;
  /** `AGC-2`: the one suggestion on screen. One at a time, never stacked. */
  activeSuggestion: ActiveSuggestion | null;
  acceptSuggestion: () => void;
  dismissSuggestion: () => void;
  /** `AGC-4`: what I have asked to change, waiting for you. */
  harnessProposals: HarnessProposalView[];
  resolveHarnessProposal: (id: string, accept: boolean) => Promise<void>;
  /** `DEF-4`: every message starts with the Plan first chip on. Removing the
   * chip is "not this time" and never changes this. */
  planFirstDefault: boolean;
  setPlanFirstDefault: (on: boolean) => Promise<void>;
  /** `PLF-4`: Go ahead: runs the plan I wrote, with nothing restricted. */
  approvePlan: (plan: api.PlanView) => Promise<void>;
  /** `PLF-4`: Change something: the next message revises the plan, and is
   * read-only too. */
  planRevising: boolean;
  revisePlan: () => void;
  /** `RWD-UI-1`: the turn whose "go back to before this" dialog is open. */
  rewindRequest: string | null;
  /** The dialog is asking for "Try again" and not for Rewind. */
  rewindRetry: boolean;
  /** The dialog is about an edited message: these are the new words. */
  rewindText: string | null;
  requestRewind: (messageId: string | null, retry?: boolean, text?: string) => void;
  /** `RWD-UI-2`: a receipt for going back. */
  rewindToast: string | null;
  dismissRewindToast: () => void;
  /** `RWD-1`: go back to before one of your turns, in this chat. With `retry` the
   * same message is then sent again, or `text` in its place. */
  rewindTo: (
    messageId: string,
    opts: { undoFiles: boolean; putBack: boolean; retry?: boolean; text?: string }
  ) => Promise<void>;
  /** `BTW-UI-1`: the side question on screen, if any. */
  sideAnswer: SideAnswer | null;
  askSide: (question: string) => Promise<void>;
  keepSideAnswer: () => Promise<void>;
  dismissSideAnswer: () => void;
  /** `CHK-UI-2`: I am looking at myself. */
  checkupRunning: boolean;
  runCheckup: () => Promise<void>;
  /** `USE-UI-1`, `SEE-2`: put the tool groups a quick decision held back on this
   * run's menu again, all of them or only `units`. Only while the run is going. */
  restoreHeldTools: (conversationId: string, units?: string[]) => void;
  /** `SEE-2`: "That was wrong" on a receipt row. Written as a label from the
   * receipt, and shown on the row at once. `units` names the tool groups the
   * person says were needed, for the tool-menu row. */
  markReceiptWrong: (conversationId: string, runId: string, decisionId: string, units?: string[]) => Promise<void>;
  /** `UCM-9`: save the conversation as Markdown where the user chooses. Resolves
   * with the path, or `null` when they chose nowhere. */
  exportConversation: (conversationId: string) => Promise<string | null>;
  /** A receipt for saving. */
  savedToast: string | null;
  dismissSavedToast: () => void;
  /** Prompts that connected servers offer, as commands. */
  mcpPrompts: api.McpPromptView[];
  refreshMcpPrompts: () => Promise<void>;
  /** `CA-UI-3`: the apps signed in through Composio, as last read from the
   * local copy (no network). Feeds `/connect`'s choices and the hub badge. */
  appAccounts: api.AppAccount[];
  /** A sign-in has expired or failed; the Apps tab wears a dot until it is looked at. */
  appsNeedAttention: boolean;
  /** `REM-UI-2`: remote is on and a paired phone is connected right now. The living mark wears a
   * small ring for it. Set by the gateway's `poiesis-remote` event. */
  remoteReachable: boolean;
  refreshApps: () => Promise<void>;
  /** `RUN-3`: the latest run's summary per conversation, for the run bar. Not
   * persisted. A new send replaces it; leaving the chat or the × clears it. */
  runSummaries: Record<string, RunSummary>;
  dismissRunSummary: (conversationId: string) => void;
  /** `/autonomy` and `/self` land on a tab of the Self panel. */
  selfTabRequest: {
    tab: "memory" | "lessons" | "health" | "autonomy" | "ways";
    nonce: number;
    /** `CPX-6`: an autonomy class to scroll to, from a `◆` in the menu. */
    focus?: string;
  } | null;
  openSelf: (tab?: "memory" | "lessons" | "health" | "autonomy" | "ways", focus?: string) => void;
  /** `UCM-10`: the chat the Usage view should scroll to and highlight. */
  usageFocus: string | null;
  openUsage: (conversationId: string | null) => void;
  /** Generate an image from `prompt` and show it inline in the chat — the
   * inferred route (`PIK-3`) and the composer's legacy direct path both land
   * here; it always resolves to whichever backend is available (9F). */
  createImage: (prompt: string, modelPath?: string | null) => Promise<void>;
  /** The declared route (`PIK-2`/Path E): generate against an exact model the
   * user picked in the chooser, with the target bar's aspect ratio and any
   * reference (an explicit attachment, or the implicit one from `EDT-2`). */
  createMedia: (args: {
    prompt: string;
    modelId: string;
    aspectRatio?: string;
    /** `PIK-4`'s advanced knobs. Every one is optional, and a backend that
     * can't honour one reports it rather than failing. */
    resolution?: string;
    seed?: number;
    steps?: number;
    negative?: string;
    durationSecs?: number;
    references?: string[];
    parentArtifactId?: string;
  }) => Promise<void>;
  /** `CST-1`: which backends the user has already said yes to paying for, this
   * install. Persisted client-side — it is a UI trust decision, not a fact the
   * agent's memory or the DB needs to know. */
  mediaConsent: Record<string, boolean>;
  /** A cloud generation is waiting on consent. `resolve(true)` proceeds and
   * remembers the choice for this backend; `resolve(false)` cancels this one
   * call only. */
  pendingMediaConsent: { backendId: string; backendLabel: string; priceLabel?: string; resolve: (ok: boolean) => void } | null;
  /** The artifact the previous assistant turn produced, if it was media and it
   * was within the last few turns — the implicit reference `EDT-2` offers for
   * a bare "make it warmer". Cleared once too much has happened since. */
  lastMediaArtifact: { id: string; path: string; conversationId: string; turnsAgo: number } | null;
  clearImplicitReference: () => void;
  /** `PIK-4`: the seed the last generation actually came out with, which is
   * what *reuse last seed* reuses. Only a value the provider reported back
   * counts — a requested seed a backend ignored would make "reproducible"
   * a lie. */
  lastMediaSeed: number | null;
  /** The media block's **Refine** (`STR-2`) asking the composer to pin an
   * intent, show this artifact as its reference chip, and take focus. The
   * nonce is what makes a second click on the same artifact register. */
  composerPin: { intent: "image" | "video"; nonce: number } | null;
  refineArtifact: (artifact: api.Artifact) => void;
  /** Generations in flight (`JOB-1`), by job id — which turn each one belongs
   * to, so a result arriving minutes later lands in the right place. Not
   * persisted: the backing rows are, and a reload re-reads them. */
  mediaJobs: Record<string, { conversationId: string; messageId: string; stepId: string }>;
  /** `STR-4`: the latest partial image per running job, as a data URI. Held
   * outside the message so a stream of partials doesn't rewrite the
   * transcript on every frame. */
  mediaPartials: Record<string, string>;
  /** Apply a job's completion (or failure, or cancellation) to its turn. */
  applyMediaJobEvent: (event: api.MediaJobEvent) => void;
  /** Stop a running generation. */
  cancelMediaJob: (jobId: string) => Promise<void>;

  // personas (CHT-4 / CHT-7)
  personas: api.Persona[];
  refreshPersonas: () => Promise<void>;
  /** `TEAM-8`: the teams, so they can lead chats like personas do. */
  teams: api.Team[];
  refreshTeams: () => Promise<void>;
  createPersona: (args: {
    name: string;
    systemPrompt: string;
    modelId?: string | null;
    temperature?: number;
    toolsJson?: string | null;
    skillsJson?: string | null;
    /** `SUB-3`: when to use this agent, and whether it may be handed work. */
    description?: string | null;
    spawnable?: boolean;
    /** `CLI-UI-4`: the agent app it runs on; `null` = Poiesis. */
    engineId?: string | null;
    /** `TEAM-4`: the glyph (JSON) and the line under the name. */
    look?: string | null;
    line?: string | null;
  }) => Promise<api.Persona | undefined>;
  updatePersona: (persona: api.Persona) => Promise<void>;
  deletePersona: (id: string) => Promise<void>;
  setDefaultPersona: (id: string) => Promise<void>;
  /** `TEAM-1`: hand a chat to `poiesis` or `persona:<id>`; `null` gives the choice back so
   * where chats start decides. */
  setConversationLeader: (conversationId: string, leader: string | null) => Promise<void>;
  /** Set a one-off per-conversation temperature override (CHT-7). */
  setConversationTemperature: (conversationId: string, temperature: number | null) => Promise<void>;
  /** What's shaping the current answer (WHY-1/4) — `undefined` when the panel
   * is closed. `messageId` unset means the live/composer view; set means the
   * `/why` view of one past message. */
  contextPanelTarget: { conversationId: string; messageId?: string } | undefined;
  openContextPanel: (target: { conversationId: string; messageId?: string }) => void;
  closeContextPanel: () => void;
  /** The chat whose context dialog is open. */
  contextUsageId: string | undefined;
  openContextUsage: (conversationId: string) => void;
  closeContextUsage: () => void;
  /** The measured requests of each chat that was asked about, for the dialog and the ring. */
  contextSizes: Record<string, api.AnswerContext[]>;
  loadContextSizes: (conversationId: string) => Promise<void>;
  /** What the next message of a chat would carry with the picked model. `null` when it
   * could not be built. */
  previewContext: (conversationId: string) => Promise<api.ContextPreview | null>;
  /** Tokens that go with every message of a chat, from its last preview: the ring's share
   * of instructions, memory, skills and tools. */
  contextSetup: Record<string, number>;

  // accessibility + privacy (§5.5, §6.3)
  readingScale: number;
  setReadingScale: (scale: number) => Promise<void>;
  messageFont: string;
  setMessageFont: (id: string) => Promise<void>;
  chatWidth: string;
  setChatWidth: (id: string) => Promise<void>;
  telemetryEnabled: boolean;
  setTelemetryEnabled: (on: boolean) => Promise<void>;
  /** Chat detail "Everything" (SMP-1a) — reveals engine internals, per-note and
   * per-persona controls, indexed-folder management, and raw prompt layers.
   * Off by default: Simple mode should read as a complete product. */
  expert: boolean;
  setExpert: (on: boolean) => Promise<void>;

  // durable memory (MEM)
  /** The always-injected index + standing instructions (MEM-3). */
  memoryContext: api.MemoryContext;
  refreshMemoryContext: () => Promise<void>;
  /** Self-changes the agent proposed and the user hasn't answered (SOUL-3). */
  changeProposals: api.ChangeProposal[];
  /** `TEAM-19`: what runs nobody watched left for the person (`waiting-file`, `waiting-ask`). */
  waiting: api.ChangeProposal[];
  /** What the person has said to each session's entries so far, until the last one is answered. */
  waitingNotes: Record<string, { note: string; yes: boolean }[]>;
  waitingOpen: boolean;
  setWaitingOpen: (open: boolean) => void;
  /** `DBG-3`: the chat whose session details are open, if any. */
  sessionDetailsId: string | null;
  setSessionDetails: (conversationId: string | null) => void;
  refreshWaiting: () => Promise<void>;
  /** Answer one entry. When it was the session's last, the session goes on with the answers. */
  answerWaiting: (id: string, accept: boolean, text?: string) => Promise<void>;
  /** `TEAM-20`: sessions a run changed while nobody watched, until opened. */
  unreadIds: string[];
  refreshUnread: () => Promise<void>;
  refreshChangeProposals: () => Promise<void>;
  resolveChangeProposal: (id: string, accept: boolean) => Promise<void>;
  /** `HAB-3`: make the lesson behind a "check before a tool" card a standing instruction. */
  makeStandingInstead: (id: string) => Promise<void>;
  /** `MAIL-UI-2`'s `Edit`: rewrite a pending proposal's text before accepting. */
  updateChangeProposalText: (id: string, text: string) => Promise<void>;
  /** A tidy-up the user hasn't answered — feeds the Settings badge (SOUL-UI-3). */
  consolidationPending: boolean;
  /** The most recent memory write, for the undoable toast (MEM-UI-3). `op` and
   *  `undoToken` decide what Undo means: undo a save by forgetting it, a forget
   *  by restoring it from trash. */
  memoryToast: {
    op: string;
    name: string;
    description: string;
    collection: string;
    undoToken: string;
    /** `VLT-14`: written in a turn that had read outside content. The toast asks Keep or Undo and stays. */
    fromOutside?: boolean;
  } | null;
  dismissMemoryToast: () => void;
  /** `VLT-14`: Keep: the fact stays and loses its "outside" mark. */
  keepMemoryWrite: () => Promise<void>;
  undoMemoryWrite: () => Promise<void>;
  /** True until the first-write explainer has been shown once (MEM-UI-4). */
  memoryOnboarded: boolean;
  /** SMP-7: one ability explaining itself once, the first time it actually
   *  happens — `recall`, `retrieval`, `digest`, `proposal`. At most one such
   *  explanation per session (`SMP-7c`); a second candidate simply waits for
   *  next time rather than queuing behind the first. */
  explainToast: string | null;
  firstTimeFlags: Record<string, boolean>;
  /** Whether `firstTimeFlags` has come back from disk. Nothing explains itself
   * before it has: an empty map is indistinguishable from "never explained". */
  firstTimeFlagsLoaded: boolean;
  firstTimeShownThisSession: boolean;
  maybeFirstTime: (key: string, message: string) => void;
  /** `SMP-7d`: forget every first-time flag, from Everything mode. */
  resetFirstTimeExplanations: () => Promise<void>;
  /** `TEAM-4`: fold away an explanation that sits on a page (not a toast) for good, until
   * "Show first-time explanations again". */
  dismissExplanation: (key: (typeof FIRST_TIME_KEYS)[number]) => void;
  /** Whether the Memory toolset is on — gates both the tool and the injection. */
  memoryToolEnabled: boolean;
  refreshMemoryToolset: () => Promise<void>;
  /** `PLN-3`/`PLN-UI-4`: whether a run is told to plan the work first. */
  planMode: PlanMode;
  setPlanMode: (mode: PlanMode) => Promise<void>;
  /** PRO-4: call after any change to a global-scoped fact. Debounces 8s, then
   * attempts an automatic rebuild — a no-op below the volume gate or with the
   * `profile` autonomy rung off. */
  noteGlobalFactChange: () => void;
  /** The automatic rebuild trigger itself (debounce and daily tick both land
   * here). Silent on every "decided not to" outcome; only a genuine new
   * synthesis raises the toast (PRO-UI-5). */
  maybeAutoRebuildProfile: () => Promise<void>;

  /** SMP-2: the first-need prompt to install the embedding model. `null` when
   * nothing is being offered; "asking" while the two-button prompt shows,
   * "installing" while the download runs, "installed" for the one-time
   * confirmation once it finishes. */
  embedOffer: { stage: "asking" | "installing" | "installed"; progress?: api.DownloadProgress } | null;
  /** "Not now" is permanent (SMP-2b), not per-session — read once at bootstrap. */
  embedDeclined: boolean;
  /** Show the first-need prompt if no embedding model is set up and
   * wasn't already declined. Safe to call on every folder attach and memory
   * write (SMP-2b) — a no-op once it's already showing, installed, or
   * declined. */
  maybeOfferEmbed: () => Promise<void>;
  /** The same prompt because it was asked for ("Set up embedding"), so an
   * earlier "Not now" doesn't hold it back. */
  offerEmbed: () => void;
  /** What embeds now, for the lines that say it; `null` until looked up. */
  embedStatus: api.EmbedSetupStatus | null;
  refreshEmbedStatus: () => Promise<void>;
  acceptEmbedOffer: () => Promise<void>;
  declineEmbedOffer: () => Promise<void>;

  // the autopoietic layer (Phase 11)
  /** What the organism is doing right now, for the living mark (PRES-1). */
  presence: Presence;
  /** Conversations currently being reflected on — the rail shows them digesting
   * (PRES-2). In-memory only. */
  reflectingIds: string[];
  /** Conversations this session's reflection actually learned from (PRES-2). */
  digestedIds: string[];
  /** Run reflection over one conversation and surface what it learned (REF-3).
   * `learned` was written; `proposed` is waiting on the user. */
  reflectConversation: (
    conversationId: string
  ) => Promise<{ learned: number; proposed: number }>;
  /** Counts + health for the Self view (ORG-1). */
  vitality: api.Vitality | null;
  /** `WRK-21`: how the organization has grown: a point per change (the rings in Self), and
   * the changes I made on my own (the mark's fine layers). */
  orgGrowth: { moments: api.WayMoment[]; layers: number };
  lessons: api.Fact[];
  /** Active facts, for the new-chat line (`G11`): what was learned or corrected lately. */
  facts: api.Fact[];
  refreshSelf: () => Promise<void>;
  forgetLesson: (name: string) => Promise<void>;
  /** 7-day per-tool reliability for the running model; feeds the caution lines
   * the agent gets in its own prompt (HEAL-2). */
  toolHealth: api.ToolHealth[];
  refreshToolHealth: () => Promise<void>;
  /** A one-line notice from the watchdog (HEAL-1), or null. */
  healToast: string | null;
  dismissHealToast: () => void;
  /** Self-update (AUTOUPDATE_PLAN UPD-5). The live handle to the found update
   * stays in Rust; this is what the UI renders. */
  updateState: UpdateState;
  /** "Check when I start" — persisted as `updates.autocheck`, on by default. */
  updateAutoCheck: boolean;
  /** The one-time "there's a newer version of me" notice (UPD-UI-2). */
  updateToast: AppUpdateInfo | null;
  /** "I'm now version X" after an update has installed (UPD-UI-4). */
  updateReceiptToast: string | null;
  /** `manual` false is the quiet startup check: a failure there is not news. */
  checkForUpdates: (manual: boolean) => Promise<void>;
  startUpdateInstall: () => Promise<void>;
  /** "Not now": forget the offer until the next check. */
  declineUpdate: () => void;
  setUpdateAutoCheck: (on: boolean) => Promise<void>;
  dismissUpdateToast: () => void;
  dismissUpdateReceiptToast: () => void;
  /** Boot-time work: the arrival receipt, then (after `delayMs`, so it never
   * competes with first paint) the startup check and its once-per-version toast. */
  initUpdates: (delayMs?: number) => Promise<void>;
  /** `TTL-2`: a one-line notice that short-lived facts were let go. */
  expirySweptToast: string | null;
  dismissExpirySweptToast: () => void;
  /** `SUB-12`: a background agent finished after the turn that started it had
   * already ended. Announcement only — the report is in the Fleet card. */
  agentDoneToast: string | null;
  dismissAgentDoneToast: () => void;
  /** `GLD-2`: a one-line confession that a self-change was checked and put back. */
  goldenRevertedToast: string | null;
  dismissGoldenRevertedToast: () => void;
  /** `MAIL-3`: a receipt that a message actually left the machine at the
   * `auto` rung — there's no undo, so this is announcement only. */
  mailSentToast: string | null;
  dismissMailSentToast: () => void;
  /** The Health tab's Golden section (`GLD-UI-1`). */
  goldenStatus: api.GoldenStatus | null;
  /** Why the last check couldn't run (usually: no model loaded), or "". */
  goldenError: string;
  checkingGolden: boolean;
  checkGoldenNow: () => Promise<void>;
  /** Reflect automatically on leaving a conversation (setting `reflection.auto`). */
  autoReflect: boolean;
  setAutoReflect: (on: boolean) => Promise<void>;
  /** How much Poiesis may change without asking, per class (AUT-1). */
  autonomy: Record<string, string>;
  setAutonomy: (cls: string, rung: string) => Promise<void>;
  /** When this Poiesis first ran, for the growth narrative (PRES-3). */
  selfBorn: number | null;
  /** True once the first-run introduction has been answered (PRES-6). */
  selfIntroduced: boolean;
  dismissIntroduction: () => Promise<void>;
  /** Start a new workspace conversation from a saved procedure (RCP-UI-2). */
  startFromSkill: (skill: api.SkillView) => Promise<void>;
  /** `USE-UI-4`: a new chat that asks me to summarise one message of the Inbox. I
   * read it with `read_mail` as I do for any mail. `account` is named only when
   * the person has more than one. */
  askAboutMail: (from: string, subject: string, account?: string) => Promise<void>;

  // verify an answer (`USE-10`, `USE-UI-7`)
  /** What each checked answer found, by message id. */
  verifications: Record<string, VerifyEntry>;
  /** The chats whose kept checks were read. */
  verifyLoaded: Record<string, true>;
  loadVerifications: (conversationId: string) => Promise<void>;
  /** Check one answer of the open chat. Progress lands in `verifications`. */
  verifyMessage: (messageId: string) => Promise<void>;
  cancelVerify: () => void;
  /** "This is right" or "This is wrong" on one claim. */
  markClaim: (messageId: string, claimId: string, mark: "right" | "wrong") => Promise<void>;
  /** `SEE-1`, **Review this**: the slower model reads one marked sentence against its passages. */
  reviewClaim: (messageId: string, claimId: string) => Promise<void>;
  /** Ask for a corrected answer from what the check found. A new message: the
   * answer that was checked is never edited. */
  reviseFromVerification: (messageId: string) => Promise<void>;

  // Agent Skills (SKL): discovered skills, for the system-prompt disclosure,
  // the Composer's `/` drop-up, and the Skills settings tab.
  skills: api.SkillView[];
  refreshSkills: () => Promise<void>;
  setSkillEnabled: (source: string, name: string, enabled: boolean) => Promise<void>;
  forgetSkill: (name: string) => Promise<void>;

  // scheduled jobs (SCH): the quiet night shift
  scheduledJobs: api.ScheduledJob[];
  /** The job currently in the one run slot (SCH-1), if any. */
  runningJob: api.RunningJob | null;
  /** The most recent nightly first-person summary (SCH-UI-1), if one exists. */
  digest: api.Digest | null;
  refreshScheduler: () => Promise<void>;
  createScheduledJob: (input: api.ScheduledJobInput) => Promise<void>;
  updateScheduledJob: (id: string, input: api.ScheduledJobInput) => Promise<void>;
  deleteScheduledJob: (id: string) => Promise<void>;
  /** SCH-UI-3's "Run now". Resolves with the job's short result summary. */
  runScheduledJobNow: (id: string) => Promise<string>;
  /** SCH-UI-4's Stop, for the job currently occupying the run slot. */
  stopScheduledJob: () => Promise<void>;
  /** Mark the digest read (SCH-UI-2) — clears the mark's slow pulse. */
  dismissDigest: () => Promise<void>;
  /** A task being made out of an open chat ("Schedule this" in the Workbench).
   * Handed to the Tasks section, which opens its editor prefilled. Held in the
   * store rather than passed as a route param because the two surfaces are in
   * different columns of the app shell with no router between them. */
  taskDraft: TaskDraft | null;
  scheduleConversation: (conversationId: string) => void;
  clearTaskDraft: () => void;

  // context homeostasis (CTX)
  /** Context window of the current model, for the composer meter. */
  contextBudget: number;
  /** Summarize older turns instead of hard-dropping them (setting `context.autocompact`). */
  autoCompact: boolean;
  setAutoCompact: (on: boolean) => Promise<void>;
  refreshContextBudget: () => Promise<void>;

  // library / all artifacts
  allArtifacts: api.Artifact[];
  refreshAllArtifacts: () => Promise<void>;
  viewArtifact: (artifact: api.Artifact) => Promise<void>;
  /** A user-attached image doesn't always have an artifact behind it — a
   * pasted screenshot never does — so `STR-3`'s thumbnail click opens a plain
   * full-size lightbox instead of routing through the Workbench viewer. */
  imageLightbox: { path?: string; dataUri?: string; alt?: string } | null;
  viewArtifactByPath: (path: string, dataUri?: string, alt?: string) => void;
  closeImageLightbox: () => void;

  bootstrap: () => Promise<void>;
  setActiveConversation: (id: string) => Promise<void>;
  newConversation: () => Promise<void>;
  /** `START-1`: the Start page is what shows while no chat is open. This leaves the open one. */
  openStart: () => void;
  /** A new chat for what was sent from the Start page: on the model picked there, and in the
   * project marked there. */
  beginChat: () => Promise<void>;
  startProjectId: string | null;
  setStartProject: (id: string | null) => void;
  /** `SHL-24`: shows a conversation — the Rail's "select a chat" path. A chat
   * is a destination, not a tab: one is live at a time, and picking another
   * goes there rather than adding to a list. Any item open over the sidebar
   * loses focus, since what you pressed was the conversation. */
  openSession: (id: string) => Promise<void>;
  /** `HRN-UI-5`: "Try again". Replaces an answer: your message and what followed
   * are removed and the message is sent again. Asks first when files changed. */
  retryAnswer: (messageId: string) => Promise<void>;
  /** `HRN-UI-5`: **Try again** and **Edit** on one of your messages. It and what
   * followed are removed from this chat, then it is sent again, as `text` when
   * you changed it. Asks first when more than the one answer would be lost, or
   * files changed. */
  retryTurn: (messageId: string, text?: string) => Promise<void>;
  /** `UCM-2`: **Fork** on an answer: a new chat holding this one up to it. */
  forkAt: (messageId: string) => Promise<void>;
  /** `HRN-UI-5`: continue the last run instead of starting over, with its tool
   * results intact. */
  resumeLastRun: () => Promise<void>;
  /** `TEAM-18`: a reply nobody asked for, from a member of the team that leads the chat. */
  startUnaskedReply: (convId: string, role: string, nudge: string) => Promise<void>;
  /** `UCM-2`: show a branch `/fork` just made and make it the live chat. */
  openSessionFromFork: (conversation: api.DbConversation) => Promise<void>;
  /** `UCM-3`: summarise the older turns now, keeping `focus` in particular.
   * Resolves with a sentence for the user when it could not, else `null`. */
  compactNow: (conversationId: string, focus?: string) => Promise<string | null>;
  renameConversation: (id: string, title: string) => Promise<void>;
  deleteConversation: (id: string) => Promise<void>;
  sendMessage: (text: string, attachments?: Attachment[], opts?: SendOptions) => Promise<void>;
  /** Send a structured block interaction as a new turn (Generative UI, Phase B). */
  sendBlockAction: (
    blockId: string,
    humanText: string,
    payload: Record<string, unknown>
  ) => Promise<void>;
  /** Persist a block's local interaction state (filters, sort, unsent edits). */
  setBlockState: (blockId: string, state: unknown) => void;

  /** The live agent-composed interface per conversation (render_ui). One
   * surface per conversation; `data` is the UINode tree, `state` the user's
   * bound values. */
  surfaces: Record<string, BlockView | undefined>;
  /** `BRW-UI-1`: the live browsing session per conversation, if one is open.
   * Absent (not just empty) means no session — the panel only shows while
   * one is live. */
  browserSessions: Record<string, api.BrowserPanelState | undefined>;
  /** `CU-UI-4`: the Desktop panel of each chat that used the desktop. */
  desktopSessions: Record<string, api.DesktopPanelState | undefined>;
  refreshDesktopSession: (conversationId: string) => Promise<void>;
  /** `CU-UI-6`: the app I am working in on the desktop right now, or `null`. */
  desktopApp: string | null;
  /** "Stop browsing" — drops the session and marks the panel closed, so it
   * says "I closed the page." instead of vanishing mid-sentence. */
  stopBrowsing: (conversationId: string) => Promise<void>;
  /** Clear a closed panel away once the user has read it. */
  dismissBrowserPanel: (conversationId: string) => void;
  /** Re-read the live session from the backend — on reload, and after a
   * conversation switch, the store knows nothing but Chrome may still be up. */
  refreshBrowserSession: (conversationId: string) => Promise<void>;
  /** Persist the surface's bound state (inputs, choices, toggles) — local-only,
   * no model turn; the state rides along with the next action or message. */
  setSurfaceState: (state: Record<string, unknown>) => void;
  /** A surface `action` node was activated: send a turn carrying the action,
   * its payload, and all bound state. */
  sendSurfaceAction: (humanText: string, payload: Record<string, unknown>) => Promise<void>;
  /** `PAR-7`: stops one chat's run: the one named, else the one on screen. */
  stopGenerating: (convId?: string) => void;
  setSystemPrompt: (prompt: string) => Promise<void>;

  /** Durable per-conversation session state (Generative UI, Phase C). */
  sessionState: Record<string, Record<string, unknown>>;
  clearSessionStateKey: (key: string) => void;

  /** Workspace mode (W2): block interactions queued locally instead of each
   * spending a model turn; drained into the next real user message. */
  pendingActions: Record<string, string[]>;

  // permission consent (§5.4.4)
  pendingPermissions: api.PermissionRequest[];
  resolvePermission: (id: string, decision: api.Decision) => Promise<void>;

  // ---- Workbench (right dock): the working folder and this chat's artifacts ----
  //
  // Files and artifacts are two origins of one idea — stuff the agent made or
  // touched — so they share one panel, one tree and one viewer. Artifacts live
  // in the DB until the user saves one into the folder, at which point it
  // promotes to a real file and leaves "Made in this chat".

  artifacts: Record<string, api.Artifact[]>;
  /** Is the dock showing? Persisted across restarts. */
  dockOpen: boolean;
  toggleDock: () => void;
  setDockOpen: (open: boolean) => void;
  /** `WRK-15`: show how I am organised: the Workbench's Coordination view, open. */
  openOrganization: () => void;
  /** What the viewer is showing, file or artifact. Mirrors whichever entry in
   * `itemTabs` is active (`SHL-10`/`SHL-22`) — every existing reader of
   * `selected` (`Viewer`, `Tree`, `Artifacts`) keeps working unchanged. */
  selected: WorkbenchSelection | null;
  /** Opens a file or artifact and focuses it. Kept as the one call every
   * existing site (`Tree`, `Artifacts`, timeline chips, "recent changes")
   * already uses; it opens an item tab. Passing `null` closes whichever item
   * tab is active. */
  selectNode: (selection: WorkbenchSelection | null) => void;
  /** Open a specific artifact as a tab — from a timeline chip or a document
   * block. */
  openArtifact: (artifactId: string) => void;
  /** `SHL-24`/`SHL-27`: single things picked out of the right sidebar — a
   * file, an artifact, one child agent, one patch. They open as tabs in the
   * header and fill the conversation's own column, which is the widest surface
   * the shell has. The conversation is the first tab in that strip, so it is
   * never more than a click away and never has to share the width. */
  itemTabs: ItemRef[];
  /** The key (`"<kind>:<id>"`) of the focused item tab, or `null` when the
   * conversation itself is what's showing. */
  activeItemId: string | null;
  /** Opens (or focuses) an item tab. Only ever called for something the user
   * did — the agent moves `dockView`, never a tab (`SHL-23`). */
  openItem: (ref: ItemRef) => void;
  /** Closes an item tab, by its key. Closing the active one focuses its
   * neighbour; with none left, the sidebar's overview shows again. */
  closeItem: (id: string) => void;
  /** The tab with unsaved changes whose closing waits for an answer (`UnsavedClose`). */
  closingDirty: string | null;
  /** `EDT-1`: absolute paths of file tabs whose editor holds edits that are
   * not on disk. Only the flag lives here — the text stays in the Monaco
   * model, which is the only copy that can be edited — because this is state
   * *other* components need: the strip draws a dot from it, and `closeItem`
   * refuses to throw a buffer away without asking. */
  unsavedFiles: Record<string, true>;
  setUnsaved: (path: string, unsaved: boolean) => void;
  /** Which overview the right sidebar shows (`SHL-21`). Persisted with the
   * tab set. A value the current chat cannot show (Files with no folder)
   * falls back in the dock itself rather than being rewritten here. */
  dockView: DockView;
  /** `SHL-23`: the agent may move this, and it is all the agent may move. It
   * names a section of the right sidebar, and nothing in the sidebar can
   * change what the main column is showing — the trust rule is a fact of the
   * layout rather than something this setter has to enforce. */
  setDockView: (view: DockView) => void;
  /** Dock width in px, set by dragging its edge. Persisted across restarts. */
  dockWidth: number;
  setDockWidth: (px: number) => void;
  /** True while the divider is being dragged, so the shell drops its easing. */
  dockDragging: boolean;
  setDockDragging: (dragging: boolean) => void;
  /** The left rail's width in px, set by dragging its edge. Persisted across restarts. */
  railWidth: number;
  setRailWidth: (px: number) => void;
  /** True while the rail's edge is dragged, so the shell drops its easing. */
  railDragging: boolean;
  setRailDragging: (dragging: boolean) => void;
  /** What the Rail's chats are grouped by; kept across restarts. */
  railGroup: RailGroup;
  setRailGroup: (group: RailGroup) => void;
  /** The funnel's filters besides "Led by" (`leaderFilter`); not kept across restarts. */
  railFilters: RailFilters;
  setRailFilters: (patch: Partial<RailFilters>) => void;
  /** Every filter off, "Led by" included. */
  clearRailFilters: () => void;
  /** `SHL-27`: show the conversation again without closing anything — what the
   * session tab does. Distinct from `closeItem`: the tabs stay, and coming
   * back to one costs a click rather than reopening it. */
  showConversation: () => void;
  showHidden: boolean;
  toggleShowHidden: () => void;

  /** Lazily-loaded directory children, keyed by absolute path. */
  folderTree: Record<string, api.FileNode[]>;
  expandedDirs: string[];
  toggleDir: (path: string) => Promise<void>;
  /** Paths the agent changed this session → when, for the tree's `●` marker. */
  touchedFiles: Record<string, number>;
  /** Reversible operations for the "Recent changes" strip. */
  trash: api.TrashEntry[];
  /** Why the last folder attach was refused, shown inline. */
  folderError: string | null;

  /** IDX-UI-1: the attached folder's index status. `null` = no folder
   * attached, or it's never been read ("I haven't read this folder yet"). */
  indexState: api.IndexRootView | null;
  /** Live counting line while a build runs (IDX-7); cleared when it ends. */
  indexProgress: api.IndexProgress | null;
  /** Set on a failed build; cleared on the next attempt. */
  indexError: string | null;
  /** SMP-4c: whether folder reading has already explained itself once. Until
   * it has, the reading line carries a one-sentence "what this is". */
  indexExplained: boolean;
  refreshIndexStatus: () => Promise<void>;
  /** SMP-4a: start reading a freshly attached folder, unless it was read
   * before or the user stopped it (SMP-4d). Silent when it decides not to. */
  maybeAutoIndex: () => Promise<void>;
  buildFolderIndex: () => Promise<void>;
  cancelFolderIndex: () => Promise<void>;
  /** "Read my folders again" after a model switch (`EMR-6b`). */
  rereadFolders: (paths: string[]) => Promise<void>;
  forgetFolderIndex: (path: string) => Promise<void>;

  /** `PHS-UI-1`: the last "Find duplicates" scan's groups, the folder it
   * scanned, and any error — `null` groups means no scan has run yet. */
  duplicateGroups: api.DuplicateGroup[] | null;
  duplicateScanPath: string | null;
  duplicatesLoading: boolean;
  duplicatesError: string | null;
  findDuplicatesIn: (path: string) => Promise<void>;
  /** Trash every file in the group except `keep` — the existing trash path,
   * so `RecentChanges.tsx` can undo it. */
  keepDuplicate: (group: api.DuplicateGroup, keep: string) => Promise<void>;
  dismissDuplicates: () => void;

  /** `PRJ-1`: every project that is not archived, newest activity first. */
  projects: Project[];
  refreshProjects: () => Promise<void>;
  /** `PRJ-UI-4`: which project the `project` route is showing. */
  activeProjectId: string | null;
  /** `PRJ-3` explicit create: a folderless project, opened in its own view so
   * the first thing you do is name it and say what it is (`PRJ-UI-1a`). */
  newProject: () => Promise<void>;
  /** Open a project: focus its most recent session, or start one. */
  openProject: (projectId: string) => Promise<void>;
  /** `PRJ-UI-4`: open the project's own view as a route tab. */
  openProjectView: (projectId: string) => void;
  renameProject: (projectId: string, name: string) => Promise<void>;
  /** `PRJ-7`: the instructions every session in this project carries. */
  setProjectInstructions: (projectId: string, instructions: string) => Promise<void>;
  /** `PRJ-3a`: give the project a working folder, or with `null` take it away.
   * Removing it leaves the project and every one of its sessions in place. */
  setProjectFolder: (projectId: string, pick: boolean) => Promise<void>;
  /** `PRJ-9`: put a session in a project, or with `null` take it out. */
  moveSessionToProject: (conversationId: string, projectId: string | null) => Promise<void>;
  /** Hide the project and its sessions. Nothing on disk is touched. */
  archiveProject: (projectId: string) => Promise<void>;
  /** `PRJ-UI-1`: which project rows are expanded to show their sessions. */
  expandedProjects: string[];
  toggleProjectExpanded: (projectId: string) => void;

  attachFolder: () => Promise<void>;
  detachFolder: () => Promise<void>;
  setFolderTrust: (trust: FolderTrust) => Promise<void>;
  /** `RTE-5`: keep external agent apps out of (or let them back into) one chat. */
  setEnginesOff: (conversationId: string, off: boolean) => Promise<void>;
  /** `CU-5`: let me use the desktop in one chat, or stop. */
  setDesktopOn: (conversationId: string, on: boolean) => Promise<void>;
  /** `WRK-3`: the presets the `/style` menu and the chip draw. */
  presets: api.PresetView[];
  loadPresets: () => Promise<void>;
  /** `WRK-17`: the dialog that makes a preset of your own, or renames one. */
  presetDialog: PresetDialogRequest | null;
  openPresetDialog: (req: PresetDialogRequest) => void;
  closePresetDialog: () => void;
  /** How one chat works from its next message on. `null` is Ad hoc. */
  setConversationStyle: (conversationId: string, preset: string | null) => Promise<void>;
  /** Reload one directory's children, or the whole tree when omitted. */
  refreshTree: (path?: string) => Promise<void>;
  refreshTrash: () => Promise<void>;
  undoFileOp: (id: string) => Promise<void>;
  /** `PRJ-UI-3`: each conversation's change set — the files the agent changed
   * since the last "Keep all", as patches. Keyed by conversation, because the
   * strip is global and a file tab's dot reads its own chat's set. */
  changeSets: Record<string, api.ChangeSet>;
  refreshChanges: (conversationId?: string) => Promise<void>;
  /** `OVR-5`: the control center's cards by chat, as last read from what the sessions saved. */
  board: Record<string, api.BoardCard>;
  refreshBoard: () => Promise<void>;
  /** `OVR-9`: the person's words for any chat: an answer to what it asks, a steer while it works,
   * else its next message. The sentence why not, or null when it was taken. */
  tellChat: (convId: string, text: string) => Promise<string | null>;
  /** `OVR-8`: "Go ahead" on the plan a chat waits with. */
  goAhead: (convId: string) => Promise<string | null>;
  /** `OVR-10`: a new chat started from the control center, which stays on screen, as does the
   * open chat behind it. It belongs to no project. `why` when it could not start. */
  startFromBoard: (text: string) => Promise<{ convId: string; why: string | null }>;
  /** `OVR-7`: "Looks good": keep the changes (not for a run that failed) and take it off the list. */
  settleChat: (convId: string, keep: boolean) => Promise<void>;
  /** `OVR-2`: add what the chat's helpers have made to its artifacts, once those are loaded. */
  refreshHelperArtifacts: (conversationId: string) => Promise<void>;
  undoChanges: (conversationId: string, path?: string) => Promise<void>;
  keepChanges: (conversationId: string) => Promise<void>;
  /** The file the Changes sub-view should scroll to, set by a tab's dirty dot. */
  changesFocus: string | null;
  focusChange: (conversationId: string, path: string) => void;
  /** `COD-UI-1`: each project's detected card and execution settings. */
  projectCards: Record<string, api.ProjectCardView | null>;
  refreshProjectCard: (projectId: string, redetect?: boolean) => Promise<void>;
  setProjectExecPolicy: (projectId: string, policy: api.ExecPolicy | "inherit") => Promise<void>;
  setProjectTaskAllowed: (projectId: string, task: string, allowed: boolean) => Promise<void>;
  setProjectCommands: (projectId: string, runCommand: boolean, forget?: string) => Promise<void>;
  saveArtifactToFolder: (artifactId: string, dest: string) => Promise<void>;
  /** Hand a file to the OS — open it, or show it in the file manager. */
  openInSystem: (path: string) => Promise<void>;
  revealInSystem: (path: string) => Promise<void>;
}

function applyMode(mode: Mode) {
  document.documentElement.setAttribute("data-mode", mode);
}

/** Reading-size choices for the serif reading column (§5.5). */
export const READING_SCALES = [
  { label: "Smaller", value: 0.85 },
  { label: "Small", value: 0.92 },
  { label: "Standard", value: 1 },
  { label: "Large", value: 1.15 },
  { label: "Larger", value: 1.3 },
];

/** Faces for chat messages (yours and the agent's). All self-hosted and
 * open-licensed (OFL), so they work offline like the rest of the type. */
export const MESSAGE_FONTS = [
  { id: "inter", label: "Inter", kind: "Sans", stack: "var(--font-sans)" },
  {
    id: "atkinson",
    label: "Atkinson Hyperlegible",
    kind: "Sans",
    stack: '"Atkinson Hyperlegible", var(--font-sans)',
  },
  { id: "newsreader", label: "Newsreader", kind: "Serif", stack: "var(--font-serif)" },
  {
    id: "literata",
    label: "Literata",
    kind: "Serif",
    stack: '"Literata Variable", Georgia, serif',
  },
  {
    id: "source-serif",
    label: "Source Serif",
    kind: "Serif",
    stack: '"Source Serif 4 Variable", Georgia, serif',
  },
  {
    id: "iosevka-aile",
    label: "Iosevka Aile",
    kind: "Sans",
    stack: '"Iosevka Aile", var(--font-sans)',
  },
  {
    id: "iosevka-etoile",
    label: "Iosevka Etoile",
    kind: "Serif",
    stack: '"Iosevka Etoile", Georgia, serif',
  },
  {
    id: "iosevka",
    label: "Iosevka",
    kind: "Mono",
    stack: '"Iosevka", var(--font-mono)',
  },
] as const;

function applyMessageFont(id: string) {
  const font = MESSAGE_FONTS.find((f) => f.id === id) ?? MESSAGE_FONTS[0];
  document.documentElement.style.setProperty("--font-message", font.stack);
}

/** How wide the message column and the composer under it are. Narrow is the
 * original width. `px` is what CSS reads as `--chat-width`. */
export const CHAT_WIDTHS = [
  { id: "narrow", label: "Narrow", px: 700 },
  { id: "medium", label: "Medium", px: 860 },
  { id: "wide", label: "Wide", px: 1040 },
] as const;

function applyChatWidth(id: string) {
  const w = CHAT_WIDTHS.find((c) => c.id === id) ?? CHAT_WIDTHS[0];
  const root = document.documentElement;
  root.style.setProperty("--chat-width", `${w.px}px`);
}

function applyReadingScale(scale: number) {
  document.documentElement.style.setProperty("--reading-scale", String(scale));
}

const PROVIDER_LABELS: Record<string, string> = {
  openai: "OpenAI",
  openrouter: "OpenRouter",
  anthropic: "Anthropic",
  chatgpt: "ChatGPT plan",
};

function localToModels(lib: api.ModelEntry[]): Model[] {
  return lib.map((e) => ({
    id: e.id,
    name: e.name,
    provenance: "local",
    meta: e.quant ?? undefined,
    vision: e.vision,
    available: true,
    tier: e.tier,
    autoTier: e.auto_tier,
    tierSet: e.tier_set ?? null,
    window: e.window,
    autoWindow: e.auto_window,
    windowSet: e.window_set ?? null,
    trainedCtx: e.trained_ctx ?? undefined,
    tools: e.tools,
  }));
}

function cloudToModels(cm: api.CloudModel[]): Model[] {
  return cm.map((m) => ({
    id: `cloud:${m.id}`,
    name: m.name,
    provenance: "cloud",
    meta: PROVIDER_LABELS[m.provider] ?? m.provider,
    vision: m.vision,
    tools: m.tools,
    available: true,
    provider: m.provider,
    cloudModel: m.model,
    score: m.score ?? undefined,
    promptPerMtok: m.prompt_per_mtok ?? undefined,
    outputPerMtok: m.output_per_mtok ?? undefined,
    tier: m.tier,
    autoTier: m.auto_tier,
    tierSet: m.tier_set ?? null,
    window: m.window ?? undefined,
  }));
}

function endpointToModels(ems: api.EndpointModel[]): Model[] {
  return ems.map((m) => ({
    id: m.id,
    name: m.name,
    // Runs on a server the user already has going on their own machine (or
    // one they've pointed at), so this counts as "on this device" for
    // filtering purposes even though it's routed like a cloud model.
    provenance: "endpoint",
    meta: m.endpoint_label,
    vision: m.vision,
    tools: m.tools,
    ctxSize: m.ctx_size,
    available: true,
    provider: m.endpoint_id,
    endpointId: m.endpoint_id,
    endpointLabel: m.endpoint_label,
    cloudModel: m.model,
    tier: m.tier,
    autoTier: m.auto_tier,
    tierSet: m.tier_set ?? null,
    window: m.window ?? undefined,
  }));
}

function mediaToModels(media: api.MediaModel[]): Model[] {
  return media.map((m) => ({
    id: m.id,
    name: m.name,
    // A hosted media backend leaves the machine exactly like a hosted chat
    // model does; the local one doesn't. Same dot, same meaning, no special case.
    provenance: m.backend_id === "local" ? "local" : "cloud",
    meta: `${m.modality} · ${m.backend_label}`,
    available: true,
    modality: m.modality,
    backendId: m.backend_id,
    backendLabel: m.backend_label,
    priceLabel: m.price_label ?? undefined,
    supportsEdit: m.supports_edit,
    supportedAspectRatios: m.supported_aspect_ratios,
    supportedResolutions: m.supported_resolutions,
    maxDurationSecs: m.max_duration_secs ?? undefined,
  }));
}

function composeModels(
  lib: api.ModelEntry[],
  cloud: api.CloudModel[],
  media: api.MediaModel[] = [],
  endpoints: api.EndpointModel[] = []
): Model[] {
  return [...localToModels(lib), ...endpointToModels(endpoints), ...cloudToModels(cloud), ...mediaToModels(media)];
}

/** Keep the selection pointing at something that still exists.
 *
 * Models disappear underneath us — an image checkpoint deleted on the Models
 * screen, a provider key removed, an engine uninstalled. A `selectedModelId`
 * left naming one of those resolves to an arbitrary fallback in the picker
 * while the id actually sent to the backend names nothing, so every refresher
 * that recomposes `models` has to re-settle the selection through here. */
function reconcileSelection(
  models: Model[],
  libraryModels: api.ModelEntry[],
  s: Pick<AppState, "selectedModelId" | "lastChatModelId" | "modelPrefs" | "selectionSettled" | "modelNoticeFor">
): Partial<AppState> {
  // `MOD-3`: the default (any source), then the next available favorite,
  // then the library's marked model, then any chat model — never silently
  // land on a media model, which would change what pressing send does.
  const resolved = resolveChatModel(models, libraryModels, s.modelPrefs);
  const fallback = resolved.id;
  const patch: Partial<AppState> = {};
  // Before every source has answered, keep following the preference rather
  // than holding whatever happened to load first.
  const unsettled = !s.selectionSettled;
  if ((unsettled || !models.some((m) => m.id === s.selectedModelId)) && fallback) {
    patch.selectedModelId = fallback;
  }
  if ((unsettled || !models.some((m) => m.id === s.lastChatModelId)) && fallback) {
    patch.lastChatModelId = fallback;
  }
  // Say so once when the default had to be skipped — but only after startup
  // settles, since a cloud default is "missing" until its list arrives.
  if (!unsettled && patch.selectedModelId && resolved.skippedDefault && s.modelNoticeFor !== resolved.skippedDefault) {
    patch.modelNotice = skippedNotice(s.modelPrefs, resolved, models);
    patch.modelNoticeFor = resolved.skippedDefault;
  }
  return patch;
}

/** `MOD-3`: a new chat opens on the default chat model, or the next available
 * favorite when the default can't be used (saying so once). Existing chats
 * keep whatever they were using. */
function openOnPreferredModel(get: () => AppState, set: (p: Partial<AppState>) => void) {
  const s = get();
  const resolved = resolveChatModel(s.models, s.libraryModels, s.modelPrefs);
  if (!resolved.id) return;
  if (resolved.skippedDefault && s.modelNoticeFor !== resolved.skippedDefault) {
    set({
      modelNotice: skippedNotice(s.modelPrefs, resolved, s.models),
      modelNoticeFor: resolved.skippedDefault,
    });
  }
  if (resolved.id !== s.selectedModelId) s.selectModel(resolved.id);
}

/** `OVR-9`: a chat's messages, read once, for a turn written to it without opening it. False when
 * they could not be read: a turn written then would look like the chat's first. */
async function loadMessagesOf(set: StoreSet, get: () => AppState, convId: string): Promise<boolean> {
  const conv = get().conversations.find((c) => c.id === convId);
  if (!conv || conv.messages.length || !api.inTauri()) return true;
  const rows = await api.listMessages(convId).catch(() => null);
  if (!rows) return false;
  set((s) => ({
    conversations: s.conversations.map((c) =>
      c.id === convId && !c.messages.length ? { ...c, messages: rows.map(toMessage) } : c
    ),
  }));
  return true;
}

/** `OVR-9`: send to a chat and hear at once whether it was taken: null, or the sentence why not.
 * The turn is long and goes on by itself. */
function sendTo(get: () => AppState, convId: string, text: string, opts: SendOptions = {}): Promise<string | null> {
  const s = get();
  const conv = s.conversations.find((c) => c.id === convId);
  if (!conv) return Promise.resolve("That chat is gone.");
  if (!chatModelOf(s, conv)) return Promise.resolve("There is no model to answer with. Open Models and choose one.");
  return new Promise((resolve) => {
    // What ends without saying so was not taken; after `taken` the later word counts for nothing.
    s.sendMessage(text, [], { ...opts, to: convId, taken: resolve }).then(
      () => resolve("It cannot take this now. Send it again in a moment."),
      (e) => resolve(String(e))
    );
  });
}

/** The model a chat goes on with: its own, its persona's, the one its last answer used, else
 * the default. */
function chatModelOf(s: AppState, conv: Conversation | undefined): string | undefined {
  if (!conv) return undefined;
  const chat = (id: string | null | undefined) => s.models.find((m) => m.id === id && isChatModel(m))?.id;
  const last = conv.modelId ? undefined : [...conv.messages].reverse().find((m) => m.role === "assistant" && m.model);
  const used = s.models.find((m) => m.name === last?.model?.name && m.provenance === last.model.provenance);
  return (
    chat(conv.modelId) ??
    chat(s.personas.find((p) => p.id === conv.personaId)?.model_id) ??
    chat(used?.id) ??
    resolveChatModel(s.models, s.libraryModels, s.modelPrefs).id ??
    undefined
  );
}

/** `PICK-3`: the model the open chat goes on with: its own, its persona's, the one its
 * last answer used, else the default. Nothing is loaded here; a send starts the engine. */
function applyChatModel(get: () => AppState, set: StoreSet) {
  const s = get();
  const conv = s.conversations.find((c) => c.id === s.activeConversationId);
  if (!conv) return;
  const id = chatModelOf(s, conv);
  if (!id || id === s.selectedModelId) return;
  set(() => ({ selectedModelId: id, lastChatModelId: id }));
  s.refreshContextBudget();
  s.refreshMemoryContext();
  s.refreshToolHealth();
}

/** Write every model-preference setting. Small, and it keeps the stored
 * record whole rather than half-updated. */
function persistPrefs(prefs: ModelPrefs) {
  if (!api.inTauri()) return;
  const writes: [string, string][] = [
    [PREF_KEYS.defaultChat, prefs.defaults.chat ?? ""],
    [PREF_KEYS.defaultImage, prefs.defaults.image ?? ""],
    [PREF_KEYS.favChat, JSON.stringify(prefs.favorites.chat)],
    [PREF_KEYS.favMedia, JSON.stringify(prefs.favorites.media)],
    [PREF_KEYS.labels, JSON.stringify(prefs.labels)],
    [PREF_KEYS.autoSince, prefs.auto.since ? String(prefs.auto.since) : ""],
    [PREF_KEYS.autoQuick, prefs.auto.quick ?? ""],
    [PREF_KEYS.autoDeep, prefs.auto.deep ?? ""],
  ];
  for (const [k, v] of writes) api.setSetting(k, v).catch(() => {});
}

/**
 * In-flight engine load, shared so concurrent/repeat requests for the same
 * model reuse one load instead of spawning multiple `llama-server` processes
 * (e.g. React StrictMode double-invokes, or selecting then immediately sending).
 */
let inflightLoad: { id: string; promise: Promise<void> } | null = null;

/** The helper runs read back from the database, hung off the turn that started them. Opening a chat
 * reads its messages and its runs at the same time, and the runs can land first: then the messages
 * that come after must pick them up, or the Fleet card and a team's Coordination view (which finds
 * the task's posts through these runs) would be empty after a reload. */
export function withSubRuns(messages: Message[], subRuns: Record<string, SubRun>): Message[] {
  const byMessage: Record<string, string[]> = {};
  for (const r of Object.values(subRuns)) if (r.parentMessageId) (byMessage[r.parentMessageId] ??= []).push(r.runId);
  return messages.map((m) => {
    const mine = byMessage[m.id];
    if (!mine) return m;
    const ids = [...new Set([...(m.subRunIds ?? []), ...mine])];
    return ids.length === m.subRunIds?.length ? m : { ...m, subRunIds: ids };
  });
}

/** `SEE-2`: a turn's quick decisions live in memory only, so a chat read again from the
 * database keeps the ones this session already had: switching away and back must not take
 * the receipt off an answer. */
export function keepThoughts(before: Message[], loaded: Message[]): Message[] {
  const kept = new Map(before.filter((m) => m.thought || m.autoPick || m.autoOffer).map((m) => [m.id, m]));
  if (kept.size === 0) return loaded;
  return loaded.map((m) => {
    const had = kept.get(m.id);
    return had ? { ...m, thought: m.thought ?? had.thought, autoPick: had.autoPick, autoOffer: had.autoOffer } : m;
  });
}

/** A turn that is still running is whole only in memory: Rust writes its row's text, steps
 * and plan when the run ends. A chat read again meanwhile keeps the turn as it is on
 * screen, so it does not look finished and empty. */
export function keepLive(before: Message[], loaded: Message[]): Message[] {
  const live = new Map(before.filter((m) => m.streaming).map((m) => [m.id, m]));
  if (live.size === 0) return loaded;
  return loaded.map((m) => live.get(m.id) ?? m);
}

function toMessage(m: api.DbMessage): Message {
  return {
    id: m.id,
    role: m.role,
    text: m.content,
    model: m.model_name
      ? { name: m.model_name, provenance: (m.model_provenance ?? "local") as Provenance }
      : undefined,
    steps: api.parseSteps(m.steps_json),
    // `PLN-UI-5`: a plan that vanished on reload was never state, it was
    // decoration — so it comes back with the timeline it belongs to.
    plan: api.parsePlan(m.plan_json),
    // A turn that stopped short keeps saying so across a reload — the mark is
    // about the answer's completeness, not about this session.
    stopReason: m.stop_reason && m.stop_reason !== "completed" ? m.stop_reason : undefined,
    spoken: m.spoken ? true : undefined,
    author: m.author ?? undefined,
    addressed: m.addressed ?? undefined,
    unspoken: api.parseUnspoken(m.steps_json),
    attachments: m.attachments?.length
      ? m.attachments.map((a) => ({
          id: a.id,
          kind: (a.kind === "pdf" ? "pdf" : a.kind === "video" ? "video" : "image") as Attachment["kind"],
          name: a.name,
          path: a.path,
          // Dimensions aren't stored here — `ChatMedia` reads them off the
          // artifact's metadata, which is the one place they're recorded.
          artifactId: a.artifact_id ?? undefined,
        }))
      : undefined,
    createdAt: m.created_at,
  };
}

function toBlockView(b: api.DbBlock): BlockView {
  return {
    id: b.id,
    kind: b.kind as BlockView["kind"],
    title: b.title,
    data: safeParse(b.data_json),
    state: b.state_json ? safeParse(b.state_json) : undefined,
    messageId: b.message_id,
  };
}

/** A copy of `map` without `key`; the same object when there is nothing to drop,
 * so a selector over it does not see a change. */
function withoutKey<T>(map: Record<string, T>, key: string | null | undefined): Record<string, T> {
  if (!key || !(key in map)) return map;
  const next = { ...map };
  delete next[key];
  return next;
}

function safeParse(json: string): unknown {
  try {
    return JSON.parse(json);
  } catch {
    return {};
  }
}

function toConversation(c: api.DbConversation): Conversation {
  return {
    id: c.id,
    title: c.title,
    modelId: c.model_id,
    updatedAt: c.updated_at,
    messages: [],
    personaId: c.persona_id,
    overrides: parseOverrides(c.overrides_json),
    workspace: c.workspace,
    summary: c.summary,
    summaryUptoMessageId: c.summary_upto_message_id,
    reflectedAt: c.reflected_at,
    folderPath: c.folder_path,
    folderTrust: (c.folder_trust as FolderTrust) ?? "confirm",
    parentConversationId: c.parent_conversation_id,
    projectId: c.project_id ?? null,
    enginesOff: c.engines_off ?? false,
    desktopOn: c.desktop_on ?? false,
    style: c.style ?? null,
    leader: c.leader ?? null,
    remoteSender: c.remote_sender ?? null,
    remoteTransport: c.remote_transport ?? null,
  };
}

/** `PRJ-1`: the backend row, in the frontend's shape. */
export function toProject(p: api.DbProject): Project {
  return {
    id: p.id,
    name: p.name,
    rootPath: p.root_path,
    instructions: p.instructions,
    trust: (p.trust as FolderTrust) ?? "confirm",
    execPolicy: (p.exec_policy as Project["execPolicy"]) ?? "ask",
    cardJson: p.card_json,
    tabsJson: p.tabs_json,
    archived: p.archived,
    updatedAt: p.updated_at,
  };
}

/** Read the optional `{temperature}` param a persona carries in its params_json. */
export function personaTemperature(p: api.Persona | undefined): number | undefined {
  if (!p?.params_json) return undefined;
  try {
    const v = JSON.parse(p.params_json) as { temperature?: number };
    return typeof v.temperature === "number" ? v.temperature : undefined;
  } catch {
    return undefined;
  }
}

function parseOverrides(json: string | null): Conversation["overrides"] {
  if (!json) return undefined;
  try {
    const v = JSON.parse(json) as { temperature?: number };
    return typeof v.temperature === "number" ? { temperature: v.temperature } : undefined;
  } catch {
    return undefined;
  }
}

function serializeOverrides(overrides: Conversation["overrides"]): string | null {
  return overrides && typeof overrides.temperature === "number"
    ? JSON.stringify({ temperature: overrides.temperature })
    : null;
}

/** `bootstrap` has begun. Module state, not store state: it must hold from the first line of the first call. */
let bootStarted = false;

/** Mirrored in Rust by `remote::session::title_from` for a chat a phone starts. */
function deriveTitle(text: string): string {
  const t = text.trim().replace(/\s+/g, " ");
  return t.length > 48 ? `${t.slice(0, 48)}…` : t || "New chat";
}

/** Mirrors the backend's `media::ellipsize` (`FIX-1`) so a composer-made
 * image's step target matches what the same prompt would show via the tool
 * path. Uses code points (`Array.from`), not `.slice`, for the same reason
 * the Rust side iterates `char_indices()` — a naive UTF-16 cut can land
 * inside a surrogate pair for a multi-codepoint emoji. */
function ellipsizeClient(s: string, maxChars: number): string {
  const chars = Array.from(s);
  return chars.length <= maxChars ? s : `${chars.slice(0, maxChars).join("")}…`;
}

const FOCUS_MODE_KEY = "poiesis.focus";

/** `/focus`: how the stream is read, kept across restarts. A per-install view
 * choice, so it lives in `localStorage` like the media consent below. */
function loadFocusMode(): boolean {
  if (typeof window === "undefined") return false;
  try {
    return window.localStorage.getItem(FOCUS_MODE_KEY) === "1";
  } catch {
    return false;
  }
}
function saveFocusMode(on: boolean) {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(FOCUS_MODE_KEY, on ? "1" : "0");
  } catch {
    /* ignore */
  }
}

const OPEN_STEPS_KEY = "poiesis.steps.open";

function loadOpenSteps(): boolean {
  if (typeof window === "undefined") return false;
  try {
    return window.localStorage.getItem(OPEN_STEPS_KEY) === "1";
  } catch {
    return false;
  }
}
function saveOpenSteps(on: boolean) {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(OPEN_STEPS_KEY, on ? "1" : "0");
  } catch {
    /* ignore */
  }
}

const MEDIA_CONSENT_KEY = "poiesis.media.consent";

/** Which cloud media backends the user has already agreed to pay for, this
 * install (`CST-1`). A UI trust decision, not a fact worth the DB or the
 * agent's memory — so it lives in `localStorage`, not `settings`. */
function loadMediaConsent(): Record<string, boolean> {
  if (typeof window === "undefined") return {};
  try {
    const raw = window.localStorage.getItem(MEDIA_CONSENT_KEY);
    return raw ? (JSON.parse(raw) as Record<string, boolean>) : {};
  } catch {
    return {};
  }
}
function saveMediaConsent(consent: Record<string, boolean>) {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(MEDIA_CONSENT_KEY, JSON.stringify(consent));
  } catch {
    /* ignore */
  }
}

/** An artifact's `meta_json`, parsed defensively. It is written by us, but a
 * throw here would take the whole transcript down with it — a caption is never
 * worth that, so a malformed row degrades to no metadata instead. */
export function parseArtifactMeta(metaJson?: string | null): Record<string, unknown> {
  if (!metaJson) return {};
  try {
    const parsed: unknown = JSON.parse(metaJson);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** The inline attachment that renders a media artifact in the message stream.
 * Both creation paths build it from here, which is what makes them
 * presentation-identical (`STR-1`) rather than merely similar. */
export function mediaAttachmentFor(artifact: api.Artifact): Attachment {
  const meta = parseArtifactMeta(artifact.meta_json);
  const ext = artifact.content.split(".").pop()?.toLowerCase();
  return {
    id: `media-${artifact.id}`,
    kind: artifact.kind === "video" ? "video" : "image",
    name: `${artifact.kind}.${ext && ext.length <= 4 ? ext : "png"}`,
    path: artifact.content,
    artifactId: artifact.id,
    width: typeof meta.width === "number" ? meta.width : undefined,
    height: typeof meta.height === "number" ? meta.height : undefined,
    durationSecs: typeof meta.duration_secs === "number" ? meta.duration_secs : undefined,
  };
}

/** The model header a media artifact should carry: the provider that actually
 * made it, and whether that left the machine. */
export function mediaModelFor(artifact: api.Artifact): { name: string; provenance: Provenance } {
  const meta = parseArtifactMeta(artifact.meta_json);
  const modelId = typeof meta.model_id === "string" ? meta.model_id : "";
  return {
    name: typeof meta.provider_label === "string" ? meta.provider_label : "Image",
    provenance: modelId.startsWith("local:") ? "local" : "cloud",
  };
}

// Context-window constants (CTX-4). Declared above the store because the store's
// initial `contextBudget` reads DEFAULT_LOCAL_CTX at creation time — a `const`
// referenced before its declaration is a temporal-dead-zone crash at import.
/** For a hosted model whose own window is not known, by provider. The same figures as
 * `context_budget` in Rust. */
const CLOUD_CTX: Record<string, number> = {
  anthropic: 200_000,
  openai: 128_000,
  openrouter: 32_000,
};
/** Used before the engine reports its real window, and in browser preview. */
const DEFAULT_LOCAL_CTX = 4096;

/** `EYE-10`: models whose vision file was already fetched, or tried, this session. */
const visionFetchTried = new Set<string>();

/** `EYE-UI-3`: the running engine was started with what the model had then. Load it
 *  again, and leave the chat on the model it was on. */
async function reloadWithItsEyes(get: () => AppState, set: (s: Partial<AppState>) => void, id: string) {
  const { loadedModelId, selectedModelId } = get();
  if (loadedModelId !== id) return;
  await get().loadModelById(id);
  set({ selectedModelId });
}

export const useAppStore = create<AppState>((set, get) => ({
  bootstrapped: false,
  modelsLoaded: false,
  voiceBarOpen: false,

  mode: "light",
  setMode: (mode) => {
    applyMode(mode);
    if (api.inTauri()) void api.voiceControlMode(mode).catch(() => {});
    set({ mode });
  },

  view: "chat",
  // `SHL-24`: a route is a destination again. Settings, Library and a project
  // are places you go to and come back from, not things you accumulate in the
  // strip — a tab per surface read as clutter and as a second, competing list
  // of where you might be. `setView` is the whole router once more.
  setView: (view) => {
    set({ view });
    seeActive(set, get);
  },
  railCollapsed: false,
  toggleRail: () => set((s) => ({ railCollapsed: !s.railCollapsed })),
  paletteOpen: false,
  setPaletteOpen: (open) => set({ paletteOpen: open }),

  models: mockModels,
  libraryModels: [],
  cloudModels: [],
  providers: [],
  selectedModelId: mockModels[0].id,
  modelFilter: "all",
  engineReady: false,
  engineFailed: false,
  loadedModelId: null,
  loadedWindow: null,
  loadingModel: null,
  setModelFilter: (modelFilter) => set({ modelFilter }),

  lastChatModelId: mockModels[0].id,

  // Selecting a local model loads it into the engine; cloud models (later)
  // just become the active choice without spawning anything.
  selectModel: (id) => {
    const m = get().models.find((x) => x.id === id);
    // An explicit pick ends startup's "follow the default" phase.
    set({
      selectedModelId: id,
      selectionSettled: true,
      ...(!m?.modality || m.modality === "chat" ? { lastChatModelId: id } : {}),
    });
    // The context window is a property of the model, so the meter follows it.
    get().refreshContextBudget();
    get().refreshMemoryContext();
    get().refreshChangeProposals();
    get().refreshMemoryToolset();
    // Tool reliability is per model too (HEAL-2): a tool a 3B fumbles isn't
    // broken for a cloud model, so the cautions must not carry over.
    get().refreshToolHealth();
    // A media id has no engine to load (`PIK-2`) — `libraryModels` would
    // simply miss it, but the guard is explicit so a lookup miss can never
    // silently fall through into spawning `llama-server` on the wrong id.
    if (m?.modality && m.modality !== "chat") return;
    if (api.inTauri() && m?.provenance === "local") {
      const s = get();
      // Already running (or starting) this exact model — nothing to do.
      if (s.loadedModelId === id || s.loadingModel?.id === id) return;
      // `PAR-8`: a chat works on the local model, so it is not swapped now. The pick is
      // kept and the load happens on send, where the notice says why it waits.
      if (Object.values(s.busyChats).includes("local")) return;
      get().loadModelById(id).catch(() => {
        /* surfaced via engine status; chat send will retry + report */
      });
    }
  },

  refreshLibrary: async () => {
    if (!api.inTauri()) return;
    const lib = await api.listModels();
    set((s) => {
      const models = composeModels(lib, s.cloudModels, s.mediaModels, s.endpointModels);
      return {
        libraryModels: lib,
        models,
        ...reconcileSelection(models, lib, s),
      };
    });
    // `MOD-4`: a first download on a new install becomes its first favorite.
    const s = get();
    if (s.selectionSettled && s.modelPrefsLoaded) {
      const prefs = normalizePrefs(s.modelPrefs, s.libraryModels, s.models);
      if (prefsChanged(prefs, s.modelPrefs)) {
        set({ modelPrefs: prefs });
        persistPrefs(prefs);
      }
    }
    get().fetchVisionFiles();
  },

  fetchVisionFile: async (id) => {
    const key = `eyes:${id}`;
    if (get().modelDownloads[key] !== undefined) return;
    set((s) => ({ modelDownloads: { ...s.modelDownloads, [key]: 0 } }));
    try {
      await api.fetchVisionFile(id, (p) => {
        const pct = p.total ? Math.round((p.received / p.total) * 100) : 0;
        set((s) => ({ modelDownloads: { ...s.modelDownloads, [key]: pct } }));
      });
    } finally {
      set((s) => {
        const { [key]: _, ...rest } = s.modelDownloads;
        return { modelDownloads: rest };
      });
    }
    await get().refreshLibrary();
    await reloadWithItsEyes(get, set, id);
  },

  fetchVisionFiles: () => {
    for (const m of get().libraryModels) {
      if (!m.vision_download_mb || visionFetchTried.has(m.id)) continue;
      visionFetchTried.add(m.id);
      get()
        .fetchVisionFile(m.id)
        .catch((e) => console.warn(`[models] the vision file of ${m.name} did not arrive:`, e));
    }
  },

  modelDownloads: {},
  downloadCatalogModel: async (entry) => {
    // Already downloading this one — the Rust side also guards against a
    // concurrent duplicate, but bailing out here means a repeat click (after
    // leaving and returning to the Models view, say) doesn't even fire a
    // second request.
    if (get().modelDownloads[entry.id] !== undefined) return;
    set((s) => ({ modelDownloads: { ...s.modelDownloads, [entry.id]: 0 } }));
    try {
      await api.downloadModel(
        { url: entry.url, name: entry.name, quant: entry.quant, mmprojUrl: entry.mmproj_url ?? undefined },
        (p) => {
          const part = p.total ? p.received / p.total : 0;
          // `EYE-10`: a model and its vision file share one bar, so it fills once.
          const eyes = entry.mmproj_mb ?? 0;
          const done = p.label === "Getting its eyes ready" ? entry.size_mb + eyes * part : entry.size_mb * part;
          const pct = Math.round(eyes ? (done / (entry.size_mb + eyes)) * 100 : part * 100);
          set((s) => ({ modelDownloads: { ...s.modelDownloads, [entry.id]: pct } }));
        }
      );
      set((s) => ({ modelDownloads: { ...s.modelDownloads, [entry.id]: "done" } }));
      await get().refreshLibrary();
    } finally {
      set((s) => {
        const { [entry.id]: _drop, ...rest } = s.modelDownloads;
        return { modelDownloads: rest };
      });
    }
  },

  mediaModels: [],
  // The picker's "Images & video" group (`PIK-1`). Omitted entirely by the UI
  // when this comes back empty — a fresh install with no engine and no key
  // sees today's picker unchanged, per the plan's own acceptance bar.
  kept: {},
  keep: (key, value) => set((s) => ({ kept: { ...s.kept, [key]: value } })),
  preloadModelTabs: async () => {
    const load = (key: string, fetch: () => Promise<unknown>) =>
      Promise.resolve()
        .then(fetch)
        .then((value) => get().keep(key, value))
        .catch(() => {});
    // The provider lists are asked for only where there is a key to use them.
    const openrouter = get().providers.some((p) => p.id === "openrouter" && p.key_set);
    await Promise.all([
      load("embed.status", () => api.embedEngineStatus()),
      load("embed.catalog", () => api.embedCatalog()),
      load("embed.library", () => api.listEmbedModels()),
      load("rerank.status", () => api.rerankEngineStatus()),
      load("rerank.catalog", () => api.rerankCatalog()),
      load("rerank.library", () => api.listRerankModels()),
      load("decide.models", () => api.decideModels()),
      load("decide.status", () => api.decideCloudStatus()),
      ...(openrouter
        ? [
            load("embed.cloud", () => api.embedCloudCatalog(false)),
            load("decide.cloud", () => api.decideCloudCatalog(false)),
          ]
        : []),
    ]);
  },

  refreshMediaModels: async () => {
    if (!api.inTauri()) return;
    const mediaModels = await api.listMediaModels().catch(() => []);
    set((s) => {
      const models = composeModels(s.libraryModels, s.cloudModels, mediaModels, s.endpointModels);
      return {
        mediaModels,
        models,
        ...reconcileSelection(models, s.libraryModels, s),
      };
    });
  },

  endpoints: [],
  endpointModels: [],
  // Load a user's own connected servers + the models they currently offer
  // (best-effort per endpoint — a sleeping Ollama box shouldn't block boot).
  refreshEndpoints: async () => {
    if (!api.inTauri()) return;
    const [endpoints, endpointModels] = await Promise.all([
      api.listEndpoints().catch(() => []),
      api.listEndpointModels().catch(() => []),
    ]);
    set((s) => {
      const models = composeModels(s.libraryModels, s.cloudModels, s.mediaModels, endpointModels);
      return {
        endpoints,
        endpointModels,
        models,
        ...reconcileSelection(models, s.libraryModels, s),
      };
    });
  },

  setModelTier: async (model, tier) => {
    const value = tier ?? "";
    if (api.inTauri()) await api.setSetting(`models.tier.${model.id}`, value);
    if (model.provenance === "local") {
      await get().refreshLibrary();
      return;
    }
    // A hosted model or a connected server: the listing is a network call, and
    // Rust already said what Auto gives, so the choice is applied in place.
    set((s) => {
      const cloudModels = s.cloudModels.map((m) =>
        `cloud:${m.id}` === model.id ? { ...m, tier_set: tier, tier: tier ?? m.auto_tier } : m
      );
      const endpointModels = s.endpointModels.map((m) =>
        m.id === model.id ? { ...m, tier_set: tier, tier: tier ?? m.auto_tier } : m
      );
      const models = composeModels(s.libraryModels, cloudModels, s.mediaModels, endpointModels);
      return { cloudModels, endpointModels, models };
    });
  },
  setModelWindow: async (model, tokens) => {
    if (api.inTauri()) await api.setSetting(`models.ctx.${model.id}`, tokens === null ? "" : String(tokens));
    // The window moves the tier with it, and only Rust knows the rule.
    await get().refreshLibrary();
  },
  focusedModelId: null,
  showModel: (id) => set(id ? { focusedModelId: id, view: "models" } : { focusedModelId: null }),

  // Load cloud providers + their models for the unified picker (CLD-3, CLD-4).
  refreshCloud: async () => {
    if (!api.inTauri()) return;
    const [providers, cloudModels] = await Promise.all([
      api.listProviders().catch(() => []),
      api.listCloudModels().catch(() => []),
    ]);
    set((s) => {
      const models = composeModels(s.libraryModels, cloudModels, s.mediaModels, s.endpointModels);
      return {
        providers,
        cloudModels,
        models,
        ...reconcileSelection(models, s.libraryModels, s),
      };
    });
  },

  loadModelById: async (id) => {
    // Reuse an in-flight load of the same model instead of spawning a second
    // engine process.
    if (inflightLoad && inflightLoad.id === id) return inflightLoad.promise;
    const entry = get().libraryModels.find((e) => e.id === id);
    if (!entry) return;
    const promise = (async () => {
      const { engineReady, loadedModelId, loadedWindow } = get();
      set({ loadingModel: { id, label: "Starting the runtime…" }, engineReady: false, engineFailed: false });
      try {
        await api.loadModel({ modelPath: entry.path }, (p) => {
          const pct = p.total ? ` ${Math.round((p.received / p.total) * 100)}%` : "";
          set({ loadingModel: { id, label: `${p.label}${pct}` } });
        });
        set({
          engineReady: true,
          // The old engine may have died while this one was downloading.
          engineFailed: false,
          selectedModelId: id,
          loadedModelId: id,
          loadedWindow: entry.window ?? null,
          loadingModel: null,
        });
        // The loaded model's tier follows the window it really started with.
        get().refreshLibrary().catch(() => {});
      } catch (e) {
        // `PAR-4`: a load is refused while a run works on the engine, which then still has the
        // model it had. A load that failed has stopped it.
        let running = false;
        try {
          running = (await api.runtimeStatus()).running;
        } catch {
          /* unknown reads as stopped */
        }
        set({
          loadingModel: null,
          ...(running ? { engineReady, loadedModelId, loadedWindow } : { engineReady: false, loadedModelId: null, loadedWindow: null }),
        });
        throw e;
      } finally {
        inflightLoad = null;
      }
    })();
    inflightLoad = { id, promise };
    return promise;
  },

  setModelVisionFile: async (id, path) => {
    await api.setModelVisionFile(id, path);
    await get().refreshLibrary();
    await reloadWithItsEyes(get, set, id);
  },

  stopEngine: async () => {
    // `PAR-4`: refused while a run works on the engine; it is then still running, so it throws.
    if (api.inTauri()) await api.stopEngine();
    set({ engineReady: false, engineFailed: false, loadedModelId: null, loadedWindow: null, loadingModel: null });
    get().refreshLibrary().catch(() => {});
  },

  modelPrefs: EMPTY_PREFS,
  modelPrefsLoaded: false,
  selectionSettled: false,
  modelNotice: null,
  modelNoticeFor: null,
  dismissModelNotice: () => set({ modelNotice: null }),

  loadModelPrefs: async () => {
    if (!api.inTauri()) return;
    const [chat, image, favChat, favMedia, labels, autoSince, autoQuick, autoDeep] = await Promise.all(
      [
        PREF_KEYS.defaultChat,
        PREF_KEYS.defaultImage,
        PREF_KEYS.favChat,
        PREF_KEYS.favMedia,
        PREF_KEYS.labels,
        PREF_KEYS.autoSince,
        PREF_KEYS.autoQuick,
        PREF_KEYS.autoDeep,
      ].map((k) => api.getSetting(k).catch(() => null))
    );
    set({
      modelPrefs: {
        defaults: { chat: chat || null, image: image || null },
        favorites: { chat: parseIdList(favChat), media: parseIdList(favMedia) },
        labels: parseLabels(labels),
        auto: { since: Number(autoSince) || null, quick: autoQuick || null, deep: autoDeep || null },
      },
      modelPrefsLoaded: true,
    });
  },

  // Every source has answered once: apply the rules (seed the default, give
  // a new install its first favorite), then settle the selection for good.
  settleSelection: () => {
    const s = get();
    const prefs = s.modelPrefsLoaded ? normalizePrefs(s.modelPrefs, s.libraryModels, s.models) : s.modelPrefs;
    if (prefsChanged(prefs, s.modelPrefs)) persistPrefs(prefs);
    const withPrefs = { ...s, modelPrefs: prefs };
    // An explicit pick before startup finished stands; only fill the notice.
    const patch = s.selectionSettled ? {} : reconcileSelection(s.models, s.libraryModels, withPrefs);
    const resolved = resolveChatModel(s.models, s.libraryModels, prefs);
    const notice =
      !s.selectionSettled && resolved.skippedDefault && s.modelNoticeFor !== resolved.skippedDefault
        ? { modelNotice: skippedNotice(prefs, resolved, s.models), modelNoticeFor: resolved.skippedDefault }
        : {};
    set({ modelPrefs: prefs, ...patch, ...notice, selectionSettled: true });
    // The lists are in now, so the open chat can be put back on its own model.
    applyChatModel(get, set);
  },

  setAutoDefault: async () => {
    const s = get();
    const choices = autoChoices(s.models, s.libraryModels, s.modelPrefs);
    if (!choices) return;
    // The default stays a real model (Everyday), which the phone and Telegram read.
    const prefs = setDefault(s.modelPrefs, choices.everyday);
    set({
      modelPrefs: { ...prefs, auto: { since: Date.now(), quick: choices.quick.id, deep: choices.deep.id } },
      modelNoticeFor: null,
    });
    persistPrefs(get().modelPrefs);
    applyChatModel(get, set);
    if (api.inTauri()) void api.modelPickWarm().catch(() => {});
  },

  setAutoChoice: async (level, id) => {
    const s = get();
    const model = s.models.find((m) => m.id === id);
    if (!model) return;
    // Everyday is the default model itself; Auto stays as it is.
    if (level === "everyday") return s.setDefaultModelPref(id, undefined, true);
    set({ modelPrefs: { ...s.modelPrefs, auto: { ...s.modelPrefs.auto, [level]: id } } });
    persistPrefs(get().modelPrefs);
  },

  setConversationModel: async (convId, modelId) => {
    set((s) => ({ conversations: s.conversations.map((c) => (c.id === convId ? { ...c, modelId } : c)) }));
    if (api.inTauri()) await api.setConversationModel(convId, modelId).catch(() => {});
  },

  pickModel: (id) => {
    get().selectModel(id);
    const { activeConversationId, models } = get();
    if (activeConversationId && isChatModel(models.find((m) => m.id === id))) {
      void get().setConversationModel(activeConversationId, id);
    }
  },

  setDefaultModelPref: async (id, fallback, keepAuto) => {
    const model = get().models.find((m) => m.id === id) ?? fallback;
    if (!model || model.modality === "video") return;
    const before = get().modelPrefs;
    const next = setDefault(before, model);
    const prefs = keepAuto ? { ...next, auto: before.auto } : next;
    set({ modelPrefs: prefs, modelNoticeFor: null });
    persistPrefs(prefs);
    if (!api.inTauri()) return;
    // The runtime's own "start" still reads the library's marked model, and
    // the local image backend its own checkpoint, so keep both in step.
    if (model.provenance === "local" && !model.modality) {
      await api.setDefaultModel(id).catch(() => {});
      await get().refreshLibrary().catch(() => {});
    } else if (model.modality === "image" && model.backendId === "local") {
      const path = id.replace(/^media:local\//, "");
      await api.setDefaultImageModel(path).catch(() => {});
      await get().refreshMediaModels().catch(() => {});
    }
  },

  toggleFavoriteModel: (id, fallback) => {
    const model = get().models.find((m) => m.id === id) ?? fallback;
    if (!model) {
      // Unavailable right now, but still removable from the list.
      const prefs = get().modelPrefs;
      const tab: FavoriteTab = prefs.favorites.media.includes(id) ? "media" : "chat";
      if (prefs.defaults.chat === id || prefs.defaults.image === id) return false;
      const next = { ...prefs, favorites: { ...prefs.favorites, [tab]: prefs.favorites[tab].filter((x) => x !== id) } };
      set({ modelPrefs: next });
      persistPrefs(next);
      return true;
    }
    const next = toggleFavorite(get().modelPrefs, model);
    if (!next) return false;
    set({ modelPrefs: next });
    persistPrefs(next);
    return true;
  },

  moveFavoriteModel: (tab, id, delta) => {
    const next = moveFavorite(get().modelPrefs, tab, id, delta);
    set({ modelPrefs: next });
    persistPrefs(next);
  },

  reorderFavoriteModels: (tab, ids) => {
    const next = reorderFavorites(get().modelPrefs, tab, ids);
    set({ modelPrefs: next });
    persistPrefs(next);
  },

  modelsSource: null,
  setModelsSource: (modelsSource) => set({ modelsSource }),
  openModelsFiltered: (modelsSource) => set({ modelsSource, view: "models" }),
  modelsTabRequest: null,
  openModelsTab: (modelsTabRequest) => set({ modelsTabRequest, modelsSource: null, view: "models" }),
  clearModelsTabRequest: () => set({ modelsTabRequest: null }),
  runtimeTab: null,
  openRuntime: (tab) => set({ runtimeTab: tab ?? null, view: "runtime" }),
  providerFocus: null,
  openProviders: (id) => set({ providerFocus: id ?? null, view: "providers" }),
  engines: [],
  presets: [],
  presetDialog: null,
  openPresetDialog: (req) => set({ presetDialog: req }),
  closePresetDialog: () => set({ presetDialog: null }),
  enginesNewlyFound: false,
  engineFocus: null,
  openEngines: (id) => set({ engineFocus: id ?? null, view: "engines" }),
  personasFocus: null,
  teamDraft: null,
  openTeamDraft: (teamDraft) => set({ teamDraft, personasFocus: "team:new", view: "personas" }),
  openPersonas: (id) => set({ personasFocus: id ?? null, view: "personas" }),
  leaderFilter: null,
  setLeaderFilter: (leader) => set({ leaderFilter: leader }),
  showChatsLedBy: (leader) => set({ leaderFilter: leader, railCollapsed: false }),
  experiments: null,
  activityFilter: null,
  setActivityFilter: (activityFilter) => set({ activityFilter }),
  loadExperiments: async () => {
    if (!api.inTauri()) return;
    try {
      applyExperiments(set, get, await api.experimentsList());
    } catch {
      // Left unread: Workspace stays available, as it was before experiments.
    }
  },
  setExperiment: async (id, on) => {
    applyExperiments(set, get, await api.setExperiment(id, on));
  },
  markExperimentsSeen: () => {
    const list = get().experiments;
    if (!list?.some((e) => e.is_new)) return;
    set({ experiments: list.map((e) => ({ ...e, is_new: false })) });
    api.experimentsSeen().catch(() => {});
  },
  loadEngines: async () => {
    if (!api.inTauri()) return;
    try {
      applyEngines(set, await api.listEngines());
    } catch {
      // Keep the last list: a failed read should not empty the screen.
    }
  },
  detectEngines: async (force = false) => {
    if (!api.inTauri()) return;
    try {
      applyEngines(set, await api.detectEngines(force));
    } catch {
      // Same: keep what was known.
    }
  },
  updateEngine: async (id, patch) => {
    applyEngines(set, await api.updateEngineSettings(id, patch));
  },
  adoptEngines: (engines) => applyEngines(set, engines),
  markEnginesSeen: () => {
    if (!get().enginesNewlyFound) return;
    set((s) => ({ enginesNewlyFound: false, engines: s.engines.map((e) => ({ ...e, is_new: false })) }));
    api.markEnginesSeen().catch(() => {});
  },
  delegateTargets: [],
  loadDelegateTargets: async () => {
    if (!api.inTauri()) return get().delegateTargets;
    try {
      const list = await api.listDelegateTargets(get().activeConversationId);
      set({ delegateTargets: list });
      return list;
    } catch {
      return get().delegateTargets;
    }
  },
  outsideSessions: [],
  loadOutsideSessions: async () => {
    const conv = get().activeConversationId;
    if (!api.inTauri()) return get().outsideSessions;
    // Another chat's folder has other sessions: a failed read is an empty list, not the last one.
    try {
      const list = conv ? await api.listOutsideSessions(conv) : [];
      set({ outsideSessions: list });
      return list;
    } catch {
      set({ outsideSessions: [] });
      return [];
    }
  },

  conversations: [],
  activeConversationId: null,
  effortByHand: [],
  busyChats: {},
  liveRuns: {},
  outcomes: {},
  refreshOutcomes: async () => {
    if (!api.inTauri()) return;
    try {
      const saved = await api.sessionOutcomes();
      // A chat that is working has no outcome yet, whatever its last row says.
      set((s) => ({ outcomes: Object.fromEntries(Object.entries(saved).filter(([id]) => !s.busyChats[id])) }));
    } catch {
      /* non-fatal */
    }
  },
  subRuns: {},
  posts: {},
  permissionAgents: {},
  permissionChats: {},
  systemPrompt: DEFAULT_SYSTEM_PROMPT,
  // Tools default ON: without them the model can't reach render_ui/present, yet
  // the conversation history may reference them — it would emit tool-call JSON
  // as prose (the raw-JSON leak) since plain-chat mode never parses fallbacks.
  toolsEnabled: true,
  setToolsEnabled: (toolsEnabled) => set({ toolsEnabled }),
  focusMode: loadFocusMode(),
  setFocusMode: (focusMode) => {
    saveFocusMode(focusMode);
    set({ focusMode });
  },
  openSteps: loadOpenSteps(),
  setDetail: (level) => {
    get().setFocusMode(level === "focus");
    saveOpenSteps(level === "detailed");
    set({ openSteps: level === "detailed" });
    void get().setExpert(level === "everything");
  },
  workspaceMode: false,
  setWorkspaceMode: (workspaceMode) => {
    // `EXP-3`: every way of turning it on comes through here, so this is the one
    // place that says no while the experiment is off.
    if (workspaceMode && !workspaceAvailable(get())) return;
    // The flag lives on the conversation, so toggling pins (or unpins) the
    // active session and shows in the header + sidebar. Global state mirrors it
    // for the current view.
    const convId = get().activeConversationId;
    set((s) => ({
      workspaceMode,
      // The surface is a tool call (`render_ui`), so the mode cannot work
      // without tools. Every way of turning it on gets that from here.
      ...(workspaceMode ? { toolsEnabled: true } : {}),
      // Turning it on opens the canvas; turning it off resets the view so the
      // next time starts there too.
      workspaceShown: true,
      surfaceUnseen: workspaceMode ? withoutKey(s.surfaceUnseen, convId) : s.surfaceUnseen,
      conversations: convId
        ? s.conversations.map((c) => (c.id === convId ? { ...c, workspace: workspaceMode } : c))
        : s.conversations,
    }));
    if (convId && api.inTauri()) api.setConversationWorkspace(convId, workspaceMode).catch(() => {});
  },
  workspaceShown: true,
  setWorkspaceShown: (workspaceShown) =>
    set((s) => {
      // With the mode off there is no canvas to show or hide.
      if (!s.workspaceMode) return {};
      return {
        workspaceShown,
        surfaceUnseen: workspaceShown ? withoutKey(s.surfaceUnseen, s.activeConversationId) : s.surfaceUnseen,
      };
    }),
  surfaceUnseen: {},
  clearSurfaceUnseen: (conversationId) =>
    set((s) => ({ surfaceUnseen: withoutKey(s.surfaceUnseen, conversationId) })),
  turnModifiers: {},
  lastTimeOffer: null,
  setLastTimeOffer: (offer) => set((s) => (s.lastTimeOffer === offer ? s : { lastTimeOffer: offer })),
  setTurnModifier: (patch) => set((s) => ({ turnModifiers: { ...s.turnModifiers, ...patch } })),
  clearTurnModifier: (key) =>
    set((s) => {
      const next = { ...s.turnModifiers };
      delete next[key];
      // A default's marker goes with the chip it marks.
      if (key === "planFirst") delete next.planFirstIsDefault;
      return { turnModifiers: next, ...(key === "planFirst" ? { planRevising: false } : {}) };
    }),
  makeModifierDefault: async (key) => {
    const mods = get().turnModifiers;
    const convId = get().activeConversationId;
    if (key === "effort" && mods.effort) {
      if (api.inTauri()) await api.setSetting("models.reasoning_effort", mods.effort).catch(() => {});
      // The picker holds its own copy of the default; tell it.
      window.dispatchEvent(new CustomEvent("poiesis:effort-default", { detail: mods.effort }));
      get().recordCommand(convId, {
        name: "effort",
        args: mods.effort,
        by: "user",
        outcome: "done",
        note: `/effort ${mods.effort} is now my default`,
      });
    } else if (key === "planFirst" && mods.planFirst) {
      if (api.inTauri()) await api.setSetting(PLAN_FIRST_DEFAULT_KEY, "true").catch(() => {});
      set((s) => ({
        planFirstDefault: true,
        turnModifiers: { ...s.turnModifiers, planFirstIsDefault: true },
      }));
      get().recordCommand(convId, {
        name: "plan",
        args: "",
        by: "user",
        outcome: "done",
        note: "/plan is now my default",
      });
    } else if (key === "maxSteps" && mods.maxSteps) {
      if (api.inTauri()) await api.setSetting("agent.max_steps", String(mods.maxSteps)).catch(() => {});
      get().recordCommand(convId, {
        name: "steps",
        args: String(mods.maxSteps),
        by: "user",
        outcome: "done",
        note: `/steps ${mods.maxSteps} is now my default`,
      });
    }
  },
  composerRequest: null,
  requestComposer: (text) => set({ composerRequest: { text, nonce: Date.now() } }),
  composerQuote: null,
  quoteIntoComposer: (quote) => {
    set({ composerQuote: quote });
    // The document is a tab of its own; the composer is on the chat's.
    get().showConversation();
  },
  clearComposerQuote: () => set({ composerQuote: null }),
  commandNotes: {},
  recordCommand: (conversationId, note) => {
    if (!conversationId) return;
    const full: CommandNoteView = {
      ...note,
      id: `cmd-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      at: note.at ?? Date.now(),
    };
    set((s) => ({
      commandNotes: {
        ...s.commandNotes,
        [conversationId]: [...(s.commandNotes[conversationId] ?? []), full],
      },
    }));
    // `REG-4`: kept in the session log, where a reload and a fork both find it.
    if (api.inTauri() && isPersistedId(conversationId)) {
      api
        .recordCommandTrace(conversationId, {
          name: full.name,
          args: full.args,
          by: full.by,
          outcome: full.outcome,
          note: full.note ?? null,
          messageId: full.messageId ?? null,
        })
        .catch(() => {});
    }
  },
  commandRequest: null,
  pendingQuestion: null,
  queuedQuestions: [],
  answerQuestion: async (answer, id) => {
    const q = id ? openQuestions(get()).find((x) => x.id === id) : get().pendingQuestion;
    if (!q) return false;
    // Off the screen first: the card is a question, not a receipt. The step row
    // keeps what you chose.
    set((s) => dropQuestion(s, q.id));
    if (!api.inTauri()) return false;
    return api.answerQuestion(q.runId, q.id, answer).catch(() => false);
  },
  activeSuggestion: null,
  acceptSuggestion: () => {
    const sug = get().activeSuggestion;
    if (!sug) return;
    // Runs as if typed (`AGC-2`); the composer owns the command input.
    set({ activeSuggestion: null, commandRequest: { text: `/${sug.command}`, nonce: Date.now() } });
    get().recordCommand(sug.convId, {
      name: "suggest",
      args: sug.command,
      by: "user",
      outcome: "accepted",
      note: `you said yes to /${sug.command}`,
    });
  },
  dismissSuggestion: () => {
    const sug = get().activeSuggestion;
    if (!sug) return;
    set({ activeSuggestion: null });
    // Declined is a signal I learn from (`CPX-5`), not just a closed chip.
    get().recordCommand(sug.convId, {
      name: "suggest",
      args: sug.command,
      by: "user",
      outcome: "declined",
      note: `you said not now to /${sug.command}`,
    });
  },
  harnessProposals: [],
  resolveHarnessProposal: async (id, accept) => {
    const p = get().harnessProposals.find((x) => x.id === id);
    if (!p) return;
    set((s) => ({ harnessProposals: s.harnessProposals.filter((x) => x.id !== id) }));
    let note = `you said ${accept ? "yes" : "not now"} to ${proposalWhat(p)}`;
    if (accept && p.payload.leader) {
      // `TEAM-3`/`TEAM-7`: a yes hands the chat over from the next message, like `/lead`, and
      // the line says so. A persona deleted since the card was asked is refused, and the
      // line says that nothing changed.
      const name = p.payload.name ?? "Someone";
      try {
        await get().setConversationLeader(p.convId, String(p.payload.mode));
        note = `${name} leads this chat from here.`;
      } catch {
        note = `${name} is not here any more, so this chat stays as it was.`;
      }
    }
    get().recordCommand(p.convId, {
      name: p.name,
      args: p.payload.mode ?? p.payload.task ?? "",
      by: "user",
      outcome: accept ? "accepted" : "declined",
      note,
    });
    // The effect belongs to your session, so the frontend carries it out.
    if (accept && !p.payload.leader) await applyHarnessProposal(get, p);
  },
  planFirstDefault: false,
  setPlanFirstDefault: async (on) => {
    set((s) => {
      const mods = { ...s.turnModifiers };
      if (on && !mods.planFirst) {
        mods.planFirst = true;
        mods.planFirstIsDefault = true;
      } else if (!on && mods.planFirstIsDefault) {
        // Only a chip that came from the default goes with it; one you asked for
        // by hand is still for this message.
        delete mods.planFirst;
        delete mods.planFirstIsDefault;
      }
      return { planFirstDefault: on, turnModifiers: mods };
    });
    if (api.inTauri()) await api.setSetting(PLAN_FIRST_DEFAULT_KEY, on ? "true" : "false");
  },
  approvePlan: async (plan) => {
    // The turn that carries it never carries the chip, whatever is set
    // (`PLF-4`): approval that planned first again would never reach the work.
    await get().sendMessage("Go ahead with the plan.", [], { approvedPlan: plan });
  },
  planRevising: false,
  revisePlan: () => {
    set((s) => ({
      planRevising: true,
      turnModifiers: { ...s.turnModifiers, planFirst: true, planFirstIsDefault: undefined },
    }));
    get().requestComposer("");
  },
  rewindRequest: null,
  rewindRetry: false,
  rewindText: null,
  requestRewind: (messageId, retry = false, text) =>
    set({ rewindRequest: messageId, rewindRetry: retry, rewindText: text ?? null }),
  rewindToast: null,
  dismissRewindToast: () => set({ rewindToast: null }),
  rewindTo: async (messageId, { undoFiles, putBack, retry = false, text }) => {
    const state = get();
    const convId = state.activeConversationId;
    if (!convId || !api.inTauri()) return;
    const list = state.conversations.find((c) => c.id === convId)?.messages ?? [];
    const at = list.findIndex((m) => m.id === messageId);
    if (at < 0) return;
    // "Try again" and an edit: all the send needs is gathered before anything is removed.
    const again = retry ? await sameSend(get, convId, list[at], text) : null;
    if (typeof again === "string") {
      set({ rewindToast: `◆ ${again}` });
      return;
    }
    tendBriefly(set);
    let out: Awaited<ReturnType<typeof api.rewindConversation>>;
    try {
      out = await api.rewindConversation(convId, messageId, undoFiles, retry);
    } catch (e) {
      // `PAR-5`: refused while something is still working. Nothing was touched.
      set({ rewindToast: `◆ ${String(e)}` });
      return;
    }
    dropTurns(set, convId, list.slice(at));
    await get().setActiveConversation(convId);
    const files =
      out.files_undone > 0
        ? ` I took back my changes to ${out.files_undone} file${out.files_undone === 1 ? "" : "s"}.`
        : "";
    const failed = out.files_failed?.length
      ? ` I couldn't put back ${out.files_failed.join(", ")}.`
      : "";
    if (again) {
      if (files || failed) set({ rewindToast: `◆${files}${failed}` });
      const addressed = list[at].addressed;
      if (addressed) set((s) => ({ turnModifiers: { ...s.turnModifiers, addressed } }));
      await get().sendMessage(...again);
      return;
    }
    if (putBack) get().requestComposer(out.prompt);
    set({ rewindToast: `◆ I went back to before “${previewOf(out.prompt)}”.${files}${failed}` });
  },
  restoreHeldTools: (conversationId, units) => {
    const summary = get().runSummaries[conversationId];
    if (!summary?.live || !summary.held) return;
    const out = summary.held.units
      .map((u) => u.id)
      .filter((id) => !summary.held!.back.includes(id) && (!units || units.includes(id)));
    if (out.length === 0) return;
    // Shown at once; the backend labels it and puts the tools back at the next step.
    patchRunSummary(set, conversationId, (cur) => ({
      held: cur.held ? { ...cur.held, back: [...new Set([...cur.held.back, ...out])] } : cur.held,
    }));
    patchThoughtOfRun(set, conversationId, summary.runId, (t) => ({ back: [...new Set([...t.back, ...out])] }));
    if (api.inTauri()) void api.restoreTools(summary.runId, out).catch(() => {});
  },
  markReceiptWrong: async (conversationId, runId, decisionId, units) => {
    if (api.inTauri()) {
      const marks = units?.length ? units : [undefined];
      await Promise.all(marks.map((u) => api.receiptWrong(decisionId, u))).catch(() => {});
    }
    patchThoughtOfRun(set, conversationId, runId, (t) => ({
      decisions: t.decisions?.map((d) =>
        d.id === decisionId ? { ...d, labels: [...d.labels, { label: "wrong" as const, value: null, source: "receipt" }] } : d
      ),
    }));
  },
  exportConversation: async (conversationId) => {
    if (!api.inTauri()) return null;
    const conv = get().conversations.find((c) => c.id === conversationId);
    const stem = (conv?.title ?? "conversation")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/(^-|-$)/g, "");
    const dest = await save({
      defaultPath: `${stem || "conversation"}.md`,
      filters: [{ name: "Markdown", extensions: ["md"] }],
    });
    if (!dest) return null;
    const markdown = await api.exportConversation(conversationId);
    await api.saveArtifactFile(dest, "markdown", markdown);
    set({ savedToast: `◆ Saved to ${dest}` });
    return dest;
  },
  savedToast: null,
  dismissSavedToast: () => set({ savedToast: null }),
  mcpPrompts: [],
  refreshMcpPrompts: async () => {
    if (!api.inTauri()) return;
    try {
      set({ mcpPrompts: await api.listMcpPrompts() });
    } catch {
      // Keep the last list: a failed read should not empty the menu.
    }
  },
  appAccounts: [],
  appsNeedAttention: false,
  remoteReachable: false,
  refreshApps: async () => {
    if (!api.inTauri()) return;
    try {
      const status = await api.composioStatus();
      set({
        appAccounts: status.accounts,
        // Only a sign-in that worked and stopped raises the dot; one that was never
        // finished does not (`CAP-C-F2`).
        appsNeedAttention: status.configured && status.accounts.some(api.accountExpired),
      });
    } catch {
      // Keep what was known: a failed read should not clear the dot.
    }
  },
  sideAnswer: null,
  askSide: async (question) => {
    const convId = get().activeConversationId;
    const q = question.trim();
    if (!convId || !q || !api.inTauri()) return;
    // Only one at a time: a new question replaces the one on screen.
    set({ sideAnswer: { convId, question: q, answer: "", status: "waiting" } });
    const mine = (s: AppState) => s.sideAnswer?.convId === convId && s.sideAnswer.question === q;
    try {
      await api.sideQuestion(
        convId,
        q,
        (e) => {
          if (e.type === "token") {
            set((s) =>
              mine(s) ? { sideAnswer: { ...s.sideAnswer!, answer: s.sideAnswer!.answer + e.text, status: "streaming" } } : {}
            );
          } else if (e.type === "done") {
            set((s) => (mine(s) ? { sideAnswer: { ...s.sideAnswer!, status: "done" } } : {}));
          } else if (e.type === "error") {
            set((s) => (mine(s) ? { sideAnswer: { ...s.sideAnswer!, status: "error", error: e.message } } : {}));
          }
        },
        cloudTarget()
      );
    } catch (err) {
      set((s) => (mine(s) ? { sideAnswer: { ...s.sideAnswer!, status: "error", error: String(err) } } : {}));
    }
  },
  keepSideAnswer: async () => {
    const side = get().sideAnswer;
    if (!side || side.status !== "done" || !api.inTauri()) return;
    // Now it is a conversation: both turns, ordinary messages, in order.
    const model = get().models.find((m) => m.id === get().selectedModelId) ?? get().models[0];
    const asked = await api.appendMessage({ conversationId: side.convId, role: "user", content: side.question });
    const answered = await api.appendMessage({
      conversationId: side.convId,
      role: "assistant",
      content: side.answer,
      modelName: model?.name,
      modelProvenance: model?.provenance,
    });
    set((s) => ({
      sideAnswer: null,
      conversations: s.conversations.map((c) =>
        c.id === side.convId
          ? { ...c, updatedAt: Date.now(), messages: [...c.messages, toMessage(asked), toMessage(answered)] }
          : c
      ),
    }));
  },
  dismissSideAnswer: () => {
    if (api.inTauri()) api.cancelSideQuestion().catch(() => {});
    set({ sideAnswer: null });
  },
  checkupRunning: false,
  runCheckup: async () => {
    const convId = get().activeConversationId;
    if (get().checkupRunning || !api.inTauri()) return;
    // `CHK-UI-2`: while I look at myself the mark is tending, and stays so until
    // I am done: it is the whole duration, not a moment.
    set(() => ({ checkupRunning: true, presence: "tending" as const }));
    try {
      const out = await api.checkup(cloudTarget());
      const needing = out.lines.filter((l) => l.state === "needs_you").length;
      const note =
        needing === 0
          ? "I checked myself and nothing needs you."
          : `I checked myself and ${needing === 1 ? "one thing needs" : `${needing} things need`} you.`;
      // Persisted through its own trace, so a reload shows the same card.
      get().recordCommand(convId, {
        name: "checkup",
        args: JSON.stringify(out.lines),
        by: "user",
        outcome: "done",
        note,
      });
    } finally {
      set((s) => ({
        checkupRunning: false,
        presence: s.presence === "tending" ? (anyBusy(s) ? "active" : s.reflectingIds.length ? "reflecting" : "idle") : s.presence,
      }));
    }
  },
  runSummaries: {},
  dismissRunSummary: (conversationId) =>
    set((s) => {
      const next = { ...s.runSummaries };
      delete next[conversationId];
      return { runSummaries: next };
    }),
  selfTabRequest: null,
  openSelf: (tab = "memory", focus) => {
    set({ selfTabRequest: { tab, nonce: Date.now(), focus } });
    get().setView("self");
  },
  usageFocus: null,
  openUsage: (conversationId) => {
    set({ usageFocus: conversationId });
    get().setView("usage");
  },
  createImage: async (prompt, modelPath) => {
    await startMediaTurn(set, get, {
      text: prompt,
      modality: "image",
      submit: ({ conversationId, messageId }) =>
        api.generateImage({
          prompt: prompt.trim(),
          conversationId,
          messageId,
          modelPath: modelPath ?? undefined,
        }),
    });
  },

  mediaConsent: loadMediaConsent(),
  pendingMediaConsent: null,
  lastMediaArtifact: null,
  lastMediaSeed: null,
  clearImplicitReference: () => set({ lastMediaArtifact: null }),

  mediaJobs: {},
  mediaPartials: {},

  applyMediaJobEvent: (event) => {
    const tracked = get().mediaJobs[event.job_id];
    // A job whose turn this session doesn't know about — submitted by the
    // agent tool, or before a reload. `message_id` is the durable answer, and
    // the attachment row the worker wrote means a reload would show it anyway.
    const convId = tracked?.conversationId ?? event.conversation_id;
    const messageId = tracked?.messageId ?? event.message_id;
    const stepId = tracked?.stepId;

    set((s) => {
      const { [event.job_id]: _done, ...rest } = s.mediaJobs;
      const { [event.job_id]: _partial, ...partials } = s.mediaPartials;
      return { mediaJobs: rest, mediaPartials: partials };
    });
    if (!convId || !messageId) return;

    const patchStep = (status: AgentStep["status"], result?: string) => {
      const existing = get()
        .conversations.find((c) => c.id === convId)
        ?.messages.find((m) => m.id === messageId);
      const step = existing?.steps?.find((st) => st.id === stepId) ?? existing?.steps?.[0];
      return step ? [{ ...step, status, result }] : undefined;
    };

    if (event.status === "done" && event.artifact) {
      const artifact = event.artifact;
      const { name: providerLabel, provenance } = mediaModelFor(artifact);
      const attachment = mediaAttachmentFor(artifact);
      patchAssistant(set, convId, messageId, {
        streaming: false,
        pendingMedia: undefined,
        model: { name: providerLabel, provenance },
        steps: patchStep("done"),
        attachments: [attachment],
        artifactIds: [artifact.id],
      });
      set((s) => ({
        artifacts: {
          ...s.artifacts,
          [convId]: [...(s.artifacts[convId] ?? []).filter((a) => a.id !== artifact.id), artifact],
        },
        lastMediaArtifact: {
          id: artifact.id,
          path: artifact.content,
          conversationId: convId,
          turnsAgo: 0,
        },
        lastMediaSeed: (() => {
          const seed = parseArtifactMeta(artifact.meta_json).seed;
          return typeof seed === "number" ? seed : s.lastMediaSeed;
        })(),
      }));
      get().refreshAllArtifacts();
      return;
    }

    if (event.status === "cancelled") {
      patchAssistant(set, convId, messageId, {
        text: "",
        streaming: false,
        pendingMedia: undefined,
        steps: patchStep("error", "— stopped"),
      });
      return;
    }

    const message = event.error ?? "the generation failed";
    patchAssistant(set, convId, messageId, {
      text: `That didn't work: ${message}`,
      streaming: false,
      pendingMedia: undefined,
      steps: patchStep("error", `— ${message}`),
    });
  },

  cancelMediaJob: async (jobId) => {
    if (!api.inTauri()) return;
    // The backend announces the cancellation on the same event every other
    // outcome arrives on, so there is nothing to patch here — one path in,
    // one path out.
    await api.cancelMediaJob(jobId).catch(() => {});
  },

  composerPin: null,
  refineArtifact: (artifact) => {
    const convId = artifact.conversation_id ?? get().activeConversationId;
    if (!convId) return;
    set((s) => ({
      lastMediaArtifact: { id: artifact.id, path: artifact.content, conversationId: convId, turnsAgo: 0 },
      composerPin: { intent: "image", nonce: (s.composerPin?.nonce ?? 0) + 1 },
    }));
  },

  createMedia: async ({ prompt, modelId, aspectRatio, resolution, seed, steps, negative, durationSecs, references, parentArtifactId }) => {
    const state = get();
    const model = state.models.find((m) => m.id === modelId);

    // `CST-1`: the first paid generation per backend asks first. Local is
    // never gated — there is nothing to consent to.
    if (model?.provenance === "cloud" && model.backendId && !state.mediaConsent[model.backendId]) {
      const backendId = model.backendId;
      const ok = await new Promise<boolean>((resolvePromise) => {
        const resolve = (accept: boolean) => {
          if (accept) {
            set((s) => {
              const mediaConsent = { ...s.mediaConsent, [backendId]: true };
              saveMediaConsent(mediaConsent);
              return { mediaConsent };
            });
          }
          set({ pendingMediaConsent: null });
          resolvePromise(accept);
        };
        set({
          pendingMediaConsent: {
            backendId,
            backendLabel: model.backendLabel ?? model.name,
            priceLabel: model.priceLabel,
            resolve,
          },
        });
      });
      if (!ok) return;
    }

    await startMediaTurn(set, get, {
      text: prompt,
      modality: model?.modality === "video" ? "video" : "image",
      aspectRatio,
      modelLabel: model?.name,
      provenance: model?.provenance,
      clearImplicitReference: true,
      submit: ({ conversationId, messageId }) =>
        api.generateMedia({
          modelId,
          modality: model?.modality === "video" ? "video" : "image",
          prompt: prompt.trim(),
          conversationId,
          messageId,
          aspectRatio,
          resolution,
          seed,
          steps,
          negative,
          durationSecs,
          references,
          parentArtifactId,
        }),
    });
  },

  personas: [],
  refreshPersonas: async () => {
    if (!api.inTauri()) return;
    try {
      set({ personas: await api.listPersonas() });
    } catch {
      /* ignore */
    }
  },
  teams: [],
  refreshTeams: async () => {
    if (!api.inTauri()) return;
    try {
      set({ teams: (await api.teamsList()).map((r) => r.team) });
    } catch {
      /* ignore */
    }
  },
  createPersona: async ({
    name,
    systemPrompt,
    modelId,
    temperature,
    toolsJson,
    skillsJson,
    description,
    spawnable,
    engineId,
    look,
    line,
  }) => {
    if (!api.inTauri()) return undefined;
    const paramsJson =
      typeof temperature === "number" ? JSON.stringify({ temperature }) : null;
    let created = await api.createPersona({
      name,
      systemPrompt,
      modelId: modelId ?? null,
      paramsJson,
      toolsJson: toolsJson ?? null,
      skillsJson: skillsJson ?? null,
      description: description ?? null,
      spawnable: spawnable ?? false,
      engineId: engineId ?? null,
    });
    // The glyph and the line are not part of making one; they are said once it exists.
    if (created && (look || line)) {
      created = { ...created, look: look ?? null, line: line ?? null };
      await api.updatePersona(created);
    }
    await get().refreshPersonas();
    return created;
  },
  updatePersona: async (persona) => {
    if (!api.inTauri()) return;
    await api.updatePersona(persona);
    await get().refreshPersonas();
  },
  deletePersona: async (id) => {
    if (!api.inTauri()) return;
    await api.deletePersona(id);
    // Detach locally from any conversation that pointed at it.
    set((s) => ({
      conversations: s.conversations.map((c) =>
        // A team it coordinated keeps its chats: Poiesis coordinates them now.
        c.personaId === id || c.leader === `persona:${id}`
          ? { ...c, personaId: null, leader: c.leader?.startsWith("team:") ? c.leader : null }
          : c
      ),
      leaderFilter: s.leaderFilter === `persona:${id}` ? null : s.leaderFilter,
    }));
    await get().refreshPersonas();
  },
  setDefaultPersona: async (id) => {
    if (!api.inTauri()) return;
    await api.setDefaultPersona(id);
    await get().refreshPersonas();
  },
  setConversationLeader: async (conversationId, leader) => {
    // The backend keeps `persona_id` in step with the leader, so the window does the same.
    // It refuses a persona that is gone, and then nothing changes here.
    if (api.inTauri()) await api.setConversationLeader(conversationId, leader);
    // A team is led by its coordinator (none when Poiesis coordinates).
    const team = leader?.startsWith("team:") ? get().teams.find((t) => `team:${t.slug}` === leader) : undefined;
    const lead = team ? team.coordinator : leader;
    const personaId = lead?.startsWith("persona:") ? lead.slice("persona:".length) : null;
    set((s) => ({
      conversations: s.conversations.map((c) => (c.id === conversationId ? { ...c, leader, personaId } : c)),
    }));
    // If the persona pins a model that's in the library/cloud, select it too.
    const persona = get().personas.find((p) => p.id === personaId);
    if (persona?.model_id && get().models.some((m) => m.id === persona.model_id)) {
      get().selectModel(persona.model_id);
      void get().setConversationModel(conversationId, persona.model_id);
    }
  },
  setConversationTemperature: async (conversationId, temperature) => {
    const overrides =
      typeof temperature === "number" ? { temperature } : undefined;
    set((s) => ({
      conversations: s.conversations.map((c) =>
        c.id === conversationId ? { ...c, overrides } : c
      ),
    }));
    if (api.inTauri()) {
      const personaId = get().conversations.find((c) => c.id === conversationId)?.personaId ?? null;
      await api.setConversationPersona(conversationId, personaId, serializeOverrides(overrides));
    }
  },
  contextPanelTarget: undefined,
  openContextPanel: (target) => set({ contextPanelTarget: target }),
  closeContextPanel: () => set({ contextPanelTarget: undefined }),
  contextUsageId: undefined,
  openContextUsage: (contextUsageId) => set({ contextUsageId }),
  closeContextUsage: () => set({ contextUsageId: undefined }),
  contextSizes: {},
  contextSetup: {},
  previewContext: async (conversationId) => {
    const { models, selectedModelId, toolsEnabled, loadedModelId } = get();
    const model = models.find((m) => m.id === selectedModelId) ?? models[0];
    if (!model) return null;
    const waiting = model.provenance === "local" && loadedModelId !== model.id;
    const planned = waiting && model.window && model.tier ? { window: model.window, tier: model.tier } : null;
    try {
      const preview = await api.contextPreview(
        conversationId,
        targetFor(model),
        turnModelFor(model),
        toolsEnabled,
        planned
      );
      if (!preview) return null;
      // Another model was picked while this one was counted: its own count is on the way.
      if (get().selectedModelId === selectedModelId) {
        set((s) => ({ contextSetup: { ...s.contextSetup, [conversationId]: setupTokens(preview) } }));
      }
      return preview;
    } catch {
      return null;
    }
  },
  loadContextSizes: async (conversationId) => {
    try {
      const sizes = await api.contextSizes(conversationId);
      if (Array.isArray(sizes)) set((s) => ({ contextSizes: { ...s.contextSizes, [conversationId]: sizes } }));
    } catch {
      // No sizes: the ring keeps its own estimate and the dialog shows what shaped the answer.
    }
  },

  pendingPermissions: [],

  readingScale: 1,
  setReadingScale: async (scale) => {
    applyReadingScale(scale);
    set({ readingScale: scale });
    if (api.inTauri()) await api.setSetting(READING_SCALE_KEY, String(scale));
  },
  messageFont: "inter",
  setMessageFont: async (id) => {
    applyMessageFont(id);
    set({ messageFont: id });
    if (api.inTauri()) await api.setSetting(MESSAGE_FONT_KEY, id);
  },
  chatWidth: "narrow",
  setChatWidth: async (id) => {
    applyChatWidth(id);
    set({ chatWidth: id });
    if (api.inTauri()) await api.setSetting(CHAT_WIDTH_KEY, id);
  },
  telemetryEnabled: false,
  setTelemetryEnabled: async (telemetryEnabled) => {
    set({ telemetryEnabled });
    if (api.inTauri()) await api.setSetting(TELEMETRY_KEY, telemetryEnabled ? "true" : "false");
  },
  expert: false,
  setExpert: async (expert) => {
    set({ expert });
    if (api.inTauri()) await api.setSetting(EXPERT_KEY, expert ? "true" : "false");
  },

  memoryContext: { index: "", soul: "", about_you: "", fact_count: 0 },
  refreshMemoryContext: async () => {
    if (!api.inTauri()) return;
    try {
      set({ memoryContext: await api.getMemoryContext() });
    } catch {
      /* memory folder unreadable — the app still works without it */
    }
  },
  changeProposals: [],
  waiting: [],
  waitingNotes: {},
  waitingOpen: false,
  setWaitingOpen: (waitingOpen) => set({ waitingOpen }),
  sessionDetailsId: null,
  setSessionDetails: (sessionDetailsId) => set({ sessionDetailsId }),
  refreshWaiting: async () => {
    if (!api.inTauri()) return;
    try {
      const waiting = await api.listWaiting();
      set({ waiting, ...(waiting.length === 0 ? { waitingOpen: false } : {}) });
    } catch {
      /* non-fatal */
    }
  },
  answerWaiting: async (id, accept, text) => {
    const entry = get().waiting.find((p) => p.id === id);
    const note = await api.resolveWaiting(id, accept, text);
    const session = entry?.session_id ?? "";
    const notes = [...(get().waitingNotes[session] ?? []), { note, yes: accept }];
    await get().refreshWaiting();
    if (session && get().waiting.some((p) => p.session_id === session)) {
      set((s) => ({ waitingNotes: { ...s.waitingNotes, [session]: notes } }));
      return;
    }
    set((s) => ({ waitingNotes: withoutKey(s.waitingNotes, session) }));
    // Everything this session waited on is answered. When something was approved or answered, the
    // session goes on, with the answers as the person's next message.
    if (!session || !notes.some((n) => n.yes) || busyIn(get(), session)) return;
    const message = waitingAnswersMessage(notes.map((n) => n.note));
    // Refused there, it goes the way below, which keeps the words in the composer.
    if (get().view === "control" && !(await sendTo(get, session, message))) return;
    await get().openSession(session);
    await get().sendMessage(message);
  },
  unreadIds: [],
  refreshUnread: async () => {
    if (!api.inTauri()) return;
    try {
      set({ unreadIds: await api.unreadSessions() });
    } catch {
      /* non-fatal */
    }
  },
  consolidationPending: false,
  refreshChangeProposals: async () => {
    if (!api.inTauri()) return;
    try {
      // What waits for the person is shown where they are (`TEAM-19`), not among my own proposals.
      const changeProposals = (await api.listChangeProposals()).filter((p) => !p.target.startsWith("waiting-"));
      set({ changeProposals });
      if (changeProposals.length > 0) {
        get().maybeFirstTime(
          "proposal",
          "This is a proposal — something I'd like to change about myself, waiting on your yes or no."
        );
      }
    } catch {
      /* non-fatal */
    }
    try {
      const c = await api.getPendingConsolidation();
      set({
        consolidationPending:
          !!c && (c.deletes.length > 0 || c.edits.length > 0 || c.merges.length > 0),
      });
    } catch {
      /* non-fatal */
    }
  },
  resolveChangeProposal: async (id, accept) => {
    // Accepting a soul proposal runs `GLD-2`'s before/after check, which needs
    // the same routing a chat turn gets.
    await api.resolveChangeProposal(id, accept, cloudTarget());
    await get().refreshChangeProposals();
    if (accept) {
      await get().refreshMemoryContext();
      await get().refreshSelf();
    }
  },
  makeStandingInstead: async (id) => {
    await api.makeStandingInstead(id, cloudTarget());
    await get().refreshChangeProposals();
    await get().refreshMemoryContext();
    await get().refreshSelf();
  },
  updateChangeProposalText: async (id, text) => {
    await api.updateChangeProposalText(id, text);
    await get().refreshChangeProposals();
  },
  memoryToast: null,
  dismissMemoryToast: () => set({ memoryToast: null }),
  keepMemoryWrite: async () => {
    const toast = get().memoryToast;
    set({ memoryToast: null });
    if (!toast) return;
    try {
      await api.keepMemoryFact(toast.name);
    } catch {
      /* already gone */
    }
  },
  undoMemoryWrite: async () => {
    const toast = get().memoryToast;
    set({ memoryToast: null });
    if (!toast) return;
    try {
      if (toast.op === "profile") {
        // PRO-9: undo restores PROFILE.md from the snapshot the rebuild took
        // of itself, not a fact-trash round trip.
        await api.undoProfileRebuild();
      } else if (toast.op === "always") {
        // `UCM-7`: the text before the instruction was added, written back
        // whole. It may be empty, which is why this does not test the token.
        await api.setSoul(toast.undoToken);
      } else if (toast.op === "forget" && toast.undoToken) {
        // Undo the actual operation: a forget is undone by restoring from
        // trash, anything else (a save) by forgetting the entry it created.
        await api.restoreMemoryFact(toast.undoToken);
      } else if ((toast.op === "replace" || toast.op === "contest") && toast.undoToken) {
        // `BLF-2`: the new belief goes, and the one it replaced or disputed stands.
        await api.undoBeliefChange(toast.name, toast.undoToken);
      } else {
        await api.forgetMemoryFact(toast.name);
      }
      await get().refreshMemoryContext();
    } catch {
      /* already gone */
    }
  },
  noteGlobalFactChange: () => {
    if (!api.inTauri() || !get().memoryToolEnabled) return;
    if (profileDebounceTimer) clearTimeout(profileDebounceTimer);
    profileDebounceTimer = setTimeout(() => {
      profileDebounceTimer = null;
      get().maybeAutoRebuildProfile();
    }, PROFILE_DEBOUNCE_MS);
  },
  maybeAutoRebuildProfile: async () => {
    if (!api.inTauri()) return;
    try {
      const p = await api.rebuildProfile(false);
      if (!p) return; // below the volume gate, or the rung is off — quietly nothing
      await get().refreshMemoryContext();
      set({
        memoryToast: { op: "profile", name: "", description: "", collection: "profile", undoToken: "" },
      });
    } catch {
      // A failed local call is ambient, not an error the user asked to see —
      // the next debounce or the next daily tick tries again.
    }
  },
  memoryOnboarded: false,

  explainToast: null,
  firstTimeFlags: {},
  firstTimeFlagsLoaded: false,
  firstTimeShownThisSession: false,
  maybeFirstTime: (key, message) => {
    const s = get();
    // Until the flags are back from disk, `firstTimeFlags` is an empty object
    // and every check below would pass — re-explaining something already
    // explained. Bootstrap fires several of these callers before that load
    // resolves, so staying silent is the only honest answer here: an
    // explanation is worth nothing if it can't tell "first time" from "again".
    if (!s.firstTimeFlagsLoaded) return;
    if (s.firstTimeFlags[key]) return; // already explained, ever
    if (s.firstTimeShownThisSession) return; // SMP-7c: at most one per session
    // The toast shell is one slot — don't step on a memory-write or heal
    // notice that's already using it.
    if (s.explainToast !== null || s.memoryToast !== null || s.healToast !== null) return;
    set((st) => ({
      explainToast: message,
      firstTimeShownThisSession: true,
      firstTimeFlags: { ...st.firstTimeFlags, [key]: true },
    }));
    if (api.inTauri()) api.setSetting(`onboarded.${key}`, "true").catch(() => {});
    // Self-clearing on a timer, not on unmount — so it can never get stuck
    // showing after something else replaces it in the toast shell.
    setTimeout(() => {
      if (get().explainToast === message) set({ explainToast: null });
    }, EXPLAIN_DWELL_MS);
  },
  dismissExplanation: (key) => {
    set((st) => ({ firstTimeFlags: { ...st.firstTimeFlags, [key]: true } }));
    if (api.inTauri()) api.setSetting(`onboarded.${key}`, "true").catch(() => {});
  },
  resetFirstTimeExplanations: async () => {
    // `firstTimeFlagsLoaded` stays true: these flags are now known-empty on
    // purpose, which is the opposite of not knowing them yet.
    set({ firstTimeFlags: {}, firstTimeShownThisSession: false });
    if (!api.inTauri()) return;
    await Promise.all(FIRST_TIME_KEYS.map((k) => api.setSetting(`onboarded.${k}`, "false")));
  },

  memoryToolEnabled: true,
  refreshMemoryToolset: async () => {
    if (!api.inTauri()) return;
    try {
      const toolsets = await api.listToolsets();
      const memory = toolsets.find((s) => s.id === "memory");
      set({ memoryToolEnabled: memory?.enabled ?? true });
      // The same trip settles the planning setting: both are read once, before
      // the first turn assembles a prompt that has to agree with the backend.
      const mode = await api.getSetting(PLAN_MODE_KEY);
      set({ planMode: mode === "always" || mode === "never" ? mode : "auto" });
      // `DEF-4`: and whether every message starts by planning first.
      const first = (await api.getSetting(PLAN_FIRST_DEFAULT_KEY)) === "true";
      set((st) => ({
        planFirstDefault: first,
        turnModifiers: first && !st.turnModifiers.planFirst
          ? { ...st.turnModifiers, planFirst: true, planFirstIsDefault: true }
          : st.turnModifiers,
      }));
    } catch {
      /* keep the default */
    }
  },

  planMode: "auto",
  setPlanMode: async (mode) => {
    set({ planMode: mode });
    if (api.inTauri()) await api.setSetting(PLAN_MODE_KEY, mode);
  },

  embedOffer: null,
  embedDeclined: false,
  embedStatus: null,
  refreshEmbedStatus: async () => {
    if (!api.inTauri()) return;
    try {
      set({ embedStatus: await api.embedEngineStatus() });
    } catch {
      // Keep what was known: this is a background look, not a user action.
    }
  },
  offerEmbed: () => {
    if (get().embedOffer?.stage !== "installing") set({ embedOffer: { stage: "asking" } });
  },
  maybeOfferEmbed: async () => {
    if (!api.inTauri()) return;
    // Already showing, already answered "yes" (installing/installed this
    // session), or permanently declined — nothing to do.
    if (get().embedOffer || get().embedDeclined) return;
    try {
      const status = await api.embedEngineStatus();
      // A second trigger (folder attach + memory write landing close together)
      // can both pass the check above before either sets state — re-check
      // after the await so only the first one to resolve shows the prompt.
      // A provider or own server chosen in its place needs no download.
      const setUp = status.model_installed || status.source_kind !== "local";
      if (setUp || get().embedOffer || get().embedDeclined) return;
      set({ embedOffer: { stage: "asking" } });
    } catch {
      /* engine status unreachable — say nothing rather than guess */
    }
  },
  acceptEmbedOffer: async () => {
    set({ embedOffer: { stage: "installing" } });
    try {
      await api.installEmbedEngine((p) => set({ embedOffer: { stage: "installing", progress: p } }));
      set({ embedOffer: { stage: "installed" } });
      setTimeout(() => {
        set((s) => (s.embedOffer?.stage === "installed" ? { embedOffer: null } : {}));
      }, 4000);
      await get().refreshEmbedStatus();
      // The folder in front of them couldn't be read without a model (SMP-4a).
      void get().maybeAutoIndex();
    } catch {
      // Models → Embedding (SMP-2a) remains available to retry by hand.
      set({ embedOffer: null });
    }
  },
  declineEmbedOffer: async () => {
    set({ embedOffer: null, embedDeclined: true });
    if (api.inTauri()) await api.setSetting(EMBED_DECLINED_KEY, "true").catch(() => {});
  },

  // ---- the autopoietic layer (Phase 11) ----

  presence: "idle",
  reflectingIds: [],
  digestedIds: [],
  reflectConversation: async (conversationId) => {
    if (!api.inTauri()) return { learned: 0, proposed: 0 };
    // `FIX-1`: the backend announces every reflection, whoever started it
    // (`poiesis-reflecting`), and `applyReflecting` keeps the mark, the Rail
    // row and the digest marker. This only asks for the work and reports back.
    // Reflection is a real turn against a real model — route it the same way a
    // chat turn is routed, so a cloud-only setup can still learn.
    const model = get().models.find((m) => m.id === get().selectedModelId);
    const target: api.ChatTarget | undefined = isRemoteModel(model) ? targetFor(model) : undefined;
    let learned = 0;
    let proposed = 0;
    try {
      const result = await api.reflectConversation(conversationId, target);
      learned = result.saved.length;
      proposed = result.proposed.length;
    } catch {
      /* a failed reflection teaches nothing and says nothing */
    }
    if (learned > 0 || proposed > 0) {
      get().refreshMemoryContext();
      get().refreshSelf();
      // Proposals only reach the Lessons tab (and the rail badge) once the
      // pending list is refetched.
      if (proposed > 0) get().refreshChangeProposals();
    }
    return { learned, proposed };
  },

  vitality: null,
  orgGrowth: { moments: [], layers: 0 },
  lessons: [],
  facts: [],
  refreshSelf: async () => {
    if (!api.inTauri()) return;
    const model = get().models.find((m) => m.id === get().selectedModelId);
    const [vitality, lessons, facts, goldenStatus, orgGrowth] = await Promise.all([
      api.getVitality(isRemoteModel(model) ? model.cloudModel : undefined).catch(() => null),
      api.listLessons().catch(() => [] as api.Fact[]),
      api.listMemoryFacts().catch(() => [] as api.Fact[]),
      api.getGoldenStatus().catch(() => null),
      Promise.resolve()
        .then(() => api.waysGrowth())
        .catch(() => ({ moments: [] as api.WayMoment[], layers: 0 })),
    ]);
    set({ vitality, lessons, facts, goldenStatus, orgGrowth });
    await get().refreshSkills();
  },
  forgetLesson: async (name) => {
    const undoToken = await api.forgetLesson(name);
    set({ memoryToast: { op: "forget", name, description: name, collection: "lessons", undoToken } });
    await get().refreshSelf();
    await get().refreshMemoryContext();
  },

  skills: [],
  refreshSkills: async () => {
    if (!api.inTauri()) return;
    const conv = get().conversations.find((c) => c.id === get().activeConversationId);
    try {
      set({ skills: await api.listSkills(conv?.folderPath ?? null) });
    } catch {
      // Left as-is: a failed refresh keeps the last known list rather than
      // blanking the prompt's skills block mid-conversation.
    }
  },
  setSkillEnabled: async (source, name, enabled) => {
    // `GLD-2`: switching a skill *on* injects new instructions into every
    // prompt, so the backend checks itself before and after. That's a couple
    // of model passes — the toggle would otherwise look frozen, so say so.
    if (enabled) set({ checkingGolden: true });
    try {
      await api.setSkillEnabled(source, name, enabled, cloudTarget());
    } finally {
      if (enabled) set({ checkingGolden: false });
    }
    await get().refreshSkills();
    if (enabled) await get().refreshSelf();
  },
  forgetSkill: async (name) => {
    await api.forgetSkill(name);
    await get().refreshSkills();
  },

  toolHealth: [],
  refreshToolHealth: async () => {
    if (!api.inTauri()) return;
    const model = get().models.find((m) => m.id === get().selectedModelId);
    // Health is per model: a tool a small local model fumbles isn't broken.
    const name = isRemoteModel(model) ? model.cloudModel : undefined;
    try {
      set({ toolHealth: await api.getToolHealth(name) });
    } catch {
      /* no stats yet is the normal case */
    }
  },

  healToast: null,
  dismissHealToast: () => set({ healToast: null }),
  updateState: { phase: "idle" },
  updateAutoCheck: true,
  updateToast: null,
  updateReceiptToast: null,
  dismissUpdateToast: () => set({ updateToast: null }),
  dismissUpdateReceiptToast: () => set({ updateReceiptToast: null }),
  checkForUpdates: async (manual) => {
    if (!api.inTauri()) return;
    const phase = get().updateState.phase;
    // A check mid-download, or mid-check, would only trample the state.
    if (phase === "checking" || phase === "downloading" || phase === "installing") return;
    set({ updateState: { phase: "checking" } });
    try {
      const info = await api.checkForUpdate();
      set({
        updateState: info
          ? { phase: "available", info }
          : { phase: "current", checkedAt: Date.now() },
      });
    } catch (e) {
      // Offline at startup is not an event worth showing; a button press is.
      set({
        updateState: manual
          ? { phase: "error", message: describeUpdateError(e) }
          : { phase: "idle" },
      });
    }
  },
  startUpdateInstall: async () => {
    const s = get().updateState;
    if (s.phase !== "available") return;
    const info = s.info;
    set({ updateState: { phase: "downloading", info, downloaded: 0, total: null } });
    try {
      await api.installUpdate(
        (downloaded, total) => set({ updateState: { phase: "downloading", info, downloaded, total } }),
        () => set({ updateState: { phase: "installing", info } })
      );
      // Only reached where the install doesn't end the process (not Windows).
      set({ updateState: { phase: "ready", info } });
    } catch (e) {
      // The user asked for this, so a failure is always said out loud.
      set({ updateState: { phase: "error", message: describeUpdateError(e) } });
    }
  },
  declineUpdate: () => set({ updateState: { phase: "idle" } }),
  setUpdateAutoCheck: async (on) => {
    set({ updateAutoCheck: on });
    if (api.inTauri()) await api.setSetting(UPDATE_AUTOCHECK_KEY, on ? "true" : "false");
  },
  initUpdates: async (delayMs = 3000) => {
    if (!api.inTauri()) return;
    let auto = true;
    let notified: string | null = null;
    try {
      const [autoRaw, notifiedRaw, lastSeen, running] = await Promise.all([
        api.getSetting(UPDATE_AUTOCHECK_KEY),
        api.getSetting(UPDATE_NOTIFIED_KEY),
        api.getSetting(UPDATE_LAST_SEEN_KEY),
        api.getAppVersion(),
      ]);
      auto = autoRaw !== "false";
      notified = notifiedRaw;
      set({ updateAutoCheck: auto });
      // The arrival receipt: a higher version than last time means an update
      // installed. A first-ever run has nothing to compare, and says nothing.
      if (lastSeen && compareVersions(running, lastSeen) > 0) {
        set({ updateReceiptToast: running });
      }
      if (lastSeen !== running) await api.setSetting(UPDATE_LAST_SEEN_KEY, running);
    } catch {
      /* the receipt is a courtesy; carry on to the check */
    }
    if (!auto) return;
    if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
    await get().checkForUpdates(false);
    const s = get().updateState;
    // One mention per version, ever; the badge is the only trace after that.
    if (s.phase === "available" && s.info.version !== notified) {
      set({ updateToast: s.info });
      api.setSetting(UPDATE_NOTIFIED_KEY, s.info.version).catch(() => {});
    }
  },
  expirySweptToast: null,
  dismissExpirySweptToast: () => set({ expirySweptToast: null }),
  agentDoneToast: null,
  dismissAgentDoneToast: () => set({ agentDoneToast: null }),
  goldenRevertedToast: null,
  dismissGoldenRevertedToast: () => set({ goldenRevertedToast: null }),
  mailSentToast: null,
  dismissMailSentToast: () => set({ mailSentToast: null }),
  goldenStatus: null,
  goldenError: "",
  checkingGolden: false,
  checkGoldenNow: async () => {
    if (!api.inTauri()) return;
    set({ checkingGolden: true, goldenError: "" });
    try {
      const goldenStatus = await api.checkGolden(cloudTarget());
      set({ goldenStatus });
    } catch (e) {
      // No engine loaded is the common case, and a button that silently does
      // nothing reads as broken — say which it was.
      set({ goldenError: String(e) });
    } finally {
      set({ checkingGolden: false });
    }
  },
  autoReflect: true,
  setAutoReflect: async (autoReflect) => {
    set({ autoReflect });
    if (api.inTauri()) await api.setSetting(REFLECT_AUTO_KEY, autoReflect ? "true" : "false");
  },

  autonomy: {},
  setAutonomy: async (cls, rung) => {
    set((s) => ({ autonomy: { ...s.autonomy, [cls]: rung } }));
    if (api.inTauri()) await api.setSetting(`autonomy.${cls}`, rung);
  },

  selfBorn: null,
  selfIntroduced: false,
  dismissIntroduction: async () => {
    set({ selfIntroduced: true });
    if (api.inTauri()) await api.setSetting(SELF_INTRODUCED_KEY, "true");
  },

  // ---- scheduled jobs (SCH): the quiet night shift ----
  scheduledJobs: [],
  runningJob: null,
  digest: null,
  refreshScheduler: async () => {
    if (!api.inTauri()) return;
    const [scheduledJobs, runningJob, digest] = await Promise.all([
      api.listScheduledJobs().catch(() => [] as api.ScheduledJob[]),
      api.schedulerStatus().catch(() => null),
      api.getSchedulerDigest().catch(() => null),
    ]);
    set({ scheduledJobs, runningJob, digest });
    if (digest) {
      get().maybeFirstTime(
        "digest",
        "This is a digest — a note I leave after reading back over recent conversations on my own."
      );
    }
  },
  createScheduledJob: async (input) => {
    await api.createScheduledJob(input);
    await get().refreshScheduler();
  },
  updateScheduledJob: async (id, input) => {
    await api.updateScheduledJob(id, input);
    await get().refreshScheduler();
  },
  deleteScheduledJob: async (id) => {
    await api.deleteScheduledJob(id);
    await get().refreshScheduler();
  },
  runScheduledJobNow: async (id) => {
    const result = await api.runScheduledJobNow(id);
    await get().refreshScheduler();
    return result;
  },
  stopScheduledJob: async () => {
    await api.stopScheduledJob();
    await get().refreshScheduler();
  },
  taskDraft: null,
  scheduleConversation: (conversationId) => {
    const conv = get().conversations.find((c) => c.id === conversationId);
    // Seed the instructions from what was actually asked here — the first real
    // request in the chat. A task made from a conversation should arrive
    // already saying something, not as an empty box next to a chat you now
    // have to re-read and summarise yourself.
    const firstAsk = conv?.messages.find((m) => m.role === "user")?.text.trim() ?? "";
    set({
      taskDraft: {
        name: conv?.title ?? "New task",
        prompt: firstAsk.slice(0, 2000),
        conversationId,
      },
    });
    get().setView("tasks");
  },
  clearTaskDraft: () => set({ taskDraft: null }),
  dismissDigest: async () => {
    set((s) => (s.digest ? { digest: { ...s.digest, unread: false } } : {}));
    if (api.inTauri()) await api.markDigestRead().catch(() => {});
  },

  startFromSkill: async (skill) => {
    // Most skills are just work, and work is a conversation. Only a skill that
    // actually ships a surface template has anything to put in a workspace, so
    // that — not the act of starting a skill — is what decides the mode. Asked
    // before the conversation exists, because `newConversation` pins the
    // workspace flag onto the row it creates. A fresh chat has no folder yet,
    // hence the `null`.
    let treeJson: string | null = null;
    // `EXP-3` (`RCP-UI-2`): a skill's workspace is offered only while the
    // experiment is on. Off, the skill runs as an ordinary chat.
    if (api.inTauri() && workspaceAvailable(get())) {
      try {
        treeJson = await api.skillSurface(skill.name, null);
      } catch {
        /* a bad or missing template shouldn't stop the skill from running */
      }
    }

    const wasWorkspace = get().workspaceMode;
    // The `skill` tool is how the model reads the steps at all (SKL-2 stage 2);
    // with tools off, "start from a skill" would start nothing.
    set({ workspaceMode: !!treeJson, workspaceShown: true, toolsEnabled: true });
    await get().newConversation();
    const convId = get().activeConversationId;
    if (!convId) {
      set({ workspaceMode: wasWorkspace });
      return;
    }
    set((s) => ({
      view: "chat",
      conversations: s.conversations.map((c) =>
        c.id === convId ? { ...c, skillName: skill.name } : c
      ),
    }));
    // Seed the template first, so the workspace is already furnished when the
    // agent's first turn arrives — the skill visibly hatches (PRES-7).
    if (treeJson) {
      try {
        const id = await api.setSurface(convId, treeJson);
        set((s) => ({
          surfaces: {
            ...s.surfaces,
            [convId]: { id, kind: "surface", title: "Workspace", data: JSON.parse(treeJson!) },
          },
        }));
      } catch {
        /* same: a surface that won't load isn't a reason not to run the skill */
      }
    }
    // Naming the skill *is* the kickoff prompt: the model reads the steps
    // itself with the `skill` tool (SKL-2 stage 2), rather than us pasting a
    // body the user would then see twice.
    await get().sendMessage(`Use your "${skill.name}" skill.`);
  },

  askAboutMail: async (from, subject, account) => {
    // Reading the message is a tool call, so tools have to be on for this chat.
    set({ toolsEnabled: true });
    await get().newConversation();
    if (!get().activeConversationId) return;
    set({ view: "chat" });
    const where = account ? ` in my ${account} account` : "";
    await get().sendMessage(`Summarise the mail from ${from}${where}, '${subject}'`);
  },

  verifications: {},
  verifyLoaded: {},
  loadVerifications: async (conversationId) => {
    if (!api.inTauri() || get().verifyLoaded[conversationId]) return;
    set((s) => ({ verifyLoaded: { ...s.verifyLoaded, [conversationId]: true } }));
    try {
      const checks = await api.verifyList(conversationId);
      set((s) => {
        const next = { ...s.verifications };
        for (const check of checks) {
          // A check running now is newer than what was kept.
          if (next[check.message_id]?.running) continue;
          next[check.message_id] = { running: false, progress: null, check, error: null };
        }
        return { verifications: next };
      });
    } catch {
      // Left unread: the answers show without marks, and the next visit reads again.
      set((s) => {
        const { [conversationId]: _gone, ...rest } = s.verifyLoaded;
        return { verifyLoaded: rest };
      });
    }
  },
  verifyMessage: async (messageId) => {
    const s = get();
    const convId = s.activeConversationId;
    if (!convId || !api.inTauri() || s.verifications[messageId]?.running) return;
    const patch = (p: Partial<VerifyEntry>) =>
      set((st) => {
        const before: VerifyEntry = st.verifications[messageId] ?? { running: false, progress: null, check: null, error: null };
        return { verifications: { ...st.verifications, [messageId]: { ...before, ...p } } };
      });
    patch({ running: true, progress: null, error: null });
    try {
      await api.verifyMessage(
        convId,
        messageId,
        (e) => {
          if (e.type === "progress") {
            const { type: _type, ...progress } = e;
            patch({ progress });
          } else if (e.type === "done") patch({ running: false, progress: null, check: e.check, error: null });
          else if (e.type === "cancelled") patch({ running: false, progress: null });
          else patch({ running: false, progress: null, error: e.message });
        },
        cloudTarget(),
      );
    } catch (err) {
      patch({ running: false, progress: null, error: err instanceof Error ? err.message : String(err) });
    }
    // The command is over: whatever the events said, nothing is still running.
    if (get().verifications[messageId]?.running) patch({ running: false, progress: null });
  },
  cancelVerify: () => {
    const convId = get().activeConversationId;
    if (convId && api.inTauri()) void api.verifyCancel(convId).catch(() => {});
  },
  markClaim: async (messageId, claimId, mark) => {
    const claim = await api.verifyMark(messageId, claimId, mark);
    set((s) => {
      const entry = s.verifications[messageId];
      if (!entry?.check) return {};
      const claims = entry.check.claims.map((c) => (c.id === claimId ? claim : c));
      return { verifications: { ...s.verifications, [messageId]: { ...entry, check: { ...entry.check, claims } } } };
    });
  },
  reviewClaim: async (messageId, claimId) => {
    const convId = get().activeConversationId;
    if (!convId || !api.inTauri()) return;
    const claim = await api.verifyReview(convId, messageId, claimId, cloudTarget());
    set((s) => {
      const entry = s.verifications[messageId];
      if (!entry?.check) return {};
      const claims = entry.check.claims.map((c) => (c.id === claimId ? claim : c));
      return { verifications: { ...s.verifications, [messageId]: { ...entry, check: { ...entry.check, claims } } } };
    });
  },
  reviseFromVerification: async (messageId) => {
    const request = await api.verifyRevise(messageId);
    await get().sendMessage(request);
  },

  contextBudget: DEFAULT_LOCAL_CTX,
  autoCompact: true,
  setAutoCompact: async (autoCompact) => {
    set({ autoCompact });
    if (api.inTauri()) await api.setSetting(AUTOCOMPACT_KEY, autoCompact ? "true" : "false");
  },
  refreshContextBudget: async () => {
    const state = get();
    const model = state.models.find((m) => m.id === state.selectedModelId) ?? state.models[0];
    set({ contextBudget: await resolveBudget(model, state.loadedModelId) });
  },

  bootstrap: async () => {
    // `bootstrapped` turns true only at the end, after many awaits. A second call in that time (React runs the
    // start effect twice in a dev build) would load everything again and listen to every app event twice, so a
    // phone's turn arrived twice in the open chat, each piece doubled.
    if (get().bootstrapped || bootStarted) return;
    bootStarted = true;
    if (!api.inTauri()) {
      // Browser preview: use mock data.
      set({
        conversations: mockConversations,
        bootstrapped: true,
      });
      return;
    }

    const [
      rows,
      prompt,
      readingScaleRaw,
      messageFontRaw,
      chatWidthRaw,
      telemetryRaw,
      autoCompactRaw,
      expertRaw,
      onboardedRaw,
      bornRaw,
      introducedRaw,
      autoReflectRaw,
      dockOpenRaw,
      dockWidthRaw,
      railWidthRaw,
      railGroupRaw,
      embedDeclinedRaw,
      indexExplainedRaw,
      tabSetRaw,
      projectRows,
      firstTimeRaw,
      ...autonomyRaw
    ] = await Promise.all([
      api.listConversations(),
      api.getSetting(SYSTEM_PROMPT_KEY),
      api.getSetting(READING_SCALE_KEY),
      api.getSetting(MESSAGE_FONT_KEY),
      api.getSetting(CHAT_WIDTH_KEY),
      api.getSetting(TELEMETRY_KEY),
      api.getSetting(AUTOCOMPACT_KEY),
      api.getSetting(EXPERT_KEY),
      api.getSetting(MEMORY_ONBOARDED_KEY),
      api.getSetting(SELF_BORN_KEY),
      api.getSetting(SELF_INTRODUCED_KEY),
      api.getSetting(REFLECT_AUTO_KEY),
      api.getSetting(DOCK_OPEN_KEY),
      api.getSetting(DOCK_WIDTH_KEY),
      api.getSetting(RAIL_WIDTH_KEY),
      api.getSetting(RAIL_GROUP_KEY),
      api.getSetting(EMBED_DECLINED_KEY),
      api.getSetting(INDEX_EXPLAINED_KEY),
      api.getSetting(TAB_SET_KEY),
      // `PRJ-UI-1`: loaded with the conversations rather than after them. The
      // Rail groups sessions under their project on its first paint, and a
      // list that arrives a beat later would reshuffle the whole Rail in front
      // of the user.
      api.listProjects(),
      // SMP-7a: loaded with the rest rather than a beat later. The refreshes
      // below call `maybeFirstTime`, and a flag that hasn't landed yet reads
      // as "never explained" — so this has to be settled before any of them
      // run, not merely soon after.
      Promise.all(FIRST_TIME_KEYS.map((k) => api.getSetting(`onboarded.${k}`))),
      ...AUTONOMY_CLASSES.map((c) => api.getSetting(`autonomy.${c.id}`)),
    ]);
    const conversations = rows.map(toConversation);
    const readingScale = readingScaleRaw ? Number(readingScaleRaw) || 1 : 1;
    applyReadingScale(readingScale);
    const messageFont = MESSAGE_FONTS.some((f) => f.id === messageFontRaw)
      ? (messageFontRaw as string)
      : "inter";
    applyMessageFont(messageFont);
    const chatWidth = CHAT_WIDTHS.some((c) => c.id === chatWidthRaw) ? (chatWidthRaw as string) : "narrow";
    applyChatWidth(chatWidth);
    // Poiesis's birthday is set once, the first time it runs after this ships —
    // the growth narrative counts from there, not from an install timestamp we
    // never recorded.
    let selfBorn = bornRaw ? Number(bornRaw) : NaN;
    if (!Number.isFinite(selfBorn)) {
      selfBorn = Date.now();
      api.setSetting(SELF_BORN_KEY, String(selfBorn)).catch(() => {});
    }
    const autonomy: Record<string, string> = {};
    AUTONOMY_CLASSES.forEach((c, i) => {
      autonomy[c.id] = autonomyRaw[i] || c.fallback;
    });
    const firstTimeFlags: Record<string, boolean> = {};
    FIRST_TIME_KEYS.forEach((k, i) => {
      firstTimeFlags[k] = firstTimeRaw[i] === "true";
    });
    // `SHL-17`: restore the header strip, dropping anything that no longer
    // resolves. A set that fails to parse is worth nothing and is discarded
    // rather than partially recovered.
    const projects = projectRows.map(toProject);
    // One global strip. A build that scoped the strip per project wrote the
    // live project's set onto its row; that is read once, only when there is
    // no global set yet, so the tabs someone had open do not vanish on upgrade.
    const liveProject = projects.find((p) => p.id === conversations[0]?.projectId);
    const { itemTabs, dockView } = validateTabSet(
      tabSetRaw ?? liveProject?.tabsJson,
      conversations
    );
    set({
      projects,
      selfBorn,
      selfIntroduced: introducedRaw === "true",
      // Learning from finished work is on unless the user turned it off.
      autoReflect: autoReflectRaw !== "false",
      autonomy,
      conversations,
      systemPrompt: prompt ?? DEFAULT_SYSTEM_PROMPT,
      readingScale,
      messageFont,
      chatWidth,
      telemetryEnabled: telemetryRaw === "true",
      // Homeostasis is on unless the user turned it off.
      autoCompact: autoCompactRaw !== "false",
      expert: expertRaw === "true",
      memoryOnboarded: onboardedRaw === "true",
      firstTimeFlags,
      firstTimeFlagsLoaded: true,
      embedDeclined: embedDeclinedRaw === "true",
      indexExplained: indexExplainedRaw === "true",
      // The Workbench is open unless the user closed it last time.
      dockOpen: dockOpenRaw !== "0",
      dockWidth: Math.min(720, Math.max(260, Number(dockWidthRaw) || DEFAULT_DOCK_WIDTH)),
      railWidth: clampRail(Number(railWidthRaw) || DEFAULT_RAIL_WIDTH),
      railGroup: RAIL_GROUPS.some((g) => g.id === railGroupRaw) ? (railGroupRaw as RailGroup) : "date",
      // `START-1`: no chat is opened at start, so no item of one is in front either.
      itemTabs,
      dockView,
      bootstrapped: true,
    });
    // Swallowed deliberately: a failed library read must not abort the rest of
    // bootstrap. It used to throw straight out of here, which skipped every
    // refresh below — including the one that flips `modelsLoaded`, so the
    // first-run guide could never appear on exactly the broken installs that
    // needed it most.
    await get().loadModelPrefs().catch(() => {});
    await get().refreshLibrary().catch(() => {});
    // `PRJ-UI-2`: a restored file tab's dot reads its own chat's change set,
    // and that chat may not be the live one.
    for (const convId of new Set(itemTabs.map((t) => t.conversationId).filter((c): c is string => !!c))) {
      get().refreshChanges(convId).catch(() => {});
    }
    // Cloud models load in the background (network) — don't block startup.
    // `modelsLoaded` flips once they land, so anything that keys off "no
    // models and no keys" (the first-run guide) judges a list that has
    // actually arrived rather than one that is merely still empty.
    Promise.all([get().refreshCloud(), get().refreshMediaModels(), get().refreshEndpoints()]).finally(() => {
      get().settleSelection();
      // The chosen model's window is only known now that its list is here.
      void get().refreshContextBudget();
      set({ modelsLoaded: true });
      // After `refreshCloud`, which says which keys there are.
      void get().preloadModelTabs();
    });
    get().refreshPersonas();
    get().refreshTeams();
    get().refreshContextBudget();
    get().refreshMemoryContext();
    get().refreshChangeProposals();
    get().refreshMemoryToolset();
    get().refreshSelf();
    get().refreshToolHealth();
    get().refreshScheduler();
    void get().refreshWaiting();
    void get().refreshUnread();
    void get().refreshBoard();
    void get().refreshOutcomes();
    get().refreshMcpPrompts();
    get().refreshApps();
    void refreshAppsFromComposio(get);
    get().loadEngines();
    get().loadPresets();
    listenForEngineEvents(get);
    listenForSelfEvents(set, get);
    maybeDailyProfileTick(get);
    scheduleCatchUpReflection(get);
    // Before the first chat opens, so a Workspace chat opens in the right layout
    // at once rather than flipping. A local read; it does not hold startup up.
    await get().loadExperiments();
  },

  setActiveConversation: async (id) => {
    // Rail rows call this unconditionally on every click, including a click on
    // the chat that's already active (e.g. returning to it from Settings) —
    // so "did the conversation actually change" has to be judged here, before
    // any of the below overwrites it with itself.
    const switchingConversation = id !== get().activeConversationId;
    // `RUN-3`: a finished run's summary does not follow you out of the chat.
    if (switchingConversation) {
      const leaving = get().activeConversationId;
      const left = leaving ? get().runSummaries[leaving] : undefined;
      if (leaving && left && !left.live) get().dismissRunSummary(leaving);
    }

    reflectOnLeaving(get, id);

    // A conversation carries its own workspace flag — switching sessions adopts
    // that session's layout (composed surface vs. classic message stream).
    const conv = get().conversations.find((c) => c.id === id);
    // `EXP-3`: with the experiment off a Workspace chat opens as a normal one.
    // Its flag is kept, so turning the experiment on brings the canvas back.
    const inWorkspace = !!conv?.workspace && workspaceAvailable(get());
    // The Workbench belongs to the conversation, not the window: its folder,
    // tree, selection and change history all reset and reload with the session.
    // A media model is sticky across messages but not across conversations
    // (Path E step 6) — "make me a picture" is a session, not a personality.
    // A new session opens on the chat model the user was last talking to.
    // Gated on an actual switch: re-selecting the already-active conversation
    // (e.g. clicking its Rail row to return from another view) must not snap
    // a just-picked media model back to the last chat model.
    const current = get().models.find((m) => m.id === get().selectedModelId);
    const restoreChatModel = switchingConversation && current?.modality && current.modality !== "chat";
    // Bound state still waiting for its debounced save is written now, before
    // the chat it belongs to goes out of view.
    if (switchingConversation) flushAllSurfaceStates();
    set({
      activeConversationId: id,
      view: "chat",
      ...(restoreChatModel ? { selectedModelId: get().lastChatModelId } : {}),
      workspaceMode: inWorkspace,
      // The surface is a tool call, so a workspace chat needs tools, same as
      // turning the mode on (see setWorkspaceMode).
      ...(inWorkspace ? { toolsEnabled: true } : {}),
      // Opening a workspace chat opens its canvas, not the stream behind it.
      workspaceShown: true,
      surfaceUnseen: inWorkspace ? withoutKey(get().surfaceUnseen, id) : get().surfaceUnseen,
      // Item tabs stay open across a switch; each one remembers its own chat.
      // Only focus moves: the sidebar goes back to its overview. An item being
      // opened in that chat sets its focus right after this.
      ...(switchingConversation ? { selected: null, activeItemId: null } : {}),
      folderTree: {},
      expandedDirs: [],
      touchedFiles: {},
      trash: [],
      folderError: null,
      indexState: null,
      indexProgress: null,
      indexError: null,
      duplicateGroups: null,
      duplicateScanPath: null,
      duplicatesError: null,
    });
    if (switchingConversation) applyChatModel(get, set);
    persistTabSet(get());
    // `TEAM-20`: opening a session a run changed while nobody watched clears its dot.
    if (get().unreadIds.includes(id)) {
      set((st) => ({ unreadIds: st.unreadIds.filter((x) => x !== id) }));
      if (api.inTauri()) void api.markSeen(id).catch(() => {});
    }
    if (!api.inTauri()) return;
    get().refreshTree().catch(() => {});
    get().refreshTrash().catch(() => {});
    get().refreshChanges(id).catch(() => {});
    get().refreshIndexStatus().catch(() => {});
    const rows = await api.listMessages(id);
    // `SUB-UI-1`: after the messages land, so the children can be hung off the
    // turns that started them.
    setTimeout(() => get().loadSubRuns(id).catch(() => {}), 0);
    // Load any saved workspace blocks and attach them to their anchor message
    // (Generative UI). A block with no message_id trails the last assistant turn.
    let blocksByMessage: Record<string, BlockView[]> = {};
    let orphanBlocks: BlockView[] = [];
    let surface: BlockView | undefined;
    try {
      const dbBlocks = await api.listBlocks(id);
      for (const b of dbBlocks) {
        const view = toBlockView(b);
        // The live composed interface lives in its own slice, not the transcript.
        if (b.kind === "surface") {
          surface = view;
          continue;
        }
        if (b.message_id) {
          (blocksByMessage[b.message_id] ??= []).push(view);
        } else {
          orphanBlocks.push(view);
        }
      }
    } catch {
      /* ignore */
    }
    // Load any saved artifacts for the Workbench (CHT-6) and re-attach each one
    // to the turn that made it, or its inline chip (`ArtifactChips`) vanishes
    // from the message stream on every reload even though the artifact itself
    // is still right there in the Workbench's own list.
    let arts: api.Artifact[] = [];
    let artifactIdsByMessage: Record<string, string[]> = {};
    try {
      arts = await api.listArtifacts(id);
      for (const a of arts) {
        if (a.message_id) (artifactIdsByMessage[a.message_id] ??= []).push(a.id);
      }
    } catch {
      /* ignore */
    }
    const messages = rows.map(toMessage);
    // `REG-4`: the commands this chat traced, so a reload shows the notes the
    // session did, and a skill command's bubble keeps its `/name` chip.
    let traces: api.CommandRecord[] = [];
    try {
      traces = await api.conversationCommands(id);
    } catch {
      /* a chat without its notes is still a chat */
    }
    for (const m of messages) {
      if (blocksByMessage[m.id]) m.blocks = blocksByMessage[m.id];
      if (artifactIdsByMessage[m.id]) m.artifactIds = artifactIdsByMessage[m.id];
      const traced = traces.find((t) => t.messageId === m.id);
      if (traced) m.command = { name: traced.name, args: traced.args };
    }
    // `JOB-1`: a generation can outlive the view that started it. Re-attach to
    // anything still running so the turn shows its tile and its Cancel again,
    // rather than a finished-looking turn with nothing in it.
    try {
      const running = await api.listRunningMediaJobs(id);
      if (running.length) {
        const tracked: AppState["mediaJobs"] = {};
        for (const job of running) {
          const target = job.message_id && messages.find((m) => m.id === job.message_id);
          if (!target) continue;
          target.streaming = true;
          target.pendingMedia = {
            modality: job.modality,
            aspectRatio: job.aspect_ratio ?? undefined,
            startedAt: job.started_at,
            jobId: job.id,
          };
          tracked[job.id] = {
            conversationId: id,
            messageId: target.id,
            stepId: target.steps?.[0]?.id ?? "",
          };
        }
        set((s) => ({ mediaJobs: { ...s.mediaJobs, ...tracked } }));
      }
    } catch {
      /* ignore */
    }
    if (orphanBlocks.length) {
      const lastAssistant = [...messages].reverse().find((m) => m.role === "assistant");
      if (lastAssistant) lastAssistant.blocks = [...(lastAssistant.blocks ?? []), ...orphanBlocks];
    }
    set((s) => ({
      conversations: s.conversations.map((c) =>
        c.id === id
          ? { ...c, messages: withSubRuns(keepLive(c.messages, keepThoughts(c.messages, messages)), s.subRuns) }
          : c
      ),
      commandNotes: {
        ...s.commandNotes,
        // What this session wrote since it opened is already in the log, so the
        // log is the whole truth; nothing is merged.
        [id]: traces.map((t) => ({
          id: `cmd-${t.at}-${t.name}`,
          name: t.name,
          args: t.args,
          by: t.by,
          outcome: t.outcome as CommandNoteView["outcome"],
          note: t.note ?? undefined,
          at: t.at,
          messageId: t.messageId ?? undefined,
        })),
      },
      surfaces: { ...s.surfaces, [id]: surface },
      // Nothing is selected on arrival — opening a chat shouldn't yank the
      // viewer onto an old artifact.
      artifacts: { ...s.artifacts, [id]: arts },
    }));
    // Again, now that the chat's answers are here to say which model it used.
    if (switchingConversation && get().activeConversationId === id) applyChatModel(get, set);
    // Load durable session state for context injection + the header strip (Phase C).
    try {
      const raw = await api.getSessionState(id);
      const parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      set((s) => ({ sessionState: { ...s.sessionState, [id]: parsed } }));
    } catch {
      /* ignore */
    }
  },

  startProjectId: null,
  setStartProject: (startProjectId) => set({ startProjectId }),

  openStart: () => {
    const leaving = get().activeConversationId;
    if (!leaving) {
      set({ view: "chat" });
      return;
    }
    reflectOnLeaving(get);
    const left = get().runSummaries[leaving];
    if (left && !left.live) get().dismissRunSummary(leaving);
    flushAllSurfaceStates();
    set({
      view: "chat",
      activeConversationId: null,
      startProjectId: null,
      workspaceMode: false,
      activeItemId: null,
      selected: null,
      folderTree: {},
      expandedDirs: [],
      touchedFiles: {},
      trash: [],
      folderError: null,
      indexState: null,
      indexProgress: null,
      indexError: null,
    });
    persistTabSet(get());
  },

  beginChat: async () => {
    const { selectedModelId: picked, startProjectId } = get();
    await get().newConversation();
    const chat = get().activeConversationId;
    // A new chat opens on the default model; what was picked on the Start page goes over it.
    if (get().selectedModelId !== picked && get().models.some((m) => m.id === picked)) get().selectModel(picked);
    if (!chat || !startProjectId) return;
    set({ startProjectId: null });
    await get().moveSessionToProject(chat, startProjectId);
    get().refreshTree().catch(() => {});
  },

  newConversation: async () => {
    // REF-3: starting a new chat leaves the current one behind just as much as
    // switching to another does — reflect on it before it scrolls out of reach.
    reflectOnLeaving(get);
    // Starting a chat while workspace mode is on pins the new session to it.
    const workspace = get().workspaceMode;
    // `PRJ-UI-2`: the `+` in the session zone starts a new session *in the
    // project you are in*, not a loose chat beside it. One call site, and it
    // is why the strip never needed to learn what a project is.
    const from = get().conversations.find((c) => c.id === get().activeConversationId);
    const projectId = from?.projectId ?? null;
    const folderPath = projectId ? (from?.folderPath ?? null) : null;
    if (!api.inTauri()) {
      const id = `c-${Date.now()}`;
      set((s) => ({
        conversations: [
          {
            id,
            title: "New chat",
            updatedAt: Date.now(),
            messages: [],
            workspace,
            projectId,
            folderPath,
          },
          ...s.conversations,
        ],
        activeConversationId: id,
        workspaceShown: true,
        view: "chat",
        selected: null,
        activeItemId: null,
      }));
      openOnPreferredModel(get, set);
      return;
    }
    const created = await api.createConversation("New chat", undefined, workspace);
    if (projectId) await api.setConversationProject(created.id, projectId);
    set((s) => ({
      conversations: [{ ...toConversation(created), projectId, folderPath }, ...s.conversations],
      activeConversationId: created.id,
      workspaceShown: true,
      view: "chat",
      selected: null,
      activeItemId: null,
    }));
    openOnPreferredModel(get, set);
    persistTabSet(get());
  },

  retryAnswer: async (messageId) => {
    const state = get();
    const convId = state.activeConversationId;
    if (!convId || !api.inTauri() || busyIn(state, convId)) return;
    const list = state.conversations.find((c) => c.id === convId)?.messages ?? [];
    const answer = list.findIndex((m) => m.id === messageId);
    const turn = list.slice(0, Math.max(answer, 0)).reverse().find((m) => m.role === "user" && isPersistedId(m.id));
    if (turn) await get().retryTurn(turn.id);
  },

  takeAutoOffer: async (messageId) => {
    const s = get();
    const convId = s.activeConversationId;
    const offer = s.conversations.find((c) => c.id === convId)?.messages.find((m) => m.id === messageId)?.autoOffer;
    if (!convId || !offer || offer.taken) return;
    patchAssistant(set, convId, messageId, { autoOffer: { ...offer, taken: true } });
    get().pickModel(offer.modelId);
  },

  markEffortByHand: (convId) =>
    set((s) => (s.effortByHand.includes(convId) ? {} : { effortByHand: [...s.effortByHand, convId] })),

  answerAgainWith: async (messageId, modelId, tooWeak) => {
    const s = get();
    const convId = s.activeConversationId;
    const pick = s.conversations.find((c) => c.id === convId)?.messages.find((m) => m.id === messageId)?.autoPick;
    if (!convId || !pick || busyIn(s, convId)) return;
    // The click is the label: the pick was too strong or too weak.
    if (api.inTauri()) void api.modelPickLabel(pick.decision, tooWeak).catch(() => {});
    get().pickModel(modelId);
    await get().retryAnswer(messageId);
  },

  retryTurn: async (messageId, text) => {
    const state = get();
    const convId = state.activeConversationId;
    if (!convId || !api.inTauri() || busyIn(state, convId) || !isPersistedId(messageId)) return;
    const list = state.conversations.find((c) => c.id === convId)?.messages ?? [];
    const at = list.findIndex((m) => m.id === messageId);
    if (at < 0) return;
    // What would be lost without having been said: later messages of yours (an edit
    // box says that itself), and files changed since.
    const later = text === undefined && list.slice(at + 1).some((m) => m.role === "user");
    if (later || (await api.changesSince(convId, messageId).catch(() => 0)) > 0) {
      get().requestRewind(messageId, true, text);
      return;
    }
    await get().rewindTo(messageId, { undoFiles: false, putBack: false, retry: true, text });
  },

  forkAt: async (messageId) => {
    const convId = get().activeConversationId;
    if (!convId || !api.inTauri() || !isPersistedId(messageId)) return;
    await get().openSessionFromFork(await api.forkConversation(convId, messageId));
  },

  resumeLastRun: async () => {
    const state = get();
    const convId = state.activeConversationId;
    const model = state.models.find((m) => m.id === state.selectedModelId) ?? state.models[0];
    if (!convId || !model || busyIn(state, convId) || !api.inTauri()) return;
    const held = localModelNotice(state, convId, model);
    if (held) {
      set({ modelNotice: held });
      return;
    }

    const assistantId = `a-${Date.now()}`;
    const assistantMsg: Message = {
      id: assistantId,
      role: "assistant",
      model: { name: model.name, provenance: model.provenance },
      steps: [],
      text: "",
      streaming: true,
      createdAt: Date.now(),
    };
    markBusy(set, convId, seatOf(model.provenance));
    set((s) => ({
      conversations: s.conversations.map((c) =>
        c.id === convId
          ? { ...c, updatedAt: Date.now(), messages: [...c.messages, assistantMsg] }
          : c
      ),
    }));

    const engineError = await ensureEngineForModel(get, model);
    if (engineError) {
      patchAssistant(set, convId, assistantId, { text: engineError, streaming: false });
      markIdle(set, convId);
      return;
    }

    // `/continue` carries `/steps` and `/effort` like any other turn. It never
    // carries Plan first: it picks up a run that was already going, and making
    // it read-only half way would strand it.
    const turn = turnRunOptions({ ...state.turnModifiers, planFirst: undefined });
    reseedModifiers(set, get);
    await streamAssistantTurn(set, get, {
      convId,
      assistantId,
      model,
      // A resumed run's transcript is rebuilt in Rust from the session log,
      // because that is the only place the interrupted run's tool results
      // survive. The prose on screen would send the work away.
      start: (onEvent) =>
        api.resumeRun(convId, onEvent, {
          toolsEnabled: get().toolsEnabled,
          target: targetFor(model),
          model: turnModelFor(model),
          turn,
        }),
    });
  },

  startUnaskedReply: async (convId, role, nudge) => {
    // `TEAM-18`: the person wrote nothing, so there is no bubble of theirs: only the reply, streamed
    // like a resumed run's. The backend saves its one row and says who gave it.
    const state = get();
    const model = state.models.find((m) => m.id === state.selectedModelId) ?? state.models[0];
    // Nobody asked for this reply, so a busy local model just means it is not given.
    if (!model || busyIn(state, convId) || localModelNotice(state, convId, model) || !api.inTauri()) return;
    const assistantId = `a-${Date.now()}`;
    const assistantMsg: Message = {
      id: assistantId,
      role: "assistant",
      model: { name: model.name, provenance: model.provenance },
      steps: [],
      text: "",
      streaming: true,
      createdAt: Date.now(),
    };
    markBusy(set, convId, seatOf(model.provenance));
    set((s) => ({
      conversations: s.conversations.map((c) =>
        c.id === convId ? { ...c, updatedAt: Date.now(), messages: [...c.messages, assistantMsg] } : c
      ),
    }));
    const engineError = await ensureEngineForModel(get, model);
    if (engineError) {
      set((s) => ({
        conversations: s.conversations.map((c) =>
          c.id === convId ? { ...c, messages: c.messages.filter((m) => m.id !== assistantId) } : c
        ),
      }));
      markIdle(set, convId);
      return;
    }
    await streamAssistantTurn(set, get, {
      convId,
      assistantId,
      model,
      start: (onEvent) =>
        api.runTurn(
          {
            conversationId: convId,
            text: nudge,
            attachments: [],
            refs: [],
            pendingActions: [],
            spoken: false,
            model: turnModelFor(model),
            target: targetFor(model),
            options: { addressed: role, unasked: true },
            toolsEnabled: get().toolsEnabled,
          },
          onEvent
        ),
    });
    // One unasked reply for each message of the person: the rule says so, and asking costs nothing then.
    await chimeIn(get, convId);
  },

  openSessionFromFork: async (conversation) => {
    set((s) => ({ conversations: [toConversation(conversation), ...s.conversations] }));
    await get().setActiveConversation(conversation.id);
  },

  compactNow: async (convId, focus) => {
    const state = get();
    const conv = state.conversations.find((c) => c.id === convId);
    const model = state.models.find((m) => m.id === state.selectedModelId) ?? state.models[0];
    if (!conv || !model) return "Start a conversation first.";
    // The same cut auto-compaction makes, only taken now instead of at overflow:
    // everything after the last summary except the turns I'd keep verbatim.
    const keep = conv.workspace ? KEEP_RECENT_WORKSPACE : KEEP_RECENT;
    const all = conv.messages.filter((m) => m.text.trim().length > 0 && isPersistedId(m.id));
    const from = conv.summaryUptoMessageId
      ? all.findIndex((m) => m.id === conv.summaryUptoMessageId)
      : -1;
    const pending = all.slice(from + 1);
    if (pending.length <= keep) return "There isn't enough older conversation to summarise yet.";
    const boundary = pending[pending.length - keep - 1];
    try {
      const summary = await api.compactConversation(convId, boundary.id, targetFor(model), focus);
      set((s) => ({
        conversations: s.conversations.map((c) =>
          c.id === convId ? { ...c, summary, summaryUptoMessageId: boundary.id } : c
        ),
      }));
      return null;
    } catch (e) {
      return String(e);
    }
  },

  renameConversation: async (id, title) => {
    set((s) => ({
      conversations: s.conversations.map((c) => (c.id === id ? { ...c, title } : c)),
    }));
    if (api.inTauri()) await api.renameConversation(id, title);
  },

  deleteConversation: async (id) => {
    if (api.inTauri()) await api.deleteConversation(id);
    set((s) => {
      const remaining = s.conversations.filter((c) => c.id !== id);
      const active = s.activeConversationId === id ? remaining[0]?.id ?? null : s.activeConversationId;
      // Its item tabs go with it: nothing they point at resolves any more.
      const itemTabs = s.itemTabs.filter((t) => t.conversationId !== id);
      const itemGone = !!s.activeItemId && !itemTabs.some((t) => itemKey(t) === s.activeItemId);
      return {
        conversations: remaining,
        activeConversationId: active,
        itemTabs,
        ...(itemGone ? { activeItemId: null, selected: null } : {}),
      };
    });
    persistTabSet(get());
  },

  sendMessage: async (text, attachments = [], sendOpts) => {
    // `START-1`: sent from the Start page, the message begins a chat.
    if (!sendOpts?.to && !get().activeConversationId) await get().beginChat();
    // `OVR-9`: written from the control center. A chat that is not the open one keeps its own
    // model (`away`), and what belongs to the composer (chips, draft) is left alone while the
    // composer is not on screen (`offscreen`).
    const away = !!sendOpts?.to && sendOpts.to !== get().activeConversationId;
    const offscreen = !!sendOpts?.to && (away || get().view !== "chat");
    if (sendOpts?.to && !(await loadMessagesOf(set, get, sendOpts.to))) {
      sendOpts.taken?.("I could not read that chat. Send it again in a moment.");
      return;
    }
    const state = get();
    const convId = sendOpts?.to ?? state.activeConversationId;
    // A chat that works is steered, not sent to; other chats working say nothing here.
    if (!convId || busyIn(state, convId)) return;
    // `PLF-4`: a plain yes typed under a plan that waits for one is the Go ahead.
    // Without this "go on" planned the whole task again from the start.
    if (!sendOpts?.approvedPlan && (offscreen || !state.planRevising) && !attachments.length && isPlainYes(text)) {
      const msgs = state.conversations.find((c) => c.id === convId)?.messages ?? [];
      const lastMsg = msgs[msgs.length - 1];
      if (lastMsg?.role === "assistant" && lastMsg.plan?.awaiting_approval) {
        sendOpts = { ...sendOpts, approvedPlan: lastMsg.plan };
      } else if (
        !away &&
        lastMsg?.role === "assistant" &&
        isPersistedId(lastMsg.id) &&
        (["max_steps", "stuck", "aborted", "timeout"] as (string | undefined)[]).includes(lastMsg.stopReason)
      ) {
        // After a run that stopped at its limit, "go on" is Continue where I
        // stopped: the same plan, its results kept, nothing planned again.
        sendOpts?.taken?.(null);
        return get().resumeLastRun();
      }
    }
    const wanted = away ? chatModelOf(state, state.conversations.find((c) => c.id === convId)) : state.selectedModelId;
    const selected = state.models.find((m) => m.id === wanted) ?? state.models[0];
    // A click in the interface needs an answer, not a picture: with an image or
    // video model picked, the last chat model takes the action turn.
    let model =
      sendOpts?.action && selected?.modality && selected.modality !== "chat"
        ? (state.models.find((m) => m.id === state.lastChatModelId) ?? selected)
        : selected;
    if (!model && sendOpts?.spoken) {
      // The voice surface has no chat to show an error in.
      getSpeechBridge()?.fail("There is no model to answer with yet. Open Models and choose one.");
      return;
    }

    // Belt and braces (`PIK-2`): `run_agent` must never be handed an image or
    // video model. The composer already routes these to `createMedia`, but a
    // media id reaching the agent loop would fail deep in the engine with an
    // unrecognisable error, so reroute here rather than trusting one caller.
    if (model?.modality && model.modality !== "chat") {
      // An interaction with the interface is not a prompt to draw from. Only
      // reached when there is no chat model to fall back to at all.
      sendOpts?.taken?.(null);
      if (!sendOpts?.action) await get().createMedia({ prompt: text, modelId: model.id });
      return;
    }

    // `TEAM-1`: a persona who leads this turn answers on the model it pins. Handing a chat
    // over in the window picks that model already; these are the two ways a persona leads
    // that the window does not pick: one message (`/lead mira <message>`), and a chat the
    // place it started in gives a persona, which keeps that model from then on.
    let pinnedUsed = false;
    if (!sendOpts?.action) {
      const pinned = await pinnedModel(offscreen ? { ...state, turnModifiers: {} } : state, convId);
      if (pinned) {
        pinnedUsed = true;
        model = pinned.model;
        if (pinned.keep) {
          if (away) void get().setConversationModel(convId, pinned.model.id);
          else get().selectModel(pinned.model.id);
        }
      }
    }

    // `PICK-5`: Auto chooses for this chat, from the message's own words. A chat that is not open
    // keeps the model of its last answer; a new one has none yet.
    const started = !!state.conversations.find((c) => c.id === convId)?.messages.length;
    const judged =
      !(away && started) && !pinnedUsed && !sendOpts?.action && !sendOpts?.approvedPlan && !sendOpts?.skill && willPick(get(), convId, text, attachments);

    // `PAR-8`: one local run at a time. The composer asks this before it clears; this is
    // for every other way a turn starts, and for a leader whose pinned model is local.
    // Nothing awaits between here and `markBusy`, so two sends cannot both pass.
    // A chat Auto chooses for is asked about once the model is known.
    const held = judged ? null : localModelNotice(get(), convId, model);
    if (held) {
      sendOpts?.taken?.(held);
      if (offscreen) return;
      set({ modelNotice: held });
      if (sendOpts?.spoken) getSpeechBridge()?.fail(held);
      else if (!sendOpts?.action && !sendOpts?.approvedPlan) {
        set({ composerRequest: { text, nonce: Date.now() } });
      }
      return;
    }

    // `CMP-6`: the chips are for this message and no other. Taken here, in the
    // one place every user turn passes through, so none can outlive its send.
    // A change asked for under a plan that waits is planned again, not carried out.
    const before = state.conversations.find((c) => c.id === convId)?.messages ?? [];
    const revising = !!before[before.length - 1]?.plan?.awaiting_approval;
    const chips: TurnModifiers = offscreen
      ? { planFirst: state.planFirstDefault || revising || undefined }
      : state.turnModifiers;
    const turn = sendOpts?.action ? undefined : turnRunOptions(chips, sendOpts);
    if (!offscreen && !sendOpts?.action) reseedModifiers(set, get);
    // `VTN-1`: the user spoke this turn and will hear the reply.
    const spoken = sendOpts?.spoken === true;

    const conv = state.conversations.find((c) => c.id === convId);
    const isFirstMessage = !conv || conv.messages.length === 0;

    // Optimistic user turn.
    const userMsg: Message = {
      id: `u-${Date.now()}`,
      role: "user",
      text,
      attachments: attachments.length ? attachments : undefined,
      // `SKC-2`: a skill command's bubble says which one it was.
      command: sendOpts?.skill
        ? { name: sendOpts.skill, args: skillWords(sendOpts) }
        : undefined,
      spoken: spoken || undefined,
      createdAt: Date.now(),
    };
    const assistantId = `a-${Date.now()}`;
    const assistantMsg: Message = {
      id: assistantId,
      role: "assistant",
      model: { name: model.name, provenance: model.provenance },
      choosing: judged || undefined,
      steps: [],
      text: "",
      streaming: true,
      spoken: spoken || undefined,
      createdAt: Date.now() + 1,
    };
    // While Auto chooses, the chat takes no seat on the local engine.
    markBusy(set, convId, judged ? "other" : seatOf(model.provenance));
    set((s) => ({
      conversations: s.conversations.map((c) =>
        c.id === convId
          ? { ...c, updatedAt: Date.now(), messages: [...c.messages, userMsg, assistantMsg] }
          : c
      ),
      // `EDT-2`: the implicit reference only offers a *recent* image — three
      // turns out, "make it warmer" is more likely about something else the
      // conversation has moved on to than about a picture from a while ago.
      lastMediaArtifact:
        s.lastMediaArtifact && s.lastMediaArtifact.conversationId === convId
          ? s.lastMediaArtifact.turnsAgo >= 3
            ? null
            : { ...s.lastMediaArtifact, turnsAgo: s.lastMediaArtifact.turnsAgo + 1 }
          : s.lastMediaArtifact,
    }));

    if (isFirstMessage && !sendOpts?.action && !sendOpts?.again) {
      get().renameConversation(convId, deriveTitle(text));
    }

    let pickedLevel: AutoLevel | undefined;
    if (judged) {
      const picked = await autoPickFor(get, set, convId, text, attachments, model);
      model = picked.model;
      pickedLevel = picked.autoPick?.level;
      const busy = localModelNotice(get(), convId, model);
      if (busy) {
        sendOpts?.taken?.(busy);
        set((s) => ({
          ...(offscreen ? {} : { modelNotice: busy, composerRequest: { text, nonce: Date.now() } }),
          conversations: s.conversations.map((c) =>
            c.id === convId
              ? { ...c, messages: c.messages.filter((m) => m.id !== userMsg.id && m.id !== assistantId) }
              : c
          ),
        }));
        if (spoken) getSpeechBridge()?.fail(busy);
        markIdle(set, convId);
        return;
      }
      markBusy(set, convId, seatOf(model.provenance));
      patchAssistant(set, convId, assistantId, {
        model: { name: model.name, provenance: model.provenance },
        choosing: undefined,
        autoPick: picked.autoPick,
      });
    }
    sendOpts?.taken?.(null);

    // `PICK-7`: a chat Auto chose for thinks as hard as its level asks, unless the person
    // set the effort, for this message or for this chat.
    let options = turn;
    if (!sendOpts?.action && !options?.effort && !get().effortByHand.includes(convId)) {
      const level = pickedLevel ?? chatLevel(get().conversations.find((c) => c.id === convId));
      const effort = level ? LEVEL_EFFORT[level] : null;
      if (effort) options = { ...options, effort };
    }
    // `PICK-7`: a later message that reads harder than the chat's level offers the stronger
    // model under its answer. Asked beside the turn, so it never holds it up.
    const offer =
      !offscreen && !judged && !pinnedUsed && !sendOpts?.action && !sendOpts?.approvedPlan && !sendOpts?.skill && !sendOpts?.again
        ? strongerFor(get, convId, text, attachments)
        : null;

    // Browser preview can't reach a model.
    if (!api.inTauri()) {
      patchAssistant(set, convId, assistantId, {
        text: "_Run the desktop app with a model loaded to get a real response._",
        streaming: false,
      });
      markIdle(set, convId);
      return;
    }

    // `EPI-UI-1`: "Do it the same way" adds what I recorded of that conversation, here
    // and nowhere else; the chip is spent with this send.
    const taken = offscreen ? undefined : state.turnModifiers.lastTime;
    const input: api.TurnInput = {
      conversationId: convId,
      text,
      action: sendOpts?.action,
      attachments: attachments.map((a) => ({
        kind: a.kind,
        name: a.name,
        path: a.path || "",
        dataUri: a.dataUri,
      })),
      // `CMP-3`: things the user pointed at with `+`. Named in the model's copy
      // only; it reads them with `read_conversation` / `read_artifact` itself.
      refs: sendOpts?.refs ?? [],
      pendingActions: [],
      lastTime: taken
        ? { at: taken.at, conversationId: taken.conversationId, digest: taken.digest, skill: taken.skill }
        : undefined,
      spoken,
      model: turnModelFor(model),
      target: targetFor(model),
      options,
      toolsEnabled: get().toolsEnabled,
    };

    // The rows first, before the engine starts: a start that fails, or an app
    // closed while it loads, still leaves the message behind.
    let saved: api.SavedTurn;
    try {
      saved = await api.saveTurn(input);
    } catch (e) {
      const msg = `I couldn't save your message. ${String(e)}`;
      if (spoken) getSpeechBridge()?.fail(msg);
      patchAssistant(set, convId, assistantId, { text: msg, streaming: false });
      markIdle(set, convId);
      return;
    }
    patchAssistant(set, convId, userMsg.id, { id: saved.userMessageId });
    patchAssistant(set, convId, assistantId, { id: saved.assistantMessageId });
    void offer?.then((autoOffer) => autoOffer && patchAssistant(set, convId, saved.assistantMessageId, { autoOffer }));
    // `SKC-2`: the trace carries the message's real id, which is how its
    // bubble finds its `/name` chip again after a reload.
    if (sendOpts?.skill) {
      get().recordCommand(convId, {
        name: sendOpts.skill,
        args: skillWords(sendOpts),
        by: "user",
        outcome: "done",
        messageId: saved.userMessageId,
      });
    }

    // Readiness gating (§7.4): a local turn needs llama-server actually running
    // *this* model. Start it on demand (visible via the status bar)
    // rather than letting the request fail with "No model is loaded yet".
    const failTurn = async (msg: string) => {
      if (spoken) getSpeechBridge()?.fail(msg);
      patchAssistant(set, convId, saved.assistantMessageId, { text: msg, streaming: false });
      markIdle(set, convId);
      try {
        await api.finalizeMessage(saved.assistantMessageId, msg);
      } catch {
        /* ignore */
      }
    };
    if (model.provenance === "local") {
      const st = get();
      if (!st.engineReady || st.loadedModelId !== model.id) {
        try {
          await get().loadModelById(model.id);
        } catch (e) {
          await failTurn(
            `I couldn't start the engine for “${model.name}”. ${String(e)}`
          );
          return;
        }
      }
      if (!get().engineReady) {
        await failTurn(
          "No model is loaded yet. Open Models and choose a model to start the engine."
        );
        return;
      }
    }

    // W2: queued workspace interactions ride on this message instead of having
    // spent a model turn each. Rust words them into the model's copy.
    const pending = get().pendingActions[convId] ?? [];
    if (pending.length) set((s) => ({ pendingActions: { ...s.pendingActions, [convId]: [] } }));

    // The composed surface's state saves after a pause, and the prompt Rust
    // builds reads it from the database.
    flushAllSurfaceStates();
    // The meter reads the engine's window as it is now, not as it was when the
    // model was picked.
    if (!away) void resolveBudget(model, get().loadedModelId).then((contextBudget) => set({ contextBudget }));

    await streamAssistantTurn(set, get, {
      convId,
      assistantId: saved.assistantMessageId,
      model,
      spoken,
      start: (onEvent) =>
        api.runTurn({ ...input, pendingActions: pending, toolsEnabled: get().toolsEnabled, saved }, onEvent),
    });
    // `TEAM-18`: in a session a team leads, one of the other personas may add something.
    await chimeIn(get, convId);
  },

  sendBlockAction: async (blockId, humanText, payload) => {
    const state = get();
    const convId = state.activeConversationId;
    if (!convId || busyIn(state, convId)) return;
    const conv = state.conversations.find((c) => c.id === convId);
    if (!state.models.find((m) => m.id === state.selectedModelId) && !state.models[0]) return;

    // Deterministic session-state auto-patch from the interaction (Phase C):
    // no model round-trip needed to remember pins / form submissions.
    const autoPatch = autoPatchForAction(conv, blockId, payload);
    if (autoPatch) applySessionPatch(set, get, convId, autoPatch);

    // W2 (workspace mode): pure state mutations don't spend a model turn — the
    // UI already applied them. Queue a note the next real message will carry.
    // Typed blocks only: a composed surface names its own actions, and a button
    // it calls "pin" is a request the model has to see.
    const action = String(payload.action ?? "");
    if (
      state.workspaceMode &&
      payload.a === "block_action" &&
      (action === "pin" || action === "unpin" || action === "set_step")
    ) {
      set((s) => ({
        pendingActions: {
          ...s.pendingActions,
          [convId]: [...(s.pendingActions[convId] ?? []), humanText],
        },
      }));
      return;
    }

    // From here it is an ordinary turn, so it goes the ordinary way. The model
    // sees the sentence plus a compact action payload; the transcript renders
    // it as a chip (see UserTurn).
    await get().sendMessage(
      `${humanText}\n\n\`\`\`poiesis-action\n${JSON.stringify(payload)}\n\`\`\``,
      [],
      { action: humanText }
    );
  },

  setBlockState: (blockId, blockState) => {
    const convId = get().activeConversationId;
    if (!convId) return;
    patchBlock(set, convId, blockId, { state: blockState });
    if (api.inTauri()) {
      api.updateBlockState(blockId, JSON.stringify(blockState)).catch(() => {});
    }
  },

  browserSessions: {},
  stopBrowsing: async (conversationId) => {
    set((s) => {
      const open = s.browserSessions[conversationId];
      if (!open) return {};
      return {
        browserSessions: { ...s.browserSessions, [conversationId]: { ...open, closed: true } },
      };
    });
    if (api.inTauri()) {
      await api.stopBrowser(conversationId).catch(() => {});
    }
  },
  dismissBrowserPanel: (conversationId) => {
    set((s) => {
      const next = { ...s.browserSessions };
      delete next[conversationId];
      return { browserSessions: next };
    });
    // The record outlives the live session, so dismissing has to clear it too
    // — otherwise the panel reappears the next time this chat is opened.
    if (api.inTauri()) api.forgetBrowserSession(conversationId).catch(() => {});
  },
  refreshBrowserSession: async (conversationId) => {
    if (!api.inTauri()) return;
    // A reload wipes the store but not the live Chrome process — without this,
    // the panel would stay blank while a session is still open.
    const state = await api.browserState(conversationId).catch(() => null);
    set((s) => {
      if (!state) {
        if (!s.browserSessions[conversationId]) return {};
        const next = { ...s.browserSessions };
        delete next[conversationId];
        return { browserSessions: next };
      }
      return { browserSessions: { ...s.browserSessions, [conversationId]: state } };
    });
  },

  desktopSessions: {},
  desktopApp: null,
  refreshDesktopSession: async (conversationId) => {
    if (!api.inTauri()) return;
    const state = await api.desktopState(conversationId).catch(() => null);
    set((s) => {
      if (!state) {
        if (!s.desktopSessions[conversationId]) return {};
        const next = { ...s.desktopSessions };
        delete next[conversationId];
        return { desktopSessions: next };
      }
      return { desktopSessions: { ...s.desktopSessions, [conversationId]: state } };
    });
  },

  surfaces: {},
  setSurfaceState: (stateObj) => {
    const convId = get().activeConversationId;
    if (!convId) return;
    const surface = get().surfaces[convId];
    if (!surface) return;
    set((s) => ({ surfaces: { ...s.surfaces, [convId]: { ...surface, state: stateObj } } }));
    saveSurfaceState(surface.id, stateObj);
  },
  sendSurfaceAction: async (humanText, payload) => {
    const convId = get().activeConversationId;
    if (!convId) return;
    const surface = get().surfaces[convId];
    if (!surface) return;
    flushSurfaceState(surface.id);
    await get().sendBlockAction(surface.id, humanText, {
      a: "ui_action",
      ...payload,
      state: (surface.state as Record<string, unknown>) ?? {},
    });
  },

  sessionState: {},
  pendingActions: {},

  clearSessionStateKey: (path) => {
    const convId = get().activeConversationId;
    if (!convId) return;
    // Support dotted paths ("constraints.budget") via a nested null patch.
    const parts = path.split(".");
    let patch: Record<string, unknown> = { [parts[parts.length - 1]]: null };
    for (let i = parts.length - 2; i >= 0; i--) patch = { [parts[i]]: patch };
    applySessionPatch(set, get, convId, patch);
  },

  stopGenerating: (convId) => {
    const target = convId ?? get().activeConversationId;
    // `VXP-2`: stop also silences a spoken reply, whether or not a run is still going.
    // Voice speaks only for the chat on screen.
    if (target === get().activeConversationId) getSpeechBridge()?.stopSpeaking();
    // `PAR-1`: Stop takes one chat. Other chats carry on.
    if (api.inTauri()) api.stopChat(target ?? "").catch(() => {});
  },

  steerActiveRun: async (text, opts) => {
    const body = text.trim();
    const convId = opts?.to ?? get().activeConversationId;
    const run = runOf(get(), convId);
    if (!body || !run || !convId || !api.inTauri()) return false;

    // `AGC-3`: a run that is waiting on a question hears the next thing typed as
    // its answer. This is the one place that decides that, so the composer never
    // has to know whether a question is open.
    const waiting = questionOf(get(), convId);
    // `TEAM-12`: not the cost card: Start and Not now are buttons, and words are no answer to it.
    if (waiting && waiting.runId === run.runId && !waiting.title) {
      return get().answerQuestion({ choices: [], text: body }, waiting.id);
    }

    // The message goes on screen before the backend has seen it: the point of
    // the feature is that typing lands immediately. `midRun: "pending"` is what
    // marks it as not yet picked up; the `steered` event settles it.
    const msg: Message = {
      id: `u-${Date.now()}`,
      role: "user",
      text: body,
      midRun: "pending",
      createdAt: Date.now(),
    };
    set((s) => ({
      conversations: s.conversations.map((c) =>
        c.id === convId ? { ...c, updatedAt: Date.now(), messages: [...c.messages, msg] } : c
      ),
    }));

    // `SEE-3`: "Add it instead" says what the message is, so it is not read as a stop.
    const outcome = await (opts?.asAddition ? api.steerRun(run.runId, body, true) : api.steerRun(run.runId, body)).catch(
      (): api.SteerOutcome => ({ status: "gone" }),
    );
    if (outcome.status === "gone") {
      // The run ended in the gap between the keystroke and the send. Take the
      // message back off screen rather than leaving a turn nothing will read;
      // the composer resends it as an ordinary message.
      set((s) => ({
        conversations: s.conversations.map((c) =>
          c.id === convId ? { ...c, messages: c.messages.filter((m) => m.id !== msg.id) } : c
        ),
      }));
      return false;
    }
    // `USE-5`: what a quick decision read the message as. A sure stop was not
    // queued: it waits under the message for "Stop the run?". Anything else is
    // already on its way and only gets its class as a tag.
    const read = outcome.read;
    patchAssistant(set, convId, msg.id, {
      ...(read ? { steer: { kind: read.kind, p: read.p, decision: read.decision } } : {}),
      ...(outcome.status === "held" ? { midRun: "held" as const } : {}),
    });
    // A steer is a real user turn: it has to survive a reload, and the next
    // turn's context has to include it.
    await api
      .appendMessage({ conversationId: convId, role: "user", content: body })
      .catch(() => {});
    return true;
  },

  answerSteerStop: async (messageId, stop) => {
    const convId = get().activeConversationId;
    const msg = get()
      .conversations.find((c) => c.id === convId)
      ?.messages.find((m) => m.id === messageId);
    if (!convId || !msg || msg.midRun !== "held" || !msg.steer) return;
    // Both buttons go at once, so a second click cannot answer twice.
    patchAssistant(set, convId, messageId, { midRun: stop ? undefined : "pending" });
    api.steerAnswer(msg.steer.decision, stop).catch(() => {});
    if (stop) {
      get().stopGenerating(convId);
      return;
    }
    const run = runOf(get(), convId);
    const outcome = run
      ? await api.steerRun(run.runId, msg.text, true).catch((): api.SteerOutcome => ({ status: "gone" }))
      : ({ status: "gone" } as api.SteerOutcome);
    // The run ended while the question was open: the message stays as an
    // ordinary turn nobody answered, like a steer the run never got round to.
    if (outcome.status !== "queued") patchAssistant(set, convId, messageId, { midRun: undefined });
  },

  reopenPlanItem: async (messageId, index) => {
    const convId = get().activeConversationId;
    if (!convId || !api.inTauri()) return;
    const ok = await api.reopenPlanItem(messageId, index).catch(() => false);
    if (!ok) return;
    set((s) => ({
      conversations: s.conversations.map((c) =>
        c.id !== convId
          ? c
          : {
              ...c,
              messages: c.messages.map((m) =>
                m.id !== messageId || !m.plan
                  ? m
                  : {
                      ...m,
                      plan: {
                        ...m.plan,
                        items: m.plan.items.map((item, n) =>
                          n === index ? { ...item, status: "todo" as const, judged: null } : item
                        ),
                      },
                    }
              ),
            }
      ),
    }));
  },

  loadPosts: async (convId) => {
    if (!api.inTauri()) return;
    const rows = await api.listPosts(convId).catch(() => []);
    for (const post of rows) set((s) => withPost(s, post));
  },

  loadSubRuns: async (convId) => {
    if (!api.inTauri()) return;
    // `TEAM-15`: a team's board comes back with its runs.
    get().loadPosts(convId).catch(() => {});
    const rows = await api.listSubagentRuns(convId).catch(() => []);
    if (!rows.length) return;
    set((s) => {
      const subRuns = { ...s.subRuns };
      for (const row of rows) {
        // A live child's own accumulators are ahead of the row, which is only
        // written at the start and at the end — never overwrite one.
        if (api.stillWorking(subRuns[row.id]?.status ?? "done")) continue;
        subRuns[row.id] = {
          runId: row.id,
          conversationId: row.child_conversation_id,
          parentConversationId: row.parent_conversation_id,
          ...(row.parent_message_id ? { parentMessageId: row.parent_message_id } : {}),
          agent: row.agent,
          ...(row.member ? { member: row.member, ...(row.item ? { item: row.item } : {}) } : {}),
          task: row.task,
          // Taken at face value: `SUB-12` settles every run a restart orphaned
          // at startup, so a row still unfinished here is a background child
          // genuinely still working — one this session simply has not met yet.
          status: row.status,
          stopReason: row.stop_reason ?? undefined,
          steps: [],
          text: row.result ?? "",
          startedAt: row.started_at,
          endedAt: row.ended_at ?? undefined,
          // `CLI-UI-2`: after a reload the row still knows an agent app did it.
          ...(row.engine_id
            ? {
                engine: {
                  id: row.engine_id,
                  name: row.agent,
                  paid_by: row.paid_by,
                  because: row.because,
                  because_text: null,
                  can_steer: false,
                },
                ...(row.engine_session ? { engineSession: row.engine_session } : {}),
              }
            : {}),
          ...(row.evidence ? { evidence: row.evidence } : {}),
          ...(row.queued_because ? { queuedBecause: row.queued_because } : {}),
        };
      }
      return { subRuns };
    });
    // Hang the children back off the turn that started them, so the Fleet card
    // is there after a reload and not only in the session that made it.
    set((s) => ({
      conversations: s.conversations.map((c) =>
        c.id !== convId
          ? c
          : {
              ...c,
              messages: c.messages.map((m) => {
                const mine = rows.filter((r) => r.parent_message_id === m.id).map((r) => r.id);
                return mine.length ? { ...m, subRunIds: mine } : m;
              }),
            }
      ),
    }));
  },

  steerSubRun: async (runId, text) => {
    const body = text.trim();
    if (!body || !api.inTauri()) return false;
    const delivered = await api.steerSubagent(runId, body).catch(() => false);
    if (delivered) patchSubRun(set, runId, { steerPending: true });
    return delivered;
  },

  revealMessageId: null,
  clearReveal: () => set({ revealMessageId: null }),
  openTurnOf: async (runId) => {
    const run = get().subRuns[runId];
    if (!run) return;
    await get().openSession(run.parentConversationId);
    const turn = get()
      .conversations.find((c) => c.id === run.parentConversationId)
      ?.messages.find((m) => m.subRunIds?.includes(runId));
    set({ revealMessageId: turn?.id ?? null });
  },

  stopSubRun: async (runId) => {
    if (!api.inTauri()) return;
    await api.stopRun(runId).catch(() => {});
    // The child's own `sub_ended` settles the row properly; this is only so the
    // button stops inviting a second click while that is in flight.
    patchSubRun(set, runId, { status: "stopped", stopReason: "aborted" });
  },

  setSystemPrompt: async (prompt) => {
    set({ systemPrompt: prompt });
    if (api.inTauri()) await api.setSetting(SYSTEM_PROMPT_KEY, prompt);
  },

  resolvePermission: async (id, decision) => {
    const request = get().pendingPermissions.find((p) => p.id === id);
    // `PAR-10`: the chat that asked, which need not be the one on screen.
    const asked = get().permissionChats[id];
    set((s) => dropPermission(s, id));
    // "Don't ask again in this folder" raises the trust level backend-side —
    // mirror it so the header's segmented control matches what just happened.
    if (request?.in_folder && decision === "forever") {
      const convId = asked ?? get().activeConversationId;
      if (convId) {
        set((s) => ({
          conversations: s.conversations.map((c) =>
            c.id === convId ? { ...c, folderTrust: "auto" as FolderTrust } : c
          ),
        }));
      }
    }
    if (api.inTauri()) await api.resolvePermission(id, decision);
  },

  artifacts: {},
  dockOpen: true,
  toggleDock: () => {
    const dockOpen = !get().dockOpen;
    set({ dockOpen });
    if (api.inTauri()) api.setSetting(DOCK_OPEN_KEY, dockOpen ? "1" : "0").catch(() => {});
  },
  setDockOpen: (dockOpen) => {
    if (get().dockOpen === dockOpen) return;
    set({ dockOpen });
    if (api.inTauri()) api.setSetting(DOCK_OPEN_KEY, dockOpen ? "1" : "0").catch(() => {});
  },
  // The Organization view is the Agents sub-view grown into its organization, so it
  // keeps the `agents` id: nothing that points at that view changes.
  openOrganization: () => {
    get().setDockView("agents");
    get().setDockOpen(true);
  },
  selected: null,
  selectNode: (selection) => {
    if (!selection) {
      // "Close whatever's showing" — that means closing the active item tab,
      // not just blanking a field.
      const activeItemId = get().activeItemId;
      if (activeItemId) get().closeItem(activeItemId);
      return;
    }
    focusItem(set, get, selection);
  },
  openArtifact: (artifactId) => {
    const convId = get().activeConversationId;
    const artifact = convId
      ? (get().artifacts[convId] ?? []).find((a) => a.id === artifactId)
      : undefined;
    // A saved artifact is a file now — show it where it actually lives.
    focusItem(
      set,
      get,
      artifact?.saved_path ? { kind: "file", id: artifact.saved_path } : { kind: "artifact", id: artifactId }
    );
  },
  itemTabs: [],
  activeItemId: null,
  openItem: (ref) => focusItem(set, get, ref),
  unsavedFiles: {},
  setUnsaved: (path, unsaved) =>
    set((s) => {
      if (unsaved === !!s.unsavedFiles[path]) return {};
      const next = { ...s.unsavedFiles };
      if (unsaved) next[path] = true;
      else delete next[path];
      return { unsavedFiles: next };
    }),
  closingDirty: null,
  closeItem: (id) => {
    // `EDT-1`: closing a tab is the one moment an unsaved edit can be lost.
    // Asked here rather than in the strip so every route to closing — the ×,
    // middle-click, the pane's own button, a keyboard shortcut — goes through
    // the same question. In the app's own dialog: Tauri's `confirm()` returns a
    // promise, which reads as "yes" before anyone has answered.
    const closing = get().itemTabs.find((t) => itemKey(t) === id);
    if (closing?.kind === "file" && get().unsavedFiles[closing.id]) {
      set({ closingDirty: id });
      return;
    }
    set((s) => {
      const idx = s.itemTabs.findIndex((t) => itemKey(t) === id);
      if (idx === -1) return {};
      const itemTabs = s.itemTabs.filter((_, i) => i !== idx);
      if (s.activeItemId !== id) return { itemTabs };
      // The right-hand neighbour first, then the left.
      const closed = s.itemTabs[idx];
      // Only a neighbour from the chat already live, since closing a tab must
      // not switch which chat you are in. With none, the overview shows.
      const sameChat = (t: ItemRef) => t.conversationId === closed.conversationId;
      const neighbor =
        itemTabs.slice(idx).find(sameChat) ?? itemTabs.slice(0, idx).reverse().find(sameChat);
      return {
        itemTabs,
        activeItemId: neighbor ? itemKey(neighbor) : null,
        selected: itemToSelection(neighbor),
      };
    });
    persistTabSet(get());
  },
  dockView: "files",
  setDockView: (dockView) => {
    if (get().dockView === dockView) return;
    set({ dockView });
    persistTabSet(get());
  },
  openSession: async (id) => {
    // A chat is a destination (`SHL-24`). Showing one closes the item pane —
    // what was in it belonged to the chat you just left.
    if (get().activeItemId) set({ activeItemId: null, selected: null });
    await get().setActiveConversation(id);
  },
  dockWidth: DEFAULT_DOCK_WIDTH,
  setDockWidth: (px) => {
    // Floor keeps the tree usable; ceiling keeps the conversation readable.
    const dockWidth = Math.round(Math.min(720, Math.max(260, px)));
    if (get().dockWidth === dockWidth) return;
    set({ dockWidth });
    // Only worth persisting once the drag settles; `setDockDragging(false)`
    // does that, so the write here is skipped mid-drag.
    if (!get().dockDragging && api.inTauri()) {
      api.setSetting(DOCK_WIDTH_KEY, String(dockWidth)).catch(() => {});
    }
  },
  dockDragging: false,
  setDockDragging: (dockDragging) => {
    set({ dockDragging });
    if (!dockDragging && api.inTauri()) {
      api.setSetting(DOCK_WIDTH_KEY, String(get().dockWidth)).catch(() => {});
    }
  },
  railWidth: DEFAULT_RAIL_WIDTH,
  setRailWidth: (px) => {
    const railWidth = clampRail(px);
    if (get().railWidth === railWidth) return;
    set({ railWidth });
    if (!get().railDragging && api.inTauri()) {
      api.setSetting(RAIL_WIDTH_KEY, String(railWidth)).catch(() => {});
    }
  },
  railGroup: "date",
  setRailGroup: (railGroup) => {
    set({ railGroup });
    if (api.inTauri()) api.setSetting(RAIL_GROUP_KEY, railGroup).catch(() => {});
  },
  railFilters: NO_RAIL_FILTERS,
  setRailFilters: (patch) => set((s) => ({ railFilters: { ...s.railFilters, ...patch } })),
  clearRailFilters: () => set({ railFilters: NO_RAIL_FILTERS, leaderFilter: null }),
  railDragging: false,
  setRailDragging: (railDragging) => {
    set({ railDragging });
    if (!railDragging && api.inTauri()) {
      api.setSetting(RAIL_WIDTH_KEY, String(get().railWidth)).catch(() => {});
    }
  },
  showConversation: () => {
    if (get().activeItemId === null) return;
    set({ activeItemId: null, selected: null });
    persistTabSet(get());
  },
  showHidden: false,
  toggleShowHidden: () => {
    set((s) => ({ showHidden: !s.showHidden, folderTree: {} }));
    get().refreshTree().catch(() => {});
  },

  folderTree: {},
  expandedDirs: [],
  touchedFiles: {},
  trash: [],
  folderError: null,
  indexState: null,
  indexProgress: null,
  indexError: null,
  indexExplained: false,

  duplicateGroups: null,
  duplicateScanPath: null,
  duplicatesLoading: false,
  duplicatesError: null,

  toggleDir: async (path) => {
    const open = get().expandedDirs.includes(path);
    if (open) {
      set((s) => ({ expandedDirs: s.expandedDirs.filter((p) => p !== path) }));
      return;
    }
    set((s) => ({ expandedDirs: [...s.expandedDirs, path] }));
    // Fetch children the first time a branch opens; reopening reuses what we
    // already have, and the agent's file events refresh it when it goes stale.
    if (!get().folderTree[path]) await get().refreshTree(path);
  },

  projects: [],

  refreshProjects: async () => {
    if (!api.inTauri()) return;
    try {
      set({ projects: (await api.listProjects()).map(toProject) });
    } catch {
      // A Rail group that fails to load is worth less than the Rail; the
      // conversation list below it is unaffected either way.
    }
  },

  activeProjectId: null,

  newProject: async () => {
    // `PRJ-UI-1a`: no folder picker. A project is a named group of sessions,
    // and most are not about a directory — opening a file dialog first would
    // say the opposite. The view it lands in is where a folder gets added, if
    // one ever does.
    set({ folderError: null });
    try {
      const project = api.inTauri()
        ? toProject(await api.createProject(null))
        : {
            id: `p-${Date.now()}`,
            name: NEW_PROJECT_NAME,
            rootPath: null,
            instructions: null,
            trust: "confirm" as FolderTrust,
            execPolicy: "ask" as const,
            archived: false,
            updatedAt: Date.now(),
          };
      set((s) => ({
        projects: [project, ...s.projects.filter((p) => p.id !== project.id)],
        expandedProjects: [...new Set([...s.expandedProjects, project.id])],
      }));
      get().openProjectView(project.id);
    } catch (e) {
      set({ folderError: String(e) });
    }
  },

  openProjectView: (projectId) => {
    // A route tab, exactly like Settings (`SHL-14`): it opens beside the chats
    // and closes without losing them. `activeProjectId` says *which* project,
    // the same way `activeConversationId` says which chat.
    set({ activeProjectId: projectId });
    get().setView("project");
  },

  setProjectInstructions: async (projectId, instructions) => {
    const trimmed = instructions.trim();
    set((s) => ({
      projects: s.projects.map((p) =>
        p.id === projectId ? { ...p, instructions: trimmed || null } : p
      ),
    }));
    if (api.inTauri()) await api.setProjectInstructions(projectId, trimmed || null);
  },

  setProjectFolder: async (projectId, pick) => {
    if (!api.inTauri()) return;
    set({ folderError: null });
    try {
      let root: string | null = null;
      if (pick) {
        root = await api.pickFolder();
        // Cancelling the dialog is not a request to remove the folder.
        if (!root) return;
      }
      const project = toProject(await api.setProjectRoot(projectId, root));
      set((s) => ({
        projects: s.projects.map((p) => (p.id === projectId ? project : p)),
        // The sessions' own fallback column followed in the backend; mirror it
        // here or a chat on screen still shows the folder that was removed.
        conversations: s.conversations.map((c) =>
          c.projectId === projectId ? { ...c, folderPath: project.rootPath } : c
        ),
        folderTree: {},
        expandedDirs: [],
        indexState: null,
        indexProgress: null,
        indexError: null,
      }));
      const active = get().conversations.find((c) => c.id === get().activeConversationId);
      if (active?.projectId === projectId) {
        await get().refreshTree().catch(() => {});
        get().refreshIndexStatus().catch(() => {});
      }
    } catch (e) {
      set({ folderError: String(e) });
    }
  },

  moveSessionToProject: async (conversationId, projectId) => {
    const project = projectId ? get().projects.find((p) => p.id === projectId) : undefined;
    set((s) => ({
      conversations: s.conversations.map((c) =>
        c.id === conversationId
          ? { ...c, projectId: projectId ?? null, folderPath: project?.rootPath ?? null }
          : c
      ),
    }));
    if (api.inTauri()) await api.setConversationProject(conversationId, projectId);
  },

  openProject: async (projectId) => {
    const state = get();
    const project = state.projects.find((p) => p.id === projectId);
    if (!project) return;
    // The most recent session in the project, or a fresh one. A project with
    // no session yet is not an empty state to design around — it is one call.
    const existing = state.conversations
      .filter((c) => c.projectId === projectId && !c.parentConversationId)
      .sort((a, b) => b.updatedAt - a.updatedAt)[0];
    if (existing) {
      await state.setActiveConversation(existing.id);
      return;
    }
    await state.newConversation();
    const convId = get().activeConversationId;
    if (!convId) return;
    set((s) => ({
      conversations: s.conversations.map((c) =>
        c.id === convId ? { ...c, projectId, folderPath: project.rootPath } : c
      ),
      folderTree: {},
      expandedDirs: [],
      dockOpen: true,
    }));
    if (api.inTauri()) {
      await api.setConversationProject(convId, projectId);
      await get().refreshTree();
      get().refreshIndexStatus().catch(() => {});
    }
  },

  renameProject: async (projectId, name) => {
    const trimmed = name.trim();
    if (!trimmed) return;
    set((s) => ({
      projects: s.projects.map((p) => (p.id === projectId ? { ...p, name: trimmed } : p)),
    }));
    if (api.inTauri()) await api.renameProject(projectId, trimmed);
  },

  archiveProject: async (projectId) => {
    // Hides the project and its sessions. Nothing on disk is touched, ever,
    // which is why there is no delete beside this.
    set((s) => ({
      projects: s.projects.filter((p) => p.id !== projectId),
      expandedProjects: s.expandedProjects.filter((id) => id !== projectId),
    }));
    if (api.inTauri()) await api.setProjectArchived(projectId, true);
  },

  expandedProjects: [],

  toggleProjectExpanded: (projectId) =>
    set((s) => ({
      expandedProjects: s.expandedProjects.includes(projectId)
        ? s.expandedProjects.filter((id) => id !== projectId)
        : [...s.expandedProjects, projectId],
    })),

  attachFolder: async () => {
    if (!api.inTauri()) return;
    const convId = get().activeConversationId;
    if (!convId) return;
    set({ folderError: null });
    try {
      const picked = await api.pickFolder();
      if (!picked) return;
      // `PRJ-3`: this creates or joins the project for that folder, in the
      // backend, under one existing gesture. There is nothing new to learn and
      // no empty-project state to design around — and the trust granted last
      // time is already there.
      await api.setConversationFolder(convId, picked);
      const project = (await api.listProjects()).find((p) => p.root_path === picked);
      set((s) => ({
        conversations: s.conversations.map((c) =>
          c.id === convId
            ? {
                ...c,
                folderPath: picked,
                projectId: project?.id ?? null,
                folderTrust: (project?.trust as FolderTrust) ?? c.folderTrust,
              }
            : c
        ),
        projects: project
          ? [toProject(project), ...s.projects.filter((p) => p.id !== project.id)]
          : s.projects,
        folderTree: {},
        expandedDirs: [],
        selected: null,
        dockOpen: true,
        indexState: null,
        indexProgress: null,
        indexError: null,
      }));
      await get().refreshTree();
      get().refreshIndexStatus().catch(() => {});
      // SMP-4a: handing over a folder already means "work here" — reading it
      // is not a second decision, so it starts now and can be stopped.
      get().maybeAutoIndex().catch(() => {});
      // SMP-2b: attaching a folder is one of the two genuine first-need
      // moments for the embedding model.
      get().maybeOfferEmbed();
    } catch (e) {
      set({ folderError: String(e) });
    }
  },

  detachFolder: async () => {
    const convId = get().activeConversationId;
    if (!convId) return;
    // Nothing on disk is touched — this only forgets the path. `PRJ-3`: it
    // also leaves the project, and the project and its other sessions stand.
    set((s) => ({
      conversations: s.conversations.map((c) =>
        c.id === convId ? { ...c, folderPath: null, projectId: null } : c
      ),
      folderTree: {},
      expandedDirs: [],
      selected: s.selected?.kind === "file" ? null : s.selected,
      folderError: null,
      indexState: null,
      indexProgress: null,
      indexError: null,
    }));
    if (api.inTauri()) await api.setConversationFolder(convId, null);
  },

  setFolderTrust: async (trust) => {
    const convId = get().activeConversationId;
    if (!convId) return;
    // `PRJ-4`: with a project attached this grants trust for the *folder*, so
    // every session in it — including ones opened later — sees it. The
    // backend writes both; the mirror here has to match or the sibling
    // sessions on screen would still show the old level.
    const projectId = get().conversations.find((c) => c.id === convId)?.projectId ?? null;
    set((s) => ({
      conversations: s.conversations.map((c) =>
        c.id === convId || (projectId && c.projectId === projectId)
          ? { ...c, folderTrust: trust }
          : c
      ),
      projects: s.projects.map((p) => (p.id === projectId ? { ...p, trust } : p)),
    }));
    if (api.inTauri()) await api.setConversationTrust(convId, trust);
  },

  setEnginesOff: async (conversationId, off) => {
    set((s) => ({
      conversations: s.conversations.map((c) => (c.id === conversationId ? { ...c, enginesOff: off } : c)),
    }));
    if (api.inTauri()) await api.setConversationEnginesOff(conversationId, off);
  },

  setDesktopOn: async (conversationId, on) => {
    set((s) => ({
      conversations: s.conversations.map((c) => (c.id === conversationId ? { ...c, desktopOn: on } : c)),
    }));
    if (api.inTauri()) await api.setConversationDesktopOn(conversationId, on);
  },

  loadPresets: async () => {
    if (!api.inTauri()) return;
    try {
      set({ presets: await api.presetsList() });
    } catch {
      // The chip and the menu read as Ad hoc until the list arrives.
    }
  },

  setConversationStyle: async (conversationId, preset) => {
    // The backend decides what was kept (a name that is no preset is refused, and
    // nothing means "start where chats like this start"), so the window shows what it says.
    const kept = api.inTauri() ? await api.setConversationStyle(conversationId, preset) : preset;
    set((s) => ({
      conversations: s.conversations.map((c) => (c.id === conversationId ? { ...c, style: kept } : c)),
    }));
    // `WRK-13`: a run that is going works the new way from the end of the item in hand.
    await switchLiveRun(set, get, conversationId, kept ?? "ad-hoc");
  },

  refreshIndexStatus: async () => {
    if (!api.inTauri()) return;
    const convId = get().activeConversationId;
    if (!convId) return;
    try {
      const indexState = await api.indexStatus(convId);
      // A conversation switch (or detach) may have landed in between — don't
      // let a slow response overwrite a newer one.
      if (get().activeConversationId === convId) set({ indexState });
    } catch {
      // Silent: this is a background refresh, not a user action.
    }
  },

  maybeAutoIndex: async () => {
    if (!api.inTauri()) return;
    const convId = get().activeConversationId;
    if (!convId) return;
    try {
      if (!(await api.shouldAutoIndex(convId))) return;
      // The conversation may have moved on while we asked.
      if (get().activeConversationId !== convId) return;
      await get().buildFolderIndex();
    } catch {
      // Nothing was promised — a folder that can't be read yet just shows
      // "I haven't read this folder yet" and its `Read it` button.
    }
  },

  buildFolderIndex: async () => {
    if (!api.inTauri()) return;
    const convId = get().activeConversationId;
    if (!convId) return;
    // SMP-4c: the first read explains itself, then never again. Set the flag
    // as the read starts, so the sentence shows for exactly one build.
    if (!get().indexExplained) {
      api.setSetting(INDEX_EXPLAINED_KEY, "true").catch(() => {});
    }
    set({ indexError: null, indexProgress: { files_done: 0, files_total: 0 } });
    try {
      const folder = get().conversations.find((c) => c.id === convId)?.folderPath;
      const indexState = await api.buildIndex(
        convId,
        (p) => {
          if (get().activeConversationId === convId) set({ indexProgress: p });
        },
        folder ?? undefined
      );
      if (get().activeConversationId === convId) set({ indexState, indexProgress: null });
    } catch (e) {
      if (get().activeConversationId === convId) {
        set({ indexError: String(e), indexProgress: null });
      }
      // Either way, the row on disk may have changed (reverted to idle, or
      // dropped back to "never built") — pick up the real state rather than
      // leave the stale pre-build one showing.
      get().refreshIndexStatus().catch(() => {});
    } finally {
      // The explanation has now been shown for the length of one read; a
      // second folder attached in the same session doesn't repeat it.
      set({ indexExplained: true });
    }
  },

  rereadFolders: async (paths) => {
    if (!api.inTauri()) return;
    // One after another: they share one embedding model.
    for (const path of paths) {
      const showing = () => get().indexState?.path === path;
      if (showing()) set({ indexError: null, indexProgress: { files_done: 0, files_total: 0 } });
      try {
        const indexState = await api.rereadIndex(path, (p) => {
          if (showing()) set({ indexProgress: p });
        });
        if (showing()) set({ indexState, indexProgress: null });
      } catch (e) {
        if (showing()) set({ indexError: String(e), indexProgress: null });
        await get().refreshIndexStatus();
      }
    }
  },

  cancelFolderIndex: async () => {
    if (!api.inTauri()) return;
    const convId = get().activeConversationId;
    if (!convId) return;
    await api.cancelIndex(convId).catch(() => {});
  },

  forgetFolderIndex: async (path) => {
    if (!api.inTauri()) return;
    await api.forgetIndex(path);
    if (get().indexState?.path === path) set({ indexState: null });
  },

  findDuplicatesIn: async (path) => {
    if (!api.inTauri()) return;
    const convId = get().activeConversationId;
    if (!convId) return;
    set({ duplicatesLoading: true, duplicatesError: null, duplicateScanPath: path });
    try {
      const groups = await api.findDuplicates(convId, path);
      if (get().activeConversationId === convId) set({ duplicateGroups: groups });
    } catch (e) {
      if (get().activeConversationId === convId) set({ duplicatesError: String(e) });
    } finally {
      if (get().activeConversationId === convId) set({ duplicatesLoading: false });
    }
  },

  keepDuplicate: async (group, keep) => {
    if (!api.inTauri()) return;
    const convId = get().activeConversationId;
    if (!convId) return;
    const others = group.files.filter((f) => f !== keep);
    // A file that couldn't be trashed is still on disk, and the group is about
    // to vanish from the panel — so say so rather than let the UI imply a
    // tidy-up that didn't happen.
    const failed: string[] = [];
    for (const path of others) {
      try {
        await api.trashFile(convId, path);
      } catch {
        failed.push(path.split(/[\\/]/).filter(Boolean).pop() ?? path);
      }
    }
    set((s) => ({
      duplicateGroups: (s.duplicateGroups ?? []).filter((g) => g !== group),
      duplicatesError: failed.length ? `I couldn't remove ${failed.join(", ")}.` : s.duplicatesError,
    }));
    get().refreshTrash().catch(() => {});
    get().refreshTree().catch(() => {});
  },

  dismissDuplicates: () => {
    set({ duplicateGroups: null, duplicateScanPath: null, duplicatesError: null });
  },

  refreshTree: async (path) => {
    if (!api.inTauri()) return;
    const convId = get().activeConversationId;
    const conv = get().conversations.find((c) => c.id === convId);
    const root = conv?.folderPath;
    if (!root) return;
    // Refreshing the whole tree means the root plus every branch already open,
    // so an agent edit deep in the tree shows up without collapsing anything.
    const targets = path ? [path] : [root, ...get().expandedDirs];
    const showHidden = get().showHidden;
    const loaded = await Promise.all(
      targets.map(async (t) => {
        try {
          return [t, await api.readDirTree(t, convId ?? undefined, showHidden)] as const;
        } catch {
          return [t, [] as api.FileNode[]] as const;
        }
      })
    );
    set((s) => {
      const folderTree = { ...s.folderTree };
      for (const [t, nodes] of loaded) folderTree[t] = nodes;
      return { folderTree };
    });
  },

  refreshTrash: async () => {
    if (!api.inTauri()) return;
    const convId = get().activeConversationId;
    if (!convId) return;
    try {
      set({ trash: await api.listTrash(convId, 20) });
    } catch {
      /* ignore */
    }
  },

  board: {},
  // Also run at startup: a waiting plan in a chat not opened yet is only known from here.
  refreshBoard: async () => {
    if (!api.inTauri()) return;
    try {
      const cards = await api.sessionBoard(boardIds(get()));
      set({ board: Object.fromEntries(cards.map((c) => [c.id, c])) });
    } catch {
      /* the last cards stay */
    }
  },
  tellChat: async (convId, text) => {
    const body = text.trim();
    if (!body) return null;
    const s = get();
    const question = openQuestions(s).find((q) => q.convId === convId && !q.title);
    if (question) {
      await s.answerQuestion({ choices: [], text: body }, question.id);
      return null;
    }
    const asks = s.waiting.find((p) => p.session_id === convId && p.target === "waiting-ask");
    if (asks) {
      await s.answerWaiting(asks.id, true, body);
      return null;
    }
    if (s.pendingPermissions.some((p) => s.permissionChats[p.id] === convId)) {
      return "It asks for a permission. Answer it with the buttons.";
    }
    if (!(await loadMessagesOf(set, get, convId))) return "I could not read that chat. Send it again in a moment.";
    if (busyIn(get(), convId)) {
      return (await get().steerActiveRun(body, { to: convId })) ? null : "It cannot take this now. Send it again in a moment.";
    }
    const why = await sendTo(get, convId, body);
    if (why) return why;
    set((st) => ({ unreadIds: st.unreadIds.filter((x) => x !== convId) }));
    if (api.inTauri()) void api.markSeen(convId).catch(() => {});
    return null;
  },
  goAhead: async (convId) => {
    await loadMessagesOf(set, get, convId);
    const messages = get().conversations.find((c) => c.id === convId)?.messages ?? [];
    const plan = messages[messages.length - 1]?.plan;
    if (!plan?.awaiting_approval) return "That plan is not waiting any more.";
    if (busyIn(get(), convId)) return "It is already working.";
    return sendTo(get, convId, "Go ahead with the plan.", { approvedPlan: plan });
  },
  startFromBoard: async (text) => {
    const made: Conversation = api.inTauri()
      ? toConversation(await api.createConversation("New chat", undefined, get().workspaceMode))
      : { id: `c-${Date.now()}`, title: "New chat", updatedAt: Date.now(), messages: [] };
    set((s) => ({ conversations: [made, ...s.conversations] }));
    const why = await sendTo(get, made.id, text);
    // Nothing was said in it, so nothing of it stays.
    if (why) await get().deleteConversation(made.id).catch(() => {});
    return { convId: made.id, why };
  },
  settleChat: async (convId, keep) => {
    if (keep) await get().keepChanges(convId).catch(() => {});
    set((s) => ({
      unreadIds: s.unreadIds.filter((x) => x !== convId),
      // The mark a run left goes with it, or the card would stay as "failed".
      outcomes: withoutKey(s.outcomes, convId),
    }));
    if (api.inTauri()) await api.markSeen(convId).catch(() => {});
  },

  refreshHelperArtifacts: async (conversationId) => {
    if (!api.inTauri() || get().artifacts[conversationId] === undefined) return;
    const rows = await api.listArtifacts(conversationId).catch(() => [] as api.Artifact[]);
    const theirs = rows.filter((a) => a.by);
    if (!theirs.length) return;
    const ids = new Set(theirs.map((a) => a.id));
    set((s) => ({
      artifacts: {
        ...s.artifacts,
        [conversationId]: [...(s.artifacts[conversationId] ?? []).filter((a) => !ids.has(a.id)), ...theirs],
      },
    }));
  },

  changeSets: {},
  refreshChanges: async (conversationId) => {
    if (!api.inTauri()) return;
    const convId = conversationId ?? get().activeConversationId;
    if (!convId) return;
    try {
      const changes = await api.conversationChanges(convId);
      set((s) => ({ changeSets: { ...s.changeSets, [convId]: changes } }));
    } catch {
      /* a change set that fails to load leaves the last one standing */
    }
  },
  undoChanges: async (conversationId, path) => {
    if (!api.inTauri()) return;
    await api.undoChanges(conversationId, path);
    await get().refreshChanges(conversationId);
    if (conversationId === get().activeConversationId) {
      get().refreshTrash().catch(() => {});
      get().refreshTree().catch(() => {});
    }
  },
  keepChanges: async (conversationId) => {
    if (!api.inTauri()) return;
    await api.keepChanges(conversationId);
    await get().refreshChanges(conversationId);
  },
  changesFocus: null,
  focusChange: (conversationId, path) => {
    // A click on a tab's dot is the user's own action, so it may make that
    // tab's chat live first, the way pressing the tab does.
    if (conversationId !== get().activeConversationId) void get().setActiveConversation(conversationId);
    set({ changesFocus: path, dockOpen: true });
    get().setDockView("changes");
  },

  projectCards: {},
  refreshProjectCard: async (projectId, redetect) => {
    if (!api.inTauri()) return;
    try {
      const view = await api.projectCard(projectId, redetect);
      set((s) => ({ projectCards: { ...s.projectCards, [projectId]: view } }));
    } catch {
      /* the header shows no chips rather than an error about chips */
    }
  },
  setProjectExecPolicy: async (projectId, policy) => {
    set((s) => ({
      projects: s.projects.map((p) => (p.id === projectId ? { ...p, execPolicy: policy } : p)),
    }));
    if (!api.inTauri()) return;
    await api.setProjectExecPolicy(projectId, policy);
    await get().refreshProjectCard(projectId);
  },
  setProjectTaskAllowed: async (projectId, task, allowed) => {
    if (!api.inTauri()) return;
    await api.setProjectTaskAllowed(projectId, task, allowed);
    await get().refreshProjectCard(projectId);
  },
  setProjectCommands: async (projectId, runCommand, forget) => {
    if (!api.inTauri()) return;
    await api.setProjectCommands(projectId, runCommand, forget);
    await get().refreshProjectCard(projectId);
  },

  undoFileOp: async (id) => {
    if (!api.inTauri()) return;
    const entry = get().trash.find((t) => t.id === id);
    await api.undoFileOp(id);
    get().refreshChanges().catch(() => {});
    set((s) => ({
      trash: s.trash.map((t) => (t.id === id ? { ...t, undone: true } : t)),
      // The file is back to its prior state, so it's no longer "changed".
      touchedFiles: entry
        ? Object.fromEntries(Object.entries(s.touchedFiles).filter(([p]) => p !== entry.path))
        : s.touchedFiles,
    }));
    await get().refreshTree();
  },

  saveArtifactToFolder: async (artifactId, dest) => {
    if (!api.inTauri()) return;
    const convId = get().activeConversationId;
    if (!convId) return;
    const written = await api.saveArtifactToFolder(convId, artifactId, dest);
    // The artifact promotes: it stops being "made in this chat" and becomes a
    // file in the tree, opened as an item tab so the user sees where it
    // landed.
    set((s) => ({
      artifacts: {
        ...s.artifacts,
        [convId]: (s.artifacts[convId] ?? []).map((a) =>
          a.id === artifactId ? { ...a, saved_path: written } : a
        ),
      },
      touchedFiles: { ...s.touchedFiles, [written]: Date.now() },
    }));
    focusItem(set, get, { kind: "file", id: written });
    await get().refreshTree();
    await get().refreshTrash();
  },

  openInSystem: async (path) => {
    if (!api.inTauri()) return;
    const convId = get().activeConversationId;
    await api.openPath(path, convId ?? undefined).catch(() => {});
  },
  revealInSystem: async (path) => {
    if (!api.inTauri()) return;
    const convId = get().activeConversationId;
    await api.revealPath(path, convId ?? undefined).catch(() => {});
  },

  allArtifacts: [],
  refreshAllArtifacts: async () => {
    if (!api.inTauri()) return;
    try {
      const artifacts = await api.listAllArtifacts();
      set({ allArtifacts: artifacts });
    } catch {
      /* ignore */
    }
  },
  viewArtifact: async (artifact) => {
    if (artifact.conversation_id) {
      await get().setActiveConversation(artifact.conversation_id);
    }
    focusItem(
      set,
      get,
      artifact.saved_path ? { kind: "file", id: artifact.saved_path } : { kind: "artifact", id: artifact.id }
    );
  },

  imageLightbox: null,
  viewArtifactByPath: (path, dataUri, alt) => set({ imageLightbox: { path, dataUri, alt } }),
  closeImageLightbox: () => set({ imageLightbox: null }),
}));

type StoreSet = (fn: (s: AppState) => Partial<AppState>) => void;
type StoreGet = () => AppState;

/** An item tab's stable identity — what `activeItemId` and the strip's `key`
 * prop both use, and the only place the string is built (`SHL-22`). */
export function itemKey(ref: ItemRef): string {
  return `${ref.kind}:${ref.id}`;
}

/** The reverse of `itemKey` for the two kinds `selected` understands — `null`
 * for a run, which the Viewer does not render. */
function itemToSelection(ref: ItemRef | undefined): WorkbenchSelection | null {
  if (!ref || ref.kind === "run" || ref.kind === "diff") return null;
  return { kind: ref.kind, id: ref.id };
}

/** `CU-9`: the run that used the desktop ended; the panel keeps its picture and trail. */
function endDesktop(st: AppState, convId: string): Partial<AppState> {
  const open = st.desktopSessions[convId];
  if (!open?.live) return {};
  return { desktopSessions: { ...st.desktopSessions, [convId]: { ...open, live: false } }, desktopApp: null };
}

const DOCK_VIEWS: readonly DockView[] = ["files", "artifacts", "agents", "browser", "desktop", "changes"];
function isDockView(x: unknown): x is DockView {
  return typeof x === "string" && (DOCK_VIEWS as readonly string[]).includes(x);
}

/** Is this path under that folder? Compared with both separators normalised,
 * since a path can reach the store from Windows APIs (`\`) and from the
 * agent's own tool calls (`/`) in the same session. */
/** `SHL-17`: turn whatever was on disk into a tab set this build can actually
 * render, dropping every entry that no longer resolves.
 *
 * Pure and exported so the dropping rules can be tested directly — they are
 * the half of persistence that is easy to get wrong and impossible to notice,
 * since a bad entry shows up as a tab that does nothing rather than as an
 * error. A set that fails to parse at all is discarded whole: a half-recovered
 * strip is worth less than an empty one.
 *
 * `conversations` must be non-empty, and `conversations[0]` is the chat that
 * is about to become live — every "does this still resolve" question is asked
 * against it.
 */
export function validateTabSet(
  raw: string | null | undefined,
  conversations: Conversation[]
): {
  itemTabs: ItemRef[];
  activeItemId: string | null;
  dockView: DockView;
} {
  let itemTabs: ItemRef[] = [];
  let activeItemId: string | null = null;
  let dockView: DockView = "files";
  try {
    const parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : null;
    if (parsed && typeof parsed === "object") {
      // `sessionTabs` and `routeTabs` may still be on disk from a build that
      // put chats and routes in the strip (`SHL-24` took them out). They are
      // read and dropped: a chat and a route are destinations now, and nothing
      // in the app has a list of "open" ones to restore them into.
      //
      // A set written before `SHL-22` names these `docTabs`/`activeDocId`/
      // `docConversationId`, and holds `panel` entries for the sidebar's
      // sections. The panels are not items: the last one seen becomes the
      // sidebar's sub-view, so the section the user had open comes back as
      // what it now is instead of vanishing.
      const storedItems = Array.isArray(parsed.itemTabs)
        ? parsed.itemTabs
        : Array.isArray(parsed.docTabs)
          ? parsed.docTabs
          : [];
      for (const entry of storedItems) {
        const panel = legacyPanel(entry);
        if (panel) dockView = panel;
      }
      if (isDockView(parsed.dockView)) dockView = parsed.dockView;
      // Every item carries the chat it belongs to. A set written before the
      // strip went global holds items for one chat only, named once in
      // `itemConversationId`/`docConversationId`; those are stamped with it.
      const setConversationId = parsed.itemConversationId ?? parsed.docConversationId;
      itemTabs = storedItems.filter(isItemRef).flatMap((t) => {
        const conversationId =
          t.conversationId ?? (typeof setConversationId === "string" ? setConversationId : undefined);
        return conversationId ? [{ ...t, conversationId }] : [];
      });
      const active = parsed.activeItemId ?? parsed.activeDocId;
      if (typeof active === "string") activeItemId = active;
    }
  } catch {
    /* a tab set that fails to parse is discarded, not quarantined */
  }

  // An item whose chat is gone is dropped. A file tab only resolves inside the
  // folder its own chat is attached to: detach the folder, or attach a
  // different one, and the path is no longer something that chat can open —
  // so it is dropped rather than restored as a tab that can only ever show a
  // read error. (A file deleted from disk while the folder stayed put is not
  // caught here; the viewer reports that in place, which is a more useful
  // answer than a tab vanishing for reasons the user cannot see.)
  const byId = new Map(conversations.map((c) => [c.id, c]));
  itemTabs = itemTabs.filter((t) => {
    const owner = t.conversationId ? byId.get(t.conversationId) : undefined;
    if (!owner) return false;
    const folder = owner.folderPath ?? null;
    // `PRJ-UI-3`: a patch only exists for a chat that works in a folder. Whether
    // the change set still holds it is asked once the set has loaded, in
    // `ItemView`, since that needs the backend.
    if (t.kind === "diff") return !!folder;
    return t.kind !== "file" || (!!folder && isInsideFolder(t.id, folder));
  });
  // Focus only comes back on an item of the chat that is about to be live;
  // anything else would show an item over the wrong conversation.
  const activeItem = itemTabs.find((t) => itemKey(t) === activeItemId);
  if (!activeItem || activeItem.conversationId !== conversations[0]?.id) activeItemId = null;

  return { itemTabs, activeItemId, dockView };
}

export function isInsideFolder(path: string, folder: string): boolean {
  const norm = (p: string) => p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  const f = norm(folder);
  const p = norm(path);
  return p === f || p.startsWith(`${f}/`);
}

function isItemRef(x: unknown): x is ItemRef {
  if (!x || typeof x !== "object") return false;
  const r = x as { kind?: unknown; id?: unknown; conversationId?: unknown; line?: unknown };
  if (r.conversationId !== undefined && typeof r.conversationId !== "string") return false;
  if (r.line !== undefined && typeof r.line !== "number") return false;
  return (
    typeof r.id === "string" &&
    (r.kind === "file" || r.kind === "artifact" || r.kind === "run" || r.kind === "diff")
  );
}

/** A pre-`SHL-22` `{ kind: "panel" }` entry, read as the sub-view it became. */
function legacyPanel(x: unknown): DockView | null {
  if (!x || typeof x !== "object") return null;
  const r = x as { kind?: unknown; id?: unknown };
  return r.kind === "panel" && isDockView(r.id) ? r.id : null;
}

/** Opens (or focuses) an item tab and keeps `selected` mirroring it
 * (`SHL-10`/`SHL-22`) — every call site that used to hand-roll `selected`
 * routes through this one function instead. An item is shown where the
 * conversation is shown, so opening one from a route (Library) comes back to
 * the chat area to show it.
 *
 * The strip is global, so the tab is stamped with the chat it belongs to, and
 * an item from another chat makes that chat live first. The switch is
 * synchronous up to its first await, so the item is focused on the chat that
 * is now live, and the file reads and artifact lookups it does all resolve
 * against the right conversation. */
function focusItem(set: StoreSet, get: StoreGet, ref: ItemRef) {
  const conversationId = ref.conversationId ?? get().activeConversationId;
  if (!conversationId) return;
  if (conversationId !== get().activeConversationId) {
    void get().setActiveConversation(conversationId);
  }
  const stamped = { ...ref, conversationId } as ItemRef;
  const key = itemKey(stamped);
  set((s) => {
    const exists = s.itemTabs.some((t) => itemKey(t) === key);
    return {
      // A file open from two chats in one folder is one tab; it follows the
      // chat that opened it last.
      itemTabs: exists ? s.itemTabs.map((t) => (itemKey(t) === key ? stamped : t)) : [...s.itemTabs, stamped],
      activeItemId: key,
      selected: itemToSelection(stamped),
      view: "chat",
    };
  });
  persistTabSet(get());
}

/** `SHL-17`: the whole strip is one persisted set.
 *
 * Written on tab open/close rather than per render, but that is still every
 * `Ctrl+Tab` and every streamed artifact, so the write is coalesced onto a
 * trailing timer: a burst of focus changes costs one settings write instead of
 * one each. The last state always wins, which is the only ordering that
 * matters for a snapshot.
 *
 * One global set under one key, whichever project the live chat is in. Each
 * item tab carries its own `conversationId`, because an artifact id, a run id
 * or a path only means anything inside the chat it came from. */
let persistTimer: ReturnType<typeof setTimeout> | null = null;

function persistTabSet(state: AppState) {
  if (!api.inTauri()) return;
  const payload = JSON.stringify({
    itemTabs: state.itemTabs,
    activeItemId: state.activeItemId,
    dockView: state.dockView,
  });
  if (persistTimer) clearTimeout(persistTimer);
  persistTimer = setTimeout(() => {
    persistTimer = null;
    api.setSetting(TAB_SET_KEY, payload).catch(() => {});
  }, 250);
}

/** The shared spine behind both generation entry points (`STR-1`): one
 * presentation, two submit calls. Posts a normal-looking agent turn, persists
 * both messages so the background job has a real message to attach its result
 * to, submits, and then gets out of the way.
 *
 * Crucially it releases `busy` as soon as the job is *accepted* (`JOB-1`) —
 * not when the picture is ready. Holding it for the whole generation is what
 * used to stop the user saying anything else for the next three minutes. The
 * turn stays visibly in flight through `pendingMedia`; the composer does not.
 */
async function startMediaTurn(
  set: StoreSet,
  get: StoreGet,
  args: {
    text: string;
    modality: "image" | "video";
    aspectRatio?: string;
    modelLabel?: string;
    provenance?: Provenance;
    /** Path B: the reference has been consumed, so stop offering it. */
    clearImplicitReference?: boolean;
    submit: (ctx: {
      conversationId: string;
      messageId: string | null;
    }) => Promise<api.MediaJob>;
  }
): Promise<void> {
  // `START-1`: a picture asked for on the Start page begins a chat too.
  if (!get().activeConversationId && args.text.trim()) await get().beginChat();
  const state = get();
  const convId = state.activeConversationId;
  const text = args.text.trim();
  if (!convId || busyIn(state, convId) || !text) return;
  const conv = state.conversations.find((c) => c.id === convId);
  const isFirstMessage = !conv || conv.messages.length === 0;

  const stepId = `step-${Date.now()}`;
  const runningStep: AgentStep = {
    id: stepId,
    verb: "generated",
    target: ellipsizeClient(text, 40),
    status: "running",
  };

  if (!api.inTauri()) {
    const assistantId = `a-${Date.now()}`;
    set((s) => ({
      conversations: s.conversations.map((c) =>
        c.id === convId
          ? {
              ...c,
              updatedAt: Date.now(),
              messages: [
                ...c.messages,
                { id: `u-${Date.now()}`, role: "user", text, createdAt: Date.now() },
                {
                  id: assistantId,
                  role: "assistant",
                  text: "_Run the desktop app to generate media._",
                  steps: [{ ...runningStep, status: "error" }],
                  createdAt: Date.now() + 1,
                },
              ],
            }
          : c
      ),
    }));
    return;
  }

  markBusy(set, convId, "other");

  // Persist both turns before submitting: the worker attaches the finished
  // media to `messageId`, which has to be a row that already exists. These are
  // local SQLite inserts, so the placeholder still appears immediately.
  let userId = `u-${Date.now()}`;
  let assistantId = `a-${Date.now()}`;
  try {
    const userRow = await api.appendMessage({ conversationId: convId, role: "user", content: text });
    userId = userRow.id;
    const assistantRow = await api.appendMessage({
      conversationId: convId,
      role: "assistant",
      content: "",
      modelName: args.modelLabel,
      modelProvenance: args.provenance,
    });
    assistantId = assistantRow.id;
  } catch {
    /* non-fatal — the turn still runs, it just won't survive a reload */
  }

  set((s) => ({
    conversations: s.conversations.map((c) =>
      c.id === convId
        ? {
            ...c,
            updatedAt: Date.now(),
            messages: [
              ...c.messages,
              { id: userId, role: "user", text, createdAt: Date.now() },
              {
                id: assistantId,
                role: "assistant",
                text: "",
                model: args.modelLabel
                  ? { name: args.modelLabel, provenance: args.provenance ?? "cloud" }
                  : undefined,
                steps: [runningStep],
                pendingMedia: {
                  modality: args.modality,
                  aspectRatio: args.aspectRatio,
                  startedAt: Date.now(),
                },
                streaming: true,
                createdAt: Date.now() + 1,
              },
            ],
          }
        : c
    ),
    ...(args.clearImplicitReference ? { lastMediaArtifact: null } : {}),
  }));
  if (isFirstMessage) get().renameConversation(convId, deriveTitle(text));

  try {
    const job = await args.submit({ conversationId: convId, messageId: assistantId });
    set((s) => ({
      mediaJobs: { ...s.mediaJobs, [job.id]: { conversationId: convId, messageId: assistantId, stepId } },
    }));
    patchAssistant(set, convId, assistantId, {
      pendingMedia: {
        modality: args.modality,
        aspectRatio: args.aspectRatio,
        startedAt: job.started_at,
        jobId: job.id,
      },
    });
  } catch (e) {
    // The submit itself was refused — no backend, a bad model id, an empty
    // prompt. Nothing is running, so this turn ends here.
    patchAssistant(set, convId, assistantId, {
      text: `That didn't work: ${String(e)}`,
      streaming: false,
      pendingMedia: undefined,
      steps: [{ ...runningStep, status: "error", result: `— ${String(e)}` }],
    });
  } finally {
    markIdle(set, convId);
  }
}

/** `PAR-5`: an Undo that was refused says why, wherever its button is. */
export const sayRefused = (e: unknown) => useAppStore.setState({ rewindToast: `◆ ${String(e)}` });

/** `PAR-6`: a chat starts to work. Its last outcome is old news from here on. */
function markBusy(set: StoreSet, convId: string, seat: Seat) {
  set((s) => ({
    busyChats: { ...s.busyChats, [convId]: seat },
    outcomes: withoutKey(s.outcomes, convId),
    presence: "active",
  }));
}

/** `PAR-6`: a chat's turn is over. Only that chat's entry goes. */
function markIdle(set: StoreSet, convId: string) {
  set((s) => {
    const busyChats = withoutKey(s.busyChats, convId);
    return {
      busyChats,
      liveRuns: withoutKey(s.liveRuns, convId),
      presence: restingPresence({ ...s, busyChats }),
    };
  });
}

/** Patch one chat's live run: events of one chat never touch another's. A `runId` of
 * `null` takes whatever run the chat has. */
function patchRun(set: StoreSet, convId: string, runId: string | null, patch: (run: LiveRun) => Partial<LiveRun>) {
  set((s) => {
    const run = s.liveRuns[convId];
    if (!run || (runId !== null && run.runId !== runId)) return {};
    return { liveRuns: { ...s.liveRuns, [convId]: { ...run, ...patch(run) } } };
  });
}

/** Take a permission request off the screen, with what was kept about who asked. */
function dropPermission(
  s: Pick<AppState, "pendingPermissions" | "permissionAgents" | "permissionChats">,
  id: string,
): Partial<AppState> {
  return {
    pendingPermissions: s.pendingPermissions.filter((p) => p.id !== id),
    permissionAgents: withoutKey(s.permissionAgents, id),
    permissionChats: withoutKey(s.permissionChats, id),
  };
}

/** `PAR-10`: a question or a permission in a chat that is not on screen is said by the
 * desktop too, once, when the person is in another window (the backend decides that). */
function tellIfElsewhere(get: () => AppState, convId: string, id: string, line: string, agent?: string) {
  if (!api.inTauri()) return;
  const s = get();
  const hidden = typeof document !== "undefined" && document.hidden;
  if (s.activeConversationId === convId && s.view === "chat" && !hidden) return;
  void Promise.resolve(api.tellWaiting(convId, id, line, agent)).catch(() => {});
}

/** The composed interface changed. If its canvas is not what the user is
 * looking at, remember that, so the top bar can say so and the chat can offer
 * to open it. */
function noteSurfaceChange(set: StoreSet, get: () => AppState, convId: string) {
  const s = get();
  const visible = s.workspaceMode && s.workspaceShown && s.activeConversationId === convId;
  if (visible || s.surfaceUnseen[convId]) return;
  set((st) => ({ surfaceUnseen: { ...st.surfaceUnseen, [convId]: true } }));
}

/** Patch fields on a specific assistant message inside a conversation. */
function patchAssistant(
  set: StoreSet,
  convId: string,
  msgId: string,
  patch: Partial<Message>
) {
  set((s) => ({
    conversations: s.conversations.map((c) =>
      c.id === convId
        ? { ...c, messages: c.messages.map((m) => (m.id === msgId ? { ...m, ...patch } : m)) }
        : c
    ),
  }));
}

/** Patch one delegated child's live record (`SUB-UI-1`). Silently does nothing
 * for a run this session never saw — a stale event is not worth inventing a row
 * the user cannot open. */
/** `SEE-1`: the automatic check of an answer tells the screen over the app event, because it
 * outlives the run's stream. The answer is found by its run: until `turn_saved` its
 * id is still the optimistic one. */
export function applyAutoCheck(set: StoreSet, get: () => AppState, e: api.AutoCheckEvent) {
  const s = get();
  const msg = s.conversations.find((c) => c.id === e.conversation_id)?.messages.find((m) => m.thought?.runId === e.run_id);
  const key = msg?.id ?? e.message_id;
  const before = s.verifications[key];
  // A deep check is the person's own, and it stands over this one.
  if (before?.check?.mode === "deep" || (before?.running && before.progress?.phase !== "auto")) return;
  const base: VerifyEntry = before ?? { running: false, progress: null, check: null, error: null };
  let next: VerifyEntry | null;
  if (e.type === "progress") {
    next = { ...base, running: true, progress: { phase: "auto", done: e.done, total: e.total } };
  } else if (e.type === "claim") {
    const check: api.VerifyCheck = base.check ?? {
      message_id: key,
      conversation_id: e.conversation_id,
      created_at: Date.now(),
      claims: [],
      note: null,
      skipped: 0,
      mode: "auto",
      summary: null,
    };
    const claims = [...check.claims.filter((c) => c.id !== e.claim.id), e.claim];
    const progress: api.VerifyProgress = base.progress?.phase === "auto" ? base.progress : { phase: "auto", done: 0, total: 0 };
    next = { ...base, running: true, progress, check: { ...check, claims } };
  } else {
    next = e.check ? { running: false, progress: null, check: { ...e.check, message_id: key }, error: null } : null;
  }
  set((st) => {
    if (next) return { verifications: { ...st.verifications, [key]: next } };
    const { [key]: _gone, ...rest } = st.verifications;
    return { verifications: rest };
  });
}

/** `TEAM-15`: put a post on its session's board, once (an event and a reload can both bring it). */
export function withPost(s: Pick<AppState, "posts">, post: api.TeamPost): Partial<AppState> {
  const mine = s.posts[post.conversation_id] ?? [];
  if (mine.some((p) => p.id === post.id)) return {};
  const next = [...mine, post].sort((a, b) => a.created_at - b.created_at);
  return { posts: { ...s.posts, [post.conversation_id]: next } };
}

/** The window is minimised or covered. Tests without a page have no document. */
function windowHidden(): boolean {
  return typeof document !== "undefined" && document.hidden;
}

/**
 * `TEAM-20`/`OVR-4`: a run that ended while the person was in another chat or another window
 * leaves its chat unread until they look at it. A chat they watched to the end never is.
 */
export async function markAwayIfElsewhere(get: () => AppState, convId: string): Promise<void> {
  if (!api.inTauri()) return;
  const s = get();
  const conv = s.conversations.find((c) => c.id === convId);
  if (!conv) return;
  const watching = s.activeConversationId === convId && s.view === "chat" && !windowHidden();
  if (watching) return;
  await api.markAway(convId).catch(() => {});
  await get().refreshUnread();
}

/** `OVR-4`: the chat on screen has been looked at: coming back to the window, or to the chat,
 * clears its mark. */
export function seeActive(set: StoreSet, get: () => AppState): void {
  const { activeConversationId: id, view, unreadIds } = get();
  if (!id || view !== "chat" || windowHidden() || !unreadIds.includes(id)) return;
  set((s) => ({ unreadIds: s.unreadIds.filter((x) => x !== id) }));
  if (api.inTauri()) void api.markSeen(id).catch(() => {});
}

/** What the session is told when the person has answered everything that waited. */
export function waitingAnswersMessage(notes: string[]): string {
  const lines = notes.map((n) => `- ${n}`).join("\n");
  return `Here is what I decided about what was waiting for me:\n${lines}\nGo on from there.`;
}

/**
 * `TEAM-18`: after a reply in a session a team leads, ask the backend whether one of the other
 * personas would add something the person needs. Its rules run first, so a chat where nobody may chime
 * in never spends a model call here. Not after a reply that was stopped, nor if the person has moved on:
 * a new message of theirs is what the next voice answers.
 */
export async function chimeIn(get: () => AppState, convId: string): Promise<void> {
  if (!api.inTauri()) return;
  const s = get();
  const conv = s.conversations.find((c) => c.id === convId);
  if (!conv || !leaderOf(conv).startsWith("team:") || busyIn(s, convId) || s.activeConversationId !== convId) return;
  const last = conv.messages[conv.messages.length - 1];
  if (!last || last.role !== "assistant" || last.stopReason || !last.text.trim()) return;
  const model = s.models.find((m) => m.id === s.selectedModelId) ?? s.models[0];
  if (!model) return;
  const next = await api.teamNextVoice(convId, targetFor(model)).catch(() => null);
  if (!next) return;
  // The person may have sent something while the choice was made.
  if (busyIn(get(), convId) || get().activeConversationId !== convId) return;
  await get().startUnaskedReply(convId, next.role, next.nudge);
}

/** `PRF-5`: what a helper's card shows while it waits for a place to change, and once it has it.
 * An agent app takes its own place in line next (`run_started`), so only a helper of Poiesis's
 * own goes back to working here. */
function waitingPatch(run: SubRun | undefined, because: string | undefined): Partial<SubRun> {
  if (because) return { status: "queued", queuedBecause: because };
  return { queuedBecause: undefined, ...(run && !run.engine ? { status: "running" as const } : {}) };
}

function patchSubRun(set: StoreSet, runId: string, patch: Partial<SubRun>) {
  set((s) =>
    s.subRuns[runId]
      ? { subRuns: { ...s.subRuns, [runId]: { ...s.subRuns[runId], ...patch } } }
      : {}
  );
}

/**
 * Fold one event from a delegated child into that child's own record
 * (`SUB-UI-1`).
 *
 * Deliberately narrow: a child's steps, prose and permission prompts are what
 * the Fleet card and the Agents tab show. Its artifacts, files and browsing
 * belong to *its* conversation, and the Agents tab reads them from there — if
 * they were folded in here they would land on the lead's message and appear to
 * be the lead's own work.
 */
/** `MCPS-2`: take a question off the screen, and bring up the one waiting behind it. */
function dropQuestion(
  s: Pick<AppState, "pendingQuestion" | "queuedQuestions" | "presence">,
  id: string
): Partial<AppState> {
  const queued = s.queuedQuestions.filter((q) => q.id !== id);
  if (s.pendingQuestion?.id !== id) return { queuedQuestions: queued };
  const [next, ...rest] = queued;
  return {
    pendingQuestion: next ?? null,
    queuedQuestions: rest,
    presence: next ? ("listening" as const) : afterListening(s as AppState),
  };
}

/** Every open question that `gone` picks, taken off the screen. */
function dropQuestionsWhere(s: AppState, gone: (q: PendingQuestion) => boolean): Partial<AppState> {
  let out: Partial<AppState> = {};
  let cur = s;
  for (const q of openQuestions(s)) {
    if (!gone(q)) continue;
    out = { ...out, ...dropQuestion(cur, q.id) };
    cur = { ...cur, ...out } as AppState;
  }
  return out;
}

/** Every question one job still has open, gone with it. */
const dropQuestionsOf = (s: AppState, runId: string) => dropQuestionsWhere(s, (q) => q.runId === runId);

/** `WIRE-2`: the data a block has after an update. The update's own `data` when it
 * has one, else its `patch` applied to what the window holds. `null`: the window
 * cannot tell (no patch, nothing held, or the patch does not fit), so it reads the
 * block again. */
function blockDataAfter(e: { data?: unknown; patch?: JsonPatchOp[] }, held: unknown): unknown | null {
  if (e.data !== undefined) return e.data;
  if (held === undefined || !e.patch) return null;
  return applyPatch(held, e.patch);
}

/** A job card's block, read again from the job's own chat after a patch failed. */
function refetchRunBlock(set: StoreSet, runId: string, conversationId: string, blockId: string) {
  api
    .listBlocks(conversationId)
    .then((rows) => {
      const row = rows.find((b) => b.id === blockId);
      if (!row) return;
      const data = toBlockView(row).data;
      set((s) => {
        const run = s.subRuns[runId];
        if (!run) return {};
        const blocks = (run.blocks ?? []).map((b) => (b.id === blockId ? { ...b, data } : b));
        return { subRuns: { ...s.subRuns, [runId]: { ...run, blocks } } };
      });
    })
    .catch(() => {});
}

/** `OVR-1`/`OVR-2`: what a helper changed or made belongs to the session's result, so the
 * session's Changes and Artifacts are read again. */
function refreshSessionResult(runId: string, type: api.AgentEvent["type"]) {
  if (type !== "file_changed" && type !== "artifact" && type !== "run_ended") return;
  const s = useAppStore.getState();
  const session = s.subRuns[runId]?.parentConversationId;
  if (!session || !api.inTauri()) return;
  if (type !== "artifact") s.refreshChanges(session).catch(() => {});
  if (type !== "file_changed") s.refreshHelperArtifacts(session).catch(() => {});
}

export function applySubEvent(set: StoreSet, runId: string, event: api.AgentEvent) {
  refreshSessionResult(runId, event.type);
  set((s) => {
    // `TEAM-15`: a member's post belongs to the board, not to the member's card.
    if (event.type === "posted") return withPost(s, event.post);
    const run = s.subRuns[runId];
    if (!run) return {};
    const steps = run.steps;
    let next: SubRun | null = null;
    switch (event.type) {
      case "run_started":
        // `SUB-12`: a background child announces itself when the pool finally
        // gives it a slot. This is the only signal that it stopped queueing.
        next = { ...run, status: "running", startedAt: run.startedAt || Date.now() };
        break;
      case "token":
        next = { ...run, text: run.text + event.text };
        break;
      case "steps_parallel":
        next = {
          ...run,
          parallelPending: {
            ...(run.parallelPending ?? {}),
            ...Object.fromEntries(event.ids.map((id) => [id, event.ids[0]])),
          },
        };
        break;
      case "step_start": {
        const group = run.parallelPending?.[event.id];
        next = {
          ...run,
          steps: [
            ...steps,
            {
              id: event.id,
              verb: event.verb,
              target: event.target,
              status: "running" as const,
              startedAt: Date.now(),
              ...(group ? { parallelGroup: group } : {}),
              ...(event.parent ? { nestedUnder: event.parent } : {}),
            },
          ],
        };
        break;
      }
      case "task_started":
      case "task_output":
      case "task_ended":
        next = { ...run, steps: steps.map((st) => (st.id === event.id ? applyTaskEvent(st, event) : st)) };
        break;
      case "kept_result":
        next = {
          ...run,
          steps: steps.map((st) =>
            st.id === event.id
              ? { ...st, kept: { reference: event.reference, bytes: event.bytes, text: event.text } }
              : st
          ),
        };
        break;
      case "step_done":
        next = {
          ...run,
          steps: steps.map((st) =>
            st.id === event.id
              ? { ...st, status: "done" as const, result: event.result ?? undefined, endedAt: Date.now() }
              : st
          ),
        };
        break;
      case "step_error":
        next = {
          ...run,
          steps: steps.map((st) =>
            st.id === event.id
              ? { ...st, status: "error" as const, result: `— ${event.error}`, endedAt: Date.now() }
              : st
          ),
        };
        break;
      case "steered":
        next = { ...run, steerPending: false };
        break;
      case "run_progress":
        // `RUN-1b`: a child's spend so far, priced by the side that knows its
        // model. Only the cost and usage; the run's status is told elsewhere.
        next = {
          ...run,
          usage: event.usage ?? run.usage,
          costUsd: event.cost_usd !== undefined ? event.cost_usd : run.costUsd,
        };
        break;
      case "run_ended":
        // `RUN-1b`: the final figure. `null` stays `null`: an agent I cannot
        // price is not a free one, and the bar must be able to say so.
        next = {
          ...run,
          usage: event.usage ?? run.usage,
          costUsd: event.cost_usd !== undefined ? event.cost_usd : (run.costUsd ?? null),
        };
        // A question this agent still had open dies with the job.
        return { subRuns: { ...s.subRuns, [runId]: next }, ...dropQuestionsOf(s, runId) };
      case "question": {
        // `MCPS-2`: an agent app asks you something. The card sits in the turn
        // that handed it the job, and a second question waits behind the first.
        const lead = s.conversations
          .find((c) => c.id === run.parentConversationId)
          ?.messages.find((m) => m.subRunIds?.includes(runId));
        if (!lead) return {};
        const q: PendingQuestion = {
          runId,
          id: event.id,
          convId: run.parentConversationId,
          messageId: lead.id,
          question: event.question,
          options: event.options,
          multi: event.multi,
          agent: run.agent,
          expiresAtMs: event.expires_at_ms,
        };
        if (s.pendingQuestion) return { queuedQuestions: [...s.queuedQuestions, q] };
        return { pendingQuestion: q, presence: "listening" as const };
      }
      case "question_gone":
        return dropQuestion(s, event.id);
      case "block":
        // A surface belongs to a chat, not to a job's card.
        if (event.kind === "surface") return {};
        next = {
          ...run,
          blocks: [
            ...(run.blocks ?? []).filter((b) => b.id !== event.id),
            { id: event.id, kind: event.kind as BlockView["kind"], title: event.title, data: event.data, messageId: null },
          ],
        };
        break;
      case "block_update": {
        const held = (run.blocks ?? []).find((b) => b.id === event.id);
        const data = blockDataAfter(event, held?.data);
        if (data === null) {
          // `WIRE-2`: a change the card cannot apply. The block is read again from the job's chat.
          setTimeout(() => refetchRunBlock(set, runId, run.conversationId, event.id), 0);
          return {};
        }
        next = {
          ...run,
          blocks: (run.blocks ?? []).map((b) => (b.id === event.id ? { ...b, title: event.title, data } : b)),
        };
        break;
      }
      case "permission":
        // `SUB-UI-4`: the panel must say which agent is asking. Two children can
        // ask at once, so these queue rather than replace.
        return {
          pendingPermissions: [...s.pendingPermissions, event.request],
          permissionAgents: { ...s.permissionAgents, [event.request.id]: run.agent },
          permissionChats: { ...s.permissionChats, [event.request.id]: run.parentConversationId },
        };
      case "permission_gone":
        // An agent app hung up or was stopped with a question open: the panel
        // drops it instead of asking about something that no longer matters.
        return dropPermission(s, event.id);
      case "held":
        // `PAR-5`: it waits for the folder another chat is changing, or has it now.
        next = { ...run, ...waitingPatch(run, event.reason ?? undefined) };
        break;
      default:
        return {};
    }
    return { subRuns: { ...s.subRuns, [runId]: next } };
  });
}

/** `COD-UI-2`: fold one task event into the step that ran the task. Shared by a
 * lead's own timeline and a child's, so a build reads the same in both. */
export function applyTaskEvent(
  step: AgentStep,
  event: Extract<api.AgentEvent, { type: "task_started" | "task_output" | "task_ended" }>
): AgentStep {
  switch (event.type) {
    case "task_started":
      return {
        ...step,
        task: { name: event.task, argv: event.argv, cwd: event.cwd, kind: event.kind },
      };
    case "task_output":
      return step.task ? { ...step, task: { ...step.task, lastLine: event.line } } : step;
    case "task_ended":
      return {
        ...step,
        task: {
          ...(step.task ?? { name: step.target, argv: [], cwd: "", kind: "other" }),
          outcome: event.outcome,
          exitCode: event.exit_code,
          durationMs: event.duration_ms,
          diagnostics: event.diagnostics,
          tail: event.tail,
        },
      };
  }
}

/** Patch a block wherever it lives in a conversation's messages (Generative UI). */
function patchBlock(set: StoreSet, convId: string, blockId: string, patch: Partial<BlockView>) {
  set((s) => ({
    conversations: s.conversations.map((c) =>
      c.id === convId
        ? {
            ...c,
            messages: c.messages.map((m) =>
              m.blocks?.some((b) => b.id === blockId)
                ? { ...m, blocks: m.blocks.map((b) => (b.id === blockId ? { ...b, ...patch } : b)) }
                : m
            ),
          }
        : c
    ),
  }));
}

/** Ensure the local engine is running the given model; returns an error message
 * (to show as the assistant turn) or null when the turn may proceed. */
async function ensureEngineForModel(get: () => AppState, model: Model): Promise<string | null> {
  if (model.provenance !== "local") return null;
  const st = get();
  if (!st.engineReady || st.loadedModelId !== model.id) {
    try {
      await get().loadModelById(model.id);
    } catch (e) {
      return `I couldn't start the engine for “${model.name}”. ${String(e)}`;
    }
  }
  if (!get().engineReady) {
    return "No model is loaded yet. Open Models and choose a model to start the engine.";
  }
  return null;
}

/**
 * REF-3: leaving a conversation is when it becomes reviewable — it's finished
 * enough to learn from, and the user isn't waiting on anything.
 *
 * Every path that leaves the active conversation has to go through here, not
 * just `setActiveConversation`: starting a new chat is a far commoner way to
 * walk away from one, and for a long time it didn't reflect at all, which is
 * most of why so few conversations were ever digested.
 *
 * `nextId` is the conversation being moved to, so re-selecting the active one
 * (a Rail click on the current chat, returning from Settings) isn't mistaken
 * for leaving it. Omit it when nothing is being opened in its place.
 *
 * Fire-and-forget: reflection must never sit in the navigation path.
 */
function reflectOnLeaving(get: () => AppState, nextId?: string) {
  const state = get();
  const leaving = state.conversations.find((c) => c.id === state.activeConversationId);
  if (
    leaving &&
    leaving.id !== nextId &&
    !leaving.reflectedAt &&
    leaving.messages.length >= REFLECT_MIN_MESSAGES &&
    state.autoReflect &&
    api.inTauri()
  ) {
    state.reflectConversation(leaving.id).catch(() => {});
  }
}

/** The id a turn's own recall step carries (`agent::timeline::RECALL_STEP_PREFIX`). */
const RECALL_STEP_PREFIX = "recall-";

/** `SEM-5`/`HRW-3`: memory that surfaced on its own, before the turn started,
 * drawn as a step the timeline renders exactly like a `search_history` call.
 * Always-injected entries (soul, facts) never announce themselves. The saved
 * step is Rust's (`agent::timeline`); this is only what is drawn while it runs. */
function rememberedStep(id: string, matches: api.SearchHit[]): AgentStep {
  return {
    id,
    verb: "remembered",
    target: matches.length === 1 ? matches[0].snippet : `${matches.length} things`,
    status: "done",
    matches,
  };
}

/** The model as a turn needs to know it: what the budget and the model's copy of
 * the message depend on. */
function turnModelFor(model: Model): api.TurnModel {
  return { name: model.name, provenance: model.provenance, vision: !!model.vision, ctxSize: model.ctxSize };
}

// ---- context homeostasis (CTX-4) ----

async function resolveBudget(model: Model | undefined, loadedModelId: string | null): Promise<number> {
  if (model?.provenance === "cloud") return model.window ?? CLOUD_CTX[model.provider ?? ""] ?? 32_000;
  // The endpoint's own context window (set by the user when they added it) —
  // `/v1/models` doesn't reliably report one, and `getContextBudget()` below
  // reports the *integrated* engine's window, which is a different server.
  if (model?.provenance === "endpoint") return model.ctxSize ?? 8192;
  // Not loaded yet: the engine has nothing to say, or speaks of another model.
  if (model?.provenance === "local" && model.window && loadedModelId !== model.id) return model.window;
  if (!api.inTauri()) return DEFAULT_LOCAL_CTX;
  try {
    return (await api.getContextBudget()) ?? DEFAULT_LOCAL_CTX;
  } catch {
    return DEFAULT_LOCAL_CTX;
  }
}

/** True for a model that's routed like a cloud model — a hosted BYOK provider,
 * or a user's own connected server — as opposed to the integrated engine. */
function isRemoteModel(model: Model | undefined): model is Model {
  return model?.provenance === "cloud" || model?.provenance === "endpoint";
}

/** `PICK-5`: whether a send of `text` in this chat is one Auto chooses a model for. The
 * composer asks too, so it does not hold a message back for a model Auto may not take. */
export function willPick(s: AppState, convId: string | null, text: string, attachments: Attachment[] = []): boolean {
  const conv = s.conversations.find((c) => c.id === convId);
  const selected = s.models.find((m) => m.id === s.selectedModelId) ?? s.models[0];
  if (!api.inTauri() || !isChatModel(selected) || !askable(text) || s.turnModifiers.leader) return false;
  if (!chatNeedsPick(conv, s.modelPrefs, s.personas)) return false;
  const choices = autoChoices(s.models, s.libraryModels, s.modelPrefs);
  return !!choices && !!pickChoice(choices, "everyday", needsOf(s, convId!, attachments));
}

function needsOf(s: AppState, convId: string, attachments: Attachment[]): Needs {
  return {
    pictures: attachments.some((a) => a.kind === "image"),
    tools: s.toolsEnabled,
    busy: (m) => !!localModelNotice(s, convId, m),
  };
}

/** `PICK-5`: ask how hard the message is and take the person's model for that. When it
 * cannot be told, the default answers and I say so; the next message is asked again. */
async function autoPickFor(
  get: () => AppState,
  set: StoreSet,
  convId: string,
  text: string,
  attachments: Attachment[],
  fallback: Model
): Promise<{ model: Model; autoPick?: Message["autoPick"] }> {
  const pictures = attachments.some((a) => a.kind === "image");
  const answer = await api.pickModel(convId, text, attachments.length, pictures).catch(() => null);
  // Read after the wait: another chat may have taken the local engine meanwhile.
  const s = get();
  const choices = autoChoices(s.models, s.libraryModels, s.modelPrefs);
  const level = answer?.level ?? "everyday";
  const model = (choices && pickChoice(choices, level, needsOf(s, convId, attachments))) ?? fallback;
  if (!answer?.level || !answer.decision) {
    set(() => ({ modelNotice: `I couldn't choose in time, so I used ${model.name}.` }));
    return { model };
  }
  // Kept for the chat only when the model was sure and the pick is the level's own model.
  if (answer.sure && model.id === choices?.[level].id) {
    await s.setConversationModel(convId, model.id);
    if (get().activeConversationId === convId) applyChatModel(get, set);
  }
  return { model, autoPick: { level, modelId: model.id, decision: answer.decision } };
}

/** `PICK-7`: ask how hard a later message in a chat Auto chose for is, and what to offer
 * when it reads harder than the chat's level and the model was sure. Never an error. */
async function strongerFor(
  get: () => AppState,
  convId: string,
  text: string,
  attachments: Attachment[]
): Promise<Message["autoOffer"] | null> {
  const level = chatLevel(get().conversations.find((c) => c.id === convId));
  if (!api.inTauri() || !level || level === "deep" || !askable(text)) return null;
  const pictures = attachments.some((a) => a.kind === "image");
  const answer = await api.pickModel(convId, text, attachments.length, pictures, true).catch(() => null);
  if (!answer?.level || !answer.sure) return null;
  const s = get();
  const conv = s.conversations.find((c) => c.id === convId);
  const choices = autoChoices(s.models, s.libraryModels, s.modelPrefs);
  const model = conv && choices ? strongerOffer(conv, choices, answer.level) : null;
  return model ? { level: answer.level, modelId: model.id } : null;
}

/** `TEAM-1`: the model a persona pins, when that persona leads the turn about to start
 * without the window having picked its model: `/lead mira <message>` (this message only), or
 * a chat nobody led yet that its place gives a persona (`keep`: the chat goes on with it). */
async function pinnedModel(state: AppState, convId: string): Promise<{ model: Model; keep: boolean } | null> {
  const conv = state.conversations.find((c) => c.id === convId);
  let leader = state.turnModifiers.leader ?? null;
  let keep = false;
  if (!leader && conv && !conv.leader && !conv.personaId && state.personas.length && api.inTauri()) {
    const placed = await api.conversationLeader(convId).catch(() => null);
    if (placed?.source === "default") {
      leader = placed.leader;
      keep = true;
    }
  }
  if (!leader?.startsWith("persona:")) return null;
  const id = leader.slice("persona:".length);
  const persona = state.personas.find((p) => p.id === id);
  const model = persona?.model_id ? state.models.find((m) => m.id === persona.model_id) : undefined;
  return model && (!model.modality || model.modality === "chat") ? { model, keep } : null;
}

function targetFor(model: Model): api.ChatTarget {
  if (model.provenance === "cloud") {
    return { provenance: "cloud", provider: model.provider, model: model.cloudModel };
  }
  if (model.provenance === "endpoint") {
    return { provenance: "endpoint", provider: model.endpointId, model: model.cloudModel };
  }
  return { provenance: "local" };
}

/** `RUN-3`: fold a change into one conversation's run summary. A run that has
 * no summary yet (an event that arrives first) is not given one: only
 * `run_started` creates it. */
function patchRunSummary(
  set: StoreSet,
  convId: string,
  patch: (summary: RunSummary) => Partial<RunSummary>
) {
  set((s) => {
    const current = s.runSummaries[convId];
    if (!current) return {};
    return { runSummaries: { ...s.runSummaries, [convId]: { ...current, ...patch(current) } } };
  });
}

/** `SEE-2`: fold a change into the quick-decision record of the turn a run belongs to. */
function patchThoughtOfRun(
  set: StoreSet,
  convId: string,
  runId: string,
  patch: (thought: TurnThought) => Partial<TurnThought>
) {
  set((s) => ({
    conversations: s.conversations.map((c) =>
      c.id !== convId
        ? c
        : {
            ...c,
            messages: c.messages.map((m) =>
              m.thought?.runId === runId ? { ...m, thought: { ...m.thought, ...patch(m.thought) } } : m
            ),
          }
    ),
  }));
}

/** A note the agent's act put in the transcript. Not persisted here: the backend
 * wrote the `command` row itself, and a reload reads it back. */
function pushAgentNote(set: StoreSet, convId: string, note: Omit<CommandNoteView, "id" | "at">) {
  const full: CommandNoteView = {
    ...note,
    id: `cmd-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    at: Date.now(),
  };
  set((s) => ({
    commandNotes: { ...s.commandNotes, [convId]: [...(s.commandNotes[convId] ?? []), full] },
  }));
}

/** `DEF-4`: where Plan first by default is kept. */
export const PLAN_FIRST_DEFAULT_KEY = "agent.plan_first_default";

/** The chips a message starts with. Plan first is already on when it is my
 * default (`DEF-4`), and says so (`DEF-5`). */
function seededModifiers(s: Pick<AppState, "planFirstDefault">): TurnModifiers {
  return s.planFirstDefault ? { planFirst: true, planFirstIsDefault: true } : {};
}

/** After a send: the chips go, except the one my default puts back (`DEF-4`).
 * Written only when something changes, so an ordinary send does not touch the
 * store at all. */
function reseedModifiers(set: StoreSet, get: () => AppState) {
  const s = get();
  const next = seededModifiers(s);
  const same = JSON.stringify(s.turnModifiers) === JSON.stringify(next);
  if (!same || s.planRevising) set(() => ({ turnModifiers: next, planRevising: false }));
}

/** One short line standing in for a turn, as the backend names it in a title. */
function previewOf(text: string): string {
  const first = (text.split("\n")[0] ?? "").trim();
  return first.length > 48 ? `${first.slice(0, 47).trimEnd()}…` : first;
}

/** `HRN-UI-5`: the send that repeats one of your turns: its words, what was
 * attached and the `/skill` it went out with. `text` is what you changed the
 * words to (for a `/skill` turn: what follows the name). A string says why it
 * can't be done. */
async function sameSend(
  get: () => AppState,
  convId: string,
  turn: Message,
  text?: string
): Promise<Parameters<AppState["sendMessage"]> | string> {
  const state = get();
  const selected = state.models.find((m) => m.id === state.selectedModelId) ?? state.models[0];
  const held = localModelNotice(state, convId, (await pinnedModel(state, convId))?.model ?? selected);
  if (held) return held;

  const attachments: Attachment[] = [];
  for (const a of turn.attachments ?? []) {
    let dataUri = a.dataUri;
    // Read now: the saved row is what lets this path be read, and it is about to go.
    if (!dataUri && a.kind === "image" && a.path) {
      dataUri = await api.readImageDataUri(a.path, convId).catch(() => undefined);
    }
    if (!dataUri && (a.kind === "image" || !a.path)) {
      return `I can't read “${a.name}” any more, so I left the chat as it is.`;
    }
    attachments.push({ ...a, dataUri });
  }

  const opts: SendOptions = { again: true };
  let words = text ?? turn.text;
  // A click in the interface goes out as one again: its sentence is the action.
  const fence = turn.text.indexOf("```poiesis-action");
  if (fence >= 0 && text === undefined) opts.action = turn.text.slice(0, fence).trim();
  if (turn.command) {
    const { name } = turn.command;
    const args = text === undefined ? turn.command.args : text.trim();
    opts.skill = name;
    opts.skillArgs = args || undefined;
    // `/delegate <agent> task` is kept as one line: the agent it names comes first.
    if (name === "delegate") {
      const word = args.split(/\s+/, 1)[0];
      const agent = (await get().loadDelegateTargets()).find((t) => t.slug === word.toLowerCase());
      if (agent) {
        opts.delegateTo = agent.slug;
        opts.skillArgs = args.slice(word.length).trim() || undefined;
        if (!opts.skillArgs) return `Say what ${agent.name} should do. I left the chat as it is.`;
      }
    }
    // The message of a skill turn is the words after the name, as the composer sends it.
    if (text !== undefined) words = opts.skillArgs ?? `Run /${name}`;
  }
  return [words, attachments, opts];
}

/** `RWD-1`: forget, in the window, what was just removed from this chat. The chat is
 * read again right after; these are the parts a read adds to and never takes from. */
function dropTurns(set: StoreSet, convId: string, gone: Message[]) {
  const ids = new Set(gone.map((m) => m.id));
  set((s) => ({
    conversations: s.conversations.map((c) => {
      if (c.id !== convId) return c;
      const summed = !!c.summaryUptoMessageId && ids.has(c.summaryUptoMessageId);
      return {
        ...c,
        messages: c.messages.filter((m) => !ids.has(m.id)),
        ...(summed ? { summary: null, summaryUptoMessageId: null } : {}),
      };
    }),
    subRuns: Object.fromEntries(
      Object.entries(s.subRuns).filter(([, r]) => !(r.parentMessageId && ids.has(r.parentMessageId)))
    ),
    posts: withoutKey(s.posts, convId),
    runSummaries: withoutKey(s.runSummaries, convId),
  }));
}

/** What the presence returns to when a question is answered or the run ends. */
function afterListening(s: AppState): Presence {
  if (s.presence !== "listening") return s.presence;
  return anyBusy(s) ? "active" : s.reflectingIds.length ? "reflecting" : "idle";
}

/** The mark when one chat's turn ends: still listening while any question is open, still
 * active while any chat works. It is the app's mark, not a chat's. */
function restingPresence(s: Pick<AppState, "pendingQuestion" | "busyChats" | "reflectingIds">): Presence {
  if (s.pendingQuestion) return "listening";
  if (anyBusy(s)) return "active";
  return s.reflectingIds.length ? "reflecting" : "idle";
}

/** `FIX-1`: one reflection started or ended, anywhere in the app. The single
 * place that moves `reflectingIds`, `digestedIds` and the mark for it. */
export function applyReflecting(s: AppState, e: api.ReflectingEvent): Partial<AppState> {
  const id = e.conversation_id;
  if (e.on) {
    return {
      reflectingIds: s.reflectingIds.includes(id) ? s.reflectingIds : [...s.reflectingIds, id],
      // A reflection starting must not stop the mark breathing mid-generation.
      presence: anyBusy(s) ? "active" : s.presence === "tending" ? "tending" : "reflecting",
    };
  }
  const stillReflecting = s.reflectingIds.filter((x) => x !== id);
  return {
    reflectingIds: stillReflecting,
    // Only step down to idle if nothing else is going on: a reflection
    // finishing must not stop the mark breathing mid-generation.
    presence: stillReflecting.length ? s.presence : anyBusy(s) ? "active" : s.presence === "tending" ? "tending" : "idle",
    // Only a lesson actually written is something learned. A proposal is
    // still a question, and the rail must not claim otherwise.
    digestedIds: e.learned > 0 && !s.digestedIds.includes(id) ? [...s.digestedIds, id] : s.digestedIds,
    // The conversation has had its turn either way: don't re-reflect it.
    conversations: s.conversations.map((c) => (c.id === id ? { ...c, reflectedAt: Date.now() } : c)),
  };
}

/** `SLP-1`: the tidy-up started or ended. A running turn keeps the mark `active`. */
export function applyHealed(e: api.HealedEvent): Partial<AppState> {
  const said = { presence: "healing" as const };
  if (e.ok) return { ...said, healToast: "↻ My engine stalled — I restarted it." };
  // Nothing is serving any more. Forgetting the loaded model is what lets the
  // next message, or picking it again, start it afresh.
  return {
    ...said,
    healToast: "↻ I couldn't keep my runtime alive — I've stopped trying. Check the Runtime page.",
    engineReady: false,
    engineFailed: true,
    loadedModelId: null,
    loadedWindow: null,
  };
}

export function applyTending(s: AppState, on: boolean): Partial<AppState> {
  if (on) return anyBusy(s) ? {} : { presence: "tending" as const };
  if (s.presence !== "tending") return {};
  return { presence: anyBusy(s) ? "active" : s.reflectingIds.length ? "reflecting" : "idle" };
}

/** `CPX-2`: tending to myself for a moment, then back to whatever was
 * underneath. Replaces `active` while it lasts and does not layer over it. */
function tendBriefly(set: StoreSet) {
  set(() => ({ presence: "tending" as const }));
  setTimeout(() => {
    set((s) =>
      s.presence === "tending"
        ? { presence: anyBusy(s) ? "active" : s.reflectingIds.length ? "reflecting" : "idle" }
        : {}
    );
  }, 1600);
}

/** The words for a proposal in a note, in the first person's counterpart. */
function proposalWhat(p: HarnessProposalView): string {
  if (p.name === "switch_mode") {
    if (p.payload.leader) return `handing this chat to ${p.payload.name ?? "them"}`;
    if (p.payload.style) return `switching to ${styleLabel(String(p.payload.mode))}`;
    return p.payload.mode === "plan_first" ? "switching to Plan first" : "switching to Workspace";
  }
  if (p.name === "schedule") return `running “${p.payload.task ?? "this"}” ${p.payload.when ?? "later"}`;
  return "making room";
}

/** `WRK-13`: a built-in way of working by its slug, as the backend names it in the note it
 * writes. Kept in step with `STYLE_MODES` in `agent/commands.rs`. */
function styleLabel(slug: string): string {
  const names: Record<string, string> = {
    lean: "Lean",
    "command-and-control": "Command & Control",
    "mission-command": "Mission Command",
    swarm: "Swarm",
  };
  return names[slug] ?? slug;
}

/** `AGC-4`: the first-person note for what I asked, as the backend wrote it into
 * the log. Kept in step with `commands::decide`, so what shows now and what
 * shows after a reload read the same. */
function proposalNote(p: Pick<HarnessProposalView, "name" | "reason" | "payload">): string {
  if (p.name === "switch_mode") {
    // `TEAM-7`: as `commands::decide` words a handover.
    if (p.payload.leader) return `I asked to hand this chat to ${p.payload.name ?? "them"}: ${p.reason}`;
    const label = p.payload.style
      ? styleLabel(String(p.payload.mode))
      : p.payload.mode === "plan_first"
        ? "Plan first"
        : "Workspace";
    return `I asked to switch to ${label}: ${p.reason}`;
  }
  if (p.name === "schedule") return `I asked to run this ${p.payload.when ?? "later"}: ${p.payload.task ?? ""}`;
  return `I asked to make room: ${p.reason}`;
}

/** `WRK-13`: ask the run that is going in this chat to work another way from the end of its
 * item. The chip says so (`A → B`) until the run does. Nothing to do when no run is going,
 * or when it already works that way. */
async function switchLiveRun(set: StoreSet, get: () => AppState, convId: string, slug: string): Promise<void> {
  const run = runOf(get(), convId);
  if (!run || !api.inTauri()) return;
  const summary = get().runSummaries[convId];
  if (!summary?.live || summary.style?.preset === slug) return;
  const name = get().presets.find((p) => p.slug === slug)?.name ?? slug;
  try {
    if (await api.switchRunStyle(run.runId, slug)) patchRunSummary(set, convId, () => ({ switching: { to: slug, name } }));
  } catch {
    // The run ended while the menu was open; the chat's own setting is already kept.
  }
}

/** Carry out a proposal you said yes to. */
async function applyHarnessProposal(get: () => AppState, p: HarnessProposalView): Promise<void> {
  const s = get();
  // A handover (`TEAM-7`) is carried out in `resolveHarnessProposal`, which says how it went.
  if (p.name === "switch_mode" && p.payload.style) {
    // `WRK-13`: a way of working. The chat is set to it, and the run that offered it follows.
    await s.setConversationStyle(p.convId, String(p.payload.mode));
  } else if (p.name === "switch_mode") {
    if (p.payload.mode === "plan_first") {
      // The next turn only. It never re-scopes a run that is already going (`PLF-6`).
      s.setTurnModifier({ planFirst: true });
    } else {
      // Turns tools on too: Workspace needs `render_ui`.
      s.setWorkspaceMode(true);
    }
  } else if (p.name === "schedule") {
    const conv = s.conversations.find((c) => c.id === p.convId);
    // A draft that already says it. Nothing is scheduled until you press Save.
    useAppStore.setState({
      taskDraft: proposedDraft(conv?.title ?? "New task", p.convId, p.payload.when, p.payload.task),
    });
    s.setView("tasks");
  } else if (p.name === "compact") {
    await s.compactNow(p.convId);
  }
}

/** `REG-5`: the composer's chips (and a named skill) as the backend's
 * `RunOptions`. `undefined` when there is nothing to say, so an ordinary turn
 * sends exactly what it sent before commands existed. */
export function turnRunOptions(
  mods: TurnModifiers,
  sendOpts?: SendOptions
): api.TurnRunOptions | undefined {
  const turn: api.TurnRunOptions = {};
  if (mods.effort) turn.effort = mods.effort;
  if (mods.maxSteps) turn.maxSteps = mods.maxSteps;
  // `PLF-4`: an approved plan runs unrestricted, so the chip is not sent with it.
  if (sendOpts?.approvedPlan) turn.approvedPlan = sendOpts.approvedPlan;
  else if (mods.planFirst) turn.planFirst = true;
  if (sendOpts?.skill) {
    turn.skill = sendOpts.skill;
    if (sendOpts.skillArgs) turn.skillArgs = sendOpts.skillArgs;
  }
  if (sendOpts?.delegateTo) turn.delegateTo = sendOpts.delegateTo;
  if (sendOpts?.resumeSession) turn.resumeSession = sendOpts.resumeSession;
  // `SEE-3`: what the composer's hint was taken up on, for this message alone.
  if (mods.web) turn.web = true;
  if (mods.noHandover) turn.noHandover = true;
  // `WRK-3`: `/style lean <message>`: this message only.
  if (mods.style) turn.style = mods.style;
  // `TEAM-1`: `/lead mira <message>`: this message only.
  if (mods.leader) turn.leader = mods.leader;
  // `TEAM-17`: speak to a member of the team that leads the chat: this message only.
  if (mods.addressed) turn.addressed = mods.addressed;
  // `WRK-12`: what done means, said up front.
  if (mods.criteria?.length) turn.criteria = mods.criteria;
  return Object.keys(turn).length ? turn : undefined;
}

/** What the user typed after `/name`: for `/delegate`, the agent they named comes first. */
function skillWords(o: SendOptions): string {
  return [o.delegateTo, o.skillArgs].filter(Boolean).join(" ");
}

/** Optimistic ids are minted client-side and mean nothing to the backend. */
export function isPersistedId(id: string): boolean {
  return !id.startsWith("u-") && !id.startsWith("a-");
}

/** Run one assistant turn: stream events into the optimistic message. Rust saves
 * the rows and finishes the answer (`run_turn`), and says so: `turn_saved` gives
 * the bubbles their real ids, `turn_finalized` gives the saved timeline. Shared by
 * `sendMessage`, `sendBlockAction` and `resumeLastRun`. */
async function streamAssistantTurn(
  set: StoreSet,
  get: () => AppState,
  opts: {
    convId: string;
    /** The saved row's id for a typed turn; an optimistic one for a resume,
     * whose row Rust saves. */
    assistantId: string;
    model: Model;
    /** Starts the run, feeding it every event. */
    start: (onEvent: (e: api.AgentEvent) => void) => Promise<unknown>;
    /** `VTN-3`: the reply is read out as it streams. */
    spoken?: boolean;
  }
): Promise<void> {
  const { convId, model } = opts;
  /** The row's own id from `turn_saved` on (a resume's is optimistic before). */
  let assistantId = opts.assistantId;
  /** Rust took the turn. Until it says so, a failure is the window's to save. */
  let begun = false;
  // `VTN-3`: while voice is on, a spoken turn's text and steps go to the voice
  // session, which owns the audio. `speakGen` says which reply they belong to.
  const speech = opts.spoken ? getSpeechBridge() : null;
  const speakGen = speech?.current() ?? 0;
  let acc = "";
  /** What is drawn while the run works. The saved timeline is Rust's, and
   * replaces this when the turn is finalized. */
  const steps: AgentStep[] = [];
  const blocks: BlockView[] = [];
  const proposalIds: string[] = [];
  const artifactIds: string[] = [];
  /** Media artifacts this turn produced, rendered inline (`STR-1`). */
  const mediaAttachments: Attachment[] = [];
  const fileChangeIds: string[] = [];
  /** `PRJ-UI-3`: whether this run has changed a file yet. The first change
   * moves the sidebar to Changes; later ones leave it where the user put it. */
  let editedYet = false;
  /** `SUB-UI-1`: children this turn started, in the order it asked for them. */
  const subRunIds: string[] = [];
  /** `HRN-UI-2`: step id -> the parallel batch it belongs to. Announced before
   * the steps themselves arrive, so it is held here until they do. */
  const parallelOf: Record<string, string> = {};
  /** `HRN-3`: set by `run_ended`, written to the row when the turn finalizes. */
  let stopReason: api.StopReason | undefined;
  /** `PLN-UI-1`: the plan this run is working to, as it last told us. Held here
   * as well as on the turn so it can be written to the row when the turn
   * finalizes (`PLN-UI-5`). */
  let plan: api.PlanView | undefined;
  try {
    await opts.start((e) => {
        switch (e.type) {
          case "turn_saved":
            // `HRW-1`: the row exists. A resume's bubble takes its real id, and
            // every later patch, proposal and check goes to it.
            begun = true;
            patchAssistant(set, convId, assistantId, { id: e.assistant_message_id });
            assistantId = e.assistant_message_id;
            break;
          case "turn_finalized":
            // `HRW-5`: what is on screen from here is what a reload would show.
            // The saved steps become the ones drawn, so a check that reports
            // late (`untrusted_flag`) marks the saved timeline, as Rust does.
            steps.splice(0, steps.length, ...(api.parseSteps(e.steps_json) ?? []));
            patchAssistant(set, convId, assistantId, { steps: [...steps] });
            void get().loadContextSizes(convId);
            break;
          case "compacted":
            // `HRW-2`: older turns were summarized so this one fits.
            set((s) => ({
              conversations: s.conversations.map((c) =>
                c.id === e.conversation_id
                  ? { ...c, summary: e.summary, summaryUptoMessageId: e.summary_upto_message_id }
                  : c
              ),
            }));
            break;
          case "token":
            acc += e.text;
            speech?.token(speakGen, e.text);
            patchAssistant(set, convId, assistantId, { text: acc, streaming: true });
            // The model has started speaking, so whatever it was thinking is
            // over. Clearing here keeps the indicator honest without needing a
            // second event to say "done thinking".
            if (get().liveRuns[convId]?.thinking || get().liveRuns[convId]?.writing) {
              patchRun(set, convId, null, () => ({ thinking: "", writing: undefined }));
            }
            break;
          case "thinking":
            patchRun(set, convId, e.run_id, (run) => ({ thinking: run.thinking + e.text }));
            break;
          case "writing":
            // The model has moved on from thinking to writing a tool call, so the
            // thinking line goes, as it does when prose starts.
            patchRun(set, convId, e.run_id, () => ({ thinking: "", writing: { label: e.label, words: e.words } }));
            break;
          case "run_started":
            set((s) => ({
              liveRuns: {
                ...s.liveRuns,
                [convId]: {
                  runId: e.run_id,
                  convId,
                  step: 0,
                  maxSteps: e.max_steps,
                  startedAt: Date.now(),
                  contextTokens: 0,
                  contextWindow: e.context_window,
                  tier: e.tier,
                  thinking: "",
                  // A resume announces the plan it is continuing right after
                  // this, so the card is never blank while the run is live.
                  plan,
                },
              },
              // `PAR-8`: where it really runs. A phone's turn may be on another model
              // than the one picked here.
              busyChats:
                e.local === undefined ? s.busyChats : { ...s.busyChats, [convId]: e.local ? "local" : "other" },
              outcomes: withoutKey(s.outcomes, convId),
              // `RUN-3`: a new run replaces the last one's summary.
              runSummaries: {
                ...s.runSummaries,
                [convId]: {
                  runId: e.run_id,
                  startedAt: Date.now(),
                  live: true,
                  files: [],
                  costUsd: null,
                  localRun: model.provenance === "local",
                  plan,
                },
              },
            }));
            // `SEE-2`: the turn's quick decisions are read from the log when the
            // run ends, whether or not anything was said before the first word.
            // A phone's turn is read from its saved row, which does not say it is live.
            patchAssistant(set, convId, assistantId, {
              streaming: true,
              thought: { runId: e.run_id, from: Date.now(), back: [], thought: emptyThought() },
            });
            break;
          case "run_progress":
            patchRun(set, convId, e.run_id, () => ({
              step: e.step,
              maxSteps: e.max_steps,
              contextTokens: e.context_tokens,
              // Each step thinks afresh. Without this the indicator
              // would read as one think growing across the whole run.
              thinking: "",
              writing: undefined,
            }));
            patchRunSummary(set, convId, () => ({ costUsd: e.cost_usd ?? null }));
            break;
          case "held":
            // `PAR-5`: the run waits for a folder another chat is changing, or has it now.
            patchRunSummary(set, convId, () => ({ waitingOn: e.reason ?? undefined }));
            break;
          case "run_ended":
            // `HRN-3`: keep the reason on the turn. A run that hit its step
            // limit still has an answer worth reading; it just isn't the one
            // it meant to give, and the stream says so rather than passing a
            // stump off as finished.
            if (e.stop_reason !== "completed") {
              stopReason = e.stop_reason;
              patchAssistant(set, convId, assistantId, { stopReason: e.stop_reason });
            }
            // `PLN-5`: the plan as the run left it. This is what lets a turn
            // that stopped at its step limit show which items it never reached
            // rather than only that it stopped.
            if (e.plan) {
              plan = e.plan;
              patchAssistant(set, convId, assistantId, { plan: e.plan });
            }
            set((s) => ({
              liveRuns: s.liveRuns[convId]?.runId === e.run_id ? withoutKey(s.liveRuns, convId) : s.liveRuns,
              // `PAR-11`: how it ended, for the rail's Status filter.
              outcomes:
                e.stop_reason === "completed"
                  ? withoutKey(s.outcomes, convId)
                  : { ...s.outcomes, [convId]: e.stop_reason },
            }));
            // A question nobody answered dies with its run (stopped, or ended).
            set((s) => dropQuestionsOf(s, e.run_id));
            // `RUN-3`: the run is over, but what it did stays on the bar.
            patchRunSummary(set, convId, (cur) => ({
              live: false,
              costUsd: e.cost_usd ?? cur.costUsd,
              stopReason: e.stop_reason,
              plan: e.plan ?? cur.plan,
              // A stopped line is a live state: a run that is over has none.
              stopped: undefined,
              waitingOn: undefined,
              looking: undefined,
              branching: undefined,
              endedAt: Date.now(),
            }));
            get().refreshChanges(convId).catch(() => {});
            // `SEE-2`: the strip becomes the receipt. What the quick decisions did
            // is read back from the log, a moment after the last of them wrote.
            if (api.inTauri()) {
              const from = get().conversations.find((c) => c.id === convId)?.messages.find((m) => m.id === assistantId)?.thought?.from;
              if (from !== undefined) {
                const to = Date.now() + 1000;
                patchThoughtOfRun(set, convId, e.run_id, () => ({ to }));
                void api
                  .runDecisions(convId, e.run_id, from - 5000, to)
                  .then((decisions) => patchThoughtOfRun(set, convId, e.run_id, () => ({ decisions })))
                  .catch(() => {});
              }
            }
            break;
          case "plan":
            // `PLN-UI-1`: the plan the model just wrote or revised. It goes on
            // the turn, so the card renders it above the timeline, and on the
            // run, so the meter can name the item being worked on.
            plan = e.plan;
            patchAssistant(set, convId, assistantId, { plan: e.plan });
            patchRun(set, convId, e.run_id, () => ({ plan: e.plan }));
            patchRunSummary(set, convId, () => ({ plan: e.plan }));
            break;
          case "tools_held":
            // `USE-4`: the menu was narrowed for this turn.
            patchRunSummary(set, convId, () => ({ held: { units: e.units, back: [] } }));
            break;
          case "tools_back":
            patchRunSummary(set, convId, (cur) => ({
              held: cur.held ? { ...cur.held, back: [...new Set([...cur.held.back, ...e.units])] } : cur.held,
            }));
            patchThoughtOfRun(set, convId, e.run_id, (t) => ({ back: [...new Set([...t.back, ...e.units])] }));
            break;
          case "thought":
            // `SEE-2`: what the quick decisions understood, whole each time. The
            // missing-engine line is said once for a conversation.
            set((s) => {
              const conv = s.conversations.find((c) => c.id === convId);
              const said = !!conv?.messages.some((m) => m.id !== assistantId && m.thought?.thought.engine);
              const thought = said ? { ...e.thought, engine: null } : e.thought;
              const startedAt = s.runSummaries[convId]?.runId === e.run_id ? s.runSummaries[convId].startedAt : Date.now();
              return {
                conversations: s.conversations.map((c) =>
                  c.id !== convId
                    ? c
                    : {
                        ...c,
                        messages: c.messages.map((m) =>
                          m.id === assistantId
                            ? {
                                ...m,
                                thought: {
                                  runId: e.run_id,
                                  from: m.thought?.runId === e.run_id ? m.thought.from : startedAt,
                                  back: m.thought?.runId === e.run_id ? m.thought.back : [],
                                  thought,
                                },
                              }
                            : m
                        ),
                      }
                ),
              };
            });
            break;
          case "style_set":
            // `WRK-3`: how this run works, for the board's header.
            // A switch in the middle of the run (`WRK-13`) arrives the same way, and settles
            // what the chip was waiting to say.
            patchRunSummary(set, convId, () => ({ style: { preset: e.preset, name: e.name }, switching: undefined }));
            break;
          case "leader_set":
            // `TEAM-3`: who answers this turn. The reply carries it, so a name line can show
            // where the speaker changes. A leader the chat was given by where it starts, which
            // this window never saw, is the chat's leader from now on; one message's lead is not.
            // Only a persona is written to the chat: a place that says Poiesis writes nothing.
            patchAssistant(set, convId, assistantId, { author: e.leader });
            if (e.source === "default" && e.leader.startsWith("persona:")) {
              set((s) => ({
                conversations: s.conversations.map((c) =>
                  c.id === convId
                    ? { ...c, leader: e.leader, personaId: e.leader.startsWith("persona:") ? e.leader.slice(8) : null }
                    : c
                ),
              }));
            }
            break;
          case "line_stopped":
            // `WRK-1`: a check failed. The board says so while the line is stopped,
            // and the run bar says it too.
            patchRunSummary(set, convId, () => ({ stopped: { check: e.check } }));
            break;
          case "line_cleared":
            patchRunSummary(set, convId, () => ({ stopped: undefined }));
            break;
          case "item_ended":
            // `WRK-2`: a thin line where an item ended. Rust folds the same step into
            // the saved timeline, so a reload draws it again.
            steps.push({
              id: `item-${steps.filter((x) => x.divider).length}`,
              verb: "",
              target: "",
              status: "done",
              divider: `${e.outcome === "done" ? "Done" : e.outcome === "dropped" ? "Dropped" : e.outcome}: ${e.text}`,
            });
            patchAssistant(set, convId, assistantId, { steps: [...steps] });
            patchRunSummary(set, convId, () => ({ pulsedAt: Date.now() }));
            break;
          case "review":
            // `WRK-4`: someone who never saw the work is looking at an item. The plan
            // event carries the verdict itself; this is for the run bar and the mark.
            patchRunSummary(set, convId, () => ({ looking: e.state === "checking" ? { item: e.item } : undefined }));
            break;
          case "fresh_start":
            // `WRK-5`: I forgot on purpose. A line where it happened, that opens the
            // note; Rust folds the same step into the saved timeline.
            steps.push({
              id: `item-${steps.filter((x) => x.divider).length}`,
              verb: "",
              target: "",
              status: "done",
              divider: "Fresh start: I wrote myself a handover note",
              note: e.note,
            });
            patchAssistant(set, convId, assistantId, { steps: [...steps] });
            patchRunSummary(set, convId, () => ({ freshAt: Date.now() }));
            break;
          case "branched":
            // `WRK-6`: two ways are being tried, for the board's two rows.
            patchRunSummary(set, convId, () => ({ branching: { item: e.item, id: e.id } }));
            break;
          case "branch_kept":
            patchRunSummary(set, convId, () => ({ branching: undefined }));
            break;
          case "steered":
            // The run picked up something typed at it mid-flight. Settle the
            // optimistic mark on the newest pending user turn.
            set((s) => ({
              conversations: s.conversations.map((c) =>
                c.id !== convId
                  ? c
                  : {
                      ...c,
                      messages: c.messages.map((m) =>
                        m.role === "user" && m.midRun === "pending" && m.text === e.text
                          ? { ...m, midRun: "delivered" as const }
                          : m
                      ),
                    }
              ),
            }));
            break;
          case "harness_command":
            // `AGC-4`: I did something to my own session. The backend wrote the
            // row; this puts the note in the transcript now and lets the mark
            // show it (`CPX-2`).
            pushAgentNote(set, convId, {
              name: e.name,
              args: "",
              by: "agent",
              outcome: e.outcome as CommandOutcome,
              note: e.note ?? undefined,
            });
            tendBriefly(set);
            break;
          case "harness_proposal": {
            const view: HarnessProposalView = {
              id: e.id,
              runId: e.run_id,
              convId,
              messageId: assistantId,
              name: e.name,
              reason: e.reason,
              payload: e.payload,
            };
            pushAgentNote(set, convId, {
              name: e.name,
              args: e.payload.mode ?? e.payload.task ?? "",
              by: "agent",
              outcome: "proposed",
              note: proposalNote(view),
            });
            if (e.payload.auto && e.name === "switch_mode") {
              // `modes` is set to `auto`: carried out for the next message, and
              // said so. The user only has to ignore it to be fine with it.
              get().recordCommand(convId, {
                name: e.name,
                args: e.payload.mode ?? "",
                by: "user",
                outcome: "accepted",
                note: `I switched on ${proposalWhat(view).replace("switching to ", "")}, as you let me`,
              });
              void applyHarnessProposal(get, view);
            } else {
              set((st) => ({ harnessProposals: [...st.harnessProposals.filter((x) => x.id !== e.id), view] }));
            }
            break;
          }
          case "suggestion":
            // `AGC-2`: one at a time, replacing any older one (Rule 6).
            pushAgentNote(set, convId, {
              name: "suggest",
              args: e.command,
              by: "agent",
              outcome: "proposed",
              note: `I suggested /${e.command}: ${e.reason}`,
            });
            set(() => ({
              activeSuggestion: { convId, runId: e.run_id, command: e.command, reason: e.reason },
            }));
            break;
          case "question": {
            // `AGC-3`: the run is paused on this. The mark listens until it is
            // answered, and the next thing typed in this chat answers it.
            const q: PendingQuestion = {
              runId: e.run_id,
              id: e.id,
              convId,
              messageId: assistantId,
              question: e.question,
              options: e.options,
              multi: e.multi,
              title: e.title,
              check: e.check,
            };
            // `PAR-10`: another run's question keeps its place; this one waits behind it.
            set((s) =>
              s.pendingQuestion && s.pendingQuestion.runId !== q.runId
                ? { queuedQuestions: [...s.queuedQuestions, q], presence: "listening" as const }
                : { pendingQuestion: q, presence: "listening" as const }
            );
            tellIfElsewhere(get, convId, e.id, e.question);
            break;
          }
          case "sub_spawned": {
            // A child started. The card exists from this moment, not from its
            // first token — an agent you cannot see is the failure this whole
            // feature exists to avoid.
            subRunIds.push(e.run_id);
            set((s) => ({
              subRuns: {
                ...s.subRuns,
                [e.run_id]: {
                  runId: e.run_id,
                  conversationId: e.conversation_id,
                  parentConversationId: convId,
                  agent: e.agent,
                  task: e.task,
                  // An agent app waits for a free slot (`engines.max_parallel`)
                  // before it starts; `run_started` says when it has one.
                  status: e.engine ? "queued" : "running",
                  steps: [],
                  text: "",
                  startedAt: Date.now(),
                  ...(e.engine ? { engine: e.engine } : {}),
                  // `TEAM-14`: a member waits in the team's queue until `member_started`.
                  ...(e.member ? { member: e.member, waiting: true, ...(e.item ? { item: e.item } : {}) } : {}),
                },
              },
            }));
            patchAssistant(set, convId, assistantId, { subRunIds: [...subRunIds] });
            break;
          }
          case "member_started":
            // `TEAM-14`: the member left the team's queue.
            patchSubRun(set, e.run_id, { waiting: false });
            break;
          case "posted":
            // `TEAM-15`: the coordinator's own posts and the loop's records.
            set((s) => withPost(s, e.post));
            break;
          case "sub":
            applySubEvent(set, e.run_id, e.event);
            if (e.event.type === "permission") {
              tellIfElsewhere(get, convId, e.event.request.id, e.event.request.summary, get().subRuns[e.run_id]?.agent);
            } else if (e.event.type === "question") {
              tellIfElsewhere(get, convId, e.event.id, e.event.question, get().subRuns[e.run_id]?.agent);
            }
            // `MCPS-2`: a memory an agent app suggested is met in the turn that
            // handed it the job, as any other suggestion is.
            if (e.event.type === "proposal") {
              proposalIds.push(e.event.id);
              patchAssistant(set, convId, assistantId, { proposalIds: [...proposalIds] });
              get().refreshChangeProposals();
            }
            break;
          case "sub_ended":
            patchSubRun(set, e.run_id, {
              status: e.status,
              stopReason: e.stop_reason,
              // The report the lead was handed is the whole result — better
              // than whatever prose happened to stream before it.
              ...(e.summary ? { text: e.summary } : {}),
              endedAt: Date.now(),
              ms: e.ms,
              steerPending: false,
              waiting: false,
              queuedBecause: undefined,
              ...(e.evidence ? { evidence: e.evidence } : {}),
            });
            break;
          case "sub_waiting":
            patchSubRun(set, e.run_id, waitingPatch(get().subRuns[e.run_id], e.because));
            break;
          case "steps_parallel":
            // `HRN-4`: these are about to start together. The batch is named
            // after its first step, which is stable and needs no counter.
            for (const id of e.ids) parallelOf[id] = e.ids[0];
            break;
          case "step_start":
            speech?.step(speakGen, e.verb);
            // The call that was being written is made: its step says what happens now.
            if (get().liveRuns[convId]?.writing) patchRun(set, convId, null, () => ({ writing: undefined }));
            steps.push({
              id: e.id,
              verb: e.verb,
              target: e.target,
              status: "running",
              startedAt: Date.now(),
              ...(parallelOf[e.id] ? { parallelGroup: parallelOf[e.id] } : {}),
              ...(e.parent ? { nestedUnder: e.parent } : {}),
            });
            patchAssistant(set, convId, assistantId, { steps: [...steps] });
            break;
          case "task_started":
          case "task_output":
          case "task_ended": {
            // `COD-UI-2`: a task's progress hangs off its own step.
            const at = steps.findIndex((x) => x.id === e.id);
            if (at !== -1) {
              steps[at] = applyTaskEvent(steps[at], e);
              patchAssistant(set, convId, assistantId, { steps: [...steps] });
            }
            break;
          }
          case "kept_result": {
            // `HRN-8`: the model got a preview. The user gets all of it, behind
            // the same disclosure `Code` and `Recall` already use.
            const s = steps.find((x) => x.id === e.id);
            if (s) s.kept = { reference: e.reference, bytes: e.bytes, text: e.text };
            patchAssistant(set, convId, assistantId, { steps: [...steps] });
            break;
          }
          case "step_done": {
            const s = steps.find((x) => x.id === e.id);
            if (s) {
              s.status = "done";
              s.result = e.result ?? undefined;
              s.endedAt = Date.now();
            }
            patchAssistant(set, convId, assistantId, { steps: [...steps] });
            break;
          }
          case "step_error": {
            const s = steps.find((x) => x.id === e.id);
            if (s) {
              s.status = "error";
              s.result = `— ${e.error}`;
              s.endedAt = Date.now();
            }
            patchAssistant(set, convId, assistantId, { steps: [...steps] });
            break;
          }
          case "artifact": {
            const artifact: api.Artifact = {
              id: e.id,
              conversation_id: convId,
              title: e.title,
              kind: e.kind,
              content: e.content,
              created_at: Date.now(),
              saved_path: null,
              meta_json: e.meta_json,
            };
            // Same turn, same artifact, twice (made then fixed) is one chip.
            if (!artifactIds.includes(e.id)) artifactIds.push(e.id);
            // Media is the deliberate exception (`ART-2`): it's already visible
            // inline in the stream, so auto-opening the viewer for it would be
            // redundant motion rather than the strong "look, it's ready" signal
            // it is for every other artifact kind.
            const isMedia = e.kind === "image" || e.kind === "video";
            // …and it is only already visible because the tool path attaches it
            // to the turn here. Without this the agent's own image showed as a
            // chip while the composer's showed as a picture — the two paths the
            // user must never be able to tell apart (`STR-1`).
            if (isMedia) mediaAttachments.push(mediaAttachmentFor(artifact));
            patchAssistant(set, convId, assistantId, {
              artifactIds: [...artifactIds],
              ...(isMedia ? { attachments: [...mediaAttachments] } : {}),
            });
            set((st) => {
              const existing = st.artifacts[convId] ?? [];
              // `ART-4`: the agent can now revise an artifact in place, which
              // arrives on this same event with an id already in the list.
              // Appending blindly would leave the panel showing two Pac-Mans,
              // the broken one first. Replace in place instead, keeping its
              // position so the thing the user is looking at doesn't jump.
              const at = existing.findIndex((a) => a.id === e.id);
              const next =
                at === -1
                  ? [...existing, artifact]
                  : existing.map((a, i) =>
                      // Keep what belongs to the row rather than to this
                      // revision: an edited artifact was still made when it
                      // was made, and is still saved where it was saved.
                      i === at
                        ? { ...artifact, created_at: a.created_at, saved_path: a.saved_path }
                        : a
                    );
              return {
                artifacts: { ...st.artifacts, [convId]: next },
                dockOpen: isMedia ? st.dockOpen : true,
              };
            });
            // `SHL-23`: the agent points the sidebar at what it made; it does
            // not open the artifact as a tab. A tab would take the chat you
            // are typing in off the screen, and the agent may never do that.
            if (!isMedia) get().setDockView("artifacts");
            break;
          }
          case "file_changed": {
            // The agent changed a real file. Mark it, refresh the branch it
            // lives in, and pull the undo row so "Recent changes" stays honest
            // about what just happened on disk.
            set((st) => ({
              touchedFiles: { ...st.touchedFiles, [e.path]: Date.now() },
            }));
            // `RUN-2`: counted live, once per path.
            patchRunSummary(set, convId, (cur) =>
              cur.files.includes(e.path) ? {} : { files: [...cur.files, e.path] }
            );
            if (e.undo_token) {
              fileChangeIds.push(e.undo_token);
              patchAssistant(set, convId, assistantId, { fileChangeIds: [...fileChangeIds] });
            }
            get().refreshTree().catch(() => {});
            get().refreshTrash().catch(() => {});
            get().refreshChanges(convId).catch(() => {});
            // `SHL-23`/`PRJ-UI-3`: the first edit of a run points the sidebar at
            // the patch. It never opens a diff tab — only the user does that,
            // because a tab would take the chat off the screen.
            if (!editedYet) {
              editedYet = true;
              const conv = get().conversations.find((c) => c.id === convId);
              if (conv?.folderPath && convId === get().activeConversationId) get().setDockView("changes");
            }
            break;
          }
          case "browser": {
            // `BRW-UI-1`: the panel replaces its state wholesale — every
            // field can change on any one action.
            set((st) => ({
              browserSessions: { ...st.browserSessions, [convId]: e.state },
            }));
            break;
          }
          case "desktop": {
            // `CU-UI-4`: replaced whole, as the Browser panel is.
            set((st) => ({
              desktopSessions: { ...st.desktopSessions, [convId]: e.state },
              desktopApp: e.state.live ? e.state.app : null,
            }));
            break;
          }
          case "desktop_on":
            // `CU-12`: the backend has stored it; the chip and the menu follow.
            set((st) => ({
              conversations: st.conversations.map((c) => (c.id === convId ? { ...c, desktopOn: e.on } : c)),
            }));
            break;
          case "mail_sent":
            // `MAIL-3`: only the `auto` rung reaches here — accepting an
            // `email` proposal is announced by the card disappearing instead.
            set(() => ({
              mailSentToast: `✉ I sent it to ${e.to}. There's no unsending — tell me if that was wrong.`,
            }));
            break;
          case "block": {
            // The composed workspace surface streams through the same event but
            // lives in its own slice — never inside a chat message.
            if (e.kind === "surface") {
              set((st) => ({
                surfaces: {
                  ...st.surfaces,
                  [convId]: {
                    id: e.id,
                    kind: "surface",
                    title: e.title,
                    data: e.data,
                    state: st.surfaces[convId]?.state,
                    messageId: e.message_id ?? null,
                  },
                },
              }));
              noteSurfaceChange(set, get, convId);
              break;
            }
            blocks.push({
              id: e.id,
              kind: e.kind as BlockView["kind"],
              title: e.title,
              data: e.data,
              messageId: e.message_id ?? assistantId,
            });
            patchAssistant(set, convId, assistantId, { blocks: [...blocks] });
            break;
          }
          case "block_update": {
            const put = (data: unknown) => {
              const surf = get().surfaces[convId];
              if (surf && surf.id === e.id) {
                set((st) => ({
                  surfaces: { ...st.surfaces, [convId]: { ...surf, title: e.title, data } },
                }));
                noteSurfaceChange(set, get, convId);
                return;
              }
              const b = blocks.find((x) => x.id === e.id);
              if (b) {
                b.title = e.title;
                b.data = data;
                patchAssistant(set, convId, assistantId, { blocks: [...blocks] });
              } else {
                // Updating a block from an earlier turn.
                patchBlock(set, convId, e.id, { title: e.title, data });
              }
            };
            const surf = get().surfaces[convId];
            const held =
              surf && surf.id === e.id
                ? surf.data
                : (blocks.find((x) => x.id === e.id) ??
                    get()
                      .conversations.find((c) => c.id === convId)
                      ?.messages.flatMap((m) => m.blocks ?? [])
                      .find((x) => x.id === e.id))?.data;
            const data = blockDataAfter(e, held);
            if (data !== null) {
              put(data);
            } else {
              // `WIRE-2`: a change the window cannot apply. The whole block is read again.
              api
                .listBlocks(convId)
                .then((rows) => {
                  const row = rows.find((x) => x.id === e.id);
                  if (row) put(toBlockView(row).data);
                })
                .catch(() => {});
            }
            break;
          }
          case "state_update":
            set((st) => ({
              sessionState: {
                ...st.sessionState,
                [convId]: (e.state as Record<string, unknown>) ?? {},
              },
            }));
            break;
          case "permission":
            set((st) => ({
              pendingPermissions: [...st.pendingPermissions, e.request],
              permissionChats: { ...st.permissionChats, [e.request.id]: convId },
            }));
            tellIfElsewhere(get, convId, e.request.id, e.request.summary);
            break;
          case "memory_write": {
            // The self changed mid-turn: refresh what gets injected, and show
            // the user what was written with a way to take it back.
            get().refreshMemoryContext();
            if (e.op !== "read") {
              set(() => ({
                memoryToast: {
                  op: e.op,
                  name: e.name,
                  description: e.description,
                  collection: e.collection,
                  undoToken: e.undo_token,
                  fromOutside: e.from_outside === true,
                },
              }));
              // SMP-2b: a genuine memory write is the other first-need
              // moment for the embedding model.
              get().maybeOfferEmbed();
              // PRO-4: a fact just changed — worth reconsidering the synthesis.
              if (e.collection === "facts") get().noteGlobalFactChange();
            }
            break;
          }
          case "proposal":
            // Hang it off this turn so the user meets the suggestion where it
            // was made, not only later in Settings (SOUL-UI-2).
            proposalIds.push(e.id);
            patchAssistant(set, convId, assistantId, { proposalIds: [...proposalIds] });
            get().refreshChangeProposals();
            break;
          case "recall": {
            // Hang the provenance off the step the search is running under, so
            // the timeline row can expand into clickable sources (RCL-UI).
            const s = steps.find((x) => x.id === e.id);
            if (!s && e.id.startsWith(RECALL_STEP_PREFIX)) {
              // `HRW-3`: what surfaced on its own before the first model call is
              // a step of its own, and goes first.
              if (e.matches.length) steps.unshift(rememberedStep(e.id, e.matches));
              patchAssistant(set, convId, assistantId, { steps: [...steps] });
              break;
            }
            if (s) s.matches = e.matches;
            patchAssistant(set, convId, assistantId, { steps: [...steps] });
            // SMP-7b: explain the ability the first time it actually surfaces
            // something — `search_folder` and cross-conversation recall share
            // this event, distinguished by the hits' own `source`.
            if (e.matches.length > 0) {
              if (e.matches.every((m) => m.source === "file")) {
                get().maybeFirstTime(
                  "retrieval",
                  "That came from your files — the names under my answer show which."
                );
              } else {
                get().maybeFirstTime(
                  "recall",
                  "I brought that up because I remembered it from an earlier chat."
                );
              }
            }
            break;
          }
          case "fired": {
            // `HAB-UI-1`: a lesson spoke up at this step. The line goes in the step's
            // detail.
            const s = steps.find((x) => x.id === e.id);
            if (s) s.fired = [...(s.fired ?? []), { lesson: e.lesson, line: e.line }];
            patchAssistant(set, convId, assistantId, { steps: [...steps] });
            break;
          }
          case "code": {
            // `DAT-UI-1`: same idea as "recall" — the snippet hangs off its
            // step so the `⌄` disclosure can reveal it on demand.
            const s = steps.find((x) => x.id === e.id);
            if (s) s.code = { language: e.language, code: e.code };
            patchAssistant(set, convId, assistantId, { steps: [...steps] });
            break;
          }
          case "untrusted_flag": {
            // `USE-8`: the quick check arrives after the text did. It marks the
            // source it is about; a report that had no `untrusted` event of its
            // own (an agent app's) gets a source with no text to show.
            const s = steps.find((x) => x.id === e.id);
            if (s) {
              s.untrusted = markReadsAsInstructions(s.untrusted, e.label, e.p);
              patchAssistant(set, convId, assistantId, { steps: [...steps] });
            }
            break;
          }
          case "untrusted": {
            // `TRU-UI-1`: a step can wrap more than one source (several
            // retrieved file excerpts in one `search_folder` call), so this
            // accumulates rather than replaces.
            const s = steps.find((x) => x.id === e.id);
            if (s) {
              s.untrusted = [
                ...(s.untrusted ?? []),
                { label: e.label, risk: e.risk, flags: e.flags, text: e.text },
              ];
            }
            patchAssistant(set, convId, assistantId, { steps: [...steps] });
            break;
          }
          case "done":
          case "cancelled":
            patchAssistant(set, convId, assistantId, { streaming: false });
            set((st) => endDesktop(st, convId));
            break;
          case "error":
            speech?.fail(`That didn't work: ${e.message}`);
            acc = acc || `That didn't work: ${e.message}`;
            patchAssistant(set, convId, assistantId, { text: acc, streaming: false });
            set((st) => endDesktop(st, convId));
            break;
        }
    });
  } catch (err) {
    speech?.fail(`That didn't work: ${String(err)}`);
    acc = acc || `That didn't work: ${String(err)}`;
    patchAssistant(set, convId, assistantId, { text: acc, streaming: false });
    // The run never began, so nothing finished the saved row: say why on it.
    if (!begun && isPersistedId(assistantId)) {
      try {
        await api.finalizeMessage(assistantId, acc);
      } catch {
        /* the row stays empty */
      }
    }
  } finally {
    // `VTN-6`: the turn is not over while Poiesis is still talking, and what is
    // saved is what the user heard. A reply they cut off keeps only the pieces
    // that finished playing; the whole of it is kept beside the timeline.
    let heard: string | undefined;
    if (speech) {
      const outcome = await speech.end(speakGen);
      if (outcome.interrupted) {
        heard = outcome.heard;
        stopReason = "interrupted";
        patchAssistant(set, convId, assistantId, { text: heard, unspoken: acc, stopReason, streaming: false });
        // `PAR-11`: a reply cut off by the voice is not a run that stopped early.
        set((s) => ({ outcomes: withoutKey(s.outcomes, convId) }));
      }
    }
    // A question the run asked is not waiting on a stream that has ended. A helper that
    // carries on in the background keeps its own.
    set((s) => dropQuestionsWhere(s, (q) => q.convId === convId && !q.agent));
    // Nothing of this turn waits for a folder any more.
    patchRunSummary(set, convId, () => ({ waitingOn: undefined }));
    // A steer the run never got round to reading stops claiming to be in
    // flight — it stays in the transcript as an ordinary unanswered turn.
    set((st) => ({
      conversations: st.conversations.map((c) =>
        c.id !== convId
          ? c
          : {
              ...c,
              messages: c.messages.map((m) =>
                m.midRun === "pending" || m.midRun === "held" ? { ...m, midRun: undefined } : m
              ),
            }
      ),
    }));
    // This chat is at rest. The run is dropped here as well as on `run_ended`, so a
    // stream that dies without a closing event can't leave its composer thinking it
    // can still steer.
    markIdle(set, convId);
    // Rust finished the row before the audio did; this is what the user heard.
    if (heard !== undefined && isPersistedId(assistantId)) {
      try {
        await api.setHeard(assistantId, heard);
      } catch {
        /* the row keeps the whole reply */
      }
    }
    // This turn just wrote its tool outcomes (GRM-4). Re-reading them here is
    // what lets a tool that starts failing earn its caution during the session
    // it is failing in, rather than after the next restart (HEAL-2).
    if (steps.length) useAppStore.getState().refreshToolHealth();
    await markAwayIfElsewhere(get, convId);
  }
}

/** PRO-4's daily tick: attempt an automatic rebuild at most once per calendar
 * date. Fire-and-forget from `bootstrap`; `maybeAutoRebuildProfile` already
 * covers every "decided not to" case silently, so this is safe to call on
 * every launch once that date has turned over. */
/**
 * `CAP-C-F4`: ask Composio once at startup, in the background, so a sign-in that
 * has expired lights the hub dot without the Apps page being opened first. With a
 * Connect key only apps that are not mid sign-in are asked about.
 */
async function refreshAppsFromComposio(get: () => AppState) {
  if (!api.inTauri()) return;
  try {
    const status = await api.composioStatus();
    if (!status.configured) return;
    const settled = status.accounts.filter((a) => !api.accountWaiting(a)).map((a) => a.app);
    if (status.mode === "connect" && settled.length === 0) return;
    await api.composioAccounts(true, status.mode === "connect" ? settled : undefined);
    await get().refreshApps();
  } catch {
    // Nothing to say: the Apps page will show the problem when it is opened.
  }
}

async function maybeDailyProfileTick(get: () => AppState) {
  if (!api.inTauri()) return;
  const today = new Date().toISOString().slice(0, 10);
  try {
    const last = await api.getSetting(PROFILE_CHECKED_KEY);
    if (last === today) return;
    await api.setSetting(PROFILE_CHECKED_KEY, today);
    await get().maybeAutoRebuildProfile();
  } catch {
    /* try again next launch */
  }
}

/** How long after launch the catch-up pass runs. Long enough that the models
 * list, the engine and the first paint are all settled — a backlog that has sat
 * there for weeks can wait another half-minute, and must not compete with the
 * user's first message. */
const CATCH_UP_DELAY_MS = 30_000;

/**
 * REF-3b: digest the conversations nobody ever left *through the door* — closed
 * with the app, or abandoned back when only a chat switch triggered reflection.
 *
 * Deliberately not run on window close: reflection is two model calls per
 * lesson, and an app being quit is the worst possible place to start one. The
 * backlog is drained a couple at a time at launch instead, where it can take as
 * long as it needs.
 */
function scheduleCatchUpReflection(get: () => AppState) {
  if (!api.inTauri()) return;
  setTimeout(async () => {
    if (!get().autoReflect || anyBusy(get())) return;
    try {
      const digested = await api.catchUpReflection(cloudTarget());
      if (digested > 0) {
        get().refreshMemoryContext();
        get().refreshSelf();
        get().refreshChangeProposals();
      }
    } catch {
      /* the backlog keeps; try again next launch */
    }
  }, CATCH_UP_DELAY_MS);
}

/** The selected remote model (cloud, or a user's own connected server) shaped
 * as a routing target — `undefined` means the local engine. Reflection,
 * consolidation and `GLD-2`'s before/after checks all route this way: a
 * cloud-only or endpoint-only setup would otherwise go unchecked, since
 * there is no local engine for the guard to fall back to. */
export function cloudTarget(): api.ChatTarget | undefined {
  const s = useAppStore.getState();
  const model = s.models.find((m) => m.id === s.selectedModelId);
  return isRemoteModel(model) ? targetFor(model) : undefined;
}

/** `REM-3`: the open feed of a turn a phone started, by conversation. While one is there, the
 * turn's events are folded into the chat on screen exactly as a turn typed here is. */
const remoteFeeds = new Map<string, (e: api.AgentEvent) => void>();

/** `REM-UI-2`, `REM-UI-3`: what the gateway tells the window. `poiesis-remote` says whether a
 * phone can reach me; `poiesis-remote-turn` carries every event of a turn a phone started. */
export function listenForRemote(set: StoreSet, get: () => AppState) {
  api.onAppEvent<{ enabled: boolean; connected: boolean }>(api.REMOTE_EVENT, (e) => {
    set(() => ({ remoteReachable: e.enabled && e.connected }));
  });
  api.remoteStatus().then((r) => set(() => ({ remoteReachable: r.enabled && r.connected }))).catch(() => {});
  api.onAppEvent<api.RemoteTurnEvent>("poiesis-remote-turn", ({ conversation_id, event }) => {
    // The phone answered a question, or its time ran out: the card here is not wanted any more.
    if (event.type === "permission_gone") {
      set((s) => dropPermission(s, event.id));
      return;
    }
    // `VC-6`: the model's question was answered in the voice control bar.
    if (event.type === "question_gone") {
      set((s) => dropQuestion(s, event.id));
      return;
    }
    const feed = remoteFeeds.get(conversation_id);
    if (feed) feed(event);
    else if (event.type === "turn_saved") void showRemoteTurn(set, get, conversation_id, event);
  });
  // `VC-UI-7`: the top bar shows the mic while the voice control bar is open.
  api.onAppEvent<{ open: boolean }>("poiesis-voice-control", (e) => set(() => ({ voiceBarOpen: e.open })));
  // `VC-UI-2`: a button in the voice control bar leads to a view here.
  api.onAppEvent<string>("poiesis-open-view", (view) => {
    if ((ALL_VIEWS as readonly string[]).includes(view)) get().setView(view as View);
  });
}

/** A turn from outside began: the rail gets the chat it made and the title its first message gave (the list is
 * otherwise read only at start). Only phone chats and the chat the turn is in are touched, so a rename typed here
 * is never undone. */
async function mergeRemoteChats(set: StoreSet, convId: string) {
  try {
    const rows = (await api.listConversations()).filter((r) => r.remote_sender || r.id === convId);
    set((s) => {
      const known = new Set(s.conversations.map((c) => c.id));
      const added = rows.filter((r) => !known.has(r.id)).map(toConversation);
      const conversations = s.conversations.map((c) => {
        const r = rows.find((x) => x.id === c.id);
        return r && (r.title !== c.title || r.updated_at !== c.updatedAt) ? { ...c, title: r.title, updatedAt: r.updated_at } : c;
      });
      return { conversations: [...added, ...conversations] };
    });
  } catch {
    /* the rail catches up at the next start */
  }
}

/** Show a turn a phone started, live, in the chat if that chat is open here. The rows are
 * already saved, so they are read in; the events then go through the same fold as a turn typed
 * here. A desktop turn already running, or no model to draw it with, shows nothing: opening the
 * chat later shows the saved turn. */
async function showRemoteTurn(
  set: StoreSet,
  get: () => AppState,
  convId: string,
  saved: Extract<api.AgentEvent, { type: "turn_saved" }>
) {
  // Open before anything is waited for: the turn does not wait for this window.
  const queue: api.AgentEvent[] = [saved];
  let feed: ((e: api.AgentEvent) => void) | null = null;
  remoteFeeds.set(convId, (e) => (feed ? feed(e) : queue.push(e)));
  try {
    await mergeRemoteChats(set, convId);
    const s = get();
    const model = s.models.find((m) => m.id === s.selectedModelId) ?? s.models[0];
    if (!s.conversations.some((c) => c.id === convId) || !model || busyIn(s, convId)) return;
    const rows = await api.listMessages(convId);
    // `run_started` says where it really runs.
    markBusy(set, convId, "other");
    set((st) => ({
      conversations: st.conversations.map((c) => {
        if (c.id !== convId) return c;
        const have = new Set(c.messages.map((m) => m.id));
        return { ...c, messages: [...c.messages, ...rows.filter((r) => !have.has(r.id)).map(toMessage)] };
      }),
    }));
    await streamAssistantTurn(set, get, {
      convId,
      assistantId: saved.assistant_message_id,
      model,
      start: (onEvent) =>
        new Promise<void>((resolve) => {
          feed = (e) => {
            onEvent(e);
            // The last thing a turn sends: what is on screen is what a reload would show.
            if (e.type === "turn_finalized") resolve();
          };
          queue.splice(0).forEach(feed);
        }),
    });
  } catch (e) {
    // The stream never began (its own end marks the chat idle).
    markIdle(set, convId);
    throw e;
  } finally {
    remoteFeeds.delete(convId);
  }
}

/** Subscribe to the self-maintenance processes that run outside a chat stream
 * (REF-3, HEAL-1). Registered once, at bootstrap. */
function listenForSelfEvents(set: StoreSet, get: () => AppState) {
  // `JOB-1`: a generation finishing has no chat stream to arrive on — the run
  // that asked for it has usually ended by then. This is how the picture gets
  // back into its turn.
  api.onAppEvent<api.MediaJobEvent>("poiesis-media-job", (e) => {
    get().applyMediaJobEvent(e);
  });
  // `TEAM-19`, `TEAM-20`: a run nobody watched asked for a yes, or changed a session.
  api.onAppEvent<string>("poiesis-away", () => {
    void get().refreshWaiting();
    void get().refreshUnread();
    void get().refreshOutcomes();
  });
  listenForRemote(set, get);
  if (typeof document !== "undefined") document.addEventListener("visibilitychange", () => seeActive(set, get));
  // `TEAM-21`: a click on the desktop notification opens the session it was about.
  api.onAppEvent<string>("poiesis-open-session", (id) => {
    void get().openSession(id);
  });
  // `STR-4`: successive partials fill the placeholder in. Kept in their own
  // slice so a frame arriving every few hundred ms doesn't re-render the
  // whole transcript.
  api.onAppEvent<api.MediaPartialEvent>("poiesis-media-partial", (e) => {
    set((s) => (s.mediaJobs[e.job_id] ? { mediaPartials: { ...s.mediaPartials, [e.job_id]: e.data_uri } } : {}));
  });
  // `SUB-10`/`SUB-12`: a background child outlives the turn that started it, so
  // its events cannot arrive on that turn's channel — by the time it takes its
  // second step, there is no channel. They come over the app bus instead, in
  // exactly the shape a live child's events have, so the Fleet card, the Agents
  // tab and the permission panel all keep working with no second code path.
  api.onAppEvent<api.AgentEvent>("poiesis-agent-sub", (e) => {
    if (e.type === "sub") {
      applySubEvent(set, e.run_id, e.event);
      return;
    }
    // `TEAM-15`: what a member found, written when its run ended in the background.
    if (e.type === "posted") {
      set((s) => withPost(s, e.post));
      return;
    }
    // `TEAM-14`: a team's hand-overs run in the background, so this is where a member leaves the queue.
    if (e.type === "member_started") {
      patchSubRun(set, e.run_id, { waiting: false });
      return;
    }
    // `PRF-5`: a background helper waits for a place another helper is changing.
    if (e.type === "sub_waiting") {
      patchSubRun(set, e.run_id, waitingPatch(get().subRuns[e.run_id], e.because));
      return;
    }
    if (e.type !== "sub_ended") return;
    patchSubRun(set, e.run_id, {
      status: e.status,
      stopReason: e.stop_reason,
      ...(e.summary ? { text: e.summary } : {}),
      endedAt: Date.now(),
      ms: e.ms,
      steerPending: false,
      queuedBecause: undefined,
      ...(e.evidence ? { evidence: e.evidence } : {}),
    });
    // Say so. An agent finishing quietly, minutes after the reply that started
    // it, is work the person never learns happened.
    const run = get().subRuns[e.run_id];
    if (!run) return;
    // `OVR-4`: the chat's last background job ended, so there is something new to look at.
    const session = run.parentConversationId;
    const others = Object.values(get().subRuns).some((r) => r.parentConversationId === session && api.stillWorking(r.status));
    if (!others && !busyIn(get(), session)) void markAwayIfElsewhere(get, session);
    const verb = e.stop_reason === "completed" ? "finished" : "stopped";
    set(() => ({ agentDoneToast: `The ${run.agent} agent ${verb}. Its report is in the turn that started it.` }));
  });
  // `SEE-1`: each sentence of an answer is checked while it streams; the marks arrive here.
  api.onAppEvent<api.AutoCheckEvent>("poiesis-autocheck", (e) => applyAutoCheck(set, get, e));
  api.onAppEvent<api.MemoryWriteEvent>("poiesis-memory-write", (e) => {
    get().refreshMemoryContext();
    get().refreshSelf();
    set(() => ({
      memoryToast: {
        op: e.op,
        name: e.name,
        description: e.description,
        collection: e.collection,
        undoToken: e.undo_token,
      },
    }));
    // PRO-4: reflection can write facts outside a live turn too.
    if (e.collection === "facts") get().noteGlobalFactChange();
  });
  api.onAppEvent<api.HealedEvent>("poiesis-healed", (e) => {
    set(() => applyHealed(e));
    // The healing state is a moment, not a mode.
    setTimeout(() => {
      set((s) => (s.presence === "healing" ? { presence: "idle" } : {}));
    }, 3000);
  });
  // SCH-UI-4: the Rail's running-job row and Stop button have no other way
  // to learn a job started or ended — a scheduled run isn't invoked from the
  // UI, so there's no channel open to stream it.
  api.onAppEvent<api.JobStartedEvent>("poiesis-job-started", () => {
    get().refreshScheduler();
  });
  api.onAppEvent<api.JobFinishedEvent>("poiesis-job-finished", () => {
    get().refreshScheduler();
  });
  // `FIX-1`: every reflection, including the launch catch-up and the daily job.
  api.onAppEvent<api.ReflectingEvent>("poiesis-reflecting", (e) => {
    set((s) => applyReflecting(s, e));
  });
  // `SLP-1`: the tidy-up (the daily pass, or Tidy up) is going; the mark is `tending`
  // while it is, and falls back to whatever is underneath when it ends.
  api.onAppEvent<api.TendingEvent>("poiesis-tending", (e) => {
    set((s) => applyTending(s, e.on));
    if (!e.on) {
      void get().refreshMemoryContext();
      void get().refreshChangeProposals();
    }
  });
  // TTL-2: short-lived facts let go, at startup or overnight.
  api.onAppEvent<api.ExpirySweptEvent>("poiesis-expiry-swept", (e) => {
    set(() => ({
      expirySweptToast: `I let ${e.count} short-lived note${e.count === 1 ? "" : "s"} go.`,
    }));
    get().refreshMemoryContext();
  });
  // BRW-1: a browsing session timed out on its own. Nothing is streaming by
  // then, so the panel can only learn it from an app event.
  api.onAppEvent<api.BrowserClosedEvent>("poiesis-browser-closed", (e) => {
    set((s) => {
      const open = s.browserSessions[e.conversationId];
      if (!open || open.closed) return {};
      return {
        browserSessions: { ...s.browserSessions, [e.conversationId]: { ...open, closed: true } },
      };
    });
  });
  // GLD-2: a self-change was checked and found to make things worse.
  api.onAppEvent<api.GoldenRevertedEvent>("poiesis-golden-reverted", (e) => {
    set(() => ({
      goldenRevertedToast: `That change made me worse at ${e.count} thing${e.count === 1 ? "" : "s"} — I put it back.`,
    }));
    get().refreshSelf();
  });
}

// ---- experiments (`EXP-1`) ----

/** Store the list, and make the layout agree with it. Turning Workspace off
 * takes the canvas away from a chat that was in it; turning it on brings it back.
 * The chat's own flag is never touched here: nothing is lost either way. */
function applyExperiments(
  set: (p: Partial<AppState>) => void,
  get: () => AppState,
  experiments: api.ExperimentInfo[]
) {
  const available = workspaceAvailable({ experiments });
  const s = get();
  const conv = s.conversations.find((c) => c.id === s.activeConversationId);
  const workspaceMode = !available ? false : conv ? !!conv.workspace : s.workspaceMode;
  // Switching `fast-slow` on or off changes what a chat may show, so its kept checks are read again.
  const verifyChanged =
    s.experiments?.find((e) => e.id === "fast-slow")?.on !== experiments.find((e) => e.id === "fast-slow")?.on;
  set({
    experiments,
    workspaceMode,
    ...(workspaceMode && !s.workspaceMode ? { toolsEnabled: true, workspaceShown: true } : {}),
    ...(verifyChanged ? { verifyLoaded: {}, verifications: {} } : {}),
  });
}

// ---- external agent apps (`CLI-2`) ----

/** Store a fresh list and work out whether the hub tab should wear its dot. */
export function applyEngines(set: (p: Partial<AppState>) => void, engines: api.EngineInfo[]) {
  set({ engines, enginesNewlyFound: engines.some((e) => e.is_new) });
}

/** How often a window coming back to the front may look for new agents. */
const ENGINE_FOCUS_CHECK_MS = 5 * 60 * 1000;

/** Finding an agent installed in a terminal while Poiesis was open needs no
 * restart: the backend tells us when it looked at boot, and returning to the
 * window looks again (cheap file checks; the backend probes only what changed). */
function listenForEngineEvents(get: () => AppState) {
  api.onAppEvent<string[]>("poiesis-engines-found", () => {
    get().loadEngines();
  });
  if (typeof window === "undefined") return;
  let last = Date.now();
  window.addEventListener("focus", () => {
    if (Date.now() - last < ENGINE_FOCUS_CHECK_MS) return;
    last = Date.now();
    get().detectEngines(false);
  });
}

// ---- session state helpers (Generative UI, Phase C) ----

/** `PLN-3`: the user's override of the model's judgement about planning.
 * Mirrors `agent::plan::PlanMode`; the prompt sentence is Rust's. */
export type PlanMode = "always" | "auto" | "never";
export const PLAN_MODE_KEY = "agent.plan_mode";

/** Apply a JSON merge patch to a conversation's session state and persist it. */
function applySessionPatch(
  set: StoreSet,
  get: () => AppState,
  convId: string,
  patch: Record<string, unknown>
) {
  const current = get().sessionState[convId] ?? {};
  const merged = mergePatch(current, patch);
  set((s) => ({ sessionState: { ...s.sessionState, [convId]: merged } }));
  if (api.inTauri()) {
    api.setSessionState(convId, JSON.stringify(merged)).catch(() => {});
  }
}

/** RFC 7386-style merge patch, mirroring the backend `merge_patch`. */
function mergePatch(
  target: Record<string, unknown>,
  patch: Record<string, unknown>
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...target };
  for (const [k, v] of Object.entries(patch)) {
    if (v === null) {
      delete out[k];
    } else if (
      typeof v === "object" &&
      !Array.isArray(v) &&
      typeof out[k] === "object" &&
      out[k] !== null &&
      !Array.isArray(out[k])
    ) {
      out[k] = mergePatch(out[k] as Record<string, unknown>, v as Record<string, unknown>);
    } else {
      out[k] = v;
    }
  }
  return out;
}

/** Derive a deterministic session-state patch from a block interaction, so pins
 * and form submissions are remembered without a model round-trip. */
function autoPatchForAction(
  conv: Conversation | undefined,
  blockId: string,
  payload: Record<string, unknown>
): Record<string, unknown> | null {
  // Only the typed blocks speak this vocabulary. A composed surface names its
  // own actions, and "select" or "submit" there say nothing about a decision.
  if (payload.a !== "block_action") return null;
  const action = payload.action as string | undefined;
  const title = findBlockTitle(conv, blockId) ?? "selection";
  if (action === "pin") {
    const label = (payload.label as string) ?? (payload.option as string) ?? "";
    return { decisions: { [title]: label } };
  }
  if (action === "select") {
    const label = (payload.title as string) ?? (payload.item as string) ?? "";
    return { decisions: { [title]: label } };
  }
  if (action === "submit" && payload.data && typeof payload.data === "object") {
    return { constraints: payload.data as Record<string, unknown> };
  }
  return null;
}

function findBlockTitle(conv: Conversation | undefined, blockId: string): string | undefined {
  if (!conv) return undefined;
  for (const m of conv.messages) {
    const b = m.blocks?.find((x) => x.id === blockId);
    if (b) return b.title;
  }
  return undefined;
}

/** Typing in a composed interface changes its bound state on every keystroke.
 * The screen follows at once; the database write waits for a pause, and is made
 * early when the interface sends an action. */
const SURFACE_SAVE_DELAY_MS = 400;
const surfaceSaves = new Map<string, { timer: ReturnType<typeof setTimeout>; state: unknown }>();

function saveSurfaceState(surfaceId: string, state: unknown): void {
  if (!api.inTauri()) return;
  const open = surfaceSaves.get(surfaceId);
  if (open) clearTimeout(open.timer);
  const timer = setTimeout(() => flushSurfaceState(surfaceId), SURFACE_SAVE_DELAY_MS);
  surfaceSaves.set(surfaceId, { timer, state });
}

function flushSurfaceState(surfaceId: string): void {
  const open = surfaceSaves.get(surfaceId);
  if (!open) return;
  clearTimeout(open.timer);
  surfaceSaves.delete(surfaceId);
  api.updateBlockState(surfaceId, JSON.stringify(open.state)).catch(() => {});
}

/** Write every save still waiting on its pause: on a chat switch, and when the
 * window goes away, so the last keystrokes are not lost with the timer. */
function flushAllSurfaceStates(): void {
  for (const id of [...surfaceSaves.keys()]) flushSurfaceState(id);
}

if (typeof window !== "undefined") {
  window.addEventListener("beforeunload", flushAllSurfaceStates);
  window.addEventListener("pagehide", flushAllSurfaceStates);
}

const NO_MODEL: Model = { id: "__none__", name: "No model yet", provenance: "local", available: false };

export function useSelectedModel(): Model {
  return useAppStore(
    (s) => s.models.find((m) => m.id === s.selectedModelId) ?? s.models[0] ?? NO_MODEL
  );
}

/** Words a short "yes, carry on" is made of, in English and German. */
const YES_WORDS = new Set([
  "yes", "yeah", "yep", "y", "ok", "okay", "k", "sure", "fine", "go", "on", "ahead", "do", "it", "proceed",
  "continue", "start", "approve", "approved", "looks", "sounds", "good", "great", "please", "lgtm", "let's",
  "lets", "ja", "jo", "los", "weiter", "mach", "mal", "gut", "passt", "okey",
]);

/** `PLF-4`: is this message nothing but a yes? Short, and every word one of a yes. */
export function isPlainYes(text: string): boolean {
  const words = text.toLowerCase().replace(/[.!,👍]/gu, " ").split(/\s+/).filter(Boolean);
  return words.length > 0 && words.length <= 6 && words.every((w) => YES_WORDS.has(w));
}

export function useActiveConversation(): Conversation | null {
  return useAppStore((s) => s.conversations.find((c) => c.id === s.activeConversationId) ?? null);
}

/** `SHL-24`: what the item pane holds right now, derived in one place so the
 * strip, the pane and the shell's column width cannot disagree about it.
 *
 * Only the live chat's items, because the pane sits beside that chat's
 * conversation and a tab that silently switched which chat was live is the one
 * move the shell must never make. Items belonging to other chats stay in the
 * store and come back when you do.
 *
 * `activeKey` is `null` when the conversation itself is what's showing, which
 * is a real state and not a missing one (`SHL-27`): the session tab is
 * selected, and the item tabs are still open behind it. It also covers an
 * `activeItemId` naming something that is gone or belongs to another chat,
 * which lands on the same place — the conversation, which always exists. */
export function useLiveItems(): { items: ItemRef[]; activeKey: string | null } {
  const convId = useAppStore((s) => s.activeConversationId);
  const itemTabs = useAppStore((s) => s.itemTabs);
  const activeItemId = useAppStore((s) => s.activeItemId);
  return useMemo(() => {
    const items = itemTabs.filter((t) => t.conversationId === convId);
    const activeKey = items.some((t) => itemKey(t) === activeItemId) ? activeItemId : null;
    return { items, activeKey };
  }, [itemTabs, convId, activeItemId]);
}

/** SMP-1b: expert-only surfaces render `null` when this is false — no
 * greying out, no "upgrade to see" affordance. */
export function useExpert(): boolean {
  return useAppStore((s) => s.expert);
}
