/**
 * Voice control on the phone against a fake link and a fake mic: opening, a command from words to answer and
 * picture, words while it works, a question, and the ways it ends.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const call = vi.fn();
const stream = vi.fn();
vi.mock("./link", () => ({
  call: (...a: unknown[]) => call(...a),
  stream: (...a: unknown[]) => stream(...a),
  words: (e: unknown) => (typeof e === "string" ? e : "Something went wrong."),
}));

const openControlMic = vi.fn();
const closeControlMic = vi.fn();
const speakAnswer = vi.fn();
vi.mock("./voice/controller", () => ({
  openControlMic: (...a: unknown[]) => openControlMic(...a),
  closeControlMic: () => closeControlMic(),
  controlSession: () => ({ speakAnswer, live: false, setMuted: vi.fn() }),
}));

import { markOf } from "./components/DesktopView";
import { onLiveEvent, useControl } from "./control";
import { useStore } from "./store";
import { setVoiceUi } from "./voice/voiceStore";

const PICTURE = { app: "Notepad", title: "Notes.txt", picture: "data:image/png;base64,AA", width: 800, height: 600 };

/** The computer's side: what each call answers. */
function computer(open: Record<string, unknown> = { ready: true, conversation_id: "c1", speak: false }) {
  call.mockImplementation(async (cmd: string) => {
    if (cmd === "control_open") return open;
    if (cmd === "control_view") return PICTURE;
    if (cmd === "conversations" || cmd === "waiting") return [];
    return {};
  });
}

/** The events `control_say` streams for one command. */
const streams = (...events: unknown[]) =>
  stream.mockImplementation(async (_cmd: string, _args: unknown, on: (e: unknown) => void) => events.forEach(on));

const called = () => call.mock.calls.map((c) => c[0]);

beforeEach(async () => {
  for (const m of [call, stream, openControlMic, closeControlMic, speakAnswer]) m.mockReset();
  openControlMic.mockResolvedValue(undefined);
  closeControlMic.mockResolvedValue(undefined);
  computer();
  setVoiceUi({ live: null });
  await useControl.getState().close(false);
  useStore.setState({ approvals: [], questions: [], screen: "control", active: null });
  call.mockClear();
});

describe("opening voice control", () => {
  it("takes the computer's chat and opens the mic", async () => {
    await useControl.getState().open();
    expect(useControl.getState()).toMatchObject({ status: "ready", chat: "c1" });
    expect(useStore.getState().active).toBe("c1");
    expect(openControlMic).toHaveBeenCalledOnce();
  });

  it("says why it can't, and keeps the mic off", async () => {
    computer({ ready: false, title: "Allow this phone first", text: "On your computer, open Remote." });
    await useControl.getState().open();
    expect(useControl.getState().status).toBe("refused");
    expect(useControl.getState().refusal?.title).toBe("Allow this phone first");
    expect(openControlMic).not.toHaveBeenCalled();
  });
});

describe("a command", () => {
  it("shows the steps, the answer and a fresh picture", async () => {
    await useControl.getState().open();
    streams(
      { type: "step_start", id: "s1", verb: "looked at", target: "Notepad" },
      { type: "step_done", id: "s1" },
      { type: "token", text: "Done." },
    );
    await useControl.getState().say("make it bold");
    const c = useControl.getState();
    expect(stream).toHaveBeenCalledWith("control_say", { text: "make it bold" }, expect.any(Function));
    expect(c.said).toBe("make it bold");
    expect(c.steps).toEqual([{ id: "s1", text: "looked at Notepad", done: true }]);
    expect(c.answer).toBe("Done.");
    expect(c.working).toBe(false);
    expect(c.view?.title).toBe("Notes.txt");
    expect(call).toHaveBeenCalledWith("control_view", { fresh: true });
    expect(speakAnswer).not.toHaveBeenCalled();
  });

  it("says the answer out loud when the computer asks for it", async () => {
    computer({ ready: true, conversation_id: "c1", speak: true });
    await useControl.getState().open();
    streams({ type: "token", text: "It is bold." });
    await useControl.getState().say("make it bold");
    expect(speakAnswer).toHaveBeenCalledWith("It is bold.");
  });

  it("keeps the rings until the next words", async () => {
    await useControl.getState().open();
    const ring = { label: "Bold", x: 0.5, y: 0.25, w: 0.1, h: 0.05 };
    streams({ type: "point", items: [ring] });
    await useControl.getState().say("how do I make it bold");
    expect(useControl.getState().rings).toEqual([ring]);
    streams({ type: "token", text: "Done." });
    await useControl.getState().say("scroll down");
    expect(useControl.getState().rings).toEqual([]);
  });

  it("adds words said while it works to that work", async () => {
    await useControl.getState().open();
    let end: () => void = () => {};
    stream.mockImplementationOnce(
      (_cmd: string, _args: unknown, on: (e: unknown) => void) =>
        new Promise<void>((resolve) => {
          on({ type: "step_start", id: "s1", verb: "typing", target: "in Notepad" });
          end = resolve;
        }),
    );
    const first = useControl.getState().say("write a poem");
    streams({ type: "steered" });
    await useControl.getState().say("make it shorter");
    expect(useControl.getState()).toMatchObject({ said: "make it shorter", working: true });
    expect(useControl.getState().steps).toHaveLength(1);
    end();
    await first;
    expect(useControl.getState().working).toBe(false);
  });

  it("keeps a run's events when the app comes back from the background", async () => {
    await useControl.getState().open();
    let send: (e: unknown) => void = () => {};
    let end: () => void = () => {};
    stream.mockImplementationOnce(
      (_cmd: string, _args: unknown, on: (e: unknown) => void) =>
        new Promise<void>((resolve) => {
          send = on;
          end = resolve;
        }),
    );
    const running = useControl.getState().say("write a poem");
    await useControl.getState().pause();
    await useControl.getState().resume();
    expect(openControlMic).toHaveBeenCalledTimes(2);
    send({ type: "token", text: "Written." });
    end();
    await running;
    expect(useControl.getState()).toMatchObject({ answer: "Written.", working: false, status: "ready" });
  });

  it("shows a question of the model as a card until it is over", async () => {
    await useControl.getState().open();
    streams({ type: "question", id: "q1", question: "Which heading?", options: [{ label: "The first" }] });
    await useControl.getState().say("make the heading bold");
    expect(useStore.getState().questions).toEqual([
      { id: "q1", question: "Which heading?", options: ["The first"], conversationId: "c1" },
    ]);
    streams({ type: "question_gone", id: "q1" });
    await useControl.getState().say("the first");
    expect(useStore.getState().questions).toEqual([]);
  });
});

