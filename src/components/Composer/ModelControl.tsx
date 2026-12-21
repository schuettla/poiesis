import { useEffect, useRef, useState } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { useAppStore, useSelectedModel } from "../../lib/store";
import { CHATGPT_USAGE_URL } from "../../lib/api";
import { LEVEL_EFFORT, LEVEL_NAMES, chatLevel, chatNeedsPick } from "../../lib/autoModel";
import { isMediaModel } from "../../lib/modelPrefs";
import { ModelList } from "../ModelPicker/ModelPicker";
import { ChevronIcon } from "../Icons/Icons";
import { EFFORTS, Meter, useEffort } from "./EffortPicker";
import { useContextUsage } from "./ContextMeter";
import { compactTokens as compact } from "../../lib/contextSizes";
import "../ModelPicker/ModelPicker.css";
import "./EffortPicker.css";
import "./ModelControl.css";

/** A small ring filled to how much of the window is used — drawn in CSS, since
 * it is a reading, not an icon. */
function Ring({ fill }: { fill: number }) {
  return (
    <span
      className={`mc-ring ${fill >= 0.85 ? "high" : ""}`}
      style={{ "--mc-fill": fill } as React.CSSProperties}
      aria-hidden="true"
    />
  );
}

/**
 * Which model answers, how hard it thinks, and how full its window is — one
 * control under the composer instead of three. They are all properties of the
 * answer you are about to ask for, so they open together: the model list on
 * top, thinking and context below it, nearest the trigger.
 *
 * The context ring stays silent below half (CTX-UI-1); inside the panel the
 * number is always there for whoever goes looking.
 */
