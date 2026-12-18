/**
 * @vitest-environment jsdom
 *
 * `CU-UI-2`: the "Desktop" chip and the chat menu's item.
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import ModeChips from "./ModeChips";
import SessionMenu from "../Conversation/SessionMenu";
import { useAppStore } from "../../lib/store";
import { experiment } from "../../lib/experiments.fixture";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

const seed = (desktopOn: boolean, experimentIsOn = true) =>
  act(() =>
    useAppStore.setState({
      conversations: [{ id: "c1", title: "t", updatedAt: 0, messages: [], desktopOn }],
      activeConversationId: "c1",
      experiments: [experiment({ id: "desktop", on: experimentIsOn })],
      toolsEnabled: true,
      focusMode: false,
      workspaceMode: false,
    })
  );

const chip = () =>
  Array.from(container.querySelectorAll(".mode-chip-label")).find((b) => b.textContent === "Desktop");
const on = () => useAppStore.getState().conversations[0].desktopOn;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("the Desktop chip", () => {
  beforeEach(() => act(() => root.render(<ModeChips only={["desktop"]} />)));

  it("shows only in a chat that turned the desktop on, while the experiment is on", () => {
    seed(false);
    expect(chip()).toBeUndefined();
    seed(true, false);
    expect(chip()).toBeUndefined();
    seed(true);
    expect(chip()).toBeTruthy();
  });

  it("turns it off with its x", async () => {
    seed(true);
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[aria-label="Stop letting me use your desktop"]')!.click()
    );
    expect(on()).toBe(false);
  });
});

describe("the chat menu", () => {
  const open = () => act(() => container.querySelector<HTMLButtonElement>(".session-more")!.click());
  const item = () =>
    Array.from(container.querySelectorAll<HTMLButtonElement>(".row-menu-item")).find((b) =>
      b.textContent?.includes("desktop")
    );

  beforeEach(() => act(() => root.render(<SessionMenu />)));

  it("has the item only while the experiment is on", () => {
    seed(false, false);
    open();
    expect(item()).toBeUndefined();
  });

  it("switches the desktop on and off", async () => {
    seed(false);
    open();
    expect(item()!.textContent).toBe("Let me use your desktop in this chat");
    await act(async () => item()!.click());
    expect(on()).toBe(true);
    open();
    expect(item()!.textContent).toBe("Keep me off your desktop in this chat");
    await act(async () => item()!.click());
    expect(on()).toBe(false);
  });
});
