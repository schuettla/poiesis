import { useEffect, useState } from "react";
import { useAppStore } from "../../lib/store";
import { setSetting } from "../../lib/api";
import "./Memory.css";

/** Auto-dismiss delay. Long enough to read and undo, short enough to stay quiet. */
const DWELL_MS = 6000;
const ONBOARDED_KEY = "memory.onboarded";

/** Past-tense receipt matching the op, so the toast never claims the wrong thing. */
function leadFor(op: string, collection: string): string {
  // PRO-UI-5: no "profile"/"synthesis" word (SMP-5a) — this is the whole
  // message, not a lead needing a name/description appended after it.
  if (op === "profile") return "I updated how I picture you";
  // `UCM-7`: `/always` — the user's own instruction, appended to the soul.
  if (op === "always") return "I'll always do that now";
  const lesson = collection === "lessons";
  switch (op) {
    // `BLF-2`: the relation check at the write site, said plainly (IV.9).
    case "merge":
      return "I knew that already";
    // `INT-1`: a thing to do later, not a note.
    case "remind":
      return "I'll remind you";
    case "forget":
      return lesson ? "I forgot a lesson" : "I forgot that";
    case "update":
      return lesson ? "I revised a lesson" : "I updated that";
    default:
      return lesson ? "I learned something" : "I'll remember that";
  }
}

/** IV.9: the two leads that say a belief changed, with where the old one went. */
export function beliefSentence(op: string, what: string): string | null {
  if (op === "replace") return `I replaced what I knew with “${what}”. The old one is under Earlier versions.`;
  if (op === "contest") return `I'm not sure which is right about “${what}”. It's under Unsure.`;
  return null;
}

/** The watchdog speaking for itself (HEAL-1). Same quiet shell as a memory
 * write, different glyph — self-repair is the same kind of event as
 * self-writing: something the organism did, said plainly, with no alarm. */
function HealToast() {
  const message = useAppStore((s) => s.healToast);
  const dismiss = useAppStore((s) => s.dismissHealToast);

  useEffect(() => {
    if (!message) return;
    const t = setTimeout(dismiss, DWELL_MS);
    return () => clearTimeout(t);
  }, [message, dismiss]);

  if (!message) return null;
  return (
    <div className="memory-toast" role="status">
      <div className="memory-toast-line">
        <span className="memory-toast-text">{message}</span>
      </div>
    </div>
  );
}

/** `TTL-2`/`GLD-2`/`MAIL-3`: a plain receipt with no undo, same shell as
 * `HealToast` — short-lived facts let go, a self-change checked and put
 * back, or a message that actually left the machine. */
function ReceiptToast({ message, dismiss }: { message: string | null; dismiss: () => void }) {
  useEffect(() => {
    if (!message) return;
    const t = setTimeout(dismiss, DWELL_MS);
    return () => clearTimeout(t);
  }, [message, dismiss]);

  if (!message) return null;
  return (
    <div className="memory-toast" role="status">
      <div className="memory-toast-line">
        <span className="memory-toast-text">{message}</span>
      </div>
    </div>
  );
}

/** `UPD-UI-2`/`UPD-UI-4`: Poiesis telling you it can become — or has become —
 * a newer version of itself. Same shell as the rest; one action that goes to
 * where the release notes are. Fires once per version (the latch is in the
 * store), so the badge is what stays. */
function UpdateToast({
  message,
  action,
  dismiss,
}: {
  message: string | null;
  action: string;
  dismiss: () => void;
}) {
  const setView = useAppStore((s) => s.setView);

  useEffect(() => {
    if (!message) return;
    const t = setTimeout(dismiss, DWELL_MS);
    return () => clearTimeout(t);
  }, [message, dismiss]);

  if (!message) return null;
  return (
    <div className="memory-toast" role="status">
      <div className="memory-toast-line">
        <span className="memory-toast-mark" aria-hidden="true">
          ◆
        </span>
        <span className="memory-toast-text">{message}</span>
        <button
          className="memory-toast-undo"
          onClick={() => {
            dismiss();
            setView("about");
          }}
        >
          {action}
        </button>
      </div>
    </div>
  );
}

/** SMP-7: an ability explaining itself once, the first time it actually
 * happens — same quiet shell, no undo (there's nothing to undo). */
function ExplainToast() {
  const message = useAppStore((s) => s.explainToast);
  if (!message) return null;
  return (
    <div className="memory-toast" role="status">
      <div className="memory-toast-line">
        <span className="memory-toast-text">{message}</span>
      </div>
    </div>
  );
}

/**
 * A quiet, undoable notice that the agent just wrote to its durable self
 * (MEM-UI-3). Every self-write is visible — this is that promise, kept at the
 * moment it happens rather than buried in a log.
 */
