/**
 * @vitest-environment jsdom
 *
 * `EYE-UI-3`: a local model's row tells and fixes whether it can see.
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Models from "./Models";
import type { ModelEntry } from "../lib/api";
import { useAppStore } from "../lib/store";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const pick = vi.fn();
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: () => pick(), save: vi.fn() }));

const set = vi.fn();
const fetchEyes = vi.fn();
let container: HTMLDivElement;
let root: Root;

const entry = (over: Partial<ModelEntry>): ModelEntry => ({
  id: "m1",
  name: "Gemma",
  path: "C:/models/gemma.gguf",
  quant: null,
  size_bytes: 1048576,
  vision: false,
  role: "chat",
  is_default: false,
  added_at: 0,
  ...over,
});

beforeEach(() => {
  pick.mockReset();
  set.mockReset();
  fetchEyes.mockReset();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const text = () => container.textContent ?? "";
const button = (label: string) =>
  Array.from(container.querySelectorAll("button")).find((b) => b.textContent?.startsWith(label));
const press = (label: string) => act(async () => button(label)!.click());

async function open(over: Partial<ModelEntry>, downloads: Record<string, number> = {}) {
  useAppStore.setState({
    libraryModels: [entry(over)],
    models: [],
    setModelVisionFile: set,
    fetchVisionFile: fetchEyes,
    modelDownloads: downloads,
  });
  await act(async () => root.render(<Models />));
  await press("Details");
}

describe("a local model and its vision file", () => {
  it("adds the file the person picks", async () => {
    pick.mockResolvedValue("C:/models/mmproj.gguf");
    await open({});
    expect(button("Remove the vision file")).toBeUndefined();
    await press("Add a vision file");
    expect(set).toHaveBeenCalledWith("m1", "C:/models/mmproj.gguf");
  });

  it("does nothing when the picker is closed", async () => {
    pick.mockResolvedValue(null);
    await open({});
    await press("Add a vision file");
    expect(set).not.toHaveBeenCalled();
  });

  it("says why a wrong file was turned down", async () => {
    pick.mockResolvedValue("C:/models/other.gguf");
    set.mockRejectedValue('That isn\'t a vision file. Look for a .gguf with "mmproj" in its name.');
    await open({});
    await press("Add a vision file");
    expect(text()).toContain("That isn't a vision file.");
  });

  it("unlinks the file of a model that sees", async () => {
    await open({ vision: true, mmproj_path: "C:/models/mmproj.gguf" });
    expect(button("Add a vision file")).toBeUndefined();
    await press("Remove the vision file");
    expect(set).toHaveBeenCalledWith("m1", null);
  });

  it("says when the engine could not take the file, and offers both ways out", async () => {
    await open({ vision_failed: true, mmproj_path: "C:/models/mmproj.gguf" });
    expect(text()).toContain("Couldn't load its vision file; it runs without images.");
    expect(button("Add a vision file")).toBeDefined();
    expect(button("Remove the vision file")).toBeDefined();
  });

  it("a model from before vision files came with it can fetch its own", async () => {
    await open({ vision_download_mb: 811 });
    await press("Download its vision file (811 MB)");
    expect(fetchEyes).toHaveBeenCalledWith("m1");
  });

  it("shows the vision file arriving, and offers no second download meanwhile", async () => {
    await open({ vision_download_mb: 811 }, { "eyes:m1": 42 });
    expect(text()).toContain("Downloading its vision file so it can see images… 42%");
    expect(button("Download its vision file")).toBeUndefined();
  });
});
