import { useState } from "react";
import * as api from "../../lib/api";
import { useAppStore } from "../../lib/store";
import { runOf } from "../../lib/runs";
import ImageByPath from "../Conversation/ImageByPath";
import { DesktopIcon } from "../Icons/Icons";

/**
 * `CU-UI-4`: the window as I last saw it, and what I did there. Shown only for a
 * chat that used the desktop.
 */
export default function DesktopPanel({ conversationId }: { conversationId: string }) {
  const session = useAppStore((s) => s.desktopSessions[conversationId]);
  const run = useAppStore((s) => runOf(s, conversationId));
  const [expanded, setExpanded] = useState(false);
  if (!session) return null;
  const app = <strong>{session.app}</strong>;

  return (
    <section className="wb-section-block wb-desktop">
      <div className="wb-section wb-desktop-head">
        <span className="wb-desktop-glyph" aria-hidden="true">
          <DesktopIcon />
        </span>
        <span className="wb-desktop-title">
          {!session.live ? (
            <>I used {app}.</>
          ) : session.reading ? (
            <>I'm reading {app}.</>
          ) : (
            <>I'm using {app}.</>
          )}
        </span>
        {session.live && run && (
          <button className="wb-desktop-stop" onClick={() => void api.stopRun(run.runId)}>
            Stop
          </button>
        )}
      </div>
      {session.title && <p className="wb-desktop-window-title">{session.title}</p>}
      {session.picture && (
        <>
          <button
            className={`wb-desktop-shot ${expanded ? "expanded" : ""}`}
            onClick={() => setExpanded((e) => !e)}
            aria-label={expanded ? "Shrink the picture" : "View the picture full size"}
          >
            <ImageByPath path={session.picture} alt={`The window of ${session.app}`} />
          </button>
          <p className="wb-desktop-seen">This is what I looked at.</p>
        </>
      )}
      {session.trail.length > 0 && <p className="wb-desktop-trail">{session.trail.join(" · ")}</p>}
    </section>
  );
}
