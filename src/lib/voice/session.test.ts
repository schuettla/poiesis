import { beforeEach, describe, expect, it, vi } from "vitest";
import type { VoiceEvent } from "../api";
import type { VoiceAudioEvents } from "./audio";
import { decodePcm16, VoiceSession, type AudioPort, type VoiceApi } from "./session";
import { initialVoiceUi, resetVoiceUi, useVoiceStore } from "./voiceStore";

function pcmBase64(samples: number[]): string {
  const bytes = new Uint8Array(samples.length * 2);
  samples.forEach((s, i) => new DataView(bytes.buffer).setInt16(i * 2, s, true));
  return btoa(String.fromCharCode(...bytes));
}

function rig(opts: { busy?: () => boolean } = {}) {
  let emit: (e: VoiceEvent) => void = () => undefined;
  let audioEvents: VoiceAudioEvents = {};
  let clock = 100_000;
  const api = {
    start: vi.fn(async (onEvent: (e: VoiceEvent) => void) => {
      emit = onEvent;
    }),
    stop: vi.fn(async () => undefined),
    push: vi.fn(async () => undefined),
    assistant: vi.fn(async (_state: "started" | "finished", _generation: number) => undefined),
    speak: vi.fn(async () => undefined),
    cancel: vi.fn(async () => undefined),
  } satisfies VoiceApi;
  const audio = {
    start: vi.fn(async () => undefined),
    stop: vi.fn(),
    enqueue: vi.fn(),
    cancel: vi.fn(),
    setDuck: vi.fn(),
    setMuted: vi.fn(),
  } satisfies AudioPort;
  const sent: string[] = [];
  // Like the real store, a spoken turn stays open until the test ends it.
  let finishTurn: () => void = () => undefined;
  const host = {
    sendSpoken: vi.fn(
      (text: string) =>
        new Promise<void>((resolve) => {
          sent.push(text);
          finishTurn = resolve;
        })
    ),
    stopRun: vi.fn(),
    busy: opts.busy ?? (() => false),
  };
  const session = new VoiceSession({
    api,
    makeAudio: (events) => {
      audioEvents = events;
      return audio;
    },
    host,
    now: () => clock,
    busyWaitMs: 100,
  });
  return {
    session,
    api,
    audio,
    host,
    sent,
    endTurn: () => finishTurn(),
    emit: (e: VoiceEvent) => emit(e),
    audioEvents: () => audioEvents,
    tick: (ms: number) => {
      clock += ms;
    },
  };
}

/** A session as the voice control bar runs it. */
function barRig() {
  let emit: (e: VoiceEvent) => void = () => undefined;
  const r = rig();
  r.api.start.mockImplementation(async (onEvent) => {
    emit = onEvent;
  });
  const control = { said: vi.fn(async () => undefined), speechStarted: vi.fn(), stop: vi.fn() };
  const session = new VoiceSession({
    api: r.api,
    makeAudio: () => r.audio,
    control,
  });
  return { session, control, api: r.api, audio: r.audio, emit: (e: VoiceEvent) => emit(e) };
}

describe("control mode", () => {
  beforeEach(() => resetVoiceUi());

  it("in control mode cutting in does not stop the run", async () => {
    const r = barRig();
    await r.session.start();
    r.session.speakAnswer("It is bold.");
    const generation = r.session.current();
    expect(r.api.speak).toHaveBeenCalledWith(generation, "It is bold.", false);
    r.emit(audioEvent(generation, 0, "It is bold."));
    r.emit({ type: "yield" });
    // Only the voice stops: there is no run to stop from here.
    expect(r.audio.cancel).toHaveBeenCalledWith(generation);
    expect(r.control.stop).not.toHaveBeenCalled();
  });

  it("two sentences in a row are both sent", async () => {
    const r = barRig();
    await r.session.start();
    r.emit({ type: "transcript", text: "make it bold", language: "en" });
    r.emit({ type: "transcript", text: "and bigger", language: "en" });
    await vi.waitFor(() => expect(r.control.said).toHaveBeenCalledTimes(2));
    expect(r.control.said).toHaveBeenLastCalledWith("and bigger");
    // The floor is given back at once, both times.
    expect(r.api.assistant.mock.calls.filter(([state]) => state === "finished")).toHaveLength(2);
  });

  it("says when the person starts, and a stop does not wait for the pause", async () => {
    const r = barRig();
    await r.session.start();
    r.emit({ type: "floor", state: "user_speaking" });
    r.emit({ type: "floor", state: "user_speaking" });
    r.emit({ type: "partial", text: "stop the" });
    expect(r.control.speechStarted).toHaveBeenCalledTimes(1);
    expect(r.control.stop).not.toHaveBeenCalled();
    r.emit({ type: "partial", text: "stop", stop: true });
    expect(r.control.stop).toHaveBeenCalledTimes(1);
  });
});

