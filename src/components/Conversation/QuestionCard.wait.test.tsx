/**
 * @vitest-environment jsdom
 *
 * `ASK-UI-1`: a question from an agent on a server has an end. The card says when I stop
 * waiting, in one muted line that is there from the start. A question without an end stays as it was.
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import QuestionCard from "./QuestionCard";
import type { PendingQuestion } from "../../lib/types";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

const card = (over: Partial<PendingQuestion> = {}): PendingQuestion => ({
  runId: "r1",
  id: "ask_1",
  convId: "c1",
  messageId: "m1",
  question: "Which region?",
  options: [{ label: "EU" }, { label: "US" }],
  multi: false,
  agent: "Research",
  ...over,
});

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const render = (q: PendingQuestion) => act(() => root.render(<QuestionCard q={q} />));

describe("I'll stop waiting at (ASK-UI-1)", () => {
  it("shows one muted line with the time when the question has an end", () => {
    render(card({ expiresAtMs: new Date().setHours(14, 32, 0, 0) }));
    const lines = container.querySelectorAll(".question-card-until");
    expect(lines).toHaveLength(1);
    expect(lines[0].textContent).toBe("I'll stop waiting at 14:32.");
  });

  it("names the weekday when the end is on another day", () => {
    const later = new Date();
    later.setDate(later.getDate() + 3);
    later.setHours(9, 15, 0, 0);
    render(card({ expiresAtMs: later.getTime() }));
    expect(container.querySelector(".question-card-until")?.textContent).toMatch(/^I'll stop waiting at \S+ 09:15\.$/);
  });

  it("has no such line without an end", () => {
    render(card());
    expect(container.querySelector(".question-card-until")).toBeNull();
    expect(container.textContent).not.toContain("stop waiting");
  });
});
