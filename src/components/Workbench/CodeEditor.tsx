import { useEffect, useRef, useState } from "react";
import type { editor as MonacoEditor } from "monaco-editor/esm/vs/editor/editor.api";
import { sayRefused, useAppStore } from "../../lib/store";
import { readFileForEdit, writeTextFile } from "../../lib/api";

/**
 * `EDT-1`: a file tab you can type in.
 *
 * Monaco is loaded on first use and never at startup — it is by far the
 * largest thing the frontend can pull in, and a chat that never opens a file
 * must not pay for it. Everything about it that is app-specific (the CSP-safe
 * worker, the theme built from `tokens.css`, language resolution) lives in
 * `lib/monaco.ts`; this file is the React lifecycle around it.
 *
 * The buffer is the Monaco model. Nothing mirrors the text into React state or
 * into the store, because two copies of an editable document is how you get a
 * keystroke race — the store holds only the *fact* that it is dirty, which is
 * what other components need.
 *
 * The model outlives the editor while it is dirty. Preview and every other tab
 * remove the editor, and the unsaved text must not go with it.
 */

interface Buffer {
  model: MonacoEditor.ITextModel;
  readOnly: string | null;
  /** The mtime the text was read at, so a save can tell the file moved. */
  modified: number;
  /** The save point in Monaco's undo stack. */
  savedVersion: number;
  conversationId: string | undefined;
  /** A save was refused because the file changed on disk, and no choice is made yet. */
  conflict: boolean;
  /** Cursor and scroll, for the next editor on this buffer. */
  view: MonacoEditor.ICodeEditorViewState | null;
  /** An editor is showing it. */
  mounted: boolean;
}

/** By path. A plain module map rather than store state: models are not data, and
 * the store is serialised to disk. */
const buffers = new Map<string, Buffer>();

/** The mounted editors' saves, which also drive their status line and bars. */
const savers = new Map<string, () => Promise<void>>();

function drop(path: string) {
  buffers.get(path)?.model.dispose();
  buffers.delete(path);
}

// A buffer nobody shows lives only as long as it holds something unsaved: saved
// from Preview, or discarded with its tab, it goes.
useAppStore.subscribe((s, prev) => {
  if (s.unsavedFiles === prev.unsavedFiles) return;
  for (const [path, b] of buffers) if (!b.mounted && !s.unsavedFiles[path]) drop(path);
});

/** Write the buffer to disk. With `force`, over whatever changed there. */
async function writeBuffer(path: string, force = false): Promise<void> {
  const b = buffers.get(path);
  if (!b || b.readOnly) return;
  const version = b.model.getAlternativeVersionId();
  try {
    const res = await writeTextFile(path, b.model.getValue(), b.conversationId, force ? undefined : b.modified);
    if (b.model.isDisposed()) return;
    b.modified = res.modified;
    b.savedVersion = version;
    b.conflict = false;
    // Typing during the write leaves the buffer ahead of what landed on disk;
    // the version compared against is the one *sent*, so the dot stays on.
    useAppStore.getState().setUnsaved(path, b.model.getAlternativeVersionId() !== version);
  } catch (e) {
    if (String(e).includes("changed on disk")) b.conflict = true;
    throw e;
  }
}

/** What is being edited on this path, unsaved changes included. */
export function editorText(path: string): string | undefined {
  return buffers.get(path)?.model.getValue();
}

/** Save this path's buffer, whether or not an editor is showing it. */
export function saveFile(path: string): Promise<void> {
  return (
    savers.get(path)?.() ??
    writeBuffer(path).catch((e) =>
      sayRefused(buffers.get(path)?.conflict ? `${e}. Open Source to choose which version to keep.` : e)
    )
  );
}

