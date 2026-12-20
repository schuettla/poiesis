import { describe, expect, it } from "vitest";
import type { AgentEvent } from "../lib/api";
import { AT_REST, barView, CLICK_PLEASE, fold, spokenAnswer, started, type BarFacts, type Work } from "./barState";

const facts = (patch: Partial<BarFacts> = {}): BarFacts => ({
  floor: "listening",
  muted: false,
  user: "",
  work: AT_REST,
  trouble: null,
  hearing: null,
  deaf: null,
  closing: false,
  note: null,
  ...patch,
});

const run = (...events: AgentEvent[]): Work => events.reduce(fold, started());
const step = (id: string, verb: string, target: string): AgentEvent => ({ type: "step_start", id, verb, target });
const asks = { type: "permission", request: { id: "p1", summary: "Use Word?" } } as AgentEvent;
const card = (capability: string, path: string, tool?: string) =>
  ({ type: "permission", request: { id: "p1", summary: "May I?", capability, path, tool } }) as AgentEvent;
const END: AgentEvent = { type: "turn_finalized", message_id: "a1", steps_json: null };

describe("the first line", () => {
  it("says what it hears, or that it listens", () => {
    expect(barView(facts({ floor: "starting" })).line1.text).toBe("Getting ready");
    expect(barView(facts()).line1).toEqual({ text: "Listening. Say what you want.", quiet: true });
    expect(barView(facts({ user: "make this bold" })).line1).toEqual({ text: "make this bold", quiet: false });
    expect(barView(facts({ user: "make this bold", muted: true })).line1.text).toBe("Mic is off");
  });
});

describe("the second line", () => {
  it("shows the running step, then the answer after the last step", () => {
    expect(barView(facts({ work: started() })).line2).toEqual({ text: "Thinking", tone: "working" });
    const first = run({ type: "token", text: "I will look." }, step("1", "Looking at", "Notepad"));
    expect(barView(facts({ work: first })).line2).toEqual({ text: "Looking at Notepad", tone: "working" });
    const done = [{ type: "step_done", id: "1", result: null }, { type: "token", text: "The heading\nis bold." }, END] as AgentEvent[];
    const work = done.reduce(fold, first);
    expect(barView(facts({ work }))).toMatchObject({ line2: { text: "The heading is bold.", tone: "answer" }, stop: false });
  });

  it("says in words that it was not meant", () => {
    const work = run({ type: "token", text: "(not for me)" }, END);
    expect(barView(facts({ work })).line2.text).toBe("I took that as not for me.");
  });

  it("keeps an error after the turn is over, and says when it was stopped", () => {
    const failed = run({ type: "error", message: "No connection." }, END);
    expect(barView(facts({ work: failed })).line2).toEqual({ text: "No connection.", tone: "error" });
    const stopped = fold({ ...run({ type: "token", text: "The hea" }), stopped: true }, END);
    expect(barView(facts({ work: stopped })).line2.text).toBe("Stopped.");
  });

  it("starts empty with the next words", () => {
    const old = run({ type: "token", text: "Done." }, END);
    const next = fold(old, { type: "turn_saved", user_message_id: "u2", assistant_message_id: "a2" });
    expect(next).toEqual(started());
  });
});

describe("stopping and saying", () => {
  it("says Stopped at once, however it was stopped", () => {
    const work = run(step("1", "Looking at", "Notepad"), { type: "cancelled" });
    expect(barView(facts({ work })).line2).toEqual({ text: "Stopped.", tone: "quiet" });
  });

  it("speaks only a finished answer that was meant", () => {
    const answered = run({ type: "token", text: "It is\nbold." }, END);
    expect(spokenAnswer(answered)).toBe("It is bold.");
    expect(spokenAnswer(run({ type: "token", text: "It is" }))).toBeNull();
    expect(spokenAnswer(run({ type: "token", text: "(not for me)" }, END))).toBeNull();
    expect(spokenAnswer(run({ type: "token", text: "It" }, { type: "cancelled" }, END))).toBeNull();
  });
});

