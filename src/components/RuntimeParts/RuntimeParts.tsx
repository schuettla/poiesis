/** The parts every Runtime tab is built from, so they read as one page: a
 * titled section, and hairline rows inside it, as on Models. */
import type { ReactNode } from "react";
import type { DownloadProgress } from "../../lib/api";
import "../../routes/Models.css";
import "../../routes/Runtime.css";

export type Tone = "running" | "starting" | "idle" | "failed";

export function Section({
  title,
  aside,
  help,
  children,
}: {
  title: string;
  /** Right end of the title line: a state or a link. */
  aside?: ReactNode;
  help?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <section className="model-section rt-section" aria-label={title}>
      <div className="section-head">
        <h2 className="section-title">{title}</h2>
        {aside}
      </div>
      {help && <p className="rt-help">{help}</p>}
      {children}
    </section>
  );
}

export function State({ tone, children, className = "" }: { tone: Tone; children: ReactNode; className?: string }) {
  return (
    <span className={`rt-state ${tone} ${className}`}>
      <span className="dot" aria-hidden="true" />
      {children}
    </span>
  );
}

export function Rows({ children }: { children: ReactNode }) {
  return <div className="rt-rows">{children}</div>;
}

/** A label, its value, and what you can do about it. */
export function Row({
  label,
  labelTitle,
  action,
  children,
}: {
  label: string;
  labelTitle?: string;
  action?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <div className="rt-row">
      <span className="rt-label" title={labelTitle}>
        {label}
      </span>
      <span className="rt-value">{children}</span>
      {action && <span className="rt-action">{action}</span>}
    </div>
  );
}

/** One of several, with a radio, as a row. */
export function Choice({
  active,
  disabled,
  onClick,
  name,
  children,
}: {
  active: boolean;
  disabled?: boolean;
  onClick: () => void;
  name: string;
  children?: ReactNode;
}) {
  return (
    <button className={`rt-row rt-choice ${active ? "active" : ""}`} aria-pressed={active} disabled={disabled} onClick={onClick}>
      <span className="rt-radio" aria-hidden="true" />
      <span className="rt-name">{name}</span>
      {children}
    </button>
  );
}

export function Progress({ prog }: { prog: DownloadProgress }) {
  const pct = prog.total ? Math.round((prog.received / prog.total) * 100) : null;
  return (
    <div className="dl-progress wide rt-progress">
      <div className="dl-bar" style={{ width: pct !== null ? `${pct}%` : "40%" }} />
      <span className="dl-pct">{prog.label}</span>
    </div>
  );
}
