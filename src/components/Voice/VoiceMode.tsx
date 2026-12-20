import { useEffect, useMemo, useState } from "react";
import { VoiceRing } from "voice-ring";
import { voiceDownload } from "../../lib/api";
import { activityFor, activitySummary, ACTIVITY_SHOWN, type ActivityRow } from "../../lib/voice/activity";
import {
  BAR_HAS_MIC,
  closeVoiceBar,
  hideVoiceSurface,
  leaveVoice,
  openVoice,
  voiceNeeds,
  voiceSession,
  type VoiceNeeds,
} from "../../lib/voice/controller";
import { useVoiceStore } from "../../lib/voice/voiceStore";
import { useAppStore } from "../../lib/store";
import { MicIcon, MicOffIcon } from "../Icons/Icons";
import { ringForFloor } from "./ringState";
import "./VoiceMode.css";

type Setup = { kind: "needed"; needs: VoiceNeeds } | { kind: "downloading"; percent: number | null } | null;

/** Drawn size of the ring, CSS px. */
const RING_SIZE = 240;

/** How loud whoever has the floor is, 0 to 1. The ring asks every frame, so a
 * level arriving twenty times a second renders nothing. */
function floorLevel(): number {
  const s = useVoiceStore.getState();
  return Math.min(1, (s.floor === "speaking" ? s.output : s.input) * 6);
}

/** The line under the ring: who has the floor, in plain words (VXP-1, VXP-6). */
function stateLine(floor: string, step: string | null, muted: boolean): string {
  if (muted) return "Mic is muted";
  switch (floor) {
    case "starting":
      return "Getting ready";
    case "user_speaking":
    case "listening":
      return "Listening";
    case "thinking":
      return step ?? "Thinking";
    default:
      return "";
  }
}

/** What Poiesis did for this answer: tools it used and agents it started. The
 * chat's timeline is hidden behind the voice surface, so this is where the
 * user sees that work happened, and that some of it failed. */
function VoiceActivity({ rows }: { rows: ActivityRow[] }) {
  const hidden = Math.max(0, rows.length - ACTIVITY_SHOWN);
  const shown = rows.slice(hidden);
  return (
    <div className="voice-activity" role="status" aria-label={activitySummary(rows)}>
      {hidden > 0 && <p className="voice-activity-more">{hidden} earlier</p>}
      <ul>
        {shown.map((r) => (
          <li key={r.id} className={`voice-activity-row is-${r.state}`}>
            <span className="voice-activity-mark" aria-hidden="true" />
            <span className="voice-activity-label">{r.label}</span>
            {r.state === "error" && <span className="voice-activity-detail">{r.detail ?? "did not work"}</span>}
            {r.state === "stopped" && <span className="voice-activity-detail">stopped</span>}
            {r.state === "done" && r.detail && <span className="voice-activity-detail">{r.detail}</span>}
          </li>
        ))}
      </ul>
    </div>
  );
}

/**
 * The voice conversation (`VOC-UI-3`): the ring is the face, the words are
 * captions, and the bar below holds what you may need to do. It covers the
 * conversation pane only, so the rail and top bar still say where you are.
 */
