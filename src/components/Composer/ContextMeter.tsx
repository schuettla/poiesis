import { useAppStore } from "../../lib/store";
import { KEEP_RECENT, KEEP_RECENT_WORKSPACE, RESPONSE_RESERVE, estimateTokens } from "../../lib/context";
import { fitting, setupTokens } from "../../lib/contextSizes";
import "./ContextMeter.css";

export type ContextUsage = { used: number; budget: number; fill: number; label: string };

/** How much of the model's context window the conversation (and the draft)
 * would take. Estimated locally each render — no backend call per keystroke. */
export function useContextUsage(draft = ""): ContextUsage | null {
  const budget = useAppStore((s) => s.contextBudget);
  const conv = useAppStore((s) => s.conversations.find((c) => c.id === s.activeConversationId));
  const systemPrompt = useAppStore((s) => s.systemPrompt);
  const sizes = useAppStore((s) => (s.activeConversationId ? s.contextSizes[s.activeConversationId] : undefined));
  const setup = useAppStore((s) => (s.activeConversationId ? s.contextSetup[s.activeConversationId] : undefined));

  if (!conv || !budget) return null;

  // Turns the summary already stands in for don't get sent, so don't count them.
  const boundary = conv.summaryUptoMessageId;
  const cut = boundary ? conv.messages.findIndex((m) => m.id === boundary) : -1;
  const sent = conv.messages.slice(cut + 1);

  // The instructions, memory, skills and tool specs that go with every message: as counted for
  // the picked model, else as the last request measured them, else only the system prompt.
  const last = sizes?.[sizes.length - 1];
  const fixed =
    (setup ?? (last ? setupTokens(last) : estimateTokens(systemPrompt))) +
    estimateTokens(conv.summary ?? "") +
    estimateTokens(draft);
  // Older turns that do not fit are summarized or left out, so they take no room.
  const turns = sent.map((m) => estimateTokens(m.text));
  const keep = conv.workspace ? KEEP_RECENT_WORKSPACE : KEEP_RECENT;
  const used = fixed + fitting(turns, budget * (1 - RESPONSE_RESERVE) - fixed, keep);

  const label = `~${used.toLocaleString()} / ${budget.toLocaleString()} tokens${
    conv.summary ? " · older turns summarized" : ""
  }`;
  return { used, budget, fill: Math.min(1, used / budget), label };
}

/**
 * How full the model's context window is (CTX-UI-1). Silent until it matters:
 * nothing renders below half.
 */
export default function ContextMeter({ draft = "" }: { draft?: string }) {
  const usage = useContextUsage(draft);
  if (!usage || usage.fill < 0.5) return null;

  return (
    <div className="context-meter" title={usage.label} role="img" aria-label={usage.label}>
      <div className="context-meter-fill" style={{ width: `${Math.round(usage.fill * 100)}%` }} />
    </div>
  );
}
