import { useState } from "react";
import type { WindowView } from "../control";
import { when } from "../screens/Chats";
import type { Approval, Box, Ring } from "../types";

/** The control a question is about, as parts of the picture, when the question was asked about this picture. */
export function markOf(view: WindowView, card: Approval | undefined): Record<keyof Box, string> | null {
  const window = card?.window;
  if (!window?.mark || window.width !== view.width || window.height !== view.height) return null;
  const { x, y, w, h } = window.mark;
  const part = (n: number, of: number) => `${(n / of) * 100}%`;
  return { x: part(x, view.width), y: part(y, view.height), w: part(w, view.width), h: part(h, view.height) };
}

/**
 * The window on the computer, as a picture (VC-16). A tap shows its real size, where a finger moves it; a tap
 * again shows all of it. It never gets higher than its frame, so what is under it does not jump.
 */
export default function DesktopView({
  view,
  card,
  rings = [],
  onLook,
}: {
  view: WindowView;
  card?: Approval;
  rings?: Ring[];
  onLook: () => void;
}) {
  const [real, setReal] = useState(false);
  const mark = markOf(view, card);
  return (
    <figure className="desktop-view">
      <button
        className={`desktop-frame${real ? " is-real" : ""}`}
        aria-label={real ? "Show the whole window" : "Show the window at its real size"}
        onClick={() => setReal(!real)}
      >
        <span className="desktop-picture">
          <img src={view.picture} alt={`${view.app}: ${view.title}`} />
          {mark && (
            <span className="desktop-mark" style={{ left: mark.x, top: mark.y, width: mark.w, height: mark.h }} aria-hidden />
          )}
          {rings.map((r, i) => {
            const part = (n: number) => `${n * 100}%`;
            return (
              <span
                key={i}
                // Near the bottom the words go above the ring.
                className={`desktop-mark is-ring${r.y + r.h > 0.8 ? " is-low" : ""}`}
                style={{ left: part(r.x), top: part(r.y), width: part(r.w), height: part(r.h) }}
              >
                <span className="desktop-ring-label">{rings.length > 1 ? `${i + 1}. ${r.label}` : r.label}</span>
              </span>
            );
          })}
        </span>
      </button>
      <figcaption>
        <span className="desktop-title">
          {view.title || view.app}, {when(view.at)}
        </span>
        <button className="btn btn-ghost btn-sm desktop-look" onClick={onLook}>
          Look again
        </button>
      </figcaption>
    </figure>
  );
}
