/**
 * @vitest-environment jsdom
 *
 * `EYE-UI-2`: the panel says what the model looked at, or that it reads the page.
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import BrowserPanel from "./BrowserPanel";
import type { BrowserPanelState } from "../../lib/api";
import { useAppStore } from "../../lib/store";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("../Conversation/ImageByPath", () => ({ default: () => null }));

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

async function shown(over: Partial<BrowserPanelState>): Promise<string> {
  const session = { title: "", domain: "example.com", screenshot: "b.png", trail: [], closed: false, ...over };
  useAppStore.setState({ browserSessions: { c1: session } });
  await act(async () => root.render(<BrowserPanel conversationId="c1" />));
  return container.textContent ?? "";
}

describe("what the model looked at", () => {
  it("is said under the picture it was given", async () => {
    const text = await shown({ seen: "b.png" });
    expect(text).toContain("I'm looking at example.com.");
    expect(text).toContain("This is what I looked at.");
  });

  it("is not said once a newer picture replaced it", async () => {
    expect(await shown({ seen: "a.png" })).not.toContain("This is what I looked at.");
  });

  it("a model that cannot see is reading", async () => {
    const text = await shown({ reading: true });
    expect(text).toContain("I'm reading example.com.");
    expect(text).not.toContain("looked at");
    expect(text).not.toContain("turned pictures down");
  });

  it("a refused picture is said once, plainly", async () => {
    const text = await shown({ reading: true, refused: true });
    expect(text).toContain("This model turned pictures down; I read the page's text.");
  });
});
