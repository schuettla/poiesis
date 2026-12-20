import { useEffect, useState } from "react";
import * as api from "../../lib/api";
import { useAppStore } from "../../lib/store";
import ContextDialog from "./ContextDialog";
import ContextSources from "./ContextSources";

/**
 * The shared "what I'm working from" dialog (WHY-1/3): every entry point
 * (composer menu, `/why`, the Self row) opens the same one through
 * `contextPanelTarget`, so there is exactly one place this ever renders from.
 * How full the window is has a dialog of its own (`ContextUsageDialog`).
 */
export default function ContextPanel() {
  const target = useAppStore((s) => s.contextPanelTarget);
  const close = useAppStore((s) => s.closeContextPanel);
  const setView = useAppStore((s) => s.setView);
  const expert = useAppStore((s) => s.expert);
  const [manifest, setManifest] = useState<api.ContextManifest | null>(null);

  useEffect(() => {
    if (!target) return;
    let cancelled = false;
    setManifest(null);
    api
      .contextManifest(target.conversationId, target.messageId)
      .then((m) => {
        if (!cancelled) setManifest(m);
      })
      .catch(() => {
        if (!cancelled) setManifest({ recorded: false, layers: [] });
      });
    return () => {
      cancelled = true;
    };
  }, [target]);

  if (!target) return null;
  const past = !!target.messageId;

  return (
    <ContextDialog
      title="What I'm working from"
      about={past ? "What shaped my last answer" : "What shapes my next answer in this chat"}
      onClose={close}
    >
      {manifest?.recorded ? (
        <ContextSources
          layers={manifest.layers}
          past={past}
          expert={expert}
          onEdit={(view) => {
            close();
            setView(view);
          }}
        />
      ) : (
        <p className="context-panel-empty">{manifest ? "I didn't record this one." : "Reading…"}</p>
      )}
    </ContextDialog>
  );
}
