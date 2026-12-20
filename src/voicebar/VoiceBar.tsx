import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { VoiceRing } from "voice-ring";
import * as api from "../lib/api";
import { VoiceAudio } from "../lib/voice/audio";
import { liveApi } from "../lib/voice/liveApi";
import { VoiceSession } from "../lib/voice/session";
import { useVoiceStore } from "../lib/voice/voiceStore";
import { CloseIcon, MicIcon, MicOffIcon } from "../components/Icons/Icons";
import { ringForFloor } from "../components/Voice/ringState";
import { AT_REST, barView, CLICK_PLEASE, fold, spokenAnswer, type Action, type Hearing, type Trouble } from "./barState";
import "./VoiceBar.css";

/** How loud the person is, 0 to 1, as in voice mode. The ring asks every frame. */
const level = () => Math.min(1, useVoiceStore.getState().input * 6);

/** A refused command gives `{kind, text}`; anything else is one plain line. */
function troubleFrom(e: unknown): Trouble {
  if (e && typeof e === "object" && "kind" in e && "text" in e) return e as Trouble;
  return { kind: "other", text: typeof e === "string" ? e : "That did not work. Say it again." };
}

/** What still has to be downloaded before I can hear, or null. */
async function missingHearing(): Promise<{ id: string; size: string } | null> {
  const [status, settings, catalog] = await Promise.all([api.voiceStatus(), api.voiceSettings(), api.voiceCatalog()]);
  if (status.hearing) return null;
  const id = settings.hearing_model;
  return { id, size: catalog.hearing.find((h) => h.id === id)?.size_label ?? "" };
}

/**
 * The voice control bar (`VC-UI-1`, `VC-UI-2`): what I hear on the first line, what I do on the
 * second. It is a window of its own that never has the keyboard, so everything here is a click.
 */
