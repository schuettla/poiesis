import { useEffect, useState } from "react";
import * as api from "../../lib/api";
import { useAppStore } from "../../lib/store";
import { experimentOn, workspaceAvailable } from "../../lib/experiments";
import ConfirmDialog from "../Confirm/ConfirmDialog";
import { ChevronIcon } from "../Icons/Icons";
import ProjectMenuItems from "./ProjectMenuItems";

/**
 * The session's own actions, a chevron beside the chat's name in the header. Mirrors the rail row's
 * context menu so a chat can be scheduled or removed from wherever you happen
 * to be looking at it — and asks the same question before removing it.
 */
export default function SessionMenu() {
  const conversation = useAppStore((s) =>
    s.conversations.find((c) => c.id === s.activeConversationId)
  );
  const deleteConversation = useAppStore((s) => s.deleteConversation);
  const scheduleConversation = useAppStore((s) => s.scheduleConversation);
  const workspaceMode = useAppStore((s) => s.workspaceMode);
  const setWorkspaceMode = useAppStore((s) => s.setWorkspaceMode);
  const workspaceOffered = useAppStore((s) => workspaceAvailable(s));
  const setEnginesOff = useAppStore((s) => s.setEnginesOff);
  const anyEngine = useAppStore((s) => s.engines.some((e) => e.enabled && e.delegate_ready));
  const setDesktopOn = useAppStore((s) => s.setDesktopOn);
  const desktopOffered = useAppStore((s) => experimentOn(s, "desktop"));
  const setSessionDetails = useAppStore((s) => s.setSessionDetails);
  const [open, setOpen] = useState(false);
  // Fixed, from the chevron's own box: the header strip scrolls sideways and would clip a menu hung inside it.
  const [at, setAt] = useState<{ top: number; left: number }>({ top: 0, left: 0 });
  const [confirming, setConfirming] = useState(false);
  // `TEAM-22`: after a session that used two or more helpers, they can be kept as a team. Asked of
  // the backend when the menu opens, never offered unasked.
  const openTeamDraft = useAppStore((s) => s.openTeamDraft);
  const [keepable, setKeepable] = useState<api.Team | null>(null);
  const conversationId = conversation?.id;
  useEffect(() => {
    if (!open || !conversationId || !api.inTauri()) return;
    let cancelled = false;
    api
      .teamFromSession(conversationId)
      .then((t) => !cancelled && setKeepable(t))
      .catch(() => !cancelled && setKeepable(null));
    return () => {
      cancelled = true;
    };
  }, [open, conversationId]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);

  if (!conversation) return null;

  return (
    // Inside the session tab this is a child of it: its clicks and keys are the menu's, not the tab's.
    <div className="session-menu-wrap" onClick={(e) => e.stopPropagation()} onKeyDown={(e) => e.stopPropagation()}>
      <button
        className="session-more"
        aria-label="Session actions"
        aria-haspopup="menu"
        aria-expanded={open}
        title="Session actions"
        onClick={(e) => {
          // Inside a tab: pressing the chevron must not also mean "show the chat".
          e.stopPropagation();
          const r = e.currentTarget.getBoundingClientRect();
          setAt({ top: r.bottom + 4, left: Math.max(8, Math.min(r.left, window.innerWidth - 268)) });
          setOpen((v) => !v);
        }}
      >
        <ChevronIcon dir="down" size={12} />
      </button>
      {open && (
        <>
          {/* `data-no-drag`: the header is the window's drag surface, and a press on this backdrop would
              bubble up to it and start dragging the window instead of closing the menu. */}
          <div className="row-menu-backdrop" data-no-drag onClick={() => setOpen(false)} />
          <div className="row-menu session-menu" role="menu" style={at}>
            {/* The mode is the chat's own, so it is changed from the chat's own
                menu as well as by `/workspace`. An experiment (`EXP-3`): not
                offered until it has been turned on in Settings. */}
            {workspaceOffered && (
              <>
                <button
                  className="row-menu-item"
                  role="menuitem"
                  onClick={() => {
                    setOpen(false);
                    setWorkspaceMode(!workspaceMode);
                  }}
                >
                  {workspaceMode ? "Turn off Workspace mode" : "Turn on Workspace mode"}
                </button>
                <hr className="row-menu-sep" />
              </>
            )}
            {/* Turn this chat into something I do on a schedule. The moment
                you want a task is usually just after you had the agent do the
                thing once, by hand — which is this chat. */}
            <button
              className="row-menu-item"
              role="menuitem"
              onClick={() => {
                setOpen(false);
                scheduleConversation(conversation.id);
              }}
            >
              Schedule this…
            </button>
            <ProjectMenuItems conversationId={conversation.id} onDone={() => setOpen(false)} />
            {keepable && (
              <button
                className="row-menu-item"
                role="menuitem"
                onClick={() => {
                  setOpen(false);
                  openTeamDraft(keepable);
                }}
              >
                Keep these helpers as a team
              </button>
            )}
            {/* `RTE-5`: only offered once an agent app is on, so the menu of a
                person who never set one up does not grow a line they cannot use. */}
            {anyEngine && (
              <button
                className="row-menu-item"
                role="menuitemcheckbox"
                aria-checked={!conversation.enginesOff}
                onClick={() => {
                  setOpen(false);
                  void setEnginesOff(conversation.id, !conversation.enginesOff);
                }}
              >
                {conversation.enginesOff ? "Use external agents in this chat" : "Keep external agents out of this chat"}
              </button>
            )}
            {/* `CU-UI-2`: only while the experiment is on. */}
            {desktopOffered && (
              <button
                className="row-menu-item"
                role="menuitemcheckbox"
                aria-checked={!!conversation.desktopOn}
                onClick={() => {
                  setOpen(false);
                  void setDesktopOn(conversation.id, !conversation.desktopOn);
                }}
              >
                {conversation.desktopOn ? "Keep me off your desktop in this chat" : "Let me use your desktop in this chat"}
              </button>
            )}
            {/* `DBG-3`: ids, runs and the log of this chat, for finding a fault. */}
            <button
              className="row-menu-item"
              role="menuitem"
              onClick={() => {
                setOpen(false);
                setSessionDetails(conversation.id);
              }}
            >
              Session details…
            </button>
            <hr className="row-menu-sep" />
            <button
              className="row-menu-item danger"
              role="menuitem"
              onClick={() => {
                setOpen(false);
                setConfirming(true);
              }}
            >
              Delete chat
            </button>
          </div>
        </>
      )}
      {confirming && (
        <ConfirmDialog
          title="Delete this chat?"
          body={`“${conversation.title}” and everything said in it will be removed. This can't be undone.`}
          onCancel={() => setConfirming(false)}
          onConfirm={() => {
            setConfirming(false);
            deleteConversation(conversation.id);
          }}
        />
      )}
    </div>
  );
}
