import { useState } from "react";
import type { ContextLayer } from "../../lib/api";
import type { View } from "../../lib/types";
import { ChevronIcon } from "../Icons/Icons";

type Edit = { view: View; label: string };
const MEMORY: Edit = { view: "self", label: "Edit in Memory" };
const PERSONAS: Edit = { view: "personas", label: "Edit in Personas" };

/** What Rust calls a layer (`commands/memory.rs`), in the words shown here, and where it is
 * edited (WHY-6): this dialog explains, it is never a second place to set things. */
const SOURCES: { starts: string; name: string; edit?: Edit }[] = [
  { starts: "Soul", name: "Standing instructions", edit: MEMORY },
  { starts: "Persona", name: "Persona", edit: PERSONAS },
  { starts: "About you", name: "About you", edit: MEMORY },
  { starts: "Remembered (when", name: "Notes on the subject", edit: MEMORY },
  { starts: "Remembered", name: "Notes", edit: MEMORY },
  { starts: "Learned", name: "Lessons", edit: MEMORY },
  { starts: "From your files", name: "Your files" },
  { starts: "Session", name: "Summary of older messages" },
];
const sourceOf = (label: string) => SOURCES.find((s) => label.startsWith(s.starts)) ?? { name: label, edit: undefined };

type Note = { name: string; text: string; why?: string };

/** The lines of a list layer, `- [name] (kind) text`, with why it was brought in after a
 * dash on an answer that was recorded. `null` for a layer that is plain text. */
export function notesOf(text: string, past: boolean): Note[] | null {
  const lines = text.split("\n").filter((l) => l.trim());
  const notes: Note[] = [];
  for (const line of lines) {
    const m = /^- \[(.+?)\] \([^)]*\) ?(.*)$/.exec(line);
    if (!m) return null;
    const cut = past ? m[2].lastIndexOf(" \u2014 ") : -1;
    notes.push({
      name: m[1],
      text: cut < 0 ? m[2] : m[2].slice(0, cut),
      why: cut < 0 ? undefined : m[2].slice(cut + 3),
    });
  }
  return notes.length > 0 ? notes : null;
}

/** The first words of a text, without the marks that only format it. */
const opening = (text: string) =>
  text
    .split("\n")
    .map((l) => l.replace(/^[#>*\-\s]+/, "").trim())
    .find(Boolean) ?? "";

/** Everything that reaches an answer besides the chat itself: what always does, then what is
 * brought in for the question. A row says what it holds and opens to show it. */
export default function ContextSources({
  layers,
  past,
  expert,
  onEdit,
}: {
  layers: ContextLayer[];
  past: boolean;
  expert: boolean;
  onEdit: (view: View) => void;
}) {
  const [open, setOpen] = useState<string | null>(null);
  // A note that was forgotten since leaves its name behind and no text: that is nothing.
  const named = (l: ContextLayer) => /^(Persona|From your files)/.test(l.label) && l.sources.length > 0;
  const filled = layers.filter((l) => l.text.trim() || named(l));
  // Always said for what rides on every answer (WHY-5); the rest only in expert mode.
  const empty = layers.filter((l) => !filled.includes(l) && (l.always_on || expert)).map((l) => sourceOf(l.label).name);

  return (
    <div className="cu cs">
      <div className="cu-body">
        {filled.length === 0 && <p className="empty-note">Nothing but this chat itself.</p>}
        {[true, false].map((always) => {
          const rows = filled.filter((l) => l.always_on === always);
          if (rows.length === 0) return null;
          return (
            <div key={String(always)} className="cu-group">
              <h3 className="cu-label">
                {always ? "In every answer" : past ? "Brought in for this question" : "Brought in when it fits the question"}
              </h3>
              <ul className="cu-rows">
                {rows.map((l) => {
                  const { name, edit } = sourceOf(l.label);
                  const notes = notesOf(l.text, past);
                  const isOpen = open === l.label;
                  return (
                    <li key={l.label}>
                      <button className="cu-row" aria-expanded={isOpen} onClick={() => setOpen(isOpen ? null : l.label)}>
                        <span className="cs-name">{name}</span>
                        <span className="cs-hint">
                          {notes
                            ? notes.length === 1
                              ? notes[0].text || notes[0].name
                              : `${notes.length} entries`
                            : l.label.startsWith("Persona")
                              ? l.sources[0]
                              : opening(l.text) || l.sources.join(", ")}
                        </span>
                        <span className="cs-twisty">
                          <ChevronIcon dir={isOpen ? "down" : "right"} size={10} strokeWidth={1.8} />
                        </span>
                      </button>
                      {isOpen && (
                        <div className="cs-open">
                          {notes ? (
                            <ul className="cs-notes">
                              {notes.map((n) => (
                                <li key={n.name}>
                                  <span>{n.text || n.name}</span>
                                  {(n.why || expert) && (
                                    <small>{[expert && n.name, n.why].filter(Boolean).join(" · ")}</small>
                                  )}
                                </li>
                              ))}
                            </ul>
                          ) : (
                            <p className="cs-text">{l.text.trim() || l.sources.join("\n")}</p>
                          )}
                          {edit && (
                            <button className="btn-text" onClick={() => onEdit(edit.view)}>
                              {edit.label}
                            </button>
                          )}
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            </div>
          );
        })}
      </div>
      {empty.length > 0 && <p className="cu-note">Nothing from: {empty.join(", ")}.</p>}
    </div>
  );
}
