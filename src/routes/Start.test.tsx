/**
 * @vitest-environment jsdom
 *
 * `START-1`: the app opens on the Start page, no chat open, and a chat begins with the
 * first thing sent from it.
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import App from "../App";
import { useAppStore } from "../lib/store";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
Element.prototype.scrollTo = () => {};

let container: HTMLDivElement;
let root: Root;

beforeEach(async () => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => root.render(<App />));
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("the Start page", () => {
  it("is what opens, with no chat, and comes back from the logo", async () => {
    expect(useAppStore.getState().activeConversationId).toBeNull();
    expect(container.querySelector(".start-page")).not.toBeNull();

    const first = useAppStore.getState().conversations[0].id;
    await act(async () => useAppStore.getState().openSession(first));
    expect(container.querySelector(".start-page")).toBeNull();

    await act(async () => container.querySelector<HTMLButtonElement>(".brand-home")!.click());
    expect(useAppStore.getState().activeConversationId).toBeNull();
    expect(container.querySelector(".start-page")).not.toBeNull();
  });

  it("begins a new chat in the marked project, and only when asked to", async () => {
    const before = useAppStore.getState().conversations.length;
    useAppStore.setState({
      projects: [
        { id: "p1", name: "Taxes", rootPath: null, trust: "confirm", execPolicy: "inherit", archived: false, updatedAt: 1 },
      ],
    });
    useAppStore.getState().setStartProject("p1");
    expect(useAppStore.getState().conversations.length).toBe(before);

    await act(async () => useAppStore.getState().beginChat());
    const s = useAppStore.getState();
    expect(s.conversations.length).toBe(before + 1);
    expect(s.conversations.find((c) => c.id === s.activeConversationId)?.projectId).toBe("p1");
    expect(s.startProjectId).toBeNull();
  });
});
