import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useAppStore } from "../../lib/store";
import ConfirmDialog from "../Confirm/ConfirmDialog";
import ProjectMenuItems from "../Conversation/ProjectMenuItems";
import { KebabIcon } from "../Icons/Icons";

/** The ⋯ and its menu, shared by chat and project rows and by the Library. It sits in the row's
 * trailing slot on top of the timestamp (or count), which it replaces on
 * hover — so the actions cost the title no width at rest. */
export function RowMenu({
  label,
  open,
  setOpen,
  children,
}: {
  label: string;
  open: boolean;
  setOpen: (open: boolean) => void;
  children: ReactNode;
}) {
  const menu = useRef<HTMLDivElement>(null);
  // Near the window's lower edge the menu opens upward instead of past it.
  useLayoutEffect(() => {
    const el = menu.current;
    if (!open || !el || el.getBoundingClientRect().bottom <= window.innerHeight - 8) return;
    el.style.top = "auto";
    el.style.bottom = "calc(100% + 4px)";
    el.style.transformOrigin = "bottom right";
  }, [open]);
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, setOpen]);
  return (
    <div className="chat-menu-wrap">
      <button
        className="chat-more"
        aria-label={`More actions for ${label}`}
        aria-haspopup="menu"
        aria-expanded={open}
        title="More"
        onClick={(e) => {
          e.stopPropagation();
          setOpen(!open);
        }}
      >
        <KebabIcon size={14} />
      </button>
      {open && (
        <>
          <div
            className="row-menu-backdrop"
            onClick={(e) => {
              e.stopPropagation();
              setOpen(false);
            }}
            onContextMenu={(e) => {
              e.preventDefault();
              e.stopPropagation();
              setOpen(false);
            }}
          />
          <div ref={menu} className="row-menu" role="menu" onClick={(e) => e.stopPropagation()}>
            {children}
          </div>
        </>
      )}
    </div>
  );
}

/** What can be done to a chat from its row, in the sidebar and in the Library. Removing one takes
 * two steps: the menu, then a confirmation. `onRename` adds Rename where the row can edit its title. */
export function ChatMenu({
  id,
  title,
  open,
  setOpen,
  onRename,
}: {
  id: string;
  title: string;
  open: boolean;
  setOpen: (open: boolean) => void;
  onRename?: () => void;
}) {
  const reflect = useAppStore((s) => s.reflectConversation);
  const canReflect = useAppStore((s) => !s.reflectingIds.includes(id) && !s.digestedIds.includes(id));
  const deleteConversation = useAppStore((s) => s.deleteConversation);
  const scheduleConversation = useAppStore((s) => s.scheduleConversation);
  const setSessionDetails = useAppStore((s) => s.setSessionDetails);
  const [confirming, setConfirming] = useState(false);
  const item = (label: string, run: () => void, danger = false) => (
    <button
      className={`row-menu-item${danger ? " danger" : ""}`}
      role="menuitem"
      onClick={() => {
        setOpen(false);
        run();
      }}
    >
      {label}
    </button>
  );
  return (
    <>
      <RowMenu label={title} open={open} setOpen={setOpen}>
        {onRename && item("Rename", onRename)}
        {canReflect && item("Reflect on this chat", () => void reflect(id))}
        {item("Schedule this…", () => scheduleConversation(id))}
        <ProjectMenuItems conversationId={id} onDone={() => setOpen(false)} />
        {/* `DBG-3`: ids, runs and the log of this chat, for finding a fault. */}
        {item("Session details…", () => setSessionDetails(id))}
        <hr className="row-menu-sep" />
        {item("Delete chat", () => setConfirming(true), true)}
      </RowMenu>
      {confirming && (
        // Rendered inside the row, so its clicks and keys must not reach the row.
        <span onClick={(e) => e.stopPropagation()} onKeyDown={(e) => e.stopPropagation()}>
          <ConfirmDialog
            title="Delete this chat?"
            body={`“${title}” and everything said in it will be removed. This can't be undone.`}
            onCancel={() => setConfirming(false)}
            onConfirm={() => {
              setConfirming(false);
              deleteConversation(id);
            }}
          />
        </span>
      )}
    </>
  );
}
