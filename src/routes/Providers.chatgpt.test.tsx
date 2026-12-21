/**
 * @vitest-environment jsdom
 *
 * Settings → Providers → ChatGPT plan (`CGP-UI-1`, `CGP-UI-2`): a card you sign in to has no key
 * field; it waits for the browser, can be cancelled, shows the sentence from Rust on an error,
 * says who is signed in, asks before signing out, and welcomes once.
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProviderInfo } from "../lib/api";

const chatgptSignIn = vi.fn();
const chatgptSignInCancel = vi.fn();
const chatgptSignOut = vi.fn();
const getSetting = vi.fn();
const setSetting = vi.fn();
const openUrl = vi.fn();
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: (...a: unknown[]) => openUrl(...a) }));
vi.mock("../lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/api")>()),
  inTauri: () => true,
  chatgptSignIn: (...a: unknown[]) => chatgptSignIn(...a),
  chatgptSignInCancel: (...a: unknown[]) => chatgptSignInCancel(...a),
  chatgptSignOut: (...a: unknown[]) => chatgptSignOut(...a),
  getSetting: (...a: unknown[]) => getSetting(...a),
  setSetting: (...a: unknown[]) => setSetting(...a),
  mediaSpend: () => Promise.resolve(null),
  usageSummary: () => Promise.resolve(null),
  decideCloudStatus: () => Promise.resolve({ backend: "local" }),
}));

import Providers from "./Providers";
import { useAppStore } from "../lib/store";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
Element.prototype.scrollIntoView = () => {};

const USAGE = "https://chatgpt.com/settings/usage";

const plan = (over: Partial<ProviderInfo> = {}): ProviderInfo => ({
  id: "chatgpt",
  name: "ChatGPT plan",
  kind: "cloud",
  key_set: false,
  key_hint: "",
  console_url: USAGE,
  unlocks: ["chat"],
  last_error: null,
  auth: "sign-in",
  account: null,
  ...over,
});

const openai = (over: Partial<ProviderInfo> = {}): ProviderInfo => ({
  id: "openai",
  name: "OpenAI",
  kind: "cloud",
  key_set: false,
  key_hint: "sk-...",
  console_url: "https://platform.openai.com/api-keys",
  unlocks: ["chat"],
  last_error: null,
  auth: "key",
  account: null,
  ...over,
});

let container: HTMLDivElement;
let root: Root;
const text = () => container.textContent ?? "";
const settle = () => act(async () => void (await new Promise((r) => setTimeout(r, 0))));
const button = (label: string) =>
  [...container.querySelectorAll("button")].find((b) => b.textContent?.trim().includes(label)) as
    | HTMLButtonElement
    | undefined;
const click = (label: string) => act(async () => button(label)!.click());

/** The store's own refresh would call Rust; this one swaps in what the backend would now say. */
function backend(next: { current: ProviderInfo[] }) {
  useAppStore.setState({
    providers: next.current,
    refreshCloud: async () => useAppStore.setState({ providers: next.current }),
    refreshMediaModels: async () => {},
  });
}

async function show(list: ProviderInfo[]) {
  const state = { current: list };
  backend(state);
  act(() => root.render(<Providers />));
  await settle();
  return state;
}

