import { useEffect, type ReactNode } from "react";
import { CloseIcon } from "../Icons/Icons";
import "./Context.css";

/** The card the two context dialogs share: one size, a title, a line saying what is being
 * looked at, and a body of its own. Escape, the X and the backdrop close it. */
export default function ContextDialog({
  title,
  about,
  onClose,
  children,
}: {
  title: string;
  about: ReactNode;
  onClose: () => void;
  children: ReactNode;
}) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  return (
    <div className="confirm-backdrop" onClick={onClose}>
      <div
        className="confirm-card cu-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={title}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="cu-head">
          <div>
            <h2 className="confirm-title">{title}</h2>
            <p className="cu-about">{about}</p>
          </div>
          <button className="context-panel-close" aria-label="Close" onClick={onClose}>
            <CloseIcon size={14} strokeWidth={1.4} />
          </button>
        </div>
        {children}
      </div>
    </div>
  );
}
