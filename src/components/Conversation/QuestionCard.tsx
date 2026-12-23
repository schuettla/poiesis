import { useEffect, useRef, useState } from "react";
import type { PendingQuestion } from "../../lib/types";
import { useAppStore } from "../../lib/store";
import { planWhen } from "../../lib/engines";
import RunText from "./RunText";
import "./QuestionCard.css";

/**
 * `AGC-3`: the run is paused on a real fork and asks you to decide.
 *
 * Two to four options, each a button (keys 1 to 4), and always a way to write
 * your own answer: typing in the composer answers it too, because a question
 * that could only be answered with a mouse would be a worse composer than the
 * one that is already there. The card says what it is in my voice and nothing
 * else: no timer, no urgency colour. The run waits for as long as it takes.
 */
export default function QuestionCard({ q, keys = true }: { q: PendingQuestion; keys?: boolean }) {
  const answerQuestion = useAppStore((s) => s.answerQuestion);
  const answer = (a: Parameters<typeof answerQuestion>[0]) => answerQuestion(a, q.id);
  const [picked, setPicked] = useState<string[]>([]);
  // A question with no options is a free answer: the box is already open.
  const [other, setOther] = useState(q.options.length === 0);
  const [text, setText] = useState("");
  // `TEAM-12`: the cost card. A checkbox beside its buttons; the choice and the box go back together.
  const [ticked, setTicked] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  // A question is the thing to answer now. Focus the card, but never take the
  // cursor from something the user is already typing into.
  useEffect(() => {
    const active = document.activeElement;
    if (keys && (!active || active === document.body)) ref.current?.focus();
  }, [q.id, keys]);

  function choose(label: string) {
    if (!q.multi) {
      void answer({ choices: q.check && ticked ? [label, q.check] : [label] });
      return;
    }
    setPicked((p) => (p.includes(label) ? p.filter((x) => x !== label) : [...p, label]));
  }

  function send() {
    const words = text.trim();
    if (!picked.length && !words) return;
    void answer({ choices: picked, text: words || undefined });
  }

  // Keys 1 to 4, when nothing editable has focus. The composer keeps its digits.
  useEffect(() => {
    // `OVR-8`: several cards can be on one page, and a digit must not answer all of them.
    if (!keys) return;
    function onKey(e: KeyboardEvent) {
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)) return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const n = Number(e.key);
      if (n >= 1 && n <= q.options.length) {
        e.preventDefault();
        choose(q.options[n - 1].label);
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [q.id, q.multi, q.options, q.check, ticked]);

  return (
    <div
      className="question-card"
      ref={ref}
      tabIndex={-1}
      role="group"
      aria-label={q.title ?? (q.agent ? `${q.agent} asks you` : "I need you to decide")}
    >
      <p className="question-card-head">{q.title ?? (q.agent ? `${q.agent} asks you` : "I need you to decide")}</p>
      <div className="question-card-text">
        <RunText text={q.question} />
      </div>
      {/* `ASK-UI-1`: a server agent's question has an end. The line is there from the start. */}
      {q.expiresAtMs !== undefined && (
        <p className="question-card-until">I'll stop waiting at {planWhen(q.expiresAtMs)}.</p>
      )}
      <div className="question-card-options">
        {q.options.map((o, i) => {
          const on = picked.includes(o.label);
          return (
            <button
              key={o.label}
              className={`question-card-option ${on ? "on" : ""}`}
              aria-pressed={q.multi ? on : undefined}
              onClick={() => choose(o.label)}
            >
              <span className="question-card-key" aria-hidden="true">
                {i + 1}
              </span>
              <span className="question-card-label">{o.label}</span>
              {o.detail && <span className="question-card-detail">{o.detail}</span>}
            </button>
          );
        })}
      </div>
      <div className="question-card-foot">
        {q.title !== undefined ? (
          q.check && (
            <label className="question-card-check">
              <input type="checkbox" checked={ticked} onChange={(e) => setTicked(e.target.checked)} />
              {q.check}
            </label>
          )
        ) : other ? (
          <input
            className="field-input question-card-input"
            // `OVR-8`: on a page of cards, a question that only takes words must not take the
            // cursor. With options, the box is here because you asked for it.
            autoFocus={keys || q.options.length > 0}
            value={text}
            placeholder="Or tell me in your own words"
            aria-label="Your own answer"
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                send();
              }
            }}
          />
        ) : (
          <button className="btn-text" onClick={() => setOther(true)}>
            Something else…
          </button>
        )}
        {(q.multi || other) && (
          <button className="btn-text" disabled={!picked.length && !text.trim()} onClick={send}>
            Send
          </button>
        )}
      </div>
    </div>
  );
}