describe("what needs an answer", () => {
  it("sends a question of mine to the main window until it is answered", () => {
    const asked = run(asks);
    const view = barView(facts({ work: asked }));
    expect(view.question).toBe("I have a question in Poiesis.");
    expect(view.actions).toEqual([{ label: "Open Poiesis", action: "poiesis", primary: true }]);
    expect(view.stop).toBe(true);
    expect(barView(facts({ work: fold(asked, { type: "permission_gone", id: "p1" }) })).question).toBeNull();
    expect(barView(facts({ work: fold(asked, END) })).question).toBeNull();
  });

  it("puts a desktop card on the bar with the buttons of the window", () => {
    const view = barView(facts({ work: run(card("desktop", "Word")) }));
    expect(view.question).toBe("May I?");
    expect(view.actions).toEqual([
      { label: "In this chat", action: { permission: "p1", decision: "chat" }, primary: true },
      { label: "Always for Word", action: { permission: "p1", decision: "forever" }, primary: false },
      { label: "No", action: { permission: "p1", decision: "deny" }, primary: false },
    ]);
    const send = barView(facts({ work: run(card("step", "Send")), note: CLICK_PLEASE }));
    expect(send.actions.map((a) => a.label)).toEqual(["Click it", "Don't"]);
    expect(send.note).toBe(CLICK_PLEASE);
    // A payment, and anything else, is answered in the window.
    expect(barView(facts({ work: run(card("payment", "Shop")) })).question).toBe("I have a question in Poiesis.");
  });

  it("takes a card off when it is answered in the window, also a helper's", () => {
    const sub = { type: "sub", run_id: "child", event: card("desktop", "Word") } as AgentEvent;
    const asked = run(sub);
    expect(barView(facts({ work: asked })).question).toBe("May I?");
    expect(barView(facts({ work: fold(asked, { type: "permission_gone", id: "p1" }) })).question).toBeNull();
  });

  it("shows my own question with up to three options", () => {
    const options = ["A", "B", "C", "D"].map((label) => ({ label }));
    const asked = run({ type: "question", run_id: "r1", id: "q1", question: "Which one?", options, multi: false });
    const view = barView(facts({ work: asked }));
    expect(view.question).toBe("Which one?");
    expect(view.actions.map((a) => a.label)).toEqual(["A", "B", "C"]);
    expect(view.actions[1].action).toEqual({ question: "q1", runId: "r1", choice: "B" });
    expect(barView(facts({ work: fold(asked, { type: "question_gone", id: "q1" }) })).question).toBeNull();
  });

  it("asks before it closes over a running turn, and only then", () => {
    const view = barView(facts({ work: started(), closing: true }));
    expect(view.question).toBe("Stop what I am doing?");
    expect(view.actions.map((a) => a.label)).toEqual(["Stop and close", "Keep going"]);
    expect(barView(facts({ closing: true })).question).toBeNull();
  });

  it("offers the hearing with the size of the catalog", () => {
    const missing = barView(facts({ floor: "off", hearing: { kind: "missing", size: "About 490 MB" } }));
    expect(missing.question).toBe("I need my hearing first (about 490 MB).");
    expect(missing.actions[0].label).toBe("Download");
    const loading = barView(facts({ floor: "off", hearing: { kind: "downloading", percent: 40 } }));
    expect(loading.line2.text).toBe("Downloading 40%");
  });

  it("offers a model when there is none, or one that can't use apps", () => {
    const none = barView(facts({ trouble: { kind: "no-model", text: "No default model is set." } }));
    expect(none).toMatchObject({ question: "No default model is set.", actions: [{ label: "Open Models", action: "models" }] });
    const tier = barView(facts({ trouble: { kind: "tier", text: "This model can't use apps." } }));
    expect(tier.actions[0]).toMatchObject({ label: "Pick another", action: "voice" });
  });

  it("says another problem on the second line, also while I work", () => {
    const trouble = { kind: "other" as const, text: "Qwen is not running." };
    expect(barView(facts({ trouble })).line2).toEqual({ text: "Qwen is not running.", tone: "error" });
    expect(barView(facts({ trouble, work: started() })).line2.tone).toBe("error");
  });

  it("offers another try when the microphone failed", () => {
    const view = barView(facts({ floor: "off", deaf: "No microphone was found." }));
    expect(view).toMatchObject({ question: "No microphone was found.", actions: [{ action: "retry" }] });
  });
});

describe("while a phone has voice control", () => {
  const from = { label: "S23", said: "make this heading bold" };

  it("says whose words it works on, without a mic line", () => {
    const view = barView(facts({ floor: "off", from, work: run(step("s1", "Looking at", "Word")) }));
    expect(view.line1.text).toBe("From S23: make this heading bold");
    expect(view.line2).toEqual({ text: "Looking at Word", tone: "working" });
    expect(view.stop).toBe(true);
    expect(barView(facts({ floor: "off", from: { label: "S23", said: "" } })).line1.text).toBe("From S23");
  });

  it("leaves its questions to the phone", () => {
    const view = barView(facts({ from, work: run(card("desktop", "Word")) }));
    expect(view.question).toBeNull();
    expect(view.actions).toEqual([]);
    expect(view.line2.text).toBe("Asking on S23.");
  });

  it("still asks before closing stops the work", () => {
    expect(barView(facts({ from, work: started(), closing: true })).question).toBe("Stop what I am doing?");
  });
});

describe("with the live model", () => {
  it("shows what it answers while a job runs, in place of the step", () => {
    const work = run(step("1", "Writing in", "Notepad"));
    expect(barView(facts({ live: true, work, liveText: "I am at the second verse." })).line2).toEqual({
      text: "I am at the second verse.",
      tone: "answer",
    });
    expect(barView(facts({ live: true, work, liveText: "" })).line2.text).toBe("Writing in Notepad");
    // The job is over: its own answer counts.
    const over = [{ type: "token", text: "The poem is written." }, END] as AgentEvent[];
    expect(barView(facts({ live: true, work: over.reduce(fold, work), liveText: "Nearly." })).line2.text).toBe("The poem is written.");
  });

  it("says who listens, and when it could not go on", () => {
    expect(barView(facts({ live: true })).line1).toEqual({ text: "Live with Gemini. Say what you want.", quiet: true });
    const back = barView(facts({ live: false }));
    expect(back.line1.text).toBe("Listening. Say what you want.");
    expect(back.line2.text).toBe("Live is not available. I am listening on this computer.");
    expect(barView(facts({ live: false, work: started() })).line2.text).toBe("Thinking");
  });

  it("does not say its reply a second time", () => {
    const work = run({ type: "token", text: "Done." }, END);
    expect(spokenAnswer(work)).toBe("Done.");
    expect(spokenAnswer({ ...work, live: true })).toBeNull();
  });
});
