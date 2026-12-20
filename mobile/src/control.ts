/**
 * Voice control from the phone (plan VOICE_CONTROL_PLAN, Part VI). The phone holds the mic and shows a picture
 * of the window on the computer; hearing, words and model stay there. This file is the screen's state: the last
 * command, what happens to it, and the picture. Questions are in the main store, as for a chat.
 */
import { create } from "zustand";
import * as link from "./link";
import { dropQuestion, onTurnEvent, useStore } from "./store";
import { readEvent, type PhoneEvent, type Ring } from "./types";
import { closeControlMic, controlSession, openControlMic } from "./voice/controller";
import { setVoiceUi, useVoiceStore } from "./voice/voiceStore";

/** The computer's words when it ended the session. */
const ENDED_HERE = "Voice control was ended at the computer.";

export interface Step {
  id: string;
  text: string;
  done: boolean;
}

export interface WindowView {
  app: string;
  title: string;
  picture: string;
  width: number;
  height: number;
  /** When it was fetched, for its age. */
  at: number;
}

interface Control {
  status: "opening" | "ready" | "refused" | "ended" | "lost";
  /** Why I can't, or why it is over. */
  refusal: { title: string; text: string } | null;
  speak: boolean;
  chat: string | null;
  /** The last command and what came of it. */
  said: string;
  steps: Step[];
  answer: string;
  note: string | null;
  error: string | null;
  working: boolean;
  view: WindowView | null;
  /** "Show me how": the rings on the picture, until the next words. */
  rings: Ring[];
  /** The app and title the turn is in, before there is a picture of it. */
  app: string;
  /** The computer's path of the newest picture, to know when it changed. */
  picture: string | null;
  /** "Stop what I am doing?" is up. */
  asking: boolean;

  open: () => Promise<void>;
  /** Opens the mic again on the same session, after the app was in the background. */
  resume: () => Promise<void>;
  pause: () => Promise<void>;
  say: (text: string) => Promise<void>;
  stop: () => Promise<void>;
  look: (fresh: boolean) => Promise<void>;
  /** Back or End. While something runs it asks first. */
  leave: () => void;
  keepOpen: () => void;
  close: (stop: boolean) => Promise<void>;
}

const blank = {
  refusal: null,
  chat: null,
  said: "",
  steps: [],
  answer: "",
  note: null,
  error: null,
  working: false,
  view: null,
  rings: [],
  app: "",
  picture: null,
  asking: false,
} satisfies Partial<Control>;

/** Counts the looks, so an older answer does not take the place of a newer one. */
let looks = 0;
/** Counts the openings, so an older reply to one does not count. */
let opening = 0;
/** Counts the sessions, so what a closed one still streams does not write into the next one. */
let session = 0;
/** The reply under way is the live model's, which says its own words. */
let saidByLive = false;

export const useControl = create<Control>()((set, get) => ({
  status: "opening",
  speak: false,
  ...blank,

  open: async () => {
    const mine = ++opening;
    // Coming back to a session keeps what is on the screen.
    const back = get().status === "ready" || get().status === "lost";
    set((s) => ({ status: back ? s.status : "opening", refusal: null, error: null }));
    try {
      const reply = await link.call<{ ready: boolean; title?: string; text?: string; conversation_id?: string; speak?: boolean }>(
        "control_open",
      );
      if (mine !== opening) return;
      if (!reply.ready) {
        set(() => ({ status: "refused", refusal: { title: reply.title ?? "I can't yet", text: reply.text ?? "" } }));
        return;
      }
      const chat = reply.conversation_id ?? null;
      // Another chat means another session: what the screen showed is over.
      const fresh = chat !== get().chat ? blank : {};
      if (chat !== get().chat) session++;
      set(() => ({ ...fresh, status: "ready", chat, speak: !!reply.speak }));
      useStore.setState({ active: chat });
      await listen();
    } catch (e) {
      if (mine !== opening) return;
      // A session that was lost is looked for again; a first try says why it did not work.
      if (back) set(() => ({ status: "lost" }));
      else set(() => ({ status: "refused", refusal: { title: "I can't reach it", text: link.words(e) } }));
    }
  },

  resume: async () => {
    const { status } = get();
    if ((status === "ready" || status === "lost") && !controlSession()?.live) await get().open();
  },

  pause: async () => {
    await closeControlMic();
  },

  say: async (text) => {
    const words = text.trim();
    const { chat, working } = get();
    if (!words || !chat) return;
    const mine = session;
    const events = (raw: unknown) => {
      const event = readEvent(raw);
      if (event && mine === session) onControlEvent(chat, event);
    };
    // `VC-19`: the live model hears the words itself and what it does comes on the mic stream. The
    // computer still reads them here, for "stop" and a spoken no.
    if (useVoiceStore.getState().live === true) {
      set(() => ({ said: words, note: null, error: null }));
      try {
        await link.stream("control_say", { text: words }, events);
      } catch (e) {
        if (mine === session) set(() => ({ error: link.words(e) }));
      }
      return;
    }
    // While something runs, the words go into it: its answer keeps coming on the first stream.
    const steering = working;
    set(() =>
      steering
        ? { said: words, note: null, error: null, rings: [] }
        : { said: words, steps: [], answer: "", note: null, error: null, rings: [], working: true },
    );
    try {
      await link.stream("control_say", { text: words }, events);
    } catch (e) {
      if (mine !== session) return;
      if (link.words(e) === ENDED_HERE) endedAtComputer(ENDED_HERE);
      else set(() => ({ error: link.words(e) }));
    }
    if (mine !== session || steering) return;
    set(() => ({ working: false }));
    await get().look(true);
    const answer = shownAnswer(get().answer);
    if (get().speak && answer && answer !== NOT_FOR_ME_SHOWN) controlSession()?.speakAnswer(answer);
  },

  stop: async () => {
    try {
      await link.call("stop");
    } catch (e) {
      set(() => ({ error: link.words(e) }));
    }
  },

  look: async (fresh) => {
    if (get().status !== "ready") return;
    const mine = ++looks;
    try {
      const view = await link.call<Partial<WindowView>>("control_view", { fresh });
      if (mine !== looks || !view.picture) return;
      set(() => ({ view: { ...(view as WindowView), at: Date.now() } }));
    } catch {
      // The picture stays as it was.
    }
  },

  leave: () => {
    if (get().working) set(() => ({ asking: true }));
    else void get().close(false);
  },

  keepOpen: () => set(() => ({ asking: false })),

  close: async (stop) => {
    const chat = get().chat;
    const wasOpen = get().status === "ready" || get().status === "lost";
    opening++;
    session++;
    looks++;
    set(() => ({ ...blank, status: "opening" }));
    useStore.getState().showChats();
    await closeControlMic();
    if (!wasOpen) return;
    try {
      if (stop) await link.call("stop");
      await link.call("control_close");
    } catch {
      /* the computer closes it by itself after a while */
    }
    if (chat) useStore.setState((s) => ({ questions: s.questions.filter((q) => q.conversationId !== chat) }));
    void useStore.getState().refresh();
  },
}));

