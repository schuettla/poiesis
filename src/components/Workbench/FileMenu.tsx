import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { save } from "@tauri-apps/plugin-dialog";
import { copyFile, defaultApp, inTauri } from "../../lib/api";
import { sayRefused, useAppStore } from "../../lib/store";

/** Where the menu opens. With `alignRight`, `x` is its right edge. */
export interface MenuAt {
  x: number;
  y: number;
  alignRight?: boolean;
}

/** Under a ⋯ button, right edges flush, as the rail's row menu sits. */
export function menuUnder(button: HTMLElement): MenuAt {
  const r = button.getBoundingClientRect();
  return { x: r.right, y: r.bottom + 4, alignRight: true };
}

/** App names already asked for, by extension, so the label does not flicker. */
const appNames = new Map<string, string | null>();

/**
 * What you can do with one file, from the tree and from its tab. Portalled and
 * fixed: the tree scrolls and would clip a menu that lived in the row.
 */
export default function FileMenu({ path, at, onClose }: { path: string; at: MenuAt; onClose: () => void }) {
  const conversationId = useAppStore((s) => s.activeConversationId) ?? undefined;
  const revealInSystem = useAppStore((s) => s.revealInSystem);
  const openInSystem = useAppStore((s) => s.openInSystem);
  const name = path.split(/[\\/]/).pop()!;
  const ext = name.includes(".") ? name.split(".").pop()!.toLowerCase() : "";
  const [app, setApp] = useState(appNames.get(ext) ?? null);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!inTauri()) return;
    let cancelled = false;
    defaultApp(path, conversationId)
      .then((found) => {
        appNames.set(ext, found);
        if (!cancelled) setApp(found);
      })
      // No name is not an error worth showing: the plain wording stands.
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [path, ext, conversationId]);

  // Placed once its size is known, and kept inside the window.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const left = at.alignRight ? at.x - el.offsetWidth : at.x;
    el.style.left = `${Math.max(8, Math.min(left, window.innerWidth - el.offsetWidth - 8))}px`;
    el.style.top = `${Math.max(8, Math.min(at.y, window.innerHeight - el.offsetHeight - 8))}px`;
  }, [at, app]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      onClose();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose]);

  const download = async () => {
    if (!inTauri()) return;
    const dest = await save({ defaultPath: name });
    if (dest) await copyFile(path, dest, conversationId);
  };

  const item = (label: string, run: () => unknown) => (
    <button
      className="row-menu-item"
      role="menuitem"
      onClick={() => {
        onClose();
        void Promise.resolve(run()).catch(sayRefused);
      }}
    >
      <span className="row-menu-label">{label}</span>
    </button>
  );

  return createPortal(
    // A portal still bubbles through React, and the menu's clicks are no row's.
    <div onClick={(e) => e.stopPropagation()} onDoubleClick={(e) => e.stopPropagation()}>
      <div
        className="row-menu-backdrop"
        onClick={onClose}
        onContextMenu={(e) => {
          e.preventDefault();
          onClose();
        }}
      />
      <div ref={ref} className="row-menu file-menu" role="menu" aria-label={`Actions for ${name}`}>
        {item("Show in file manager", () => revealInSystem(path))}
        {item(app ? `Open with ${app}` : "Open with default app", () => openInSystem(path))}
        {item("Copy path", () => navigator.clipboard.writeText(path))}
        {item("Download…", download)}
      </div>
    </div>,
    document.body
  );
}