export default function VoiceMode() {
  const floor = useVoiceStore((s) => s.floor);
  const muted = useVoiceStore((s) => s.muted);
  const user = useVoiceStore((s) => s.user);
  const reply = useVoiceStore((s) => s.reply);
  const hint = useVoiceStore((s) => s.hint);
  const error = useVoiceStore((s) => s.error);
  const [setup, setSetup] = useState<Setup>(null);
  // The ring paints on a canvas, which cannot read CSS variables, so the ink
  // is read from the tokens each time the mode changes.
  const mode = useAppStore((s) => s.mode);
  const ink = useMemo(() => getComputedStyle(document.documentElement).getPropertyValue("--ink").trim() || undefined, [mode]);

  // The verb of the tool step that is running, for the line under the ring.
  const step = useAppStore((s) => {
    const conv = s.conversations.find((c) => c.id === s.activeConversationId);
    const last = conv?.messages[conv.messages.length - 1];
    const running = last?.role === "assistant" ? last.steps?.find((x) => x.status === "running") : undefined;
    return running ? `${running.verb}${running.target ? ` ${running.target}` : ""}` : null;
  });
  const artifactId = useAppStore((s) => {
    const conv = s.conversations.find((c) => c.id === s.activeConversationId);
    const last = conv?.messages[conv.messages.length - 1];
    const ids = last?.role === "assistant" ? last.artifactIds : undefined;
    return ids?.length ? ids[ids.length - 1] : null;
  });
  const artifactTitle = useAppStore((s) =>
    artifactId && s.activeConversationId
      ? s.artifacts[s.activeConversationId]?.find((a) => a.id === artifactId)?.title ?? null
      : null
  );
  const problem = useVoiceStore((s) => s.problem);
  const barOpen = useAppStore((s) => s.voiceBarOpen);
  const startedAt = useVoiceStore((s) => s.startedAt);
  // What Poiesis did this turn: the last answer, if it came after voice began.
  const lastMessage = useAppStore((s) => {
    const conv = s.conversations.find((c) => c.id === s.activeConversationId);
    return conv?.messages[conv.messages.length - 1];
  });
  const subRuns = useAppStore((s) => s.subRuns);
  const activity = useMemo(() => activityFor(lastMessage, subRuns, startedAt), [lastMessage, subRuns, startedAt]);
  const openArtifact = useAppStore((s) => s.openArtifact);
  const local = useAppStore((s) => s.models.find((m) => m.id === s.selectedModelId)?.provenance !== "cloud");

  async function start() {
    const result = await openVoice();
    if (result !== "setup") return;
    const needs = await voiceNeeds().catch(() => null);
    if (needs) setSetup({ kind: "needed", needs });
  }

  useEffect(() => {
    void start();
  }, []);

  // Escape stops the speech first; a second Escape leaves (VOC-UI-9).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      const f = useVoiceStore.getState().floor;
      if (f === "speaking" || f === "thinking") voiceSession().stopSpeaking();
      else void leaveVoice();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  /** Gets what is missing, hearing first, then the voice. */
  async function download(needs: VoiceNeeds) {
    setSetup({ kind: "downloading", percent: null });
    try {
      const progress = (p: { received: number; total: number | null }) =>
        setSetup({ kind: "downloading", percent: p.total ? Math.round((p.received / p.total) * 100) : null });
      if (needs.hearingId) await voiceDownload("hearing", needs.hearingId, progress);
      if (needs.voiceModelId) await voiceDownload("voice", needs.voiceModelId, progress);
      setSetup(null);
      await start();
    } catch (e) {
      setSetup(null);
      useVoiceStore.setState({ error: typeof e === "string" ? e : "The download did not finish. Try again." });
    }
  }

  const speaking = floor === "speaking";
  const line = stateLine(floor, step, muted);
  const micOpen = floor !== "off" && floor !== "starting" && !muted;

  return (
    <div className="voice-mode" role="region" aria-label="Voice conversation">
      <div className="voice-center">
        {/* Decorative: the line below says the same thing in words. */}
        <VoiceRing
          type="mono"
          className="voice-ring"
          size={RING_SIZE}
          state={error || setup ? "idle" : ringForFloor(floor, muted)}
          level={floorLevel}
          theme={mode}
          color={ink}
          aria-hidden="true"
        />
        <p className="voice-state" role="status" aria-live="polite">
          {floor === "thinking" && !muted ? <span className="live-words">{line}</span> : line}
        </p>

        {setup ? (
          <div className="voice-note">
            {setup.kind === "needed" ? (
              <>
                <span>
                  To talk with Poiesis, it needs to download{" "}
                  {setup.needs.hearingId && setup.needs.voiceModelId
                    ? `its hearing (${setup.needs.hearingSize.toLowerCase()}) and a voice (${setup.needs.voiceSize.toLowerCase()})`
                    : setup.needs.hearingId
                      ? `its hearing (${setup.needs.hearingSize.toLowerCase()})`
                      : `a voice (${setup.needs.voiceSize.toLowerCase()})`}
                  . It stays on this computer.
                </span>
                <button className="voice-btn" onClick={() => void download(setup.needs)}>
                  Download
                </button>
              </>
            ) : (
              <span>Downloading{setup.percent !== null ? ` ${setup.percent}%` : "…"}</span>
            )}
          </div>
        ) : error ? (
          <div className="voice-note voice-note-error" role="alert">
            <span>{error}</span>
            {error === BAR_HAS_MIC && barOpen ? (
              <button className="voice-btn" onClick={() => void closeVoiceBar().then(start)}>
                Close the bar
              </button>
            ) : (
              <button className="voice-btn" onClick={() => void start()}>
                Try again
              </button>
            )}
          </div>
        ) : (
          <div className="voice-captions" aria-live="off">
            <p className={`voice-user${speaking ? " is-older" : ""}`}>{user}</p>
            <p className="voice-reply">{speaking ? reply : ""}</p>
          </div>
        )}
        {problem && !setup && !error && (
          <div className="voice-note voice-note-error" role="alert">
            <span>{problem}</span>
            <button className="voice-btn" onClick={() => useVoiceStore.setState({ problem: null })}>
              Dismiss
            </button>
          </div>
        )}
        {hint && !setup && !error && <p className="voice-hint">{hint}</p>}
        {activity.length > 0 && !setup && !error && <VoiceActivity rows={activity} />}
      </div>

      {artifactId && artifactTitle && (
        <button
          className="voice-artifact"
          onClick={() => {
            void leaveVoice();
            openArtifact(artifactId);
          }}
        >
          {artifactTitle}
        </button>
      )}

      <div className="voice-bar">
        <button
          className={`icon-btn voice-mute${muted ? " on" : ""}`}
          aria-pressed={muted}
          aria-label={muted ? "Unmute the microphone" : "Mute the microphone"}
          title={muted ? "Unmute" : "Mute"}
          onClick={() => voiceSession().setMuted(!muted)}
        >
          {muted ? <MicOffIcon size={16} /> : <MicIcon size={16} />}
        </button>
        {(speaking || floor === "thinking") && (
          <button className="voice-btn" onClick={() => voiceSession().stopSpeaking()}>
            Stop
          </button>
        )}
        <button className="voice-btn" onClick={hideVoiceSurface}>
          Show chat
        </button>
        <button className="voice-btn" onClick={() => void leaveVoice()}>
          End
        </button>
        <span className="voice-privacy">{local ? "On this device" : "Voice on this device"}</span>
        {micOpen && (
          <span className="voice-live" role="status">
            <span className="voice-live-dot" aria-hidden="true" />
            Mic on
          </span>
        )}
      </div>
    </div>
  );
}
