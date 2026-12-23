/**
 * `OVR-6`: which sessions the control center lists, and under which heading. Pure, so the page
 * and the sidebar's dot say the same thing.
 */
import { stillWorking } from "./api";
import { chatState, plansWaiting } from "./chatState";
import type { AppState } from "./store";

export type BoardGroup = "needs" | "review" | "working";

/** The chats something is asking about: a question, a permission, a waiting plan, or what a run
 * nobody watched left behind. */
function needsIds(s: AppState): string[] {
  const out: string[] = [];
  for (const p of s.waiting) if (p.session_id) out.push(p.session_id);
  for (const q of [s.pendingQuestion, ...s.queuedQuestions]) if (q) out.push(q.convId);
  for (const p of s.pendingPermissions) if (s.permissionChats[p.id]) out.push(s.permissionChats[p.id]);
  out.push(...plansWaiting(s));
  return out;
}

/** Every chat that may belong on the page. A helper's own chat is part of its session. */
export function boardIds(s: AppState): string[] {
  const ids = new Set([...needsIds(s), ...s.unreadIds]);
  for (const [id, run] of Object.entries(s.runSummaries)) if (run.live || run.waitingOn) ids.add(id);
  for (const r of Object.values(s.subRuns)) if (stillWorking(r.status)) ids.add(r.parentConversationId);
  if (!ids.size) return [];
  const sessions = new Set(s.conversations.filter((c) => !c.parentConversationId).map((c) => c.id));
  return [...ids].filter((id) => sessions.has(id));
}

/** The heading a session stands under, or null when it has nothing for the person. */
export function groupOf(s: AppState, convId: string): BoardGroup | null {
  switch (chatState(s, convId)) {
    case "needs-you":
      return "needs";
    case "running":
    case "held":
      return "working";
    case "failed":
    case "done-unseen":
      return "review";
    default:
      return null;
  }
}

/** `D2`: the one dot on the sidebar row. */
export function somethingNeedsYou(s: AppState): boolean {
  const ids = new Set(needsIds(s));
  return ids.size > 0 && s.conversations.some((c) => !c.parentConversationId && ids.has(c.id));
}
