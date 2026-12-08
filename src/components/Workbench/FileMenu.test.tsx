/**
 * @vitest-environment jsdom
 *
 * A file's ⋯ in the tree: it opens the file menu without opening the file, and a
 * folder has no ⋯ of its own.
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Tree from "./Tree";
import { useAppStore } from "../../lib/store";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const writeText = vi.fn(() => Promise.resolve());
const FILE = "C:\\work\\a.ts";

let host: HTMLDivElement;
let root: Root;

const click = (el: Element) => act(() => void el.dispatchEvent(new MouseEvent("click", { bubbles: true })));

beforeEach(() => {
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
  useAppStore.setState({
    activeConversationId: "c",
    conversations: [{ id: "c", title: "A chat", updatedAt: 0, messages: [], folderPath: "C:\\work" }],
    folderTree: {
      "C:\\work": [
        { name: "src", path: "C:\\work\\src", is_dir: true, size: 0, modified: 0 },
        { name: "a.ts", path: FILE, is_dir: false, size: 1, modified: 0 },
      ],
    },
    expandedDirs: [],
    selected: null,
  });
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root.render(<Tree filter="" />));
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe("the file menu in the tree", () => {
  it("is on files only, and opening it does not open the file", () => {
    const more = host.querySelectorAll(".chat-more");
    expect(more).toHaveLength(1);
    click(more[0]);
    const items = [...document.querySelectorAll('[role="menuitem"]')].map((b) => b.textContent);
    expect(items).toEqual(["Show in file manager", "Open with default app", "Copy path", "Download…"]);
    expect(useAppStore.getState().selected).toBeNull();
  });

  it("copies the path and closes", () => {
    click(host.querySelector(".chat-more")!);
    click([...document.querySelectorAll('[role="menuitem"]')].find((b) => b.textContent === "Copy path")!);
    expect(writeText).toHaveBeenCalledWith(FILE);
    expect(document.querySelector('[role="menu"]')).toBeNull();
  });
});
