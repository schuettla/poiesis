import { stillWorking } from "./api";
import { cutAtWord, stepWords } from "./liveWords";
import { openQuestions, runOf } from "./runs";
import type { SubRun } from "./types";
import type { AppState } from "./store";

/** `UI-1`: what one chat is doing, as the sidebar says it. One function decides it, so the
 * chat row, a helper entry under it and its second line can never disagree. */
export type ChatState = "needs-you" | "held" | "running" | "failed" | "done-unseen" | "idle";

/** The helper jobs, looked up by chat. Every row of the rail asks about its chat on every store
 * update, so walking all jobs per row (a real history has thousands) froze the app. The index is
 * built once per `subRuns` object, which the store replaces whenever a job changes. */
interface RunIndex {
  byChat: Map<string, SubRun>;
  /** Chats that have a helper still working. */
  busyParents: Set<string>;
}
const indexes = new WeakMap<object, RunIndex>();
function indexOf(subRuns: Record<string, SubRun>): RunIndex {
  let index = indexes.get(subRuns);
  if (!index) {
    index = { byChat: new Map(), busyParents: new Set() };
    for (const r of Object.values(subRuns)) {
      index.byChat.set(r.conversationId, r);
      if (stillWorking(r.status)) index.busyParents.add(r.parentConversationId);
    }
    indexes.set(subRuns, index);
  }
  return index;
}

/** The helper job whose own conversation this is, if it is one. */
export function runOfChat(s: AppState, convId: string): SubRun | undefined {
  return indexOf(s.subRuns).byChat.get(convId);
}

const plans = new WeakMap<object, { waiting: Set<string>; loaded: Set<string> }>();

/** Every chat whose loaded messages end in a waiting plan, and which chats have messages at all. */
function plansOf(conversations: AppState["conversations"]) {
  let found = plans.get(conversations);
  if (!found) {
    found = { waiting: new Set(), loaded: new Set() };
    for (const c of conversations) {
      const last = c.messages?.[c.messages.length - 1];
      if (!last) continue;
      found.loaded.add(c.id);
      if (last.role === "assistant" && !last.streaming && last.plan?.awaiting_approval) found.waiting.add(c.id);
    }
    plans.set(conversations, found);
  }
  return found;
}

/** `OVR-4`: does this chat's last answer hold a plan that waits for "Go ahead"? Read from its
 * messages, or, for a chat not opened yet, from what the control center's query saw. Built once
 * per `conversations` list, for the same reason as the helper index above. */
export function planWaits(s: AppState, convId: string): boolean {
  if (!s.conversations || s.runSummaries[convId]?.live) return false;
  const found = plansOf(s.conversations);
  if (found.loaded.has(convId)) return found.waiting.has(convId);
  return !!s.board?.[convId]?.plan_waits;
}

/** `OVR-6`: the chats whose plan waits, opened or not. */
export function plansWaiting(s: AppState): string[] {
  if (!s.conversations) return [];
  const ids = new Set([...plansOf(s.conversations).waiting, ...Object.keys(s.board ?? {})]);
  return [...ids].filter((id) => planWaits(s, id));
}

/** `PAR-10`: the oldest permission this chat's run, or one of its helpers, is asking for. */
function permissionOf(s: AppState, convId: string) {
  return s.pendingPermissions.find((p) => s.permissionChats[p.id] === convId);
}

/** First rule that is true wins. A helper's question carries the lead's conversation but the
 * helper's run id, so it counts for both the lead and the helper's own chat. */
export function chatState(s: AppState, convId: string): ChatState {
  const own = runOfChat(s, convId);
  const asks = (q: { convId: string; runId: string } | null | undefined) =>
    !!q && (q.convId === convId || (own !== undefined && q.runId === own.runId));
  if (
    s.waiting.some((p) => p.session_id === convId) ||
    asks(s.pendingQuestion) ||
    s.queuedQuestions.some(asks) ||
    permissionOf(s, convId) ||
    planWaits(s, convId)
  ) {
    return "needs-you";
  }
  // `PAR-11`: it waits on something that is not you: a folder, or a free place.
  if (s.runSummaries[convId]?.waitingOn || (own && stillWorking(own.status) && (own.status === "queued" || own.waiting))) {
    return "held";
  }
  if (
    s.runSummaries[convId]?.live ||
    (own && stillWorking(own.status)) ||
    indexOf(s.subRuns).busyParents.has(convId)
  ) {
    return "running";
  }
  const unread = s.unreadIds.includes(convId);
  if (unread && (s.runSummaries[convId]?.stopReason === "error" || own?.status === "error")) return "failed";
  if (unread) return "done-unseen";
  return "idle";
}

/** Is this chat's live run stopped on you: a question of its own, or a permission its lead
 * asked for? Nothing is happening then, so the moving light stands still (`.live-words`). */
export function runWaitsForYou(s: AppState, convId: string | null): boolean {
  const run = runOf(s, convId);
  if (!run) return false;
  return (
    openQuestions(s).some((q) => q.runId === run.runId) ||
    s.pendingPermissions.some((p) => s.permissionChats[p.id] === run.convId && !s.permissionAgents[p.id])
  );
}

/** `PAR-9`: when what this chat is running began, for the clock on its second line. */
export function chatSince(s: AppState, convId: string): number | null {
  const own = runOfChat(s, convId);
  if (own && stillWorking(own.status)) return own.startedAt || null;
  return runOf(s, convId)?.startedAt ?? null;
}

/** `UI-2`: the second line of a chat that is working or waiting, or null for any other state. */
export function chatNow(s: AppState, convId: string): string | null {
  const state = chatState(s, convId);
  if (state !== "running" && state !== "needs-you" && state !== "held") return null;
  const own = runOfChat(s, convId);
  if (state === "needs-you") {
    const q = openQuestions(s).find((x) => x.convId === convId || (own !== undefined && x.runId === own.runId));
    return cutAtWord(
      q?.question ??
        permissionOf(s, convId)?.summary ??
        s.waiting.find((p) => p.session_id === convId)?.rationale ??
        "Waiting for your Go ahead"
    );
  }
  if (state === "held") {
    // The reason names the other chat at its start, so the cut keeps what matters.
    const why = s.runSummaries[convId]?.waitingOn ?? own?.queuedBecause;
    return why ? cutAtWord(why, 90) : own?.waiting ? "Waiting for its turn in the team" : "Waiting for a free place";
  }
  // A helper's own chat is read from its run: its messages may never have been loaded.
  if (own && stillWorking(own.status)) {
    if (own.status === "queued" && own.queuedBecause) return own.queuedBecause;
    const step = own.steps.find((x) => x.status === "running");
    if (step) return stepWords(step);
    return own.text ? "Writing the answer" : "Thinking";
  }
  const messages = s.conversations.find((c) => c.id === convId)?.messages ?? [];
  let streaming: (typeof messages)[number] | undefined;
  for (let i = messages.length - 1; i >= 0 && !streaming; i--) {
    if (messages[i].role === "assistant" && messages[i].streaming) streaming = messages[i];
  }
  if (!streaming) return "Helpers working";
  const step = streaming.steps?.find((x) => x.status === "running");
  if (step) return stepWords(step);
  const writing = runOf(s, convId)?.writing;
  if (writing) return writing.label ? `Writing “${writing.label}”` : "Writing";
  if (runOf(s, convId)?.thinking) return "Thinking";
  return streaming.text ? "Writing the answer" : "Thinking";
}