describe("ending it", () => {
  it("asks first while something runs, and stops it only when told to", async () => {
    await useControl.getState().open();
    useControl.setState({ working: true });
    useControl.getState().leave();
    expect(useControl.getState().asking).toBe(true);
    await useControl.getState().close(false);
    expect(called()).toContain("control_close");
    expect(called()).not.toContain("stop");
    expect(useStore.getState().screen).toBe("chats");
    expect(closeControlMic).toHaveBeenCalled();
  });

  it("stops the work when asked to", async () => {
    await useControl.getState().open();
    await useControl.getState().close(true);
    expect(called().filter((c) => c === "stop" || c === "control_close")).toEqual(["stop", "control_close"]);
  });

  it("keeps looking for a computer it lost", async () => {
    await useControl.getState().open();
    useControl.setState({ status: "lost" });
    call.mockRejectedValue("Your desktop is asleep or Poiesis is not running.");
    await useControl.getState().resume();
    expect(useControl.getState().status).toBe("lost");
    computer();
    await useControl.getState().resume();
    expect(useControl.getState().status).toBe("ready");
  });

  it("says so when the computer ended it", async () => {
    await useControl.getState().open();
    stream.mockRejectedValue("Voice control was ended at the computer.");
    await useControl.getState().say("scroll down");
    expect(useControl.getState().status).toBe("ended");
    expect(closeControlMic).toHaveBeenCalled();
  });
});

describe("the outline on the picture", () => {
  const view = { ...PICTURE, at: 0 };
  const card = (width: number) => ({
    id: "p1",
    summary: "Send it?",
    path: "Send",
    conversationId: "c1",
    window: { width, height: 600, mark: { x: 400, y: 150, w: 80, h: 30 } },
  });

  it("is placed in parts of the picture, and only on the picture it was asked about", () => {
    expect(markOf(view, card(800))).toEqual({ x: "50%", y: "25%", w: "10%", h: "5%" });
    expect(markOf(view, card(640))).toBeNull();
    expect(markOf(view, undefined)).toBeNull();
  });
});

describe("with the live model on the computer", () => {
  it("shows what it answers while a job runs", async () => {
    await useControl.getState().open();
    setVoiceUi({ live: true });
    onLiveEvent({ type: "turn_saved", user_message_id: "u1", assistant_message_id: "a1" });
    onLiveEvent({ type: "step_start", id: "s1", verb: "Writing in", target: "Notepad" });
    onLiveEvent({ type: "remote_notice", text: "I am at the second verse.", live: true });
    expect(useControl.getState()).toMatchObject({ note: "I am at the second verse.", working: true });
    expect(useControl.getState().steps).toHaveLength(1);
  });

  it("shows its replies from the mic stream and does not say them again", async () => {
    computer({ ready: true, conversation_id: "c1", speak: true });
    await useControl.getState().open();
    setVoiceUi({ live: true });
    // The words are still read by the computer, and start nothing here.
    streams();
    await useControl.getState().say("make it bold");
    expect(stream).toHaveBeenCalledWith("control_say", { text: "make it bold" }, expect.any(Function));
    expect(useControl.getState()).toMatchObject({ said: "make it bold", working: false });

    onLiveEvent({ type: "turn_saved", user_message_id: "u1", assistant_message_id: "a1", live: true });
    onLiveEvent({ type: "step_start", id: "s1", verb: "Clicking", target: "Bold" });
    expect(useControl.getState().working).toBe(true);
    onLiveEvent({ type: "token", text: "Done." });
    onLiveEvent({ type: "turn_finalized", message_id: "a1", live: true });
    expect(useControl.getState()).toMatchObject({ working: false, answer: "Done." });
    expect(speakAnswer).not.toHaveBeenCalled();
  });

  it("says the answer of a run it handed over", async () => {
    computer({ ready: true, conversation_id: "c1", speak: true });
    await useControl.getState().open();
    setVoiceUi({ live: true });
    onLiveEvent({ type: "turn_saved", user_message_id: "u1", assistant_message_id: "a2" });
    onLiveEvent({ type: "token", text: "The mail is written." });
    onLiveEvent({ type: "turn_finalized", message_id: "a2" });
    expect(speakAnswer).toHaveBeenCalledWith("The mail is written.");
  });
});