const audioEvent = (generation: number, seq: number, text: string, notice = false): VoiceEvent => ({
  type: "audio",
  generation,
  seq,
  sample_rate: 24000,
  pcm: pcmBase64([0, 16384, -16384]),
  text,
  notice,
});

/** Starts the session and delivers one finished user turn; returns its reply id. */
async function startAndHear(r: ReturnType<typeof rig>, words = "What is the weather?"): Promise<number> {
  await r.session.start();
  r.emit({ type: "transcript", text: words, language: "en" });
  await vi.waitFor(() => expect(r.host.sendSpoken).toHaveBeenCalled());
  return r.session.current();
}

beforeEach(() => {
  resetVoiceUi();
});

describe("decodePcm16", () => {
  it("turns little-endian 16-bit samples into floats", () => {
    const out = decodePcm16(pcmBase64([0, 16384, -16384, 32767, -32768]));
    expect([...out]).toEqual([0, 0.5, -0.5, 32767 / 32768, -1]);
  });
});

describe("VoiceSession", () => {
  it("opens the session and the mic, and closes both on stop (VXP-3)", async () => {
    const r = rig();
    await r.session.start();
    expect(r.audio.start).toHaveBeenCalledWith({ playback: true });
    expect(useVoiceStore.getState().floor).toBe("listening");
    await r.session.stop();
    expect(r.audio.stop).toHaveBeenCalled();
    expect(r.api.stop).toHaveBeenCalled();
    expect(useVoiceStore.getState().floor).toBe("off");
  });

  it("shows a plain sentence and closes everything when the session cannot start", async () => {
    const r = rig();
    r.api.start.mockRejectedValueOnce("Poiesis needs to download its hearing before it can listen.");
    await expect(r.session.start()).rejects.toBeTruthy();
    expect(useVoiceStore.getState().error).toBe("Poiesis needs to download its hearing before it can listen.");
    expect(useVoiceStore.getState().floor).toBe("off");
    expect(r.audio.start).not.toHaveBeenCalled();
  });

  it("closes the session when the mic is refused", async () => {
    const r = rig();
    r.audio.start.mockRejectedValueOnce(new Error("No microphone was found. Plug one in and try again."));
    await expect(r.session.start()).rejects.toBeTruthy();
    expect(useVoiceStore.getState().error).toContain("No microphone");
    expect(r.api.stop).toHaveBeenCalled();
    expect(r.session.live).toBe(false);
  });

  it("sends mic frames five at a time with a rising counter (AUD-2)", async () => {
    const r = rig();
    await r.session.start();
    const frame = new Int16Array(320).fill(3);
    for (let i = 0; i < 11; i++) r.audioEvents().onFrame?.(frame, i);
    expect(r.api.push).toHaveBeenCalledTimes(2);
    const calls = r.api.push.mock.calls as unknown as [number, Uint8Array][];
    expect(calls.map((c) => c[0])).toEqual([1, 2]);
    expect(calls[0][1].length).toBe(5 * 320 * 2);
  });

  it("sends no sound while muted", async () => {
    const r = rig();
    await r.session.start();
    r.session.setMuted(true);
    for (let i = 0; i < 10; i++) r.audioEvents().onFrame?.(new Int16Array(320), i);
    expect(r.api.push).not.toHaveBeenCalled();
    expect(r.audio.setMuted).toHaveBeenCalledWith(true);
  });

  it("sends the finished turn as a spoken message", async () => {
    const r = rig();
    await startAndHear(r, "Hello there");
    expect(r.sent).toEqual(["Hello there"]);
    expect(useVoiceStore.getState().user).toBe("Hello there");
  });

  it("streams the reply to be spoken and ends it when asked", async () => {
    const r = rig();
    const g = await startAndHear(r);
    r.session.token(g, "It is sunny. ");
    expect(r.api.speak).toHaveBeenCalledWith(g, "It is sunny. ", false);
    const ended = r.session.end(g);
    expect(r.api.speak).toHaveBeenLastCalledWith(g, "", true);

    r.emit(audioEvent(g, 0, "It is sunny."));
    expect(r.audio.enqueue).toHaveBeenCalledTimes(1);
    expect(r.api.assistant).toHaveBeenCalledWith("started", g);
    r.emit({ type: "speech_done", generation: g });
    // Still being played: the turn is not over.
    let settled = false;
    void ended.then(() => (settled = true));
    await Promise.resolve();
    expect(settled).toBe(false);

    r.audioEvents().onPlayed?.(g, 0);
    await expect(ended).resolves.toEqual({ interrupted: false, heard: "It is sunny." });
    expect(r.api.assistant).toHaveBeenCalledWith("finished", g);
  });

  it("tells Rust Poiesis started speaking only once per reply", async () => {
    const r = rig();
    const g = await startAndHear(r);
    r.emit(audioEvent(g, 0, "One."));
    r.emit(audioEvent(g, 1, "Two."));
    expect(r.api.assistant.mock.calls.filter((c) => c[0] === "started")).toHaveLength(1);
  });

  it("ducks and restores the voice (TRN-2)", async () => {
    const r = rig();
    await r.session.start();
    r.emit({ type: "duck" });
    expect(r.audio.setDuck).toHaveBeenLastCalledWith(0.18, 0.02);
    r.emit({ type: "unduck" });
    expect(r.audio.setDuck).toHaveBeenLastCalledWith(1, 0.12);
  });

  it("a cut-in stops the voice, the run and what is saved is only what was heard (VTN-6)", async () => {
    const r = rig();
    const g = await startAndHear(r);
    const ended = r.session.end(g);
    r.emit(audioEvent(g, 0, "First sentence."));
    r.emit(audioEvent(g, 1, "Second sentence."));
    r.emit(audioEvent(g, 2, "Third sentence."));
    r.audioEvents().onPlayed?.(g, 0);
    r.emit({ type: "yield" });

    expect(r.audio.cancel).toHaveBeenCalledWith(g);
    expect(r.api.cancel).toHaveBeenCalledWith(g);
    expect(r.host.stopRun).toHaveBeenCalledTimes(1);
    await expect(ended).resolves.toEqual({ interrupted: true, heard: "First sentence." });

    // Pieces that were already on their way are dropped, and so is late text.
    r.emit(audioEvent(g, 3, "Too late."));
    expect(r.audio.enqueue).toHaveBeenCalledTimes(3);
    r.session.token(g, "more text");
    expect(r.api.speak).not.toHaveBeenCalledWith(g, "more text", false);
  });

  it("Stop silences a reply even when the run has already ended", async () => {
    const r = rig();
    const g = await startAndHear(r);
    const ended = r.session.end(g);
    r.emit(audioEvent(g, 0, "Hello."));
    r.session.stopSpeaking();
    await expect(ended).resolves.toMatchObject({ interrupted: true, heard: "" });
    // Stopping twice, or stopping something already over, does nothing more.
    r.session.stopSpeaking();
    expect(r.host.stopRun).toHaveBeenCalledTimes(1);
  });

  it("leaving voice mode mid-reply counts as cutting it off", async () => {
    const r = rig();
    const g = await startAndHear(r);
    const ended = r.session.end(g);
    r.emit(audioEvent(g, 0, "Hello."));
    await r.session.stop();
    await expect(ended).resolves.toMatchObject({ interrupted: true });
  });

  it("a reply with nothing to say still finishes", async () => {
    const r = rig();
    const g = await startAndHear(r);
    const ended = r.session.end(g);
    r.emit({ type: "speech_done", generation: g });
    await expect(ended).resolves.toEqual({ interrupted: false, heard: "" });
  });

  it("ignores audio and text for a reply that is no longer current", async () => {
    const r = rig();
    const g = await startAndHear(r);
    r.session.token(g - 1, "old");
    r.emit(audioEvent(g - 1, 0, "old"));
    expect(r.api.speak).not.toHaveBeenCalled();
    expect(r.audio.enqueue).not.toHaveBeenCalled();
  });

  it("speaks one short notice while a tool runs, and not again for ten seconds (VTN-5)", async () => {
    const r = rig();
    const g = await startAndHear(r);
    r.tick(2000);
    r.session.step(g, "searched the web");
    expect(r.api.speak).toHaveBeenCalledWith(g, "Let me look that up.", false, { notice: true, language: "en" });
    r.tick(3000);
    r.session.step(g, "ran a script");
    expect(r.api.speak).toHaveBeenCalledTimes(1);
    r.tick(8000);
    r.session.step(g, "ran a script");
    expect(r.api.speak).toHaveBeenCalledTimes(2);
  });

  it("does not speak a notice while something is still being said", async () => {
    const r = rig();
    const g = await startAndHear(r);
    r.emit(audioEvent(g, 0, "Let me think about that."));
    r.tick(5000);
    r.session.step(g, "searched the web");
    expect(r.api.speak).not.toHaveBeenCalled();
  });

  it("speaks a notice in German to a German speaker", async () => {
    const r = rig();
    await r.session.start();
    r.emit({ type: "transcript", text: "Wie ist das Wetter?", language: "de" });
    await vi.waitFor(() => expect(r.host.sendSpoken).toHaveBeenCalled());
    r.tick(2000);
    r.session.step(r.session.current(), "searched the web");
    expect(r.api.speak).toHaveBeenCalledWith(r.session.current(), "Ich schau kurz nach.", false, {
      notice: true,
      language: "de",
    });
  });

  it("gives the floor back when the turn ends without any speech", async () => {
    const r = rig();
    const g = await startAndHear(r);
    r.endTurn();
    await vi.waitFor(() => expect(r.api.assistant).toHaveBeenCalledWith("finished", g));
  });

  it("waits briefly for a busy run before sending the next turn", async () => {
    let busy = true;
    const r = rig({ busy: () => busy });
    await r.session.start();
    r.emit({ type: "transcript", text: "Next question", language: "en" });
    await new Promise((res) => setTimeout(res, 20));
    expect(r.host.sendSpoken).not.toHaveBeenCalled();
    busy = false;
    await vi.waitFor(() => expect(r.host.sendSpoken).toHaveBeenCalledWith("Next question"));
  });

  it("shows the sentence being said and the hint from Rust", async () => {
    const r = rig();
    const g = await startAndHear(r);
    r.emit(audioEvent(g, 0, "First."));
    r.emit(audioEvent(g, 1, "Second."));
    expect(useVoiceStore.getState().reply).toBe("First.");
    r.audioEvents().onPlayed?.(g, 0);
    expect(useVoiceStore.getState().reply).toBe("Second.");
    r.emit({ type: "hint", text: "This reply is in German, but no German voice is installed." });
    expect(useVoiceStore.getState().hint).toContain("German");
  });
});