export default function CodeEditor({ path, line }: { path: string; line?: number }) {
  const host = useRef<HTMLDivElement | null>(null);
  const editorRef = useRef<MonacoEditor.IStandaloneCodeEditor | null>(null);
  const conversationId = useAppStore((s) => s.activeConversationId);
  const setUnsaved = useAppStore((s) => s.setUnsaved);
  const dirty = useAppStore((s) => !!s.unsavedFiles[path]);

  const [error, setError] = useState<string | null>(null);
  const [readOnly, setReadOnly] = useState<string | null>(null);
  const [conflict, setConflict] = useState(false);
  const [saving, setSaving] = useState(false);
  const [ready, setReady] = useState(false);

  /** Save, saying how it went in this editor's own status line and bars. */
  const write = async (force = false) => {
    setSaving(true);
    setError(null);
    try {
      await writeBuffer(path, force);
      setConflict(false);
    } catch (e) {
      if (buffers.get(path)?.conflict) setConflict(true);
      else setError(String(e));
    } finally {
      setSaving(false);
    }
  };

  useEffect(() => {
    let cancelled = false;
    let disposers: { dispose: () => void }[] = [];
    setError(null);
    setConflict(false);
    setReady(false);

    (async () => {
      // A kept buffer is not read again: its text is the newer one.
      const [{ monaco, defineTheme, languageForPath, eolOf, THEME }, file] = await Promise.all([
        import("../../lib/monaco"),
        buffers.has(path)
          ? null
          : readFileForEdit(path, conversationId ?? undefined).catch((e) => {
              if (!cancelled) setError(String(e));
              return null;
            }),
      ]);
      if (cancelled || !host.current) return;

      defineTheme();

      let buffer = buffers.get(path);
      if (!buffer) {
        if (!file) return;
        const model = monaco.editor.createModel(file.content, languageForPath(path));
        model.setEOL(eolOf(file.content));
        const made: Buffer = {
          model,
          readOnly: file.read_only,
          modified: file.modified,
          savedVersion: model.getAlternativeVersionId(),
          conversationId: undefined,
          conflict: false,
          view: null,
          mounted: false,
        };
        // Dirty is "the undo stack is somewhere other than the save point",
        // not "a keystroke happened" — so undoing back to the saved text
        // correctly clears the dot instead of leaving a false one.
        model.onDidChangeContent(() => {
          setUnsaved(path, model.getAlternativeVersionId() !== made.savedVersion);
        });
        buffers.set(path, made);
        buffer = made;
      }
      const kept = buffer;
      kept.mounted = true;
      kept.conversationId = conversationId ?? undefined;
      setReadOnly(kept.readOnly);
      setConflict(kept.conflict);

      const ed = monaco.editor.create(host.current, {
        model: kept.model,
        theme: THEME,
        readOnly: !!kept.readOnly,
        automaticLayout: true,
        fontFamily: getComputedStyle(document.documentElement).getPropertyValue("--font-mono").trim(),
        fontSize: 12.5,
        lineHeight: 20,
        // The pane is narrow and shares the window with a conversation, so
        // every pixel of chrome is one the code does not get.
        minimap: { enabled: false },
        overviewRulerLanes: 0,
        overviewRulerBorder: false,
        scrollBeyondLastLine: false,
        renderLineHighlight: "none",
        lineNumbersMinChars: 3,
        folding: true,
        padding: { top: 10, bottom: 10 },
        smoothScrolling: true,
        scrollbar: { verticalScrollbarSize: 8, horizontalScrollbarSize: 8, useShadows: false },
        // No language service is registered (see `lib/monaco.ts`), so the only
        // completions on offer are other words in the file. Useful while
        // typing an identifier, and never a popup claiming to know the API.
        quickSuggestions: false,
        wordBasedSuggestions: "currentDocument",
      });
      editorRef.current = ed;
      setReady(true);

      savers.set(path, () => write());
      ed.addAction({
        id: "poiesis.save",
        label: "Save",
        keybindings: [monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS],
        run: () => void write(),
      });
      // Run in reverse on the way out: the view is noted, the editor goes, and
      // then the model goes too unless it holds something unsaved.
      disposers.push({
        dispose: () => {
          kept.mounted = false;
          if (!useAppStore.getState().unsavedFiles[path]) drop(path);
        },
      });
      disposers.push(ed);
      disposers.push({ dispose: () => void (kept.view = ed.saveViewState()) });
      if (kept.view) ed.restoreViewState(kept.view);

      // The palette is CSS; Monaco's copy of it is not, so the theme has to be
      // rebuilt when the mode flips or the editor would keep the old one.
      const obs = new MutationObserver(() => defineTheme());
      obs.observe(document.documentElement, { attributes: true, attributeFilter: ["data-mode"] });
      disposers.push({ dispose: () => obs.disconnect() });

      if (line) {
        ed.revealLineInCenter(line);
        ed.setPosition({ lineNumber: line, column: 1 });
      }
    })();

    return () => {
      cancelled = true;
      savers.delete(path);
      editorRef.current = null;
      // Reverse order: the editor lets go of the model before the model goes.
      for (const d of disposers.reverse()) d.dispose();
      disposers = [];
    };
    // `line` deliberately absent: reopening the same file at another line must
    // move the cursor, not tear the buffer down and lose the edits in it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path, conversationId, setUnsaved]);

  // The agent writes to the same files these tabs hold open, and there is no
  // watcher — so a clean buffer would sit there showing yesterday's text with
  // nothing to hint that the file moved under it. Re-reading whenever the
  // window comes back catches that at the one moment the user is about to look
  // at it again. A *dirty* buffer is never touched: their edits win until they
  // say otherwise, and a save will raise the conflict bar if it comes to that.
  useEffect(() => {
    if (!ready || dirty) return;
    const sync = async () => {
      const b = buffers.get(path);
      if (!b || useAppStore.getState().unsavedFiles[path]) return;
      const { model } = b;
      try {
        const file = await readFileForEdit(path, conversationId ?? undefined);
        if (model.isDisposed() || file.modified === b.modified || file.content === model.getValue()) return;
        // Position and folds survive an edit operation; `setValue` would reset
        // the view to the top of a file the user was reading halfway down.
        model.pushEditOperations(
          [],
          [{ range: model.getFullModelRange(), text: file.content }],
          () => null
        );
        b.modified = file.modified;
        b.savedVersion = model.getAlternativeVersionId();
        setUnsaved(path, false);
      } catch {
        // Gone or unreadable: the tab's own `gone` check in `ItemView` closes
        // it. Nothing useful to say from in here.
      }
    };
    window.addEventListener("focus", sync);
    return () => window.removeEventListener("focus", sync);
  }, [ready, dirty, path, conversationId, setUnsaved]);

  // A second open of an already-open file (a click in the tree, a search hit)
  // just moves the cursor.
  useEffect(() => {
    const ed = editorRef.current;
    if (!ready || !ed || !line) return;
    ed.revealLineInCenter(line);
    ed.setPosition({ lineNumber: line, column: 1 });
  }, [line, ready]);

  /** Take what is on disk now, discarding the buffer. */
  const reload = async () => {
    try {
      const file = await readFileForEdit(path, conversationId ?? undefined);
      const b = buffers.get(path);
      if (!b) return;
      // `pushEditOperations` rather than `setValue`, so the reload is one undo
      // step away rather than wiping the history along with the text.
      b.model.pushEditOperations(
        [],
        [{ range: b.model.getFullModelRange(), text: file.content }],
        () => null
      );
      b.modified = file.modified;
      b.savedVersion = b.model.getAlternativeVersionId();
      b.conflict = false;
      setUnsaved(path, false);
      setConflict(false);
      setError(null);
    } catch (e) {
      setError(String(e));
    }
  };

  if (error && !ready) return <div className="canvas-loading">{error}</div>;

  return (
    <div className="editor-wrap">
      {conflict && (
        <div className="editor-bar conflict" role="alert">
          <span>
            This file changed on disk while you were editing — most likely the agent wrote to it.
          </span>
          <button className="wb-link" onClick={() => void reload()} disabled={saving}>
            Use the disk version
          </button>
          <button className="wb-link" onClick={() => void write(true)} disabled={saving}>
            Keep mine
          </button>
        </div>
      )}
      {readOnly && !conflict && (
        <div className="editor-bar note">
          <span>Read-only — {readOnly}</span>
        </div>
      )}
      {error && ready && !conflict && (
        <div className="editor-bar error" role="alert">
          <span>{error}</span>
        </div>
      )}
      <div className="editor-host" ref={host} />
      {/* A status line rather than a toolbar: the tab already carries the dot,
          and the pane header carries the Save button. This says what the file
          is doing right now. */}
      <div className="editor-status">
        {saving ? "Saving…" : dirty ? "Unsaved — ⌘S / Ctrl+S to save" : ready ? "Saved" : "Loading…"}
      </div>
    </div>
  );
}
