// The buttons of a one-off consent card. The main window's panel and the voice control bar use the
// same ones, so a question reads and answers alike in both.

import type { Decision } from "./api";

/** What a step's yes does, when it is not a click. */
const STEP_LABELS: Record<string, string> = { browser_press: "Press Enter", press_delete: "Press Delete", press_keys: "Press it", type_text: "Type it", drag: "Drag it" };

/** `BRW-3`/`SYS-1`: a one-off capability consent — visiting a domain, taking a
 * screenshot, launching an app. Plain three-way, no "for this chat" middle
 * ground — "Always" is a per-capability standing answer, not a session one. */
export function capabilityChoices(
  kind: string,
  target: string,
  tool?: string,
): { decision: Decision; label: string; primary?: boolean }[] {
  // `VLT-UI-1`: a step that sends, commits or pays answers for this one step only,
  // so there is no "always". A payment makes Don't the button to reach for.
  if (kind === "step" || kind === "payment") {
    return [
      { decision: "once", label: (tool && STEP_LABELS[tool]) || "Click it", primary: kind === "step" },
      { decision: "deny", label: "Don't", primary: kind === "payment" },
    ];
  }
  // `VLT-UI-1`: signing in with a saved login. The password is never shown to me, and "always" is
  // for this one login.
  if (kind === "vault") {
    return [
      { decision: "once", label: "Sign in", primary: true },
      { decision: "chat", label: "This chat" },
      { decision: "forever", label: "Always" },
      { decision: "deny", label: "No" },
    ];
  }
  // `CU-UI-3`: one question per app on the desktop, and one each time it must come to the front.
  if (kind === "desktop") {
    return [
      { decision: "chat", label: "In this chat", primary: true },
      { decision: "forever", label: `Always for ${target}` },
      { decision: "deny", label: "No" },
    ];
  }
  // `CU-12`: the chat's own switch, so there is no "once" and no "always".
  if (kind === "desktop-on") {
    return [
      { decision: "chat", label: "Yes, in this chat", primary: true },
      { decision: "deny", label: "No" },
    ];
  }
  if (kind === "takeover") {
    return [
      { decision: "once", label: "Bring it forward", primary: true },
      { decision: "chat", label: "For this task" },
      { decision: "deny", label: "Don't" },
    ];
  }
  const always = kind === "screen" ? "Always allow this" : `Always allow ${target}`;
  return [
    { decision: "once", label: "Once", primary: true },
    { decision: "forever", label: always },
    { decision: "deny", label: "No" },
  ];
}
