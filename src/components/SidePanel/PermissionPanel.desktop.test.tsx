/**
 * @vitest-environment jsdom
 *
 * `CU-UI-3`: the questions about the desktop, and the window they are about.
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

const ask = (over: Partial<PermissionRequest>): PermissionRequest => ({
  id: "perm_1",
  summary: "I'd like to use Notepad: look at its window, and click and type in it.",
  path: "Notepad",
  mode: "read",
  in_folder: false,
  capability: "desktop",
  ...over,
});

async function show(r: PermissionRequest) {
  useAppStore.setState({ pendingPermissions: [r], resolvePermission } as never);
  await act(async () => root.render(<PermissionPanel />));
}

const buttons = () => Array.from(container.querySelectorAll<HTMLButtonElement>(".permission-btn"));
const press = (label: string) => act(() => buttons().find((b) => b.textContent === label)!.click());
const mark = () => container.querySelector<HTMLElement>(".permission-mark");

describe("the questions about an app", () => {
  it("offers this chat, always for the app, or no", async () => {
    await show(ask({}));
    expect(buttons().map((b) => b.textContent)).toEqual(["In this chat", "Always for Notepad", "No"]);
    press("In this chat");
    press("Always for Notepad");
    press("No");
    expect(resolvePermission.mock.calls.map((c) => c[1])).toEqual(["chat", "forever", "deny"]);
  });

  it("asks for the chat with a plain yes or no", async () => {
    await show(ask({ capability: "desktop-on", path: "", summary: "Let me use your desktop in this chat?" }));
    expect(buttons().map((b) => b.textContent)).toEqual(["Yes, in this chat", "No"]);
    press("Yes, in this chat");
    press("No");
    expect(resolvePermission.mock.calls.map((c) => c[1])).toEqual(["chat", "deny"]);
  });

  it("says what it presses when it is the Delete key", async () => {
    await show(ask({ capability: "step", tool: "press_delete", summary: "I'd like to press Delete on old.txt in explorer." }));
    expect(buttons().map((b) => b.textContent)).toEqual(["Press Delete", "Don't"]);
    await show(ask({ capability: "step", tool: "press_keys", summary: "I'd like to press Ctrl+Enter (this often sends) in olk." }));
    expect(buttons().map((b) => b.textContent)).toEqual(["Press it", "Don't"]);
    await show(ask({ capability: "step", tool: "type_text", summary: "I'd like to type text with a line break (this often sends) in slack." }));
    expect(buttons().map((b) => b.textContent)).toEqual(["Type it", "Don't"]);
  });

  it("asks before bringing a window forward, for once or for the task", async () => {
    await show(ask({ capability: "takeover" }));
    expect(buttons().map((b) => b.textContent)).toEqual(["Bring it forward", "For this task", "Don't"]);
    press("Bring it forward");
    press("For this task");
    press("Don't");
    expect(resolvePermission.mock.calls.map((c) => c[1])).toEqual(["once", "chat", "deny"]);
  });
});

describe("the window on a card", () => {
  const window = { app: "Notepad", title: "list.txt - Notepad", width: 800, height: 400 };

  it("outlines the control in percent of the picture", async () => {
    await show(ask({ window: { ...window, picture: "C:\\s\\desktop-1.png", mark: { x: 200, y: 100, w: 80, h: 40 } } }));
    expect(mark()!.style.left).toBe("25%");
    expect(mark()!.style.top).toBe("25%");
    expect(mark()!.style.width).toBe("10%");
    expect(mark()!.style.height).toBe("10%");
    expect(container.textContent).toContain("list.txt - Notepad");
  });

  it("keeps the same box without a picture, with the app's name in it", async () => {
    await show(ask({ window: { ...window, picture: null, mark: null } }));
    expect(container.querySelector(".permission-window-name")?.textContent).toBe("Notepad");
    expect(mark()).toBeNull();
  });

  it("is not there for a question without a window", async () => {
    await show(ask({}));
    expect(container.querySelector(".permission-window")).toBeNull();
  });
});