describe("VoiceSession problems", () => {
  it("shows a dismissable problem for a Rust error while live, and keeps going", async () => {
    const r = rig();
    await r.session.start();
    r.emit({ type: "error", message: "The voice stopped unexpectedly: out of memory" });
    expect(useVoiceStore.getState().problem).toContain("out of memory");
    expect(useVoiceStore.getState().error).toBeNull();
    expect(r.session.live).toBe(true);
  });

  it("tells the user when the reply cannot be spoken, once per reply", async () => {
    const r = rig();
    const g = await startAndHear(r);
    r.api.speak.mockRejectedValue("No voice is installed.");
    r.session.token(g, "Hello ");
    r.session.token(g, "there. ");
    await vi.waitFor(() => expect(useVoiceStore.getState().problem).toContain("could not speak"));
    useVoiceStore.setState({ problem: null });
    r.session.token(g, "More.");
    await new Promise((res) => setTimeout(res, 10));
    expect(useVoiceStore.getState().problem).toBeNull();
  });

  it("takes a failed turn from the chat store (no model, engine down)", async () => {
    const r = rig();
    await r.session.start();
    r.session.fail("No model is loaded yet. Open Models and choose a model to start the engine.");
    expect(useVoiceStore.getState().problem).toContain("No model is loaded");
  });

  it("warns when the mic stops reaching Rust, not for one lost batch", async () => {
    const r = rig();
    await r.session.start();
    r.api.push.mockRejectedValue("closed");
    const frame = new Int16Array(320);
    const batches = (n: number) => {
      for (let i = 0; i < n * 5; i++) r.audioEvents().onFrame?.(frame, 0);
    };
    batches(2);
    await new Promise((res) => setTimeout(res, 5));
    expect(useVoiceStore.getState().problem).toBeNull();
    batches(10);
    await vi.waitFor(() => expect(useVoiceStore.getState().problem).toContain("not reaching"));
  });

  it("says so when the user spoke but the last answer was still running", async () => {
    const r = rig({ busy: () => true });
    await r.session.start();
    r.emit({ type: "transcript", text: "Hello?", language: "en" });
    r.tick(200); // past the wait for the last answer to wind down
    await vi.waitFor(() => expect(useVoiceStore.getState().problem ?? "").toContain("still busy"));
    expect(r.host.sendSpoken).not.toHaveBeenCalled();
  });

  it("shows a thrown send as a problem and clears it on the next turn", async () => {
    const r = rig();
    await r.session.start();
    r.host.sendSpoken.mockImplementationOnce(() => Promise.reject(new Error("boom")));
    r.emit({ type: "transcript", text: "One", language: "en" });
    await vi.waitFor(() => expect(useVoiceStore.getState().problem).toContain("boom"));
    r.emit({ type: "transcript", text: "Two", language: "en" });
    await vi.waitFor(() => expect(r.host.sendSpoken).toHaveBeenCalledWith("Two"));
    expect(useVoiceStore.getState().problem).toBeNull();
  });

  it("remembers when the live session began, for the activity list", async () => {
    const r = rig();
    await r.session.start();
    expect(useVoiceStore.getState().startedAt).toBe(100_000);
  });
});

