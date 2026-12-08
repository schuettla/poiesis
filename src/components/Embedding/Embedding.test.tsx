/**
 * @vitest-environment jsdom
 *
 * `EMR-UI-1`/`-3`/`-8`: Models → Embedding, the switch dialog, and Runtime's
 * processes-only cards. Rendered as the desktop app sees them.
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  embedEngineStatus: vi.fn(),
  listEmbedModels: vi.fn(),
  embedSwitchImpact: vi.fn(),
  setEmbedSource: vi.fn(),
  downloadEmbedModel: vi.fn(),
  deleteEmbedModel: vi.fn(),
  rerankEngineStatus: vi.fn(),
}));

const entry = (name: string, languages: string) => ({ name, note: "", size_label: "~1 MB", languages });
const cloudModel = (provider: string, model: string, name: string, shortens: boolean) => ({
  source: `${provider}:${model}`,
  provider,
  model,
  name,
  context: 8192,
  price_per_mtok: 0.02,
  shortens,
  native_dims: shortens ? 1536 : null,
});

vi.mock("../../lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/api")>()),
  ...m,
  inTauri: () => true,
  embedCatalog: () => Promise.resolve([entry("embeddinggemma-2", "Many languages"), entry("bge-small-en-v1.5", "English")]),
  embedCloudCatalog: () =>
    Promise.resolve({
      models: [cloudModel("openrouter", "openai/text-embedding-3-small", "Small", true)],
      openrouter_key: true,
      openai_key: false,
      fetched_at: 1,
      error: null,
      selected: null,
      servers: [{ id: "ep1", label: "Ollama", models: ["nomic-embed-text"], reachable: true }],
    }),
  rerankCatalog: () => Promise.resolve([{ name: "bge-reranker-base", size_label: "~540 MB", note: "" }]),
  listRerankModels: () => Promise.resolve([]),
}));

import EmbeddingModels from "./EmbeddingModels";
import EmbeddingRuntime from "./EmbeddingRuntime";
import { useAppStore } from "../../lib/store";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const status = (over: object = {}) => ({
  engine_installed: true,
  model_installed: true,
  model_name: "embeddinggemma-2",
  model_path: "C:/m/a.gguf",
  running: false,
  source_kind: "local",
  space_id: "embeddinggemma-2",
  last_error: null,
  source_label: null,
  port: null,
  loaded_path: null,
  on_disk: null,
  ...over,
});

const embedded = {
  same_space: false,
  notes: 12,
  folders: [{ path: "C:/work/reports", files: 80, chunks: 300 }],
  pieces: 320,
  approx_tokens: 120_000,
  approx_usd: null,
  folders_usd: null,
};
const nothing = { ...embedded, notes: 0, folders: [], pieces: 0, approx_tokens: 0 };

let container: HTMLDivElement;
let root: Root;
const rereadFolders = vi.fn(() => Promise.resolve());

beforeEach(() => {
  Object.values(m).forEach((f) => f.mockReset());
  m.embedEngineStatus.mockResolvedValue(status());
  m.listEmbedModels.mockResolvedValue([
    { id: "g", name: "embeddinggemma-2", path: "C:/m/a.gguf", is_default: true },
    { id: "b", name: "bge-small-en-v1.5", path: "C:/m/b.gguf", is_default: false },
  ]);
  m.embedSwitchImpact.mockResolvedValue(embedded);
  m.setEmbedSource.mockResolvedValue("x");
  m.rerankEngineStatus.mockResolvedValue({ enabled: false, model_installed: false });
  rereadFolders.mockClear();
  useAppStore.setState({ rereadFolders, kept: {} } as never);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const text = () => container.textContent ?? "";
const row = (name: string) =>
  Array.from(container.querySelectorAll<HTMLElement>(".model-row")).find(
    (r) => r.querySelector(".model-row-name")?.textContent === name
  )!;
const button = (within: ParentNode, label: string) =>
  Array.from(within.querySelectorAll("button")).find((b) => b.textContent === label)!;
const click = async (el: HTMLElement) => act(async () => el.click());
/** Opens a row's Details and gives the whole row back, details and all. */
const details = async (name: string) => {
  await click(row(name).querySelector<HTMLElement>(`[aria-label="Details for ${name}"]`)!);
  return row(name).parentElement!;
};
const dialog = () => container.querySelector<HTMLElement>('[role="alertdialog"]');
const rereadBox = () => dialog()!.querySelector<HTMLInputElement>('input[type="checkbox"]')!;

