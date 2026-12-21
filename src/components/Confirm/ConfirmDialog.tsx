import { useEffect, useRef, type ReactNode } from "react";
import "./Confirm.css";

/**
 * A small, in-app confirmation for destructive actions. Native `confirm()` is
 * unreliable inside the Tauri webview and looks nothing like the rest of the
 * app, so deletions ask here instead — same paper, same ink, same edges.
 */
export default function ConfirmDialog({
  title,
  body,
  confirmLabel = "Delete",
  cancelLabel = "Cancel",
  onConfirm,
  onCancel,
  onDismiss,
  children,
  className,
  tone = "danger",
}: {
  title: string;
  body?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  onConfirm: () => void;
  onCancel: () => void;
  /** Escape and a click outside. Defaults to `onCancel`; a dialog whose cancel button does
   * something (such as opening a page) gives its own, so those two stay harmless. */
  onDismiss?: () => void;
  /** Extra controls between the sentence and the buttons, such as a checkbox. */
  children?: ReactNode;
  /** For a dialog with its own size. */
  className?: string;
  /** `primary` for a choice that deletes nothing of the person's. */
  tone?: "danger" | "primary";
}) {
  const confirmRef = useRef<HTMLButtonElement>(null);

  const dismiss = onDismiss ?? onCancel;
  useEffect(() => {
    confirmRef.current?.focus();
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") {
        e.preventDefault();
        dismiss();
      }
    }
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [dismiss]);

  return (
    <div className="confirm-backdrop" onClick={dismiss}>
      <div
        className={className ? `confirm-card ${className}` : "confirm-card"}
        role="alertdialog"
        aria-modal="true"
        aria-label={title}
        onClick={(e) => e.stopPropagation()}
      >
        <h2 className="confirm-title">{title}</h2>
        {body && <p className="confirm-body">{body}</p>}
        {children}
        <div className="confirm-actions">
          <button className="confirm-cancel" onClick={onCancel}>
            {cancelLabel}
          </button>
          <button
            className={tone === "primary" ? "confirm-go primary" : "confirm-go"}
            ref={confirmRef}
            onClick={onConfirm}
          >
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
