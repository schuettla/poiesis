/**
 * @vitest-environment jsdom
 *
 * The model panel while a ChatGPT plan model is picked (`CGP-UI-3`): OpenAI asks that a plan in
 * use says so, with a way to see and cap what apps use. Other models get nothing extra.
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Model } from "../../lib/types";

const openUrl = vi.fn();
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: (...a: unknown[]) => openUrl(...a) }));
vi.mock("../../lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/api")>()),
  inTauri: () => false,
  getSetting: () => Promise.resolve(null),
  setSetting: () => Promise.resolve(),
}));

import ModelControl from "./ModelControl";
import { useAppStore } from "../../lib/store";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const model = (over: Partial<Model>): Model => ({
  id: "cloud:x",
  name: "X",
  provenance: "cloud",
  available: true,
  tools: true,
  ...over,
});

const planModel = model({ id: "cloud:chatgpt:gpt-5", name: "GPT-5", provider: "chatgpt", cloudModel: "gpt-5", meta: "ChatGPT plan" });
const keyModel = model({ id: "cloud:openai:gpt-4o", name: "GPT-4o", provider: "openai", cloudModel: "gpt-4o", meta: "OpenAI" });

let container: HTMLDivElement;
let root: Root;
const trigger = () => container.querySelector<HTMLButtonElement>(".mc-trigger")!;

async function pick(m: Model) {
  useAppStore.setState({
    models: [planModel, keyModel],
    selectedModelId: m.id,
    conversations: [],
    activeConversationId: null,
    loadContextSizes: async () => {},
    previewContext: async () => null,
    refreshContextBudget: async () => {},
  });
  await act(async () => root.render(<ModelControl draft="" />));
  await act(async () => trigger().click());
}

beforeEach(() => {
  openUrl.mockReset();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("Using ChatGPT plan", () => {
  it("is in the panel for a plan model, with a Manage usage link, and in the trigger's title", async () => {
    await pick(planModel);
    const panel = container.querySelector(".mc-panel")!;
    const heads = [...panel.querySelectorAll(".mc-section-head")].map((h) => h.textContent);
    expect(heads.some((h) => h?.includes("Using ChatGPT plan"))).toBe(true);
    expect(trigger().title).toContain("Using ChatGPT plan");
    const link = [...panel.querySelectorAll("button")].find((b) => b.textContent === "Manage usage ↗")!;
    await act(async () => link.click());
    expect(openUrl).toHaveBeenCalledWith("https://chatgpt.com/settings/usage");
  });

  it("comes after Effort", async () => {
    await pick(planModel);
    const heads = [...container.querySelectorAll(".mc-panel .mc-section-head")].map((h) => h.textContent ?? "");
    const effort = heads.findIndex((h) => h.startsWith("Effort"));
    const plan = heads.findIndex((h) => h.includes("Using ChatGPT plan"));
    expect(effort).toBeGreaterThanOrEqual(0);
    expect(plan).toBeGreaterThan(effort);
  });

  it("is not there for any other model", async () => {
    await pick(keyModel);
    expect(container.querySelector(".mc-panel")!.textContent).not.toContain("Using ChatGPT plan");
    expect(trigger().title).not.toContain("Using ChatGPT plan");
  });
});