describe("voice ui state", () => {
  it("starts off", () => {
    expect(useVoiceStore.getState()).toMatchObject({ floor: initialVoiceUi.floor, shown: false });
  });
});

describe("the live model's voice", () => {
  beforeEach(() => resetVoiceUi());

  it("keeps what it answers while a job runs until the person speaks again", async () => {
    const r = barRig();
    await r.session.start();
    r.emit({ type: "live_text", text: "I am at" });
    r.emit({ type: "live_text", text: "I am at the second verse." });
    expect(useVoiceStore.getState().liveText).toBe("I am at the second verse.");
    r.emit({ type: "floor", state: "user_speaking" });
    expect(useVoiceStore.getState().liveText).toBe("");
  });

  it("plays without a reply of the screen's own, and stops when the person speaks", async () => {
    const r = barRig();
    await r.session.start();
    r.emit({ type: "live", on: true });
    expect(useVoiceStore.getState().live).toBe(true);
    r.emit({ type: "live_audio", seq: 1, sample_rate: 24000, pcm: pcmBase64([1, 2]) });
    const id = r.audio.enqueue.mock.calls[0][0];
    expect(id).toBeLessThan(0);
    r.emit({ type: "yield" });
    expect(r.audio.cancel).toHaveBeenCalledWith(id);
    // What it says next is not silenced with what was cut off.
    r.emit({ type: "live_audio", seq: 2, sample_rate: 24000, pcm: pcmBase64([1, 2]) });
    expect(r.audio.enqueue.mock.calls[1][0]).not.toBe(id);
    r.emit({ type: "live", on: false });
    expect(useVoiceStore.getState().live).toBe(false);
  });
});
