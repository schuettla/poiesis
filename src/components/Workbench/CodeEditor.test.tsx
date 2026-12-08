/**
 * @vitest-environment jsdom
 *
 * Unsaved text outlives the editor that showed it: Preview and other tabs remove
 * the editor. A buffer with nothing unsaved is let go, and read afresh next time.
 * Monaco is stood in for by the few calls this file makes on it.
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  models: [] as { type: (text: string) => void; isDisposed: () => boolean }[],
  read: vi.fn(async () => ({ content: "on disk", modified: 1, read_only: null })),
  write: vi.fn(async () => ({ content: "", modified: 2, read_only: null })),
}));

vi.mock("../../lib/api", async (original) => ({
  ...(await original<Record<string, unknown>>()),
  readFileForEdit: m.read,
  writeTextFile: m.write,
}));

vi.mock("../../lib/monaco", () => {
  const createModel = (content: string) => {
    let text = content;
    let version = 1;
    let disposed = false;
    let changed = () => {};
    const model = {
      type: (next: string) => {
        text = next;
        version += 1;
        changed();
      },
      getValue: () => text,
      getAlternativeVersionId: () => version,
      setEOL: () => {},
      onDidChangeContent: (fn: () => void) => (changed = fn),
      isDisposed: () => disposed,
      dispose: () => (disposed = true),
    };
    m.models.push(model);
    return model;
  };
  const create = () => ({
    addAction: () => {},
    saveViewState: () => null,
    restoreViewState: () => {},
    dispose: () => {},
  });
  return {
    monaco: { editor: { createModel, create }, KeyMod: { CtrlCmd: 0 }, KeyCode: { KeyS: 0 } },
    defineTheme: () => {},
    languageForPath: () => "plaintext",
    eolOf: () => 0,
    THEME: "t",
  };
});

import CodeEditor, { editorText, saveFile } from "./CodeEditor";
import { useAppStore } from "../../lib/store";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
let n = 0;
let path: string;

const open = async () => {
  host = document.createElement("div");
  root = createRoot(host);
  await act(async () => root.render(<CodeEditor path={path} />));
  await act(() => vi.waitFor(() => expect(editorText(path)).toBeDefined()));
};
const close = () => act(() => root.unmount());
const type = (text: string) => act(() => m.models[m.models.length - 1].type(text));

beforeEach(() => {
  m.models.length = 0;
  m.read.mockClear();
  m.write.mockClear();
  useAppStore.setState({ unsavedFiles: {} });
  // A path per test: buffers are the module's own and outlive a render.
  path = `C:\\work\\${++n}.txt`;
});

describe("unsaved text", () => {
  it("is still there when the editor comes back", async () => {
    await open();
    type("mine");
    close();
    expect(editorText(path)).toBe("mine");
    await open();
    expect(editorText(path)).toBe("mine");
    expect(m.read).toHaveBeenCalledTimes(1);
    expect(m.models).toHaveLength(1);
    close();
  });

  it("can be saved with no editor showing it, and is then let go", async () => {
    await open();
    type("mine");
    close();
    await act(() => saveFile(path));
    expect(m.write).toHaveBeenCalledWith(path, "mine", undefined, 1);
    expect(useAppStore.getState().unsavedFiles[path]).toBeUndefined();
    expect(editorText(path)).toBeUndefined();
    expect(m.models[0].isDisposed()).toBe(true);
  });

  it("goes when its tab is discarded", async () => {
    await open();
    type("mine");
    close();
    act(() => useAppStore.getState().setUnsaved(path, false));
    expect(editorText(path)).toBeUndefined();
  });

  it("is not kept for a file that was only read", async () => {
    await open();
    close();
    expect(editorText(path)).toBeUndefined();
    await open();
    expect(m.read).toHaveBeenCalledTimes(2);
    close();
  });
});
