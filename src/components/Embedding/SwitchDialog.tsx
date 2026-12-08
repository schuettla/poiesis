import { useCallback, useRef, useState } from "react";
import type { EmbedSwitchImpact } from "../../lib/api";
import ConfirmDialog from "../Confirm/ConfirmDialog";
import "./Embedding.css";

/** Where the chosen model runs, which decides what leaves this PC. */
export type Where = { kind: "local" } | { kind: "cloud" | "server"; host: string };

export type SwitchAsk =
  /** Another model. */
  | { action: "switch"; name: string; from: string; where: Where }
  /** The same cloud model at another vector size. */
  | { action: "size"; name: string; from: string; size: number; where: Where }
  /** The model in use goes, and nothing takes its place. */
  | { action: "remove"; name: string };

const count = (n: number, noun: string) => `${n.toLocaleString("en-US")} ${noun}${n === 1 ? "" : "s"}`;

export function usdText(usd: number): string {
  return usd < 0.01 ? "less than $0.01" : `$${usd.toFixed(2)}`;
}

export function tokensText(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 10_000) return `${Math.round(n / 1000)}k`;
  return n.toLocaleString("en-US");
}

const baseName = (path: string) => path.split(/[\\/]/).filter(Boolean).pop() ?? path;

function folderNames(folders: EmbedSwitchImpact["folders"]): string {
  const names = folders.slice(0, 3).map((f) => baseName(f.path));
  const more = folders.length - names.length;
  return more > 0 ? `${names.join(", ")}, and ${more} more` : names.join(", ");
}

const SENT = ["What you write to me, to find matching notes", "Your saved notes", "The text of folders you have me read"];

/** `EMR-UI-8`: what a switch costs, before it happens. One fixed size whatever
 * it says. With a provider it is also the consent (`EMR-UI-2`), so a cloud
 * switch is one dialog, never two in a row. */
export default function SwitchDialog({
  ask,
  impact,
  onConfirm,
  onCancel,
}: {
  ask: SwitchAsk;
  impact: EmbedSwitchImpact;
  onConfirm: (reread: boolean) => void;
  onCancel: () => void;
}) {
  const where: Where = ask.action === "remove" ? { kind: "local" } : ask.where;
  // A provider bills the re-read, so it is only done when ticked (S4).
  const [reread, setReread] = useState(where.kind !== "cloud");
  // The dialog shell listens for Escape; keep one handler so ticking the box
  // doesn't move the focus back to the button.
  const cancel = useRef(onCancel);
  cancel.current = onCancel;
  const stableCancel = useCallback(() => cancel.current(), []);

  const something = impact.pieces > 0;
  const folders = impact.folders.length;
  const files = impact.folders.reduce((n, f) => n + f.files, 0);

  const title =
    ask.action === "remove"
      ? `Remove ${ask.name}?`
      : ask.action === "size"
        ? `Change vector size to ${ask.size}?`
        : something
          ? `Switch to ${ask.name}?`
          : `Use ${ask.name}?`;
  const label =
    ask.action === "remove" ? "Remove" : ask.action === "size" ? "Change" : something ? "Switch" : "Use it";
  const old = ask.action === "remove" ? ask.name : ask.from;

  return (
    <ConfirmDialog
      className="embed-switch"
      title={title}
      confirmLabel={label}
      tone={ask.action === "remove" ? "danger" : "primary"}
      onCancel={stableCancel}
      onConfirm={() => onConfirm(ask.action !== "remove" && folders > 0 && reread)}
    >
      <div className="embed-switch-body">
        {something && (
          <>
            {ask.action !== "remove" && (
              <p>
                What I've embedded with {old} only works with {old}. Another model can't read it, so everything gets
                embedded again.
              </p>
            )}
            <ul>
              {ask.action === "remove" && <li>Until you choose another model, I search notes and folders by keyword only.</li>}
              {ask.action !== "remove" && impact.notes > 0 && (
                <li>{count(impact.notes, "note")}: embedded again by themselves over the next messages.</li>
              )}
              {folders > 0 && (
                <li>
                  {count(folders, "folder")} ({count(files, "file")}): until{" "}
                  {folders === 1 ? "it's" : "they're"} read again, I can only find files in{" "}
                  {folders === 1 ? "it" : "them"} by name.
                  <span className="embed-switch-folders">{folderNames(impact.folders)}</span>
                </li>
              )}
            </ul>
            <p>Your files, notes and chats aren't touched. Only the search index is rebuilt.</p>
            {ask.action !== "remove" && (
              <p>
                {where.kind === "cloud"
                  ? `About ${tokensText(impact.approx_tokens)} tokens, ${
                      impact.approx_usd === null
                        ? `billed to your ${where.host} key. Its price isn't listed.`
                        : `about ${usdText(impact.approx_usd)}, billed to your ${where.host} key.`
                    }`
                  : where.kind === "server"
                    ? `Runs on your server ${where.host}. About ${count(impact.pieces, "piece")} to embed.`
                    : `Runs on this PC's CPU. About ${count(impact.pieces, "piece")} to embed; large folders take a while.`}{" "}
                Switching back later costs the same again.
              </p>
            )}
          </>
        )}

        {ask.action !== "remove" && (
          <div className="embed-switch-sent">
            {where.kind === "local" ? (
              <p>Stays on this PC.</p>
            ) : (
              <>
                <p>What goes to {where.host}</p>
                <ul>
                  {SENT.map((line) => (
                    <li key={line}>{line}</li>
                  ))}
                </ul>
              </>
            )}
          </div>
        )}
      </div>

      {ask.action !== "remove" && folders > 0 && (
        <label className="embed-switch-reread">
          <input type="checkbox" checked={reread} onChange={(e) => setReread(e.target.checked)} />
          <span>
            Read my {folders === 1 ? "folder" : `${folders} folders`} again right away
            {where.kind === "cloud" && impact.folders_usd !== null && ` · about ${usdText(impact.folders_usd)}`}
          </span>
        </label>
      )}
    </ConfirmDialog>
  );
}
