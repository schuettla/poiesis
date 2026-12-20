import { useEffect, useState } from "react";
import type { AnswerContext, ContextPreview } from "../../lib/api";
import { useAppStore } from "../../lib/store";
import { historyOf } from "../../lib/contextSizes";
import ContextDialog from "./ContextDialog";
import ContextUsageView from "./ContextUsageView";

const NONE: AnswerContext[] = [];

/** How full the model's window is in a chat, and what takes the room. Opened from the
 * context row under the composer and by `/context`. It counts what the next message would
 * send, so any chat can be looked at, also one that has not run for a while. */
export default function ContextUsageDialog() {
  const conversationId = useAppStore((s) => s.contextUsageId);
  const close = useAppStore((s) => s.closeContextUsage);
  const conversation = useAppStore((s) => s.conversations.find((c) => c.id === s.contextUsageId));
  const recorded = useAppStore((s) => (s.contextUsageId ? s.contextSizes[s.contextUsageId] : undefined)) ?? NONE;
  const model = useAppStore((s) => s.models.find((m) => m.id === s.selectedModelId) ?? s.models[0]);
  const load = useAppStore((s) => s.loadContextSizes);
  const previewContext = useAppStore((s) => s.previewContext);
  // `undefined` while counting.
  const [preview, setPreview] = useState<ContextPreview | null | undefined>(undefined);

  useEffect(() => {
    if (!conversationId) return;
    let cancelled = false;
    setPreview(undefined);
    void load(conversationId);
    void previewContext(conversationId).then((p) => {
      if (!cancelled) setPreview(p);
    });
    return () => {
      cancelled = true;
    };
  }, [conversationId, load, previewContext]);

  if (!conversationId) return null;

  const now: AnswerContext | undefined = preview ? { ...preview, message_id: "" } : undefined;

  return (
    <ContextDialog
      title="Context"
      about={
        <>
          {model && <span className={`provenance-dot ${model.provenance}`} aria-hidden="true" />}
          What the next message sends{model ? ` to ${model.name}` : ""}
        </>
      }
      onClose={close}
    >
      {preview && now ? (
        <ContextUsageView
          now={now}
          items={preview.items}
          leftOut={preview.left_out}
          answers={historyOf(conversation?.messages ?? [], recorded, now)}
        />
      ) : (
        <p className="context-panel-empty">
          {preview === undefined ? "Counting…" : "I couldn't read this chat's context."}
        </p>
      )}
    </ContextDialog>
  );
}