export default function MemoryToast() {
  const toast = useAppStore((s) => s.memoryToast);
  const dismiss = useAppStore((s) => s.dismissMemoryToast);
  const undo = useAppStore((s) => s.undoMemoryWrite);
  const keep = useAppStore((s) => s.keepMemoryWrite);
  const onboarded = useAppStore((s) => s.memoryOnboarded);
  const setView = useAppStore((s) => s.setView);
  const healMessage = useAppStore((s) => s.healToast);
  const expirySweptMessage = useAppStore((s) => s.expirySweptToast);
  const dismissExpirySwept = useAppStore((s) => s.dismissExpirySweptToast);
  const goldenRevertedMessage = useAppStore((s) => s.goldenRevertedToast);
  const dismissGoldenReverted = useAppStore((s) => s.dismissGoldenRevertedToast);
  const mailSentMessage = useAppStore((s) => s.mailSentToast);
  const dismissMailSent = useAppStore((s) => s.dismissMailSentToast);
  const rewindMessage = useAppStore((s) => s.rewindToast);
  const dismissRewind = useAppStore((s) => s.dismissRewindToast);
  const savedMessage = useAppStore((s) => s.savedToast);
  const dismissSaved = useAppStore((s) => s.dismissSavedToast);
  const agentDoneMessage = useAppStore((s) => s.agentDoneToast);
  const dismissAgentDone = useAppStore((s) => s.dismissAgentDoneToast);
  const explainMessage = useAppStore((s) => s.explainToast);
  const updateToast = useAppStore((s) => s.updateToast);
  const dismissUpdateToast = useAppStore((s) => s.dismissUpdateToast);
  const updateReceipt = useAppStore((s) => s.updateReceiptToast);
  const dismissUpdateReceipt = useAppStore((s) => s.dismissUpdateReceiptToast);
  // Latched per toast: marking the flag immediately would hide the explainer
  // on the very toast that's supposed to carry it.
  const [explain, setExplain] = useState(false);

  // `VLT-14`: a fact learned while reading outside content stays until Keep or Undo.
  useEffect(() => {
    if (!toast || toast.fromOutside) return;
    const t = setTimeout(dismiss, DWELL_MS);
    return () => clearTimeout(t);
  }, [toast, dismiss]);

  // The first time the agent ever writes, explain what just happened (MEM-UI-4).
  useEffect(() => {
    if (!toast) return;
    if (onboarded) {
      setExplain(false);
      return;
    }
    setExplain(true);
    useAppStore.setState({ memoryOnboarded: true });
    setSetting(ONBOARDED_KEY, "true").catch(() => {});
  }, [toast, onboarded]);

  if (!toast) {
    if (healMessage) return <HealToast />;
    if (goldenRevertedMessage) {
      return <ReceiptToast message={goldenRevertedMessage} dismiss={dismissGoldenReverted} />;
    }
    if (expirySweptMessage) {
      return <ReceiptToast message={expirySweptMessage} dismiss={dismissExpirySwept} />;
    }
    if (mailSentMessage) {
      return <ReceiptToast message={mailSentMessage} dismiss={dismissMailSent} />;
    }
    // `SUB-12`: an agent that finished on its own, long after the reply that
    // started it. Nothing else on screen would say so.
    if (agentDoneMessage) {
      return <ReceiptToast message={agentDoneMessage} dismiss={dismissAgentDone} />;
    }
    // `RWD-UI-2`: I went back, and the original is still in your list.
    if (rewindMessage) {
      return <ReceiptToast message={rewindMessage} dismiss={dismissRewind} />;
    }
    // `UCM-9`: I saved the conversation, and where.
    if (savedMessage) {
      return <ReceiptToast message={savedMessage} dismiss={dismissSaved} />;
    }
    // A version notice is about the app, not this conversation, so it waits
    // behind everything above — and behind an ability explaining itself.
    if (explainMessage) return <ExplainToast />;
    if (updateReceipt) {
      return (
        <UpdateToast
          message={`I'm now version ${updateReceipt}.`}
          action="What changed"
          dismiss={dismissUpdateReceipt}
        />
      );
    }
    if (updateToast) {
      return (
        <UpdateToast
          message={`There's a newer version of me — ${updateToast.version}.`}
          action="See what's new"
          dismiss={dismissUpdateToast}
        />
      );
    }
    return null;
  }

  const isProfile = toast.op === "profile";
  const lead = leadFor(toast.op, toast.collection);
  // `BLF-2`/IV.9: a replace and a contest are whole sentences, not a lead for a name.
  const sentence = beliefSentence(toast.op, toast.description || toast.name);
  // A save is undone by forgetting, a forget by restoring — both clean. An
  // update has no retained prior text to revert to, so it's a receipt only.
  // A profile rebuild is undone by restoring its own pre-rebuild snapshot
  // (PRO-9) — clean the same way a save is.
  const canUndo =
    toast.op === "save" ||
    toast.op === "remind" ||
    toast.op === "forget" ||
    toast.op === "always" ||
    isProfile ||
    // A replace or a contest is taken back by trashing the new belief and
    // believing the old one again; the old name rides in `undoToken`.
    ((toast.op === "replace" || toast.op === "contest") && !!toast.undoToken);

  return (
    <div className="memory-toast" role="status">
      <div className="memory-toast-line">
        <span className="memory-toast-mark" aria-hidden="true">
          ◆
        </span>
        <span
          className={`memory-toast-text ${isProfile ? "memory-toast-clickable" : ""}`}
          onClick={isProfile ? () => setView("self") : undefined}
        >
          {sentence ?? (isProfile ? lead : `${lead}: ${toast.description || toast.name}`)}
        </span>
        {toast.fromOutside && (
          <button className="memory-toast-undo" onClick={() => keep()}>
            Keep
          </button>
        )}
        {canUndo && (
          <button className="memory-toast-undo" onClick={() => undo()}>
            Undo
          </button>
        )}
      </div>
      {toast.fromOutside && <p className="memory-toast-explain">I read outside content in this turn.</p>}
      {explain && !isProfile && (
        <p className="memory-toast-explain">
          I keep a few markdown notes about your preferences on this device. You can
          review them — or stop me — in my Self panel.
        </p>
      )}
    </div>
  );
}
