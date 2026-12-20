import { listen } from "@tauri-apps/api/event";
import { useEffect, useState } from "react";

import { voiceControlPoints, type VoicePoints } from "../lib/api";
import "./VoicePoint.css";

/** A ring in the window's own pixels. The computer says it in screen pixels. */
export function place(ring: VoicePoints["items"][number], scale: number) {
  const css = (n: number) => n / (scale || 1);
  return { left: css(ring.x), top: css(ring.y), width: css(ring.w), height: css(ring.h) };
}

/**
 * Show me how (VC-12): a ring around each control I point at, over the whole monitor. Every click goes through
 * the window, so it only draws.
 */
export default function VoicePoint() {
  const [points, setPoints] = useState<VoicePoints | null>(null);

  useEffect(() => {
    const load = () =>
      void voiceControlPoints().then((next) => {
        if (next) document.documentElement.dataset.mode = next.mode;
        setPoints(next);
      });
    load();
    const unlisten = listen("poiesis-voice-point", load);
    return () => void unlisten.then((off) => off());
  }, []);

  if (!points) return null;
  // The label sits below its ring, and above it at the bottom of the screen.
  const low = window.innerHeight - 56;
  return (
    <>
      {points.items.map((ring, i) => {
        const at = place(ring, points.scale);
        return (
          <div key={i} className={`voicepoint-ring${at.top + at.height > low ? " is-low" : ""}`} style={at}>
            <span className="voicepoint-label">
              {points.items.length > 1 && <span className="voicepoint-number">{i + 1}</span>}
              {ring.label}
            </span>
          </div>
        );
      })}
    </>
  );
}