beforeEach(() => {
  for (const f of [chatgptSignIn, chatgptSignInCancel, chatgptSignOut, getSetting, setSetting, openUrl]) f.mockReset();
  chatgptSignInCancel.mockResolvedValue(undefined);
  setSetting.mockResolvedValue(undefined);
  // Welcomed before, unless a test says otherwise: a signed-in card asks on every first show.
  getSetting.mockResolvedValue("1");
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("ChatGPT plan card", () => {
  it("not connected: one line on the plan, Continue with ChatGPT, and no key field", async () => {
    await show([plan()]);
    expect(text()).toContain("Not connected");
    expect(text()).toContain("Uses your ChatGPT Go, Plus, Pro or Business plan. Nothing is billed to an API key.");
    expect(button("Continue with ChatGPT")).toBeDefined();
    expect(container.querySelector("input")).toBeNull();
    expect(button("Connect")).toBeUndefined();
    expect(button("Get a key")).toBeUndefined();
    expect(container.querySelectorAll(".chatgpt-mark img").length).toBe(2);
  });

  it("while signing in: the button waits and is off, Cancel ends the wait without an error", async () => {
    let fail!: (e: unknown) => void;
    chatgptSignIn.mockReturnValue(new Promise((_, no) => (fail = no)));
    await show([plan()]);
    await click("Continue with ChatGPT");
    expect(button("Waiting for ChatGPT…")!.disabled).toBe(true);
    await click("Cancel");
    expect(chatgptSignInCancel).toHaveBeenCalledTimes(1);
    await act(async () => fail("Sign-in cancelled."));
    expect(container.querySelector(".provider-card-error")).toBeNull();
    expect(button("Continue with ChatGPT")!.disabled).toBe(false);
    expect(button("Cancel")).toBeUndefined();
  });

  it("an error shows the sentence from Rust and brings the button back", async () => {
    chatgptSignIn.mockRejectedValue("Your ChatGPT plan can't be used here. Try a Plus, Pro, Go or Business plan.");
    await show([plan()]);
    await click("Continue with ChatGPT");
    expect(container.querySelector(".provider-card-error")!.textContent).toBe(
      "Your ChatGPT plan can't be used here. Try a Plus, Pro, Go or Business plan.",
    );
    expect(button("Continue with ChatGPT")!.disabled).toBe(false);
  });

  it("connected: says who is signed in; See models, Manage usage and a menu with Sign out only", async () => {
    await show([plan({ key_set: true, account: "ada@example.com" })]);
    expect(text()).toContain("Connected");
    expect(text()).toContain("Signed in as ada@example.com");
    expect(button("See models")).toBeDefined();
    expect(button("Continue with ChatGPT")).toBeUndefined();
    await click("Manage usage ↗");
    expect(openUrl).toHaveBeenCalledWith(USAGE);
    await click("Manage ▾");
    const items = [...container.querySelectorAll('[role="menuitem"]')].map((i) => i.textContent);
    expect(items).toEqual(["Sign out"]);
    expect(container.querySelector("input")).toBeNull();
  });

  it("needs attention: the problem line links to Manage usage", async () => {
    await show([plan({ key_set: true, account: "ada@example.com", last_error: "The plan's limit is reached." })]);
    expect(text()).toContain("Needs attention");
    const link = container.querySelector(".provider-card-problem button")!;
    expect(link.textContent).toBe("Manage usage →");
    act(() => (link as HTMLButtonElement).click());
    expect(openUrl).toHaveBeenCalledWith(USAGE);
  });

  it("sign out asks first, then signs out and the card goes back to not connected", async () => {
    chatgptSignOut.mockResolvedValue(undefined);
    const state = await show([plan({ key_set: true, account: "ada@example.com" })]);
    await click("Manage ▾");
    await click("Sign out");
    const dialog = container.querySelector('[role="alertdialog"]')!;
    expect(dialog.querySelector(".confirm-title")!.textContent).toBe("Sign out of ChatGPT?");
    expect(dialog.textContent).toContain(
      "Its models stop working in Poiesis. Chats that use them fall back to your default.",
    );
    expect(chatgptSignOut).not.toHaveBeenCalled();
    state.current = [plan()];
    await click("Sign out");
    expect(chatgptSignOut).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[role="alertdialog"]')).toBeNull();
    expect(text()).toContain("Not connected");
  });

  it("sign out that OpenAI did not confirm shows its sentence on the card", async () => {
    chatgptSignOut.mockRejectedValue("Signed out here. ChatGPT didn't confirm it.");
    const state = await show([plan({ key_set: true, account: "ada@example.com" })]);
    await click("Manage ▾");
    await click("Sign out");
    state.current = [plan()];
    await click("Sign out");
    expect(container.querySelector(".provider-card-ok")!.textContent).toContain(
      "Signed out here. ChatGPT didn't confirm it.",
    );
    expect(button("See models")).toBeUndefined();
  });

  it("a card with a key is as before: Connect opens a key field", async () => {
    await show([openai()]);
    expect(button("Continue with ChatGPT")).toBeUndefined();
    await click("Connect");
    expect(container.querySelector('input[type="password"]')).not.toBeNull();
  });
});

describe("welcome, once (CGP-UI-2)", () => {
  beforeEach(() => getSetting.mockResolvedValue(null));

  async function signInOn(state: { current: ProviderInfo[] }) {
    state.current = [plan({ key_set: true, account: "ada@example.com" })];
    await click("Continue with ChatGPT");
  }

  it("shows after the first sign-in, and Got it remembers it", async () => {
    chatgptSignIn.mockResolvedValue("ada@example.com");
    const state = await show([plan()]);
    await signInOn(state);
    const dialog = container.querySelector('[role="alertdialog"]')!;
    expect(dialog.querySelector(".confirm-title")!.textContent).toBe("You're using your ChatGPT plan");
    expect(dialog.querySelector(".confirm-go.primary")!.textContent).toBe("Got it");
    await click("Got it");
    expect(setSetting).toHaveBeenCalledWith("chatgpt.welcome_seen", "1");
    expect(container.querySelector('[role="alertdialog"]')).toBeNull();
    expect(openUrl).not.toHaveBeenCalled();
  });

  it("shows when the person comes back to a sign-in that ended while they were away", async () => {
    await show([plan({ key_set: true, account: "ada@example.com" })]);
    const dialog = container.querySelector('[role="alertdialog"]')!;
    expect(dialog.querySelector(".confirm-title")!.textContent).toBe("You're using your ChatGPT plan");
    expect(chatgptSignIn).not.toHaveBeenCalled();
  });

  it("is not shown after a later sign-in", async () => {
    chatgptSignIn.mockResolvedValue("ada@example.com");
    getSetting.mockResolvedValue("1");
    const state = await show([plan()]);
    await signInOn(state);
    expect(container.querySelector('[role="alertdialog"]')).toBeNull();
    expect(getSetting).toHaveBeenCalledWith("chatgpt.welcome_seen");
  });

  it("Manage usage opens the usage page and also remembers it; Escape only closes it", async () => {
    chatgptSignIn.mockResolvedValue("ada@example.com");
    const state = await show([plan()]);
    await signInOn(state);
    await act(async () => (container.querySelector(".confirm-cancel") as HTMLButtonElement).click());
    expect(openUrl).toHaveBeenCalledWith(USAGE);
    expect(setSetting).toHaveBeenCalledWith("chatgpt.welcome_seen", "1");

    // Sign out and in again with the setting not stored yet: Escape must not open the browser.
    openUrl.mockClear();
    setSetting.mockClear();
    state.current = [plan()];
    await act(async () => backendRefresh());
    await signInOn(state);
    await act(async () => void document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })));
    expect(openUrl).not.toHaveBeenCalled();
    expect(setSetting).toHaveBeenCalledWith("chatgpt.welcome_seen", "1");
    expect(container.querySelector('[role="alertdialog"]')).toBeNull();
  });
});

function backendRefresh() {
  return useAppStore.getState().refreshCloud();
}
