/** How much the chat shows around its messages, from least to most. It is one choice over
 * three switches that exist on their own: `/focus`, open steps, and `expert`. */
export type DetailLevel = "focus" | "standard" | "detailed" | "everything";

export const DETAIL_LEVELS: { id: DetailLevel; label: string; says: string }[] = [
  { id: "focus", label: "Focus", says: "Only the messages. Steps, plans and helpers are hidden." },
  { id: "standard", label: "Standard", says: "My answers, and one line for what I did. Open it to see the steps." },
  { id: "detailed", label: "Detailed", says: "Steps, thinking and changed files are open as I work." },
  {
    id: "everything",
    label: "Everything",
    says: "As Detailed, and every engine, control and setting I usually keep out of your way.",
  },
];

interface DetailSwitches {
  focusMode: boolean;
  openSteps: boolean;
  expert: boolean;
}

/** Focus wins: `/focus` quiets the chat and leaves the other two as they were. */
export function detailLevel(s: DetailSwitches): DetailLevel {
  if (s.focusMode) return "focus";
  if (s.expert) return "everything";
  return s.openSteps ? "detailed" : "standard";
}

/** Whether what the agent did is open without a click. Everything includes Detailed. */
export function stepsOpen(s: DetailSwitches): boolean {
  return s.openSteps || s.expert;
}
