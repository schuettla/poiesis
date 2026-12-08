/**
 * `EMR-UI-4`: what I know of a folder, said the same way wherever it is said:
 * the Files foot, the folder popover and the list in Tools.
 */
import { useEffect, useState } from "react";
import { estimateIndex, inTauri, type IndexEstimate } from "../../lib/api";
import { useActiveConversation, useAppStore } from "../../lib/store";
import { tokensText, usdText } from "./SwitchDialog";

/** `openrouter:openai/x@768` → `openai/x`; a local space is its model's name. */
export function spaceModelName(space: string): string {
  const id = space.replace(/@\d+$/, "").replace(/#p\d+$/, "");
  if (id.startsWith("endpoint:")) return id.split(":").slice(2).join(":");
  return id.replace(/^(openrouter|openai):/, "");
}

/** "about 1.2M tokens, about $0.24 at OpenRouter". A price that isn't listed is
 * left out rather than shown as nothing. */
export function estimateText(estimate: IndexEstimate, host: string): string {
  const price = estimate.approx_usd === null ? "" : `, about ${usdText(estimate.approx_usd)}`;
  return `about ${tokensText(estimate.approx_tokens)} tokens${price} at ${host}`;
}

/** What reading a folder would send to a provider, asked for when `ask` names
 * one. `undefined` while it is being worked out, `null` when it couldn't be. */
export function useEstimate(ask: { conversationId?: string; path?: string } | null): IndexEstimate | null | undefined {
  const key = ask ? JSON.stringify(ask) : null;
  const [answer, setAnswer] = useState<{ key: string; estimate: IndexEstimate | null } | null>(null);

  useEffect(() => {
    if (!key || !inTauri()) return;
    let live = true;
    estimateIndex(JSON.parse(key))
      .then((estimate) => live && setAnswer({ key, estimate }))
      .catch(() => live && setAnswer({ key, estimate: null }));
    return () => {
      live = false;
    };
  }, [key]);

  return answer && answer.key === key ? answer.estimate : undefined;
}

export type FolderReadingKind = "reading" | "no-model" | "old-model" | "unfinished" | "changed" | "read" | "unread";

/** The attached folder's state. Looked up again each time it comes on screen,
 * because the model may have been changed elsewhere since. */
export function useFolderReading() {
  const conversation = useActiveConversation();
  const conversationId = conversation?.id ?? null;
  const folder = conversation?.folderPath ?? null;
  const indexState = useAppStore((s) => s.indexState);
  const indexProgress = useAppStore((s) => s.indexProgress);
  const embed = useAppStore((s) => s.embedStatus);
  const refreshEmbedStatus = useAppStore((s) => s.refreshEmbedStatus);
  const refreshIndexStatus = useAppStore((s) => s.refreshIndexStatus);

  useEffect(() => {
    if (!folder) return;
    void refreshEmbedStatus();
    void refreshIndexStatus();
  }, [conversationId, folder, refreshEmbedStatus, refreshIndexStatus]);

  let kind: FolderReadingKind;
  if (indexProgress !== null || indexState?.state === "building") kind = "reading";
  // Not known yet is not "none": nothing is claimed until the answer is in.
  else if (embed && !embed.space_id) kind = "no-model";
  else if (indexState?.state === "stale")
    kind =
      indexState.stale_reason === "model"
        ? "old-model"
        : indexState.stale_reason === "unfinished"
          ? "unfinished"
          : "changed";
  else kind = indexState ? "read" : "unread";

  return { kind, conversationId, indexState, indexProgress, embed };
}
