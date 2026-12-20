import { useState } from "react";
import type { AnswerContext, ContextPreview } from "../../lib/api";
import { PARTS, cacheHit, compactTokens, partsOf, type PartKey } from "../../lib/contextSizes";
import { ChevronIcon } from "../Icons/Icons";

type Tab = "inside" | "over";
type Over = "total" | "added" | "cache";
type Items = ContextPreview["items"];

const percent = (share: number) => `${share > 0 && share < 0.01 ? "<1" : Math.round(share * 100)}%`;
const ink = (shade: number) => `color-mix(in srgb, var(--ink) ${shade}%, var(--paper))`;

const SHOWN_ITEMS = 40;

/** How much of the window a request takes, what takes it, and how that grew over the chat.
 * `now` is the request shown and `answers` has a point per answer before it. A part with
 * `items` opens to list them. `leftOut` is what did not fit. */
export default function ContextUsageView({
  answers,
  now,
  items = [],
  leftOut = 0,
}: {
  answers: AnswerContext[];
  now: AnswerContext;
  items?: Items;
  leftOut?: number;
}) {
  const [tab, setTab] = useState<Tab>("inside");
  const { parts, total } = partsOf(now);
  const size = Math.max(now.window, 1);
  const free = size - total;
  const counted = answers[answers.length - 1]?.prompt_tokens;

  return (
    <section className="cu" aria-label="How full the window is">
      <div className="cu-sum">
        <strong>{percent(total / size)}</strong>
        <span>
          {compactTokens(total)} of {compactTokens(size)} tokens
        </span>
        <span className={free < 0 ? "cu-free over" : "cu-free"}>
          {free < 0 ? `${compactTokens(-free)} too many` : `${compactTokens(free)} free`}
        </span>
      </div>
      <div className="cu-bar" aria-hidden="true">
        <span
          className={total / size >= 0.85 ? "high" : undefined}
          style={{ width: `${Math.min(100, (total / size) * 100)}%` }}
        />
      </div>

      <div className="segmented cu-tabs" role="tablist" aria-label="What to show">
        {(
          [
            ["inside", "What's in it"],
            ["over", "Over this chat"],
          ] as const
        ).map(([key, label]) => (
          <button
            key={key}
            role="tab"
            aria-selected={tab === key}
            className={`segmented-item ${tab === key ? "on" : ""}`}
            onClick={() => setTab(key)}
          >
            {label}
          </button>
        ))}
      </div>

      <div className="cu-body" role="tabpanel" key={tab}>
        {tab === "inside" ? (
          <Inside parts={parts} total={total} items={items} leftOut={leftOut} />
        ) : (
          <OverChat answers={answers} />
        )}
      </div>

      <p className="cu-note">
        Estimated at four characters to a token.
        {counted ? ` The model counted ${compactTokens(counted)} for the last request.` : ""}
      </p>
    </section>
  );
}

/** One strip of everything that is used, and the same parts as rows under it. Pointing at
 * one shows the other. */
function Inside({
  parts,
  total,
  items,
  leftOut,
}: {
  parts: Record<PartKey, number>;
  total: number;
  items: Items;
  leftOut: number;
}) {
  const [open, setOpen] = useState<PartKey | null>(null);
  const [at, setAt] = useState<PartKey | null>(null);
  const used = PARTS.filter((p) => parts[p.key] > 0);

  return (
    <>
      <div className={`cu-strip ${at ? "pointing" : ""}`} aria-hidden="true" onMouseLeave={() => setAt(null)}>
        {used.map((p) => (
          <span
            key={p.key}
            className={at === p.key ? "at" : undefined}
            style={{ flexGrow: parts[p.key], background: ink(p.shade) }}
            title={`${p.label}: ${compactTokens(parts[p.key])}`}
            onMouseEnter={() => setAt(p.key)}
          />
        ))}
      </div>
      {leftOut > 0 && (
        <p className="cu-left-out">
          {compactTokens(leftOut)} tokens of older messages don't fit. They are summarized or left out when you send.
        </p>
      )}
      {(["chat", "setup"] as const).map((group) => {
        const rows = used.filter((p) => p.group === group);
        if (rows.length === 0) return null;
        return (
          <div key={group} className="cu-group">
            <h3 className="cu-label">
              <span>{group === "chat" ? "This chat" : "Sent with every message"}</span>
              <span>{compactTokens(rows.reduce((n, p) => n + parts[p.key], 0))}</span>
            </h3>
            <ul className="cu-rows">
              {rows.map((p) => {
                const inside = items.filter((i) => i.part === p.key).sort((a, b) => b.tokens - a.tokens);
                const isOpen = open === p.key && inside.length > 0;
                return (
                  <li key={p.key}>
                    <button
                      className={`cu-row ${at === p.key ? "at" : ""}`}
                      aria-expanded={inside.length > 0 ? isOpen : undefined}
                      disabled={inside.length === 0}
                      onClick={() => setOpen(isOpen ? null : p.key)}
                      onMouseEnter={() => setAt(p.key)}
                      onMouseLeave={() => setAt(null)}
                    >
                      <span className="cu-swatch" style={{ background: ink(p.shade) }} aria-hidden="true" />
                      <span className="cu-name">{p.label}</span>
                      {inside.length > 0 && (
                        <span className="cu-count">
                          {inside.length}
                          <ChevronIcon dir={isOpen ? "down" : "right"} size={10} strokeWidth={1.8} />
                        </span>
                      )}
                      <span className="cu-tokens">{compactTokens(parts[p.key])}</span>
                      <span className="cu-share">{percent(parts[p.key] / total)}</span>
                    </button>
                    {isOpen && (
                      <ul className="cu-items">
                        {inside.slice(0, SHOWN_ITEMS).map((i, n) => (
                          <li key={n}>
                            <span title={i.label}>{i.label}</span>
                            <span>{compactTokens(i.tokens)}</span>
                          </li>
                        ))}
                        {inside.length > SHOWN_ITEMS && <li>{inside.length - SHOWN_ITEMS} more</li>}
                      </ul>
                    )}
                  </li>
                );
              })}
            </ul>
          </div>
        );
      })}
    </>
  );
}