describe("Models → Embedding", () => {
  it("draws what was loaded at start before its own calls answer", async () => {
    await useAppStore.getState().preloadModelTabs();
    useAppStore.setState({ providers: [{ id: "openrouter", name: "OpenRouter", key_set: true }] } as never);
    await useAppStore.getState().preloadModelTabs();
    const never = () => new Promise(() => {});
    m.embedEngineStatus.mockImplementation(never);
    m.listEmbedModels.mockImplementation(never);
    act(() => root.render(<EmbeddingModels />));
    expect(row("embeddinggemma-2").textContent).toContain("In use");
    expect(text()).toContain("Via OpenRouter");
  });

  it("groups by where a model runs, and says the rule under the one in use", async () => {
    await act(async () => root.render(<EmbeddingModels />));
    for (const heading of ["On this PC", "Via OpenRouter", "Your server · Ollama", "Add models"]) {
      expect(text()).toContain(heading);
    }
    expect(row("embeddinggemma-2").textContent).toContain("In use");
    expect(row("Small").textContent).toContain("$0.02 / M tokens");
    expect(text()).toContain("switching means embedding them again");
    // No key: no group, as on the Chat tab. "Connect an account" is the way in.
    expect(text()).not.toContain("Via OpenAI");
  });

  it("shows what a switch costs, and Cancel changes nothing", async () => {
    await act(async () => root.render(<EmbeddingModels />));
    await click(button(row("bge-small-en-v1.5"), "Use"));
    expect(m.embedSwitchImpact).toHaveBeenCalledWith("local:b");
    const said = dialog()!.textContent!;
    expect(said).toContain("Switch to bge-small-en-v1.5?");
    expect(said).toContain("12 notes");
    expect(said).toContain("1 folder (80 files)");
    expect(said).toContain("reports");
    expect(said).toContain("About 320 pieces");
    expect(said).toContain("Stays on this PC.");
    expect(rereadBox().checked).toBe(true);

    await click(button(dialog()!, "Cancel"));
    expect(dialog()).toBeNull();
    expect(m.setEmbedSource).not.toHaveBeenCalled();
  });

  it("re-reads the folders after a local switch when the box stays ticked", async () => {
    await act(async () => root.render(<EmbeddingModels />));
    await click(button(row("bge-small-en-v1.5"), "Use"));
    await click(button(dialog()!, "Switch"));
    expect(m.setEmbedSource).toHaveBeenCalledWith("local:b");
    expect(rereadFolders).toHaveBeenCalledWith(["C:/work/reports"]);
  });

  it("asks before sending anything to a provider, with the box off", async () => {
    m.embedSwitchImpact.mockResolvedValue({ ...embedded, approx_usd: 0.24, folders_usd: 0.2 });
    await act(async () => root.render(<EmbeddingModels />));
    await click(button(row("Small"), "Use"));
    const said = dialog()!.textContent!;
    expect(said).toContain("What goes to OpenRouter");
    expect(said).toContain("about $0.24, billed to your OpenRouter key");
    expect(said).toContain("about $0.20");
    expect(rereadBox().checked).toBe(false);
    // The same card as the local version, whose size is fixed in CSS.
    expect(dialog()!.classList.contains("embed-switch")).toBe(true);

    await click(button(dialog()!, "Switch"));
    expect(m.setEmbedSource).toHaveBeenCalledWith("openrouter:openai/text-embedding-3-small@768");
    expect(rereadFolders).not.toHaveBeenCalled();
  });

  it("with nothing embedded, asks only for a provider", async () => {
    m.embedSwitchImpact.mockResolvedValue(nothing);
    await act(async () => root.render(<EmbeddingModels />));
    await click(button(row("Small"), "Use"));
    expect(dialog()!.textContent).toContain("Use Small?");
    expect(dialog()!.textContent).toContain("What goes to OpenRouter");
    expect(dialog()!.textContent).not.toContain("embedded again");
    await click(button(dialog()!, "Cancel"));

    await click(button(row("bge-small-en-v1.5"), "Use"));
    expect(dialog()).toBeNull();
    expect(m.setEmbedSource).toHaveBeenCalledWith("local:b");
  });

  it("asks nothing when the choice is the space already in use", async () => {
    m.embedSwitchImpact.mockResolvedValue({ ...embedded, same_space: true });
    await act(async () => root.render(<EmbeddingModels />));
    await click(button(row("Small"), "Use"));
    expect(dialog()).toBeNull();
    expect(m.setEmbedSource).toHaveBeenCalledWith("openrouter:openai/text-embedding-3-small@768");
  });

  it("downloads from the Recommended door without switching, and says why one failed", async () => {
    m.listEmbedModels.mockResolvedValue([{ id: "g", name: "embeddinggemma-2", path: "C:/m/a.gguf", is_default: true }]);
    m.downloadEmbedModel.mockRejectedValue(new Error("The download stopped."));
    await act(async () => root.render(<EmbeddingModels />));
    await click(container.querySelector<HTMLElement>(".add-door")!);
    await click(button(container.querySelector(".catalog-list")!, "Download"));
    expect(m.downloadEmbedModel).toHaveBeenCalled();
    expect(m.setEmbedSource).not.toHaveBeenCalled();
    expect(rereadFolders).not.toHaveBeenCalled();
    expect(text()).toContain("The download stopped.");
    expect(row("embeddinggemma-2").textContent).toContain("In use");
  });

  it("counts what removing the model in use costs", async () => {
    await act(async () => root.render(<EmbeddingModels />));
    await click(button(await details("embeddinggemma-2"), "Delete from this PC"));
    expect(m.embedSwitchImpact).toHaveBeenCalledWith(null);
    expect(dialog()!.textContent).toContain("Remove embeddinggemma-2?");
    expect(dialog()!.textContent).toContain("by keyword only");
    expect(dialog()!.querySelector('input[type="checkbox"]')).toBeNull();
    await click(button(dialog()!, "Remove"));
    expect(m.deleteEmbedModel).toHaveBeenCalledWith("g");
  });
});

describe("Runtime → Embedding", () => {
  it("shows the process and no model picker", async () => {
    m.embedEngineStatus.mockResolvedValue(status({ running: true, port: 51234, loaded_path: "C:\\m\\a.gguf" }));
    await act(async () => root.render(<EmbeddingRuntime />));
    expect(text()).toContain("Running");
    expect(text()).toContain("127.0.0.1:51234 · this PC only");
    expect(text()).toContain("a.gguf");
    expect(button(container, "Stop")).toBeTruthy();
    expect(container.querySelector(".model-row")).toBeNull();
    expect(text()).not.toContain("Rerank server");
  });

  it("says Not used when the model runs elsewhere", async () => {
    m.embedEngineStatus.mockResolvedValue(
      status({ source_kind: "cloud", source_label: "OpenRouter", space_id: "openrouter:x@768" })
    );
    await act(async () => root.render(<EmbeddingRuntime />));
    expect(text()).toContain("Not used");
    expect(text()).toContain("Your embedding model runs at OpenRouter.");
    expect(text()).not.toContain("Address");
  });
});
