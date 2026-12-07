import type { VoiceOrbState } from "voice-ring";
import type { VoiceFloor } from "../../lib/voice/voiceStore";

/**
 * What the voice ring does (`VXP-1`). It reads the same floor as the line under
 * it, so the two cannot disagree: it follows your voice while you have the
 * floor, Poiesis's while it speaks, and works while Poiesis gets ready or
 * thinks. A muted mic leaves it resting, unless Poiesis is busy with an answer.
 */
export function ringForFloor(floor: VoiceFloor, muted = false): VoiceOrbState {
  switch (floor) {
    case "off":
    case "starting":
    case "thinking":
      return "processing";
    case "speaking":
      return "speaking";
    default:
      return muted ? "idle" : "listening";
  }
}
