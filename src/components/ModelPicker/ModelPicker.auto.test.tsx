/**
 * @vitest-environment jsdom
 *
 * `PICK-6`: Auto is the first row of the composer's model list in every chat, Auto the
 * default or not. Chosen, it is this chat's, and no real model row reads as chosen too.
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ModelList } from "./ModelPicker";
import { useAppStore } from "../../lib/store";
import { EMPTY_PREFS } from "../../lib/modelPrefs";
import { AUTO_ID } from "../../lib/autoModel";
import type { Conversation, Model } from "../../lib/types";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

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

const m = (id: string): Model => ({ id, name: id, provenance: "cloud", provider: "openrouter", available: true });
const chat = (over: Partial<Conversation> = {}): Conversation => ({ id: "c1", title: "t", updatedAt: 0, messages: [], ...over });

function given(conv: Conversation) {
  useAppStore.setState({
    models: [m("mid"), m("big")],
    selectedModelId: "mid",
    modelFilter: "all",
    modelPrefs: { ...EMPTY_PREFS, defaults: { chat: "mid", image: null } },
    conversations: [conv],
    activeConversationId: conv.id,
    personas: [],
  } as never);
}

const rows = () => Array.from(container.querySelectorAll(".model-option"));
const chosen = () => rows().filter((r) => r.classList.contains("selected")).map((r) => r.querySelector(".name")?.textContent);

describe("Auto in the composer's model list", () => {
  it("is the first row while Auto is not the default", async () => {
    given(chat());
    await act(async () => root.render(<ModelList onDone={() => {}} auto />));
    expect(rows()[0].querySelector(".name")?.textContent).toBe("Auto");
    expect(chosen()).toEqual(["mid"]);
  });

  it("is the one chosen row in a chat given to Auto", async () => {
    given(chat({ modelId: AUTO_ID }));
    await act(async () => root.render(<ModelList onDone={() => {}} auto />));
    expect(chosen()).toEqual(["Auto"]);
  });

  it("is not in the picker outside the composer", async () => {
    given(chat());
    await act(async () => root.render(<ModelList onDone={() => {}} />));
    expect(rows().some((r) => r.querySelector(".name")?.textContent === "Auto")).toBe(false);
  });
});