export default function VoiceBar() {
  const floor = useVoiceStore((s) => s.floor);
  const muted = useVoiceStore((s) => s.muted);
  const live = useVoiceStore((s) => s.live);
  const liveText = useVoiceStore((s) => s.liveText);
  const user = useVoiceStore((s) => s.user);
  const deaf = useVoiceStore((s) => s.error);
  const problem = useVoiceStore((s) => s.problem);
  const [work, setWork] = useState(AT_REST);
  const [trouble, setTrouble] = useState<Trouble | null>(null);
  const [hearing, setHearing] = useState<Hearing>(null);
  const [closing, setClosing] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const speak = useRef(false);
  // A phone has the session: the bar shows what it does and has no mic (`VC-UI-12`).
  const [from, setFrom] = useState<api.VoiceControlFrom | null>(null);
  const phone = useRef<api.VoiceControlFrom | null>(null);
  const [mode, setMode] = useState<"light" | "dark">(
    document.documentElement.getAttribute("data-mode") === "dark" ? "dark" : "light"
  );

  function paint(next: "light" | "dark") {
    document.documentElement.setAttribute("data-mode", next);
    setMode(next);
  }

  function stop() {
    setWork((w) => ({ ...w, stopped: true }));
    void api.voiceControlStop();
  }

  const session = useMemo(() => {
    // One sentence after the other, so a later one cannot overtake an earlier one.
    let last = Promise.resolve();
    const say = async (text: string) => {
      setTrouble(null);
      try {
        const came = await api.voiceControlSay(text);
        if (came === "stopped") setWork((w) => ({ ...w, stopped: true }));
        setNote(came === "needs-click" ? CLICK_PLEASE : null);
      } catch (e) {
        setTrouble(troubleFrom(e));
      }
    };
    return new VoiceSession({
      api: { ...liveApi, start: (onEvent) => api.voiceStart(onEvent, undefined, true) },
      makeAudio: (events) => new VoiceAudio(events),
      control: {
        said: (text) => (last = last.then(() => say(text))),
        // The last answer stays until the person speaks again.
        speechStarted: () => setWork((w) => (w.working ? w : AT_REST)),
        stop,
      },
    });
  }, []);

  async function listen() {
    try {
      const missing = await missingHearing();
      setHearing(missing && { kind: "missing", size: missing.size });
      if (!missing) await session.start();
    } catch (e) {
      // The session says what is wrong itself, in the voice state.
      if (!useVoiceStore.getState().error) setTrouble(troubleFrom(e));
    }
  }

  async function download() {
    setHearing({ kind: "downloading", percent: null });
    try {
      const missing = await missingHearing();
      if (missing) {
        await api.voiceDownload("hearing", missing.id, (p) =>
          setHearing({ kind: "downloading", percent: p.total ? Math.round((p.received / p.total) * 100) : null })
        );
      }
      await listen();
    } catch (e) {
      setHearing(null);
      useVoiceStore.setState({ error: typeof e === "string" ? e : "The download did not work." });
    }
  }

  // What the listeners below need to know now, not when they were registered.
  const now = useRef({ working: false, closing: false });
  now.current = { working: work.working, closing };
  const close = () => void api.voiceControlClose();
  const askToClose = () => {
    if (now.current.working && !now.current.closing) setClosing(true);
    else close();
  };

  /** Whose session the bar shows. When it becomes the person's own, the mic opens. */
  function show(next: api.VoiceControlFrom | null) {
    const was = phone.current;
    phone.current = next;
    setFrom(next);
    if (was && !next) {
      setWork(AT_REST);
      void listen();
    }
  }

  useEffect(() => {
    const stopTurns = api.listenAppEvent<api.RemoteTurnEvent>("poiesis-remote-turn", ({ control, conversation_id, event, live }) => {
      if (!control && conversation_id !== phone.current?.chat) return;
      setWork((w) => ({ ...fold(w, event), live: !!live }));
      // The words are dealt with. The first line is for the next ones.
      if (event.type === "turn_finalized" && useVoiceStore.getState().floor !== "user_speaking") {
        useVoiceStore.setState({ user: "", liveText: "" });
      }
    });
    type Told = { mode: "light" | "dark"; ask_close: boolean; from?: api.VoiceControlFrom | null };
    const stopState = api.listenAppEvent<Told>("poiesis-voice-control", (e) => {
      paint(e.mode);
      show(e.from ?? null);
      // The shortcut was pressed while I work. Pressed again, it means yes.
      if (e.ask_close) askToClose();
    });
    api
      .voiceControlState()
      .then((s) => {
        paint(s.mode);
        speak.current = s.speak;
        setTrouble((t) => t ?? s.problem);
        if (s.from) show(s.from);
        else void listen();
      })
      .catch(() => void listen());
    return () => {
      stopTurns();
      stopState();
      void session.stop();
    };
  }, []);

  // `VC-UI-3`: the finished answer is also said, unless the person is speaking.
  const worked = useRef(false);
  useEffect(() => {
    const ended = worked.current && !work.working;
    worked.current = work.working;
    if (!ended || !speak.current || useVoiceStore.getState().floor === "user_speaking") return;
    const answer = spokenAnswer(work);
    if (answer) session.speakAnswer(answer);
  }, [work.working]);

  // The line beside the buttons belongs to the question it was said about.
  const open = work.questions[0]?.id;
  useEffect(() => setNote(null), [open]);

  // The work ended while the bar asked: there is nothing left to stop.
  useEffect(() => {
    if (closing && !work.working) close();
  }, [closing, work.working]);

  const view = barView({
    floor,
    muted,
    user,
    work,
    trouble: trouble ?? (problem ? { kind: "other", text: problem } : null),
    hearing,
    deaf,
    closing,
    note,
    from,
    live,
    liveText,
  });

  const simple: Record<Extract<Action, string>, () => void> = {
    download: () => void download(),
    models: () => void api.voiceControlShow("models"),
    voice: () => void api.voiceControlShow("voice"),
    poiesis: () => void api.voiceControlShow("chat"),
    retry: () => {
      useVoiceStore.setState({ error: null });
      void listen();
    },
    "stop-and-close": close,
    "keep-going": () => setClosing(false),
  };

  // The question goes when the backend says it is over.
  function act(action: Action) {
    if (typeof action === "string") simple[action]();
    else if ("decision" in action) void api.voiceControlAnswer(action.permission, action.decision);
    else void api.answerQuestion(action.runId, action.question, { choices: [action.choice] });
  }

  // Two lines hold the end of most answers. The rest is in the chat.
  const second = useRef<HTMLParagraphElement>(null);
  const [cut, setCut] = useState(false);
  useLayoutEffect(() => {
    const el = second.current;
    setCut(!!el && el.scrollHeight > el.clientHeight + 1);
  }, [view.line2.text, view.question]);

  // The ring paints on a canvas, which cannot read CSS variables.
  const ink = useMemo(() => getComputedStyle(document.documentElement).getPropertyValue("--ink").trim() || undefined, [mode]);
  const listening = floor !== "off" && floor !== "starting";
  const ring = work.working ? "processing" : hearing || deaf ? "idle" : ringForFloor(floor, muted);

  return (
    <div className="voicebar" role="region" aria-label="Voice control" data-tauri-drag-region>
      {/* Decorative: the words beside it say the same thing. */}
      <VoiceRing
        type="mono"
        className="voicebar-ring"
        size={40}
        state={ring}
        level={level}
        theme={mode}
        color={ink}
        aria-hidden="true"
      />
      {view.question ? (
        <div className="voicebar-text">
          <p className="voicebar-question" role="alert">
            {view.question}
          </p>
          <div className="voicebar-actions">
            {view.actions.map((a) => (
              <button
                key={a.label}
                type="button"
                className={a.primary ? "btn-primary" : "btn-secondary"}
                title={a.label}
                onClick={() => act(a.action)}
              >
                <span>{a.label}</span>
              </button>
            ))}
            {view.note && (
              <p className="voicebar-note" role="status">
                {view.note}
              </p>
            )}
          </div>
        </div>
      ) : (
        <div className="voicebar-text">
          <p className={`voicebar-heard${view.line1.quiet ? " is-quiet" : ""}`}>
            <span>{view.line1.text}</span>
          </p>
          <p ref={second} className={`voicebar-doing is-${view.line2.tone}`} role="status" aria-live="polite">
            {view.line2.tone === "working" ? <span className="live-words">{view.line2.text}</span> : view.line2.text}
          </p>
        </div>
      )}
      <div className="voicebar-side">
        <div className="voicebar-icons">
          <button
            type="button"
            className="voicebar-icon"
            hidden={!!from}
            disabled={!listening}
            aria-pressed={muted}
            aria-label={muted ? "Turn the microphone on" : "Turn the microphone off"}
            title={muted ? "Turn the microphone on" : "Turn the microphone off"}
            onClick={() => session.setMuted(!muted)}
          >
            {muted || !listening ? <MicOffIcon size={16} /> : <MicIcon size={16} />}
            {listening && !muted && <span className="voicebar-live" aria-hidden="true" />}
          </button>
          <button type="button" className="voicebar-icon" aria-label="Close" title="Close" onClick={askToClose}>
            <CloseIcon size={16} />
          </button>
        </div>
        {view.stop ? (
          <button type="button" className="btn-secondary voicebar-stop" onClick={stop}>
            Stop
          </button>
        ) : (
          cut &&
          view.line2.tone === "answer" && (
            <button type="button" className="btn-text" onClick={simple.poiesis}>
              Open chat
            </button>
          )
        )}
      </div>
    </div>
  );
}