/** A bar per answer. The line above says the one pointed at, else the last. */
function OverChat({ answers }: { answers: AnswerContext[] }) {
  const [over, setOver] = useState<Over>("total");
  const [at, setAt] = useState<number | null>(null);
  const hit = cacheHit(answers);

  if (answers.length === 0) return <p className="empty-note">This fills in with the first answer.</p>;

  const view: Over = over === "cache" && hit === null ? "total" : over;
  const totals = answers.map((a) => partsOf(a).total);
  const values =
    view === "total"
      ? totals
      : view === "added"
        ? totals.map((t, i) => t - (totals[i - 1] ?? 0))
        : answers.map((a) => cacheHit([a]) ?? 0);
  const peak = Math.max(...values.map(Math.abs), view === "cache" ? 1 : 0, 1);
  const say = (v: number) => (view === "cache" ? percent(v) : `${view === "added" && v > 0 ? "+" : ""}${compactTokens(v)}`);
  const told = at !== null && at < values.length ? at : values.length - 1;
  const growth = totals.length > 1 ? (totals[totals.length - 1] - totals[0]) / (totals.length - 1) : null;

  return (
    <>
      <div className="cu-over-head">
        <p className="cu-told">
          <strong>{say(values[told])}</strong>
          <span>
            Answer {told + 1} of {values.length}
          </span>
        </p>
        <div className="segmented" role="radiogroup" aria-label="What the bars show">
          {(["total", "added", ...(hit !== null ? (["cache"] as const) : [])] as Over[]).map((key) => (
            <button
              key={key}
              role="radio"
              aria-checked={view === key}
              className={`segmented-item ${view === key ? "on" : ""}`}
              onClick={() => setOver(key)}
            >
              {key === "total" ? "Total" : key === "added" ? "Added" : "Cache"}
            </button>
          ))}
        </div>
      </div>
      <div className="cu-chart" onMouseLeave={() => setAt(null)}>
        {values.map((v, i) => (
          // The whole column answers the pointer, so a short bar is as easy to hit as a tall one.
          <span
            key={answers[i].message_id}
            className={`${i === told ? "at" : ""} ${v < 0 ? "down" : ""}`}
            title={`Answer ${i + 1}: ${say(v)}`}
            onMouseEnter={() => setAt(i)}
          >
            <span style={{ height: `${Math.max(1, (Math.abs(v) / peak) * 100)}%` }} />
          </span>
        ))}
      </div>
      <dl className="cu-facts">
        <div>
          <dt>Largest request</dt>
          <dd>{compactTokens(Math.max(...totals))}</dd>
        </div>
        {growth !== null && (
          <div>
            <dt>Change per answer</dt>
            <dd>
              {growth > 0 ? "+" : ""}
              {compactTokens(Math.round(growth))}
            </dd>
          </div>
        )}
        {hit !== null && (
          <div title="Read from the provider's cache, over this chat">
            <dt>Read from cache</dt>
            <dd>{percent(hit)}</dd>
          </div>
        )}
      </dl>
    </>
  );
}
