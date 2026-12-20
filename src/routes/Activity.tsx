import { useCallback, useEffect, useMemo, useState } from "react";
import {
  decisionsList,
  inTauri,
  listActivity,
  type ActivityEntry,
  type DecisionEntry,
} from "../lib/api";
import {
  actionText,
  decisionLine,
  experimentsIn,
  filterRows,
  groupLine,
  labelText,
  optionsOf,
  rowsOf,
  wasSkipped,
  type Filter,
  type Row,
} from "../lib/decisions";
import { useAppStore } from "../lib/store";
import { clockTime, fullTime, groupByBucket, turnTime } from "../lib/time";
import { ChevronIcon } from "../components/Icons/Icons";
import { Rows, Section } from "../components/RuntimeParts/RuntimeParts";
import "./Surface.css";
import "./Activity.css";

const PAGE = 200;

/**
 * Activity: the log of everything Poiesis Agent did on this computer.
 *
 * It used to be one block near the bottom of General, where a list that only
 * grows had to share a page with settings that don't. It's a record you come to
 * read, so it gets its own section — last in the hub, after Tasks.
 *
 * `CTL-UI-1`: the quick decisions I made sit in the same list, one collapsed
 * line each. Background ones are folded into one line per hour.
 */
export default function Activity() {
  const [activity, setActivity] = useState<ActivityEntry[]>([]);
  const [decisions, setDecisions] = useState<DecisionEntry[]>([]);
  const [loading, setLoading] = useState(false);
  // A card's Details link opens this list already narrowed to its experiment.
  const [filter, setFilter] = useState<Filter>(() => (useAppStore.getState().activityFilter as Filter | null) ?? "all");
  const experiments = useAppStore((s) => s.experiments);
  useEffect(() => {
    useAppStore.getState().setActivityFilter(null);
  }, []);

  const load = useCallback(() => {
    if (!inTauri()) return;
    setLoading(true);
    Promise.all([
      listActivity(PAGE).then(setActivity).catch(() => {}),
      decisionsList(PAGE).then(setDecisions).catch(() => {}),
    ]).finally(() => setLoading(false));
  }, []);

  useEffect(load, [load]);

  const rows = useMemo(() => filterRows(rowsOf(activity, decisions), filter), [activity, decisions, filter]);
  const days = useMemo(() => groupByBucket(rows.map((row) => ({ row, updatedAt: row.at }))), [rows]);
  const chips = useMemo(() => {
    const out: { id: Filter; label: string }[] = [{ id: "all", label: "Everything" }, { id: "activity", label: "Actions" }];
    if (decisions.length > 0) out.push({ id: "decisions", label: "Decisions" });
    for (const id of experimentsIn(decisions)) {
      out.push({ id: `experiment:${id}`, label: experiments?.find((e) => e.id === id)?.title ?? id });
    }
    return out;
  }, [decisions, experiments]);

  return (
    <div className="surface">
      <div className="surface-inner">
        <h1>Activity</h1>
        <p className="lede">
          Everything I did on your computer, most recent first: files I read or wrote, sites I reached, tools I ran, and
          the quick decisions I made.
        </p>

        <div className="activity-head">
          {chips.length > 2 && (
            <div className="segmented activity-filters" role="group" aria-label="Show">
              {chips.map((c) => (
                <button
                  key={c.id}
                  className="segmented-item activity-chip"
                  aria-pressed={filter === c.id}
                  onClick={() => setFilter(c.id)}
                >
                  {c.label}
                </button>
              ))}
            </div>
          )}
          <span className="activity-count">
            {rows.length === 0 ? "" : `${rows.length} ${rows.length === 1 ? "entry" : "entries"}`}
          </span>
          <button className="btn-secondary" onClick={load} disabled={loading}>
            Refresh
          </button>
        </div>

        {rows.length === 0 && !loading && (
          <p className="placeholder-note">
            {inTauri() ? "No activity yet." : "Activity is recorded in the desktop app."}
          </p>
        )}

        {days.map((d) => (
          <Section key={d.label} title={d.label}>
            <Rows>
              {d.items.map(({ row }) => (
                <ActivityRow key={row.key} row={row} />
              ))}
            </Rows>
          </Section>
        ))}
      </div>
    </div>
  );
}

/** When it was: the clock time, with the day in front once the card's title
 * ("Previous 7 days") no longer names one. */
function When({ at }: { at: number }) {
  const day = turnTime(at);
  const recent = groupByBucket([{ updatedAt: at }])[0].label;
  return (
    <span className="activity-time" title={fullTime(at)}>
      {recent === "Today" || recent === "Yesterday" ? clockTime(at) : `${day}, ${clockTime(at)}`}
    </span>
  );
}

function ActivityRow({ row }: { row: Row }) {
  const [open, setOpen] = useState(false);
  if (row.kind === "activity") {
    const a = row.entry;
    return (
      <div className="rt-row activity-row">
        <span className="activity-kind">{a.kind}</span>
        <span className="activity-detail">{a.detail}</span>
        <When at={a.created_at} />
      </div>
    );
  }
  const text = row.kind === "group" ? groupLine(row) : decisionLine(row.entry);
  const entries = row.kind === "group" ? row.entries : [row.entry];
  return (
    <div className="activity-decision">
      <button
        className="rt-row activity-row activity-decision-line"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
      >
        <span className="activity-kind">decision</span>
        <span className="activity-detail">
          {text}
          <span className="activity-caret" aria-hidden="true">
            <ChevronIcon dir={open ? "down" : "right"} size={12} />
          </span>
        </span>
        <When at={row.at} />
      </button>
      {open && (
        <div className="activity-decision-body">
          {entries.map((d) => (
            <DecisionDetail key={d.id} d={d} />
          ))}
        </div>
      )}
    </div>
  );
}

/** What was asked, a bar per option, what the controller did, and how it turned out. */
function DecisionDetail({ d }: { d: DecisionEntry }) {
  const options = optionsOf(d);
  const action = actionText(d.action);
  return (
    <div className="decision-detail">
      <p className="decision-q">{d.label || d.purpose}</p>
      {d.state_preview && <p className="decision-state">{d.state_preview}</p>}
      {wasSkipped(d) ? (
        <p className="decision-action">{action || "Not asked."}</p>
      ) : (
        <>
          <ul className="decision-bars">
            {options.map((o) => (
              <li key={o.name} className="decision-bar">
                <span className="decision-opt">{o.name}</span>
                <span className="decision-track" aria-hidden="true">
                  <span className="decision-fill" style={{ width: `${Math.round(o.p * 100)}%` }} />
                </span>
                <span className="decision-p">{o.p.toFixed(2)}</span>
              </li>
            ))}
          </ul>
          <p className="decision-action">
            {action}
            {action && !d.calibrated ? " · " : ""}
            {!d.calibrated && "Not calibrated yet: these numbers can only make me more careful"}
          </p>
        </>
      )}
      {d.labels.length > 0 && (
        <p className="decision-outcome">
          Afterwards: {d.labels.map((l) => labelText(l)).join(", ")}
        </p>
      )}
    </div>
  );
}