export default function ModelControl({
  draft,
  effortChip,
  onEffortPick,
}: {
  draft: string;
  /** `DEF-1`: a `/effort` chip for the next message only. */
  effortChip?: string;
  onEffortPick?: () => void;
}) {
  const selected = useSelectedModel();
  const media = isMediaModel(selected);
  // `PICK-6`: a chat Auto has not chosen for yet says so. It does not change while typing.
  const auto = useAppStore((s) =>
    chatNeedsPick(s.conversations.find((c) => c.id === s.activeConversationId), s.modelPrefs, s.personas)
  );
  const name = auto && !media ? "Auto" : selected.name;
  // `PICK-7`: in a chat Auto chose for, its level sets the effort until the person sets one.
  const convId = useAppStore((s) => s.activeConversationId);
  const level = useAppStore((s) =>
    convId && !s.effortByHand.includes(convId) ? chatLevel(s.conversations.find((c) => c.id === convId)) : null
  );
  const markEffortByHand = useAppStore((s) => s.markEffortByHand);
  const autoEffort = (level && LEVEL_EFFORT[level]) || undefined;
  const { current, standing, chipped, choose } = useEffort(effortChip ?? autoEffort, () => {
    onEffortPick?.();
    if (autoEffort && convId) markEffortByHand(convId);
  });
  const byAuto = !!chipped && !effortChip && !!autoEffort;
  const usage = useContextUsage(draft);
  const loadSizes = useAppStore((s) => s.loadContextSizes);
  const openContextUsage = useAppStore((s) => s.openContextUsage);
  useEffect(() => {
    if (convId) void loadSizes(convId);
  }, [convId, loadSizes]);
  // The window, and what goes with every message, depend on the model, on whether it is
  // loaded, and on what it was set to.
  const previewContext = useAppStore((s) => s.previewContext);
  const refreshBudget = useAppStore((s) => s.refreshContextBudget);
  const toolsOn = useAppStore((s) => s.toolsEnabled);
  const runsWith = useAppStore((s) => {
    const m = s.models.find((x) => x.id === s.selectedModelId);
    return [s.selectedModelId, s.loadedModelId, m?.window, m?.ctxSize, m?.tier].join("|");
  });
  useEffect(() => {
    void refreshBudget();
    if (convId) void previewContext(convId);
  }, [convId, runsWith, toolsOn, previewContext, refreshBudget]);
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    function onDoc(e: MouseEvent) {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    }
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") setOpen(false);
    }
    document.addEventListener("mousedown", onDoc);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDoc);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const showRing = !!usage && usage.fill >= 0.5;
  // `CGP-UI-3`: OpenAI asks that a plan in use says so, with a way to see and cap it. Auto has not
  // chosen yet while the trigger says "Auto"; once it has, the chat's model is the one shown.
  const onPlan = !media && !auto && selected.provider === "chatgpt";
  const effortLabel = `${current.label}${byAuto ? " (set by Auto)" : chipped ? " (just this message)" : ""}`;

  return (
    <div className="model-control" ref={ref}>
      <button
        className="mc-trigger"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={`Model: ${name}${media ? "" : `, ${effortLabel}`}${showRing ? `, context ${usage!.label}` : ""}`}
        title={[
          `Model: ${name}`,
          media ? null : `Effort: ${effortLabel}`,
          usage ? `Context: ${usage.label}` : null,
          onPlan ? "Using ChatGPT plan" : null,
        ]
          .filter(Boolean)
          .join("\n")}
        onClick={() => setOpen((o) => !o)}
      >
        {showRing && <Ring fill={usage!.fill} />}
        {name === selected.name ? (
          <span className={`provenance-dot ${selected.provenance}`} aria-hidden="true" />
        ) : (
          <span className="auto-glyph" aria-hidden="true">
            ✦
          </span>
        )}
        <span className="mc-model">{name}</span>
        {!media && (
          <span className="mc-effort">
            {current.label}
            {chipped && <span className="effort-once"> ·</span>}
          </span>
        )}
        <span className="caret" aria-hidden="true">
          <ChevronIcon dir="up" size={10} strokeWidth={1.8} />
        </span>
      </button>

      {open && (
        <div className="mc-panel" role="dialog" aria-label="Model, effort and context">
          <div className="mc-list" role="listbox" aria-label="Choose a model">
            <ModelList onDone={() => setOpen(false)} auto />
          </div>

          {/* Hidden for an image or video model: there is nothing to think about. */}
          {!media && (
            <div className="mc-section">
              <div className="mc-section-head">
                <span>Effort</span>
                <span className="mc-section-hint">
                  {byAuto && level
                    ? `Set by Auto for ${LEVEL_NAMES[level]} · your default ${standing.label.toLowerCase()}`
                    : chipped
                      ? `Just this message · default ${standing.label.toLowerCase()}`
                      : current.hint}
                </span>
              </div>
              <div className="mc-efforts" role="radiogroup" aria-label="Effort">
                {EFFORTS.map((e) => (
                  <button
                    key={e.value}
                    className={`mc-effort-opt ${e.value === current.value ? "selected" : ""}`}
                    role="radio"
                    aria-checked={e.value === current.value}
                    title={`${e.label}. ${e.hint}`}
                    onClick={() => choose(e)}
                  >
                    <Meter bars={e.bars} />
                    <span>{e.label}</span>
                  </button>
                ))}
              </div>
            </div>
          )}

          {onPlan && (
            <div className="mc-section">
              <div className="mc-section-head">
                <span>Using ChatGPT plan</span>
                <button className="link-button mc-section-hint" onClick={() => openUrl(CHATGPT_USAGE_URL)}>
                  Manage usage ↗
                </button>
              </div>
            </div>
          )}

          {usage && (
            <div className="mc-section mc-context-section">
              <button
                className="mc-context"
                title={`${usage.label}\nShow what takes the room`}
                onClick={() => {
                  setOpen(false);
                  if (convId) openContextUsage(convId);
                }}
              >
                <div className="mc-section-head">
                  <span>Context</span>
                  <span className="mc-section-hint">
                    ~{compact(usage.used)} / {compact(usage.budget)} tokens
                    <ChevronIcon dir="right" size={10} strokeWidth={1.8} />
                  </span>
                </div>
                <div className="mc-bar">
                  <div
                    className={`mc-bar-fill ${usage.fill >= 0.85 ? "high" : ""}`}
                    style={{ width: `${Math.max(1, Math.round(usage.fill * 100))}%` }}
                  />
                </div>
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
