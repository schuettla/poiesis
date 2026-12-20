import type { Approval } from "../types";

/** Longest piece of a diff or file shown on the card. The rest is on the desktop. */
const SHOWN = 600;

/** What a step's button says it does, as on the desktop. */
const STEP_WORDS: Record<string, string> = {
  press_delete: "Press Delete",
  press_keys: "Press it",
  type_text: "Type it",
  drag: "Drag it",
};

/** The two buttons, No first. On the voice control screen a yes for an app lasts until it is closed (D14). */
function words(card: Approval, voice: boolean): [string, string] {
  if (voice && card.kind === "desktop") return ["No", "Until I close this"];
  if (voice && card.kind === "step") return ["Don't", (card.tool && STEP_WORDS[card.tool]) || "Click it"];
  return ["No", "Allow once"];
}

/** The plain question and two large buttons. Yes is once, never "always": that is for the desktop. */
export default function ApprovalCard({
  card,
  onAnswer,
  voice = false,
}: {
  card: Approval;
  onAnswer: (allow: boolean) => void;
  voice?: boolean;
}) {
  const [no, yes] = words(card, voice);
  const detail = card.argv?.length ? card.argv.join(" ") : card.diff;
  const cut = detail && detail.length > SHOWN ? `${detail.slice(0, SHOWN)} ...` : detail;
  return (
    <section className="card approval" role="alertdialog" aria-label="Poiesis is asking">
      <p className="card-label">Poiesis is asking</p>
      <p className="approval-question">{card.summary}</p>
      {card.path && <p className="approval-path">{card.path}</p>}
      {cut && <pre className="approval-detail">{cut}</pre>}
      {detail && detail.length > SHOWN && <p className="approval-more">See the desktop for the rest.</p>}
      <div className="card-actions">
        <button className="btn btn-secondary" onClick={() => onAnswer(false)}>
          {no}
        </button>
        <button className="btn btn-primary" onClick={() => onAnswer(true)}>
          {yes}
        </button>
      </div>
    </section>
  );
}
