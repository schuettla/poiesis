import { useEffect, useState } from "react";
import { sayRefused } from "../../lib/store";
import { CheckIcon, CopyIcon } from "../Icons/Icons";

/** Takes a text, and says "Copied" for a moment. Used under an answer, on your
 * own message, and in a file tab's header, where the text is read only on click. */
export default function CopyButton({
  text,
  tip,
  className,
}: {
  text: string | (() => Promise<string>);
  tip: string;
  /** Outside the chat stream: the header's own button class, with a native tooltip. */
  className?: string;
}) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(t);
  }, [copied]);
  return (
    <button
      className={className ?? "turn-btn"}
      aria-label={className ? tip : "Copy"}
      {...(className ? { title: copied ? "Copied" : tip } : { "data-tip": copied ? "Copied" : tip })}
      onClick={() =>
        void Promise.resolve(typeof text === "string" ? text : text())
          .then((t) => navigator.clipboard.writeText(t))
          .then(() => setCopied(true), sayRefused)
      }
    >
      {copied ? <CheckIcon size={14} strokeWidth={1.8} /> : <CopyIcon size={14} strokeWidth={1.5} />}
    </button>
  );
}
