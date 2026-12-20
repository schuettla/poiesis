import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Model } from "./types";

vi.mock("./api", async (original) => ({
  ...(await original<typeof import("./api")>()),
  inTauri: () => true,
  contextPreview: vi.fn(async () => ({
    instructions: 300, memory: 50, skills: 100, tools: 9000, apps: 550, summary: 0,
    messages: 40, files: 0, results: 0, window: 1_048_576,
    prompt_tokens: null, output_tokens: null, cache_read: null, cache_prompt: null, items: [], left_out: 0,
  })),
}));

import { contextPreview } from "./api";
import { useAppStore } from "./store";

const cloud = (over: Partial<Model>): Model => ({
  id: "cloud:openrouter:m", name: "M", provenance: "cloud", provider: "openrouter", cloudModel: "m", ...over,
});
const budgetOf = async (m: Model) => {
  useAppStore.setState({ models: [m], selectedModelId: m.id });
  await useAppStore.getState().refreshContextBudget();
  return useAppStore.getState().contextBudget;
};

describe("the window a chat is measured against", () => {
  beforeEach(() => useAppStore.setState({ contextSetup: {} }));

  it("is the cloud model's own, and the provider's figure only when that is unknown", async () => {
    expect(await budgetOf(cloud({ window: 1_048_576 }))).toBe(1_048_576);
    expect(await budgetOf(cloud({ window: 16_384 }))).toBe(16_384);
    expect(await budgetOf(cloud({}))).toBe(32_000);
    expect(await budgetOf(cloud({ provider: "anthropic" }))).toBe(200_000);
  });

  it("is a local model's own before it is loaded, and it is counted with its own tools", async () => {
    const gemma = { id: "g", name: "Gemma", provenance: "local", window: 8192, tier: "basic" } as Model;
    useAppStore.setState({ loadedModelId: null });
    expect(await budgetOf(gemma)).toBe(8192);
    await useAppStore.getState().previewContext("c1");
    expect(vi.mocked(contextPreview).mock.lastCall?.[4]).toEqual({ window: 8192, tier: "basic" });
    useAppStore.setState({ loadedModelId: "g" });
    await useAppStore.getState().previewContext("c1");
    expect(vi.mocked(contextPreview).mock.lastCall?.[4]).toBeNull();
  });

  it("keeps what goes with every message for the ring", async () => {
    const m = cloud({ window: 1_048_576 });
    useAppStore.setState({ models: [m], selectedModelId: m.id });
    await useAppStore.getState().previewContext("c1");
    expect(useAppStore.getState().contextSetup.c1).toBe(10_000);
  });
});
