/**
 * @vitest-environment jsdom
 *
 * `OVR-6`..`OVR-10`: the control center lists what has something for the person, "Looks good"
 * takes a session off the list, and the box says it to the chosen ones.
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import ControlCenter from "./ControlCenter";
import { useAppStore } from "../lib/store";
import type { Conversation } from "../lib/types";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
const tellChat = vi.fn(async (): Promise<string | null> => null);
const startFromBoard = vi.fn(async () => ({ convId: "old", why: null }));

const chat = (id: string, title: string, updatedAt: number): Conversation => ({
  id,
  title,
  updatedAt,
  messages: [
    { id: `${id}-q`, role: "user", text: `What I asked in ${title}`, createdAt: 1 },
    { id: `${id}-a`, role: "assistant", text: `The answer of ${title}`, createdAt: 2 },
  ],
});

const card = (id: string, line: string) => ({
  id,
  asked: "",
  line,
  stop_reason: null,
  model: "Claude Opus",
  finished_at: Date.now(),
  plan_done: 0,
  plan_total: 0,
  plan_waits: false,
  helpers: 2,
  apps: [{ id: "codex", name: "Codex", logo: null }],
  made: 0,
  files: 0,
  working_ms: 90_000,
  cost_usd: 0.42,
  check: null,
});

const $ = <T extends Element = HTMLElement>(selector: string) => container.querySelector<T>(selector)!;
const cards = () => [...container.querySelectorAll<HTMLElement>(".cc-card")];
const headings = () => [...container.querySelectorAll(".cc-list h2")].map((h) => h.textContent);

function type(value: string) {
  const input = $<HTMLTextAreaElement>(".cc-box textarea");
  const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
  act(() => {
    set.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
const send = () => act(async () => $(".cc-box").dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));

beforeEach(async () => {
  tellChat.mockClear();
  startFromBoard.mockClear();
  useAppStore.setState({
    conversations: [chat("menu", "Menu", 3), chat("site", "Web page", 2), chat("mail", "Newsletter", 1), chat("old", "Old", 0)],
    unreadIds: ["menu", "site"],
    board: { menu: card("menu", "Menu is ready."), site: card("site", "Page is ready.") },
    runSummaries: {},
    subRuns: {},
    waiting: [],
    pendingPermissions: [],
    pendingQuestion: { runId: "r", id: "q", convId: "mail", messageId: "mail-a", question: "Which list?", options: [{ label: "All" }], multi: false },
    queuedQuestions: [],
    tellChat,
    startFromBoard,
  });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => root.render(<ControlCenter />));
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("the control center", () => {
  it("lists what has something for you under its heading, and nothing else", () => {
    expect(headings()).toEqual(["Needs an answer 1", "Ready to review 2"]);
    expect(cards().map((c) => c.dataset.id)).toEqual(["mail", "menu", "site"]);
    expect($('[data-id="mail"]').textContent).toContain("Which list?");
    const menu = $('[data-id="menu"]').textContent;
    for (const part of ["Menu is ready.", "Claude Opus", "Codex", "Worked\u00a01m", "2\u00a0helpers", "$0.42"]) expect(menu).toContain(part);
  });

  it("shows the result of the chosen session, and a click does not count as reviewed", async () => {
    expect($(".cc-head h2").textContent).toBe("Menu");
    await act(async () => $('[data-id="site"]').click());
    expect($(".cc-head h2").textContent).toBe("Web page");
    expect($(".cc-answer").textContent).toContain("The answer of Web page");
    expect(useAppStore.getState().unreadIds).toContain("site");
  });

  it("takes a session off the list with Looks good and shows the next", async () => {
    await act(async () => $(".cc-head .btn-primary").click());
    expect(useAppStore.getState().unreadIds).toEqual(["site"]);
    expect(cards().map((c) => c.dataset.id)).toEqual(["mail", "site"]);
    expect($(".cc-head h2").textContent).toBe("Web page");
  });

  it("says what is typed in the box to the chosen session", async () => {
    type("Make it shorter");
    await send();
    expect(tellChat).toHaveBeenCalledWith("menu", "Make it shorter");
    expect($<HTMLTextAreaElement>(".cc-box textarea").value).toBe("");
  });

  it("says it to several, and never answers an open question that way", async () => {
    await act(async () => $('[data-id="site"]').dispatchEvent(new MouseEvent("click", { bubbles: true, ctrlKey: true })));
    await act(async () => $('[data-id="mail"]').dispatchEvent(new MouseEvent("click", { bubbles: true, ctrlKey: true })));
    expect($(".cc-to").textContent).toContain("3 chats");
    type("Thanks");
    await send();
    expect(tellChat.mock.calls.map((c) => (c as unknown[])[0])).toEqual(["menu", "site"]);
    expect($(".cc-hint").textContent).toContain("An open question stays open.");
  });

  it("starts a new chat from the box when you switch it over", async () => {
    await act(async () => $(".cc-to").click());
    type("Plan the opening");
    await send();
    expect(startFromBoard).toHaveBeenCalledWith("Plan the opening");
    expect(tellChat).not.toHaveBeenCalled();
    expect($(".cc-head h2").textContent).toBe("Old");
  });

  it("says it once for two presses, and gives the words back when they were not taken", async () => {
    let answer: (why: string | null) => void = () => {};
    tellChat.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
    type("Make it shorter");
    await send();
    type("Make it shorter");
    await send();
    expect(tellChat).toHaveBeenCalledTimes(1);
    type("");
    await act(async () => answer("Not now."));
    expect($<HTMLTextAreaElement>(".cc-box textarea").value).toBe("Make it shorter");
    expect($(".cc-hint").textContent).toBe("Not now.");
  });

  it("says that a run stopped early, and closes a failed one without keeping it as good", async () => {
    const ended = (reason: "max_steps" | "error") => ({ ...card("menu", "Half a menu."), stop_reason: reason });
    await act(async () => useAppStore.setState({ board: { menu: ended("max_steps") } }));
    expect($('[data-id="menu"] .cc-line').textContent).toBe("Stopped: Half a menu.");
    expect($(".cc-result").textContent).toContain("step limit");
    expect($(".cc-head .btn-primary").textContent).toBe("Looks good");
    // After a restart the window saw no run fail; the saved reason says it.
    await act(async () => useAppStore.setState({ board: { menu: ended("error") } }));
    expect($('[data-id="menu"]').classList.contains("failed")).toBe(true);
    expect($(".cc-head .btn-primary")).toBeNull();
  });

  it("stops the helpers a session left working too", async () => {
    const stopSubRun = vi.fn(async () => {});
    const stopGenerating = vi.fn();
    const run = { runId: "h1", conversationId: "child", parentConversationId: "old", status: "running", steps: [], text: "" };
    await act(async () => useAppStore.setState({ stopSubRun, stopGenerating, subRuns: { h1: run } } as never));
    await act(async () => $('[data-id="old"] .cc-hover button').click());
    expect(stopGenerating).toHaveBeenCalledWith("old");
    expect(stopSubRun).toHaveBeenCalledWith("h1");
  });

  it("does not move a card while the focus is on the list", async () => {
    await act(async () => $('[data-id="menu"]').focus());
    // Something new is asked by the second card to review.
    const asked = { runId: "r2", id: "q2", convId: "site", messageId: "site-a", question: "Which colour?", options: [], multi: false };
    await act(async () => useAppStore.setState({ queuedQuestions: [asked] }));
    expect(cards().map((c) => c.dataset.id)).toEqual(["mail", "menu", "site"]);
    expect($('[data-id="site"]').textContent).toContain("Which colour?");

    await act(async () => $('[data-id="menu"]').blur());
    expect(cards().map((c) => c.dataset.id)).toEqual(["site", "mail", "menu"]);
  });

  it("says when there is nothing", async () => {
    await act(async () => useAppStore.setState({ unreadIds: [], pendingQuestion: null }));
    expect(cards()).toHaveLength(0);
    expect($(".cc-none").textContent).toBe("Nothing to review");
    // The result still open is the last one; settled, the page itself says it.
    await act(async () => useAppStore.setState({ conversations: [] }));
    expect(container.querySelector(".cc-none")).toBeNull();
    expect($(".cc-blank p").textContent).toBe("Nothing to review");
  });
});
