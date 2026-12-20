import type { AnswerContext } from "./api";
import { RESPONSE_RESERVE, estimateTokens } from "./context";

export type PartKey =
  | "messages"
  | "files"
  | "results"
  | "summary"
  | "instructions"
  | "memory"
  | "skills"
  | "tools"
  | "apps";

/** The parts in the order the bar and the rows show them, the chat's own first. `shade` is
 * how much ink the part is drawn with: ink is the one highlight colour (DESIGN.md). */
export const PARTS: { key: PartKey; label: string; group: "chat" | "setup"; shade: number }[] = [
  { key: "messages", label: "Messages", group: "chat", shade: 92 },
  { key: "files", label: "Files and pictures", group: "chat", shade: 76 },
  { key: "results", label: "Tool results", group: "chat", shade: 62 },
  { key: "summary", label: "Summary of older turns", group: "chat", shade: 50 },
  { key: "tools", label: "Tools", group: "setup", shade: 40 },
  { key: "apps", label: "Connected apps", group: "setup", shade: 32 },
  { key: "skills", label: "Skills", group: "setup", shade: 25 },
  { key: "memory", label: "Memory", group: "setup", shade: 19 },
  { key: "instructions", label: "Instructions", group: "setup", shade: 13 },
];

/** What goes with every request of a chat whatever is said in it. */
export const setupTokens = (a: Omit<AnswerContext, "message_id">) =>
  PARTS.filter((p) => p.group === "setup").reduce((n, p) => n + a[p.key], 0);

/** One request's parts and total. When the model counted the request, the total is its count
 * (with the answer it wrote) and the estimated parts are scaled to it. */
export function partsOf(a: AnswerContext): { parts: Record<PartKey, number>; total: number } {
  const estimate = PARTS.reduce((n, p) => n + a[p.key], 0);
  const scale = a.prompt_tokens && estimate ? a.prompt_tokens / estimate : 1;
  const parts = {} as Record<PartKey, number>;
  for (const p of PARTS) parts[p.key] = Math.round(a[p.key] * scale);
  // The answer is part of what the chat holds from here.
  parts.messages += a.output_tokens ?? 0;
  return { parts, total: PARTS.reduce((n, p) => n + parts[p.key], 0) };
}

/** How much of a chat's turns goes along when `room` tokens are left for them: the newest
 * that fit, and never fewer than the last `keep`. The rule of `budget_turns` in Rust. */
export function fitting(turns: number[], room: number, keep: number): number {
  let used = 0;
  for (let i = turns.length - 1; i >= 0; i--) {
    if (turns.length - i > keep && used + turns[i] > room) break;
    used += turns[i];
  }
  return used;
}

/** The share of prompt tokens read from the cache, over the given answers. `null` when no
 * provider said. */
export function cacheHit(answers: AnswerContext[]): number | null {
  let read = 0;
  let prompt = 0;
  for (const a of answers) {
    read += a.cache_read ?? 0;
    prompt += a.cache_prompt ?? 0;
  }
  return prompt > 0 ? read / prompt : null;
}

/** A point for every answer of a chat: what was measured, and for answers from before
 * that, an estimate from today's setup and the words said up to there. */
export function historyOf(
  messages: { id: string; role: string; text: string }[],
  recorded: AnswerContext[],
  today: AnswerContext
): AnswerContext[] {
  const measured = new Map(recorded.map((a) => [a.message_id, a]));
  // Nothing goes out that does not fit, so neither does an estimate go past it.
  const room = Math.max(0, today.window * (1 - RESPONSE_RESERVE) - setupTokens(today));
  let said = 0;
  const out: AnswerContext[] = [];
  for (const m of messages) {
    said += estimateTokens(m.text);
    if (m.role === "user") continue;
    out.push(
      measured.get(m.id) ?? {
        ...today,
        message_id: m.id,
        messages: Math.min(said, Math.round(room)),
        files: 0,
        results: 0,
        summary: 0,
        prompt_tokens: null,
        output_tokens: null,
        cache_read: null,
        cache_prompt: null,
      }
    );
  }
  return out;
}

export const compactTokens = (n: number) =>
  Math.abs(n) >= 999_500
    ? `${Number((n / 1_000_000).toFixed(1))}M`
    : Math.abs(n) >= 1000
      ? `${Number((n / 1000).toFixed(Math.abs(n) >= 10_000 ? 0 : 1))}k`
      : String(n);