async function listen(): Promise<void> {
  try {
    await openControlMic(
      {
        said: (text) => useControl.getState().say(text),
        // The last answer stays until the person speaks again. A ring goes as they start.
        speechStarted: () => useControl.setState({ rings: [] }),
        stop: () => void useControl.getState().stop(),
        ended: endedAtComputer,
        turn: onLiveEvent,
      },
      () => {
        if (useControl.getState().status === "ready") useControl.setState({ status: "lost" });
      },
    );
  } catch (e) {
    setVoiceUi({ error: link.words(e) });
  }
}

function endedAtComputer(why: string) {
  opening++;
  session++;
  void closeControlMic();
  useControl.setState({ status: "ended", refusal: { title: "Ended", text: why }, working: false, asking: false });
}

const NOT_FOR_ME = /^\(not for me\)\.?$/i;
const NOT_FOR_ME_SHOWN = "I took that as not for me.";

/** My answer as the screen shows it. */
export function shownAnswer(answer: string): string {
  const text = answer.trim();
  return NOT_FOR_ME.test(text) ? NOT_FOR_ME_SHOWN : text;
}

/** `VC-19`: one event of the live model, or of a run it started. These come on the mic stream. */
export function onLiveEvent(raw: unknown) {
  const { chat, status } = useControl.getState();
  if (!chat || status !== "ready") return;
  const event = readEvent(raw);
  if (!event) return;
  if (event.type === "turn_saved") {
    saidByLive = (raw as { live?: boolean }).live === true;
    useControl.setState({ steps: [], answer: "", note: null, error: null, working: true });
    return;
  }
  if (event.type !== "turn_finalized") {
    onControlEvent(chat, event);
    return;
  }
  useControl.setState({ working: false, asking: false });
  void useControl.getState().look(true);
  const answer = shownAnswer(useControl.getState().answer);
  // The live model has said its own words; a run's answer is said here.
  if (!saidByLive && useControl.getState().speak && answer && answer !== NOT_FOR_ME_SHOWN) {
    controlSession()?.speakAnswer(answer);
  }
}

/** One event of what the words started. */
export function onControlEvent(chat: string, event: PhoneEvent) {
  // Questions and their answers are kept where the chat keeps them.
  onTurnEvent(chat, event);
  const set = useControl.setState;
  switch (event.type) {
    case "step_start": {
      const step = { id: event.id, text: `${event.verb} ${event.target}`.trim(), done: false };
      // What was said before a step led up to it. The answer is what comes after the last one.
      set((s) => ({ steps: [...s.steps, step].slice(-3), answer: "" }));
      return;
    }
    case "step_done":
      set((s) => ({ steps: s.steps.map((x) => (x.id === event.id ? { ...x, done: true } : x)) }));
      return;
    case "token":
      set((s) => ({ answer: s.answer + event.text }));
      return;
    case "desktop": {
      const changed = event.picture !== useControl.getState().picture;
      set(() => ({ app: event.app, picture: event.picture }));
      if (changed && event.picture) void useControl.getState().look(false);
      return;
    }
    case "point":
      set(() => ({ rings: event.items }));
      // The picture they go on may be new.
      void useControl.getState().look(false);
      return;
    case "permission":
    case "question":
      // The picture goes under the card, to outline what it is about.
      void useControl.getState().look(false);
      return;
    case "question_gone":
      dropQuestion(event.id);
      return;
    case "error":
      set(() => ({ error: event.message }));
      return;
    case "stopped":
      set(() => ({ note: "Stopped.", answer: "" }));
      return;
    case "steered":
      set(() => ({ note: "Added to what I am doing now." }));
      return;
    case "remote_notice":
      set(() => ({ note: event.text }));
      return;
    default:
      return;
  }
}
