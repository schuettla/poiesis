/** What a live voice session tells the screen. Mirrors `VoiceEvent` in the desktop's Rust, plus `ready`, which the
 * link adds when the desktop has opened the session. */
export type VoiceEvent =
  | { type: "floor"; state: "listening" | "user_speaking" | "thinking" | "speaking" }
  /** `stop`: the words so far are a stop, so it does not wait for the pause. */
  | { type: "partial"; text: string; stop?: boolean }
  /** Voice control was ended at the computer. */
  | { type: "control_ended"; text: string }
  /** Whether the live model listens (`VC-UI-14`). */
  | { type: "live"; on: boolean }
  /** The live model's voice. */
  | { type: "live_audio"; seq: number; sample_rate: number; pcm: string }
  /** What the live model and its runs do, as a turn's events. */
  | { type: "turn"; event: unknown }
  | { type: "transcript"; text: string; language: string | null }
  | { type: "duck" }
  | { type: "unduck" }
  | { type: "yield" }
  | {
      type: "audio";
      generation: number;
      seq: number;
      sample_rate: number;
      /** 16-bit little-endian mono samples, base64. */
      pcm: string;
      /** What this piece says, as it was spoken. */
      text: string;
      /** A short spoken notice, not part of the reply. */
      notice: boolean;
    }
  | { type: "speech_done"; generation: number }
  | { type: "hint"; text: string }
  | { type: "error"; message: string };
