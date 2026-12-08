import { useEffect, useRef, useState } from "react";
import { useAppStore } from "../../lib/store";
import type { FileNode } from "../../lib/api";
import { ChevronIcon, FileIcon, KebabIcon, TreeFolderIcon } from "../Icons/Icons";
import FileMenu, { menuUnder, type MenuAt } from "./FileMenu";

/** "2m", "3h" — enough to place a change in time without a clock. */
function ago(ts: number): string {
  const s = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (s < 60) return "now";
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
}

/** Where a right-click on a directory row landed — drives the one context
 * menu shared by every row, rather than one listener per node. */
interface CtxMenu {
  path: string;
  x: number;
  y: number;
}

/** `PHS-UI-1`: the folder-level "Find duplicates" action, plus the reveal
 * this menu replaces for directories. */
function DirContextMenu({ menu, onClose }: { menu: CtxMenu; onClose: () => void }) {
  const revealInSystem = useAppStore((s) => s.revealInSystem);
  const findDuplicatesIn = useAppStore((s) => s.findDuplicatesIn);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) onClose();
    };
    window.addEventListener("mousedown", onDown);
    return () => window.removeEventListener("mousedown", onDown);
  }, [onClose]);

  return (
    <div
      className="wb-menu wb-context-menu"
      role="menu"
      ref={ref}
      style={{ left: menu.x, top: menu.y }}
    >
      <button
        role="menuitem"
        onClick={() => {
          revealInSystem(menu.path);
          onClose();
        }}
      >
        Show in file manager
      </button>
      <button
        role="menuitem"
        onClick={() => {
          findDuplicatesIn(menu.path);
          onClose();
        }}
      >
        Find duplicates
      </button>
    </div>
  );
}

/** The working folder, one level at a time. Folders sort first, then files. */
export default function Tree({ filter }: { filter: string }) {
  const root = useAppStore((s) => {
    const conv = s.conversations.find((c) => c.id === s.activeConversationId);
    return conv?.folderPath ?? null;
  });
  const [ctxMenu, setCtxMenu] = useState<CtxMenu | null>(null);
  const [fileMenu, setFileMenu] = useState<(MenuAt & { path: string }) | null>(null);
  if (!root) return null;
  return (
    <div className="wb-tree" role="tree" aria-label="Files">
      <Branch
        path={root}
        depth={0}
        needle={filter.trim().toLowerCase()}
        onDirContextMenu={(path, x, y) => setCtxMenu({ path, x, y })}
        menuPath={fileMenu?.path ?? null}
        onFileMenu={(path, at) => setFileMenu({ path, ...at })}
      />
      {ctxMenu && <DirContextMenu menu={ctxMenu} onClose={() => setCtxMenu(null)} />}
      {fileMenu && <FileMenu path={fileMenu.path} at={fileMenu} onClose={() => setFileMenu(null)} />}
    </div>
  );
}

interface BranchProps {
  path: string;
  depth: number;
  needle: string;
  onDirContextMenu: (path: string, x: number, y: number) => void;
  /** The file whose menu is open, so its ⋯ stays drawn while it is. */
  menuPath: string | null;
  onFileMenu: (path: string, at: MenuAt) => void;
}

function Branch({ path, depth, needle, ...menus }: BranchProps) {
  const children = useAppStore((s) => s.folderTree[path]);
  if (!children) return depth === 0 ? <p className="wb-hint">Reading the folder…</p> : null;

  const visible = needle
    ? children.filter((c) => c.is_dir || c.name.toLowerCase().includes(needle))
    : children;

  if (visible.length === 0) {
    return depth === 0 ? <p className="wb-hint">This folder is empty.</p> : null;
  }
  return (
    <>
      {visible.map((node) => (
        <Row key={node.path} node={node} depth={depth} needle={needle} {...menus} />
      ))}
    </>
  );
}

function Row({
  node,
  depth,
  needle,
  ...menus
}: Omit<BranchProps, "path"> & { node: FileNode }) {
  const expanded = useAppStore((s) => s.expandedDirs.includes(node.path));
  const toggleDir = useAppStore((s) => s.toggleDir);
  const selectNode = useAppStore((s) => s.selectNode);
  const openInSystem = useAppStore((s) => s.openInSystem);
  const selected = useAppStore((s) => s.selected);
  const touched = useAppStore((s) => s.touchedFiles[node.path]);
  const isActive = selected?.kind === "file" && selected.id === node.path;

  const activate = () => {
    if (node.is_dir) toggleDir(node.path);
    else selectNode({ kind: "file", id: node.path });
  };

  return (
    <>
      <div
        className={`wb-row ${isActive ? "active" : ""} ${node.is_dir ? "is-dir" : ""}`}
        role="treeitem"
        aria-selected={isActive}
        aria-expanded={node.is_dir ? expanded : undefined}
        tabIndex={0}
        style={{ paddingLeft: 10 + depth * 13 }}
        onClick={activate}
        onDoubleClick={() => !node.is_dir && openInSystem(node.path)}
        onKeyDown={(e) => e.target === e.currentTarget && e.key === "Enter" && activate()}
        onContextMenu={(e) => {
          e.preventDefault();
          // A folder gets reveal and PHS-UI-1's "Find duplicates"; a file gets
          // the menu its ⋯ opens.
          if (node.is_dir) menus.onDirContextMenu(node.path, e.clientX, e.clientY);
          else menus.onFileMenu(node.path, { x: e.clientX, y: e.clientY });
        }}
        title={node.path}
      >
        <span className="wb-row-caret" aria-hidden="true">
          {node.is_dir && <ChevronIcon dir="right" size={12} strokeWidth={1.6} />}
        </span>
        <span className="wb-row-icon">{node.is_dir ? <TreeFolderIcon open={expanded} size={13} /> : <FileIcon size={13} />}</span>
        <span className="wb-row-name">{node.name}</span>
        {touched && (
          <span className="wb-touched" title="Changed in this session">
            ● {ago(touched)}
          </span>
        )}
        {!node.is_dir && (
          <button
            className="chat-more"
            aria-label={`More actions for ${node.name}`}
            aria-haspopup="menu"
            aria-expanded={menus.menuPath === node.path}
            title="More"
            onClick={(e) => {
              e.stopPropagation();
              menus.onFileMenu(node.path, menuUnder(e.currentTarget));
            }}
            onDoubleClick={(e) => e.stopPropagation()}
          >
            <KebabIcon size={14} />
          </button>
        )}
      </div>
      {node.is_dir && expanded && (
        <Branch path={node.path} depth={depth + 1} needle={needle} {...menus} />
      )}
    </>
  );
}
