/**
 * @vitest-environment jsdom
 *
 * Usage (`CGP-UI-4`): a run on the ChatGPT plan has tokens and no price. The row says so where
 * "price unknown" would stand, and the total never adds it.
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PricedUsage, UsageBucket } from "../lib/api";

const usageSummary = vi.fn();
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn() }));
vi.mock("../lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/api")>()),
  inTauri: () => true,
  usageSummary: (...a: unknown[]) => usageSummary(...a),
  composioUsage: () => Promise.resolve([]),
}));

import Usage from "./Usage";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
Element.prototype.scrollIntoView = () => {};

const bucket = (over: Partial<UsageBucket> = {}): UsageBucket => ({
  key: "x",
  label: null,
  provenance: "cloud",
  prompt_tokens: 0,
  output_tokens: 0,
  runs: 0,
  cost_usd: null,
  ...over,
});

let container: HTMLDivElement;
let root: Root;
const settle = () => act(async () => void (await new Promise((r) => setTimeout(r, 0))));

beforeEach(() => {
  usageSummary.mockReset();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("Usage: ChatGPT plan rows", () => {
  it("an on_plan row says so instead of 'price unknown'; a priced row keeps its price", async () => {
    const data: PricedUsage = {
      total: bucket({ runs: 3, prompt_tokens: 3000, output_tokens: 300, cost_usd: 0.5 }),
      by_day: [],
      by_model: [
        bucket({ key: "chatgpt:gpt-5", runs: 2, prompt_tokens: 2000, output_tokens: 200, on_plan: true }),
        bucket({ key: "gpt-4o", runs: 1, prompt_tokens: 1000, output_tokens: 100, cost_usd: 0.5 }),
      ],
      by_conversation: [],
      some_prices_unknown: false,
      agent_apps: [],
    };
    usageSummary.mockResolvedValue(data);
    act(() => root.render(<Usage />));
    await settle();
    const costs = [...container.querySelectorAll(".usage-row .usage-cost")].map((c) => c.textContent);
    expect(costs).toContain("on your ChatGPT plan");
    expect(costs).toContain("$0.50");
    expect(container.textContent).not.toContain("price unknown");
    expect(container.textContent).not.toContain("more I have no price for");
  });
});
