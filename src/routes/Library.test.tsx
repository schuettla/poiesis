// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const calls = { artifacts: [] as Record<string, unknown>[], sessions: [] as Record<string, unknown>[] };

vi.mock("../lib/api", async (original) => ({
  ...(await original<typeof import("../lib/api")>()),
  inTauri: () => true,
  mediaSpend: async () => ({ month: { usd: 0, images: 0, videos: 0 } }),
  libraryArtifacts: async (q: { offset: number; limit: number }) => {
    calls.artifacts.push(q);
    const all = Array.from({ length: 80 }, (_, i) => ({
      id: `a${i}`,
      conversation_id: null,
      title: `Doc ${i}`,
      kind: "markdown",
      content: "# Heading",
      created_at: 0,
      meta_json: null,
    }));
    return { items: all.slice(q.offset, q.offset + q.limit), total: all.length };
  },
  librarySessions: async (q: Record<string, unknown>) => {
    calls.sessions.push(q);
    return {
      items: [
        {
          id: "c1",
          title: "Garden plan",
          created_at: 0,
          updated_at: 0,
          project_id: null,
          parent_conversation_id: null,
          parent_title: null,
          leader: "poiesis",
          messages: 2,
          artifacts: 1,
          files_changed: 0,
          snippet: q.search ? "the \u0002tomato\u0003 bed" : null,
        },
      ],
      total: 1,
    };
  },
}));

/** The end of the list comes into view only when a test says so. */
let reachEnd: () => void = () => {};
class FakeObserver {
  constructor(seen: (entries: { isIntersecting: boolean }[]) => void) {
    reachEnd = () => seen([{ isIntersecting: true }]);
  }
  observe() {}
  disconnect() {}
}

const { default: Library } = await import("./Library");
const { useAppStore } = await import("../lib/store");

let root: Root;
let host: HTMLDivElement;

const wait = (ms = 0) => act(() => new Promise<void>((done) => setTimeout(done, ms)));
const cards = () => host.querySelectorAll(".artifact-card").length;
const last = <T,>(list: T[]): T => list[list.length - 1];
const press = (text: string) =>
  act(() => [...host.querySelectorAll("button")].find((b) => b.textContent === text)!.click());

async function type(value: string) {
  const input = host.querySelector<HTMLInputElement>(".library-search input")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

beforeEach(async () => {
  vi.stubGlobal("IntersectionObserver", FakeObserver);
  calls.artifacts = [];
  calls.sessions = [];
  useAppStore.setState({ kept: {}, allArtifacts: [], conversations: [], projects: [], personas: [], teams: [] });
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => root.render(<Library />));
  await wait();
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

describe("Library", () => {
  it("reads one page, and the next when the end comes into view", async () => {
    expect(cards()).toBe(36);
    expect(host.querySelector(".library-count")!.textContent).toBe("80 artifacts");
    await act(async () => reachEnd());
    await wait();
    expect(cards()).toBe(72);
    await act(async () => reachEnd());
    await wait();
    expect(cards()).toBe(80);
    expect(host.querySelector(".library-more")).toBeNull();
    expect(calls.artifacts.map((q) => q.offset)).toEqual([0, 36, 72]);
  });

  it("asks again from the top with the chosen filter", async () => {
    await press("Images");
    await wait();
    expect(last(calls.artifacts)).toMatchObject({ kind: "image", offset: 0, limit: 36 });
    await press("Clear filters");
    await wait();
    expect(last(calls.artifacts).kind).toBeUndefined();
  });

  it("lists chats on the second tab and marks what a search found", async () => {
    await press("Chats");
    expect(host.querySelector(".library-chat-title")!.textContent).toBe("Garden plan");
    expect(host.querySelector(".library-chat-facts")!.textContent).toBe("1 artifact · 2 messages");
    await type("tomato");
    await wait(260);
    expect(last(calls.sessions)).toMatchObject({ search: "tomato", scope: "chats" });
    expect(host.querySelector(".library-chat-snippet mark")!.textContent).toBe("tomato");
    expect(host.querySelector(".library-count")!.textContent).toBe("1 chat found");
  });

  it("walks the results with the arrow keys and goes back up to the search box", async () => {
    const key = (name: string) =>
      act(() => document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true })));
    await act(() => window.dispatchEvent(new KeyboardEvent("keydown", { key: "f", ctrlKey: true })));
    const search = host.querySelector(".library-search input");
    expect(document.activeElement).toBe(search);
    await key("ArrowDown");
    const items = host.querySelectorAll("[data-item]");
    expect(document.activeElement).toBe(items[0]);
    await key("ArrowRight");
    expect(document.activeElement).toBe(items[1]);
    await key("ArrowLeft");
    await key("ArrowUp");
    expect(document.activeElement).toBe(search);
  });

  it("renames a chat from its menu without opening it", async () => {
    const renameConversation = vi.fn(async () => {});
    const openSession = vi.fn(async () => {});
    act(() => useAppStore.setState({ renameConversation, openSession }));
    await press("Chats");
    await act(() => host.querySelector<HTMLButtonElement>(".library-chat .chat-more")!.click());
    await press("Rename");
    const field = host.querySelector<HTMLInputElement>(".library-chat-rename")!;
    await act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, "Spring garden");
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(() => field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    expect(renameConversation).toHaveBeenCalledExactlyOnceWith("c1", "Spring garden");
    expect(openSession).not.toHaveBeenCalled();
  });
});
