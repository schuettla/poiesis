import { useMicOpen, leaveVoice, closeVoiceBar } from "../../lib/voice/controller";
import { useAppStore } from "../../lib/store";
import { MicIcon } from "../Icons/Icons";

/** Shown in the top bar whenever the voice conversation has the mic open, even
 * when its surface is hidden (`VOC-UI-10`, `VXP-3`), and while the voice control bar
 * is open (`VC-UI-7`). Pressing it closes the mic. */
export default function MicIndicator() {
  const open = useMicOpen();
  const bar = useAppStore((s) => s.voiceBarOpen);
  if (!open && !bar) return null;
  return (
    <button
      className="sidebar-toggle voice-mic-open"
      onClick={() => void (bar ? closeVoiceBar() : leaveVoice())}
      aria-label={`The microphone is on. ${bar ? "Close voice control" : "End the voice conversation"}`}
      title={`Listening. Click to ${bar ? "close voice control" : "end the voice conversation"}.`}
    >
      <MicIcon size={16} />
      <span className="voice-mic-dot" aria-hidden="true" />
    </button>
  );
}
