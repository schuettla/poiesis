/**
 * @vitest-environment jsdom
 *
 * `EMR-UI-4`/`-5`: what the Files foot and the folder popover say about a
 * folder, and the first-need offer's three answers.
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  embedEngineStatus: vi.fn(),
  indexStatus: vi.fn(),
  estimateIndex: vi.fn(),
  listEmbedModels: vi.fn(),
}));

vi.mock("../../lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/api")>()),
  ...m,
  inTauri: () => true,
  setSetting: () => Promise.resolve(),
  embedCatalog: () => Promise.resolve([{ name: "embeddinggemma-2", size_label: "~310 MB" }]),
}));

import FolderHeader, { FolderIndexStatus } from "../Workbench/FolderHeader";
import EmbeddingOffer from "./EmbeddingOffer";
import { spaceModelName } from "./folderReading";
import { useAppStore } from "../../lib/store";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const local = {
  engine_installed: true,
  model_installed: true,
  source_kind: "local",
  space_id: "embeddinggemma-2",
  source_label: null,
};
const cloud = { ...local, source_kind: "cloud", space_id: "openrouter:openai/x@768", source_label: "OpenRouter" };
const read = {
  path: "C:/work/reports",
  state: "idle",
  file_count: 312,
  chunk_count: 900,
  skipped: [],
  size_bytes: 1000,
  updated_at: Date.now(),
  model: "embeddinggemma-2",
  stale_reason: null,
  changed_count: null,
};

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  Object.values(m).forEach((f) => f.mockReset());
  m.embedEngineStatus.mockResolvedValue(local);
  m.indexStatus.mockResolvedValue(null);
  m.estimateIndex.mockResolvedValue({ files: 40, approx_tokens: 1_200_000, approx_usd: 0.24 });
  m.listEmbedModels.mockResolvedValue([]);
  useAppStore.setState({
    conversations: [{ id: "c1", title: "c1", updatedAt: 1, messages: [], projectId: null, folderPath: read.path }],
    activeConversationId: "c1",
    projects: [],
    embedStatus: null,
    embedOffer: null,
    indexState: null,
    indexProgress: null,
    indexError: null,
    indexExplained: true,
    folderError: null,
  } as never);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const render = (node: React.ReactNode) => act(async () => root.render(node));
const text = () => container.textContent ?? "";
const button = (label: string) =>
  Array.from(container.querySelectorAll("button")).find((b) => b.textContent === label);
const click = (label: string) => act(async () => void button(label)!.click());

describe("the Files foot", () => {
  it("says only names can be searched without a model, and offers the fix", async () => {
    m.embedEngineStatus.mockResolvedValue({ ...local, model_installed: false, space_id: null });
    await render(<FolderIndexStatus />);
    expect(text()).toContain("I can only search this folder by file name.");
    expect(button("Read it")).toBeUndefined();
    await click("Set up embedding");
    expect(useAppStore.getState().embedOffer).toEqual({ stage: "asking" });
  });

  it("says what a provider would be sent before a folder is read", async () => {
    m.embedEngineStatus.mockResolvedValue(cloud);
    await render(<FolderIndexStatus />);
    expect(m.estimateIndex).toHaveBeenCalledWith({ conversationId: "c1" });
    expect(text()).toContain("Not read yet · about 1.2M tokens, about $0.24 at OpenRouter");
    expect(button("Read it")!.disabled).toBe(false);
  });

  it("asks no provider for an estimate with a model on this PC", async () => {
    await render(<FolderIndexStatus />);
    expect(text()).toContain("I haven't read this folder yet");
    expect(m.estimateIndex).not.toHaveBeenCalled();
  });

  it("says a read folder is searchable by meaning", async () => {
    m.indexStatus.mockResolvedValue(read);
    await render(<FolderIndexStatus />);
    expect(container.querySelector(".wb-state-title")!.textContent).toBe("Searchable by meaning");
    expect(container.querySelector(".wb-state-detail")!.textContent).toBe("312 files · just now");
  });

  it("says how many files changed since the folder was read", async () => {
    m.indexStatus.mockResolvedValue({ ...read, state: "stale", stale_reason: "files", changed_count: 3 });
    await act(async () => root.render(<FolderIndexStatus />));
    expect(text()).toContain("3 files changed since I read this");
    expect(button("Read again")).toBeTruthy();
  });

  it("never calls a folder searchable when its read after a switch stopped partway", async () => {
    m.indexStatus.mockResolvedValue({ ...read, state: "stale", stale_reason: "unfinished" });
    await render(<FolderIndexStatus />);
    expect(text()).toContain("I didn't finish reading this folder.");
    expect(text()).not.toContain("Searchable");
    expect(button("Read again")).toBeTruthy();
  });

  it("says why a folder needs reading again after a switch, and what that sends", async () => {
    m.embedEngineStatus.mockResolvedValue(cloud);
    m.indexStatus.mockResolvedValue({ ...read, state: "stale", stale_reason: "model", size_bytes: 0 });
    await render(<FolderIndexStatus />);
    expect(text()).toContain("Read with an earlier embedding model.");
    expect(text()).toContain("Reading it again is about 1.2M tokens, about $0.24 at OpenRouter.");
  });
});

describe("the folder popover", () => {
  it("says the same of the folder in its own section, with the model", async () => {
    m.indexStatus.mockResolvedValue(read);
    await render(<FolderHeader />);
    await act(async () => void container.querySelector<HTMLButtonElement>(".wb-context-btn")!.click());
    const section = container.querySelector(".wb-folder-state")!;
    expect(section.querySelector(".wb-state-title")!.textContent).toBe("Searchable by meaning");
    expect(section.querySelector(".wb-state-detail")!.textContent).toBe("312 files · embeddinggemma-2");
  });
});

describe("the first-need offer", () => {
  it("puts the size on the download button", async () => {
    useAppStore.setState({ embedOffer: { stage: "asking" } });
    await render(<EmbeddingOffer />);
    expect(text()).toContain("I can search your notes and folders by meaning. That needs an embedding model.");
    expect(button("Download (310 MB)")).toBeDefined();
  });

  it("names a model that is already on disk instead of a download", async () => {
    m.embedEngineStatus.mockResolvedValue({ ...local, model_installed: false, on_disk: "bge-small-en-v1.5" });
    useAppStore.setState({ embedOffer: { stage: "asking" } });
    await render(<EmbeddingOffer />);
    expect(button("Use bge-small-en-v1.5")).toBeDefined();
  });

  it("opens Models → Embedding without counting as a no", async () => {
    useAppStore.setState({ embedOffer: { stage: "asking" }, embedDeclined: false });
    await render(<EmbeddingOffer />);
    await click("Choose in Models");
    const state = useAppStore.getState();
    expect([state.view, state.modelsTabRequest, state.embedOffer, state.embedDeclined]).toEqual([
      "models",
      "embed",
      null,
      false,
    ]);
  });
});

it("names the model inside a space id", () => {
  expect(spaceModelName("openrouter:openai/text-embedding-3-small@768")).toBe("openai/text-embedding-3-small");
  expect(spaceModelName("endpoint:ep-1:nomic-embed-text:latest@768")).toBe("nomic-embed-text:latest");
  expect(spaceModelName("nomic-embed-text-v1.5#p1")).toBe("nomic-embed-text-v1.5");
});
