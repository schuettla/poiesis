/**
 * @vitest-environment jsdom
 *
 * `VLT-UI-1`: the browser asks before a click or an Enter that sends, commits or
 * pays. The answer covers one step, so there is no "always", and a payment makes
 * Don't the button to reach for.
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import PermissionPanel from "./PermissionPanel";
import { useAppStore } from "../../lib/store";
import type { PermissionRequest } from "../../lib/api";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
const resolvePermission = vi.fn();

beforeEach(() => {
  resolvePermission.mockReset();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  useAppStore.setState({ pendingPermissions: [] } as never);
});

const step = (over: Partial<PermissionRequest> = {}): PermissionRequest => ({
  id: "perm_1",
  summary: "I'd like to click “Place order” on shop.example.com.",
  path: "shop.example.com",
  mode: "read",
  in_folder: false,
  capability: "step",
  tool: "browser_click",
  reason: "“Place order” sends or commits something",
  ...over,
});

async function show(r: PermissionRequest) {
  useAppStore.setState({ pendingPermissions: [r], resolvePermission } as never);
  await act(async () => root.render(<PermissionPanel />));
}

const buttons = () => Array.from(container.querySelectorAll<HTMLButtonElement>(".permission-btn"));
const labels = () => buttons().map((b) => b.textContent);
const press = (label: string) => act(() => buttons().find((b) => b.textContent === label)!.click());

describe("a step that sends or commits", () => {
  it("asks for this one step: click it, or don't", async () => {
    await show(step());
    expect(container.textContent).toContain("I'd like to click “Place order” on shop.example.com.");
    expect(container.querySelector(".permission-reason")?.textContent).toContain("sends or commits something");
    expect(labels()).toEqual(["Click it", "Don't"]);
    expect(buttons()[0].classList.contains("primary")).toBe(true);
    expect(buttons()[1].classList.contains("deny")).toBe(true);
  });

  it("says Press Enter when the step is a key", async () => {
    await show(step({ tool: "browser_press", summary: "I'd like to press Enter in “Comment” on blog.example." }));
    expect(labels()).toEqual(["Press Enter", "Don't"]);
  });

  it("answers once, or no, and offers no standing answer", async () => {
    await show(step());
    expect(labels().join(" ")).not.toMatch(/always|chat/i);
    press("Click it");
    expect(resolvePermission).toHaveBeenCalledWith("perm_1", "once");
    press("Don't");
    expect(resolvePermission).toHaveBeenCalledWith("perm_1", "deny");
  });
});

describe("a payment", () => {
  const pay = () =>
    step({
      capability: "payment",
      summary: "I'd like to click “Place order” on shop.example.com. This looks like a payment.",
      reason: "The name speaks of paying",
    });

  it("makes Don't the primary button", async () => {
    await show(pay());
    expect(container.textContent).toContain("This looks like a payment.");
    expect(labels()).toEqual(["Click it", "Don't"]);
    expect(buttons()[0].classList.contains("primary")).toBe(false);
    expect(buttons()[1].classList.contains("primary")).toBe(true);
    // The primary button is filled; it is not also drawn in the danger colour on top of it.
    expect(buttons()[1].classList.contains("deny")).toBe(false);
  });

  it("still answers deny for Don't", async () => {
    await show(pay());
    press("Don't");
    expect(resolvePermission).toHaveBeenCalledWith("perm_1", "deny");
  });
});

describe("signing in with a saved login", () => {
  const vault = () =>
    step({
      capability: "vault",
      tool: "browser_sign_in",
      summary: "I'd like to sign in to billing.example.com as de….",
      reason: "Uses the saved login “Billing portal”. I never see the password.",
    });

  it("offers this time, this chat, always, or no", async () => {
    await show(vault());
    expect(container.textContent).toContain("I'd like to sign in to billing.example.com as de….");
    expect(labels()).toEqual(["Sign in", "This chat", "Always", "No"]);
    expect(buttons()[0].classList.contains("primary")).toBe(true);
  });

  it("answers once, for the chat, for good, or no", async () => {
    await show(vault());
    press("Sign in");
    press("This chat");
    press("Always");
    press("No");
    expect(resolvePermission.mock.calls.map((c) => c[1])).toEqual(["once", "chat", "forever", "deny"]);
  });
});
