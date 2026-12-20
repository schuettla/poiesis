import { useEffect, useState } from "react";
import { VoiceBeam } from "voice-glow";
import { leaveVoice, openVoice, voiceSession } from "../voice/controller";
import { setVoiceUi, useVoiceStore } from "../voice/voiceStore";
import { MicIcon, MicOffIcon, StopIcon } from "./Icons";
import Mark from "./Mark";

/** Who has the floor, in one or two words. Same words as the desktop's voice surface. */
export function stateLine(floor: string, muted: boolean, live = false): string {
  if (muted) return "Mic is muted";
  switch (floor) {
    case "starting":
    case "off":
      return "Getting ready";
    case "user_speaking":
    case "listening":
      // `VC-UI-14`: so you always know who listens.
      return live ? "Live with Gemini" : "Listening";
    case "thinking":
      return "Thinking";
    case "speaking":
      return "Speaking";
    default:
      return "";
  }
}

/** The last words heard, cut from the front so the newest stay in view. */
function tail(text: string, max = 90): string {
  return text.length > max ? `... ${text.slice(-max).trimStart()}` : text;
}

/** How loud whoever has the floor is, 0 to 1. The glow asks every frame, so it needs no render of its own. */
function floorLevel(): number {
  const s = useVoiceStore.getState();
  return Math.min(1, (s.floor === "speaking" ? s.output : s.input) * 4);
}

/** The glow in the app's own ink, in place of the library's colours. It paints from real colour values, not CSS
 * variables, so they are read from the tokens, again when the phone changes between light and dark. */
function inkGlow() {
  const style = getComputedStyle(document.documentElement);
  const [ink, muted, faint] = ["--ink", "--ink-muted", "--ink-faint"].map((name) => style.getPropertyValue(name).trim());
  return {
    // Centre first, then pairs outward.
    colors: [ink, muted, muted, faint, faint, muted, muted],
    bandColors: { core: ink, above: muted, mid: muted, below: faint },
  };
}

function useInkGlow() {
  const [glow, setGlow] = useState(inkGlow);
  useEffect(() => {
    // `main.tsx` listens first, so the tokens have already changed when this runs.
    const dark = window.matchMedia?.("(prefers-color-scheme: dark)");
    const read = () => setGlow(inkGlow());
    dark?.addEventListener("change", read);
    return () => dark?.removeEventListener("change", read);
  }, []);
  return glow;
}

/** How the bar works on the voice control screen (VC-UI-10): Stop is about the work, not my voice. */
export interface ControlBar {
  working: boolean;
  stop: () => void;
  mute: (muted: boolean) => void;
  end: () => void;
  retry: () => void;
}

/**
 * Voice inside the chat: the bar takes the composer's place. What you say lands in the chat as your message, the
 * answer arrives there as text and is spoken, and questions show in the chat where you tap them. A glow along the
 * bar rises with the voice that has the floor. The bar never changes height, so nothing above it jumps.
 */
export default function VoiceBar({ control }: { control?: ControlBar }) {
  const { floor, user, muted, hint, error, problem, live } = useVoiceStore();
  const glow = useInkGlow();
  const busy = control ? control.working : floor === "thinking" || floor === "speaking";
  const end = control ? control.end : () => void leaveVoice();

  if (error) {
    return (
      <footer className="composer-dock">
        <div className="composer voice-bar" role="region" aria-label="Voice">
          <span className="voice-mark">
            <Mark state="away" size={30} />
          </span>
          <p className="voice-error" role="alert">
            {error}
          </p>
          <div className="voice-controls">
            <button className="btn btn-secondary btn-sm" onClick={end}>
              Close
            </button>
            <button className="btn btn-primary btn-sm" onClick={control ? control.retry : () => void openVoice()}>
              Try again
            </button>
          </div>
        </div>
      </footer>
    );
  }

  const note = problem ?? hint;
  return (
    <footer className="composer-dock">
      {note && (
        <button className="composer-reason voice-note" onClick={() => setVoiceUi({ problem: null, hint: null })}>
          {note}
        </button>
      )}
      <VoiceBeam
        className="voice-glow"
        level={floorLevel}
        theme="auto"
        colorVariant="mono"
        colors={glow.colors}
        bandColors={glow.bandColors}
        saturation={1}
        // Kept low, so the light stays under the words in an 84px bar.
        reach={0.8}
        bend={16}
        bandPosition={0.18}
        strength={0.75}
      >
        <div className="composer voice-bar" role="region" aria-label="Voice conversation">
          <span className="voice-mark">
            <Mark state={busy ? "working" : "resting"} size={30} />
          </span>
          <div className="voice-text">
            <p className="voice-state" aria-live="polite">
              {floor !== "off" && floor !== "starting" && !muted && <span className="voice-live-dot" aria-hidden />}
              {stateLine(floor, muted, !!control && live === true)}
            </p>
            <p className={`voice-heard${busy ? " is-older" : ""}`}>{tail(user)}</p>
          </div>
          <div className="voice-controls">
            <button
              className={`round-btn quiet${busy ? "" : " is-hidden"}`}
              aria-label={control ? "Stop what I am doing" : "Stop the answer"}
              tabIndex={busy ? 0 : -1}
              onClick={control ? control.stop : () => voiceSession().stopSpeaking()}
            >
              <StopIcon size={18} />
            </button>
            <button
              className={`round-btn quiet${muted ? " is-on" : ""}`}
              aria-pressed={muted}
              aria-label={muted ? "Unmute the microphone" : "Mute the microphone"}
              onClick={() => (control ? control.mute(!muted) : voiceSession().setMuted(!muted))}
            >
              {muted ? <MicOffIcon size={22} /> : <MicIcon size={22} />}
            </button>
            <button className="btn btn-primary btn-sm" onClick={end}>
              End
            </button>
          </div>
        </div>
      </VoiceBeam>
    </footer>
  );
}
