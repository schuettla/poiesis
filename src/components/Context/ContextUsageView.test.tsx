// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AnswerContext } from "../../lib/api";
import { cacheHit, compactTokens, fitting, historyOf, partsOf } from "../../lib/contextSizes";
import ContextUsageView from "./ContextUsageView";

const answer = (id: string, over: Partial<AnswerContext> = {}): AnswerContext => ({
  message_id: id,
  instructions: 300,
  memory: 0,
  skills: 0,
  tools: 600,
  apps: 0,
  summary: 0,
  messages: 100,
  files: 0,
  results: 0,
  window: 8000,
  prompt_tokens: null,
  output_tokens: null,
  cache_read: null,
  cache_prompt: null,
  ...over,
});

describe("context sizes", () => {
  it("writes a million as a million", () => {
    expect([950, 1500, 32_000, 999_900, 1_048_576, 1_250_000].map(compactTokens)).toEqual([
      "950",
      "1.5k",
      "32k",
      "1M",
      "1M",
      "1.3M",
    ]);
  });

  it("scales the parts to the model's own count and adds the answer to the messages", () => {
    const { parts, total } = partsOf(answer("a", { prompt_tokens: 2000, output_tokens: 50 }));
    expect([parts.instructions, parts.tools, parts.messages, total]).toEqual([600, 1200, 250, 2050]);
  });

  it("has a cache hit rate only when a provider said", () => {
    expect(cacheHit([answer("a")])).toBeNull();
    expect(cacheHit([answer("a", { cache_read: 30, cache_prompt: 100 }), answer("b")])).toBeCloseTo(0.3);
  });

  describe("the view", () => {
    let root: ReturnType<typeof createRoot>;
    let container: HTMLElement;
    beforeEach(() => {
      Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
      container = document.body.appendChild(document.createElement("div"));
      root = createRoot(container);
    });
    afterEach(async () => {
      await act(async () => root.unmount());
      container.remove();
    });
    const button = (role: string, name: string) =>
      [...container.querySelectorAll<HTMLButtonElement>(`[role="${role}"]`)].find((b) => b.textContent === name);
    const text = (selector: string) => container.querySelector(selector)?.textContent;

    it("says how full the window is and lists only the parts that take room", async () => {
      await act(async () => root.render(<ContextUsageView now={answer("")} answers={[answer("a")]} />));
      expect([text(".cu-sum strong"), text(".cu-free")]).toEqual(["13%", "7k free"]);
      expect([...container.querySelectorAll(".cu-name")].map((n) => n.textContent)).toEqual([
        "Messages",
        "Tools",
        "Instructions",
      ]);
      expect(container.querySelector(".cu-left-out")).toBeNull();
    });

    it("never shows less than nothing free", async () => {
      await act(async () => root.render(<ContextUsageView now={answer("", { window: 600 })} answers={[]} leftOut={2500} />));
      expect(text(".cu-free")).toBe("400 too many");
      expect(text(".cu-left-out")).toContain("2.5k tokens of older messages don't fit");
    });

    it("draws a bar per answer, and offers the cache only with a figure", async () => {
      const two = [answer("a"), answer("b", { messages: 400 })];
      await act(async () => root.render(<ContextUsageView now={answer("")} answers={two} />));
      await act(async () => button("tab", "Over this chat")!.click());
      expect(button("radio", "Cache")).toBeUndefined();
      await act(async () => button("radio", "Added")!.click());
      expect(text(".cu-told")).toBe("+300Answer 2 of 2");
      const cached = [answer("a", { cache_read: 50, cache_prompt: 100 })];
      await act(async () => root.render(<ContextUsageView now={answer("")} answers={cached} />));
      expect(button("radio", "Cache")).toBeDefined();
    });
  });
});

describe("older messages that do not fit", () => {
  it("take no room, but the last few always go along", () => {
    expect(fitting([100, 100, 100, 100], 250, 1)).toBe(200);
    expect(fitting([100, 100, 100, 100], 0, 2)).toBe(200);
    expect(fitting([100, 100], 1000, 2)).toBe(200);
  });
});

describe("a chat from before its requests were measured", () => {
  it("still has a point for every answer, and measured ones keep their figures", () => {
    const messages = [
      { id: "u1", role: "user", text: "x".repeat(40) },
      { id: "a1", role: "assistant", text: "y".repeat(40) },
      { id: "u2", role: "user", text: "x".repeat(40) },
      { id: "a2", role: "assistant", text: "y".repeat(40) },
    ];
    const points = historyOf(messages, [answer("a2", { messages: 999 })], answer(""));
    expect(points.map((p) => [p.message_id, p.messages])).toEqual([
      ["a1", 20],
      ["a2", 999],
    ]);
  });
});
