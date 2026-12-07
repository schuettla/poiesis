/**
 * `EYE-UI-3` and `EYE-10` in the store: a changed vision file reaches the running engine,
 * and a model that downloads with one fills one bar.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CatalogEntry, DownloadProgress, ModelEntry } from "./api";
import { useAppStore } from "./store";

const set = vi.fn();
const download = vi.fn();
const fetchEyes = vi.fn();
vi.mock("./api", async (orig) => ({
  ...(await orig<typeof import("./api")>()),
  setModelVisionFile: (id: string, path: string | null) => set(id, path),
  downloadModel: (args: unknown, onProgress: (p: DownloadProgress) => void) => download(args, onProgress),
  fetchVisionFile: (id: string, onProgress: (p: DownloadProgress) => void) => fetchEyes(id, onProgress),
}));

const load = vi.fn();

beforeEach(() => {
  set.mockReset();
  load.mockReset();
  download.mockReset();
  fetchEyes.mockReset();
  useAppStore.setState({ refreshLibrary: async () => {}, loadModelById: load, modelDownloads: {} });
});

describe("changing a model's vision file", () => {
  it("loads the running model again and keeps the chat's own model", async () => {
    useAppStore.setState({ loadedModelId: "m1", selectedModelId: "cloud:x" });
    load.mockImplementation(async () => useAppStore.setState({ selectedModelId: "m1" }));
    await useAppStore.getState().setModelVisionFile("m1", "eyes.gguf");
    expect(set).toHaveBeenCalledWith("m1", "eyes.gguf");
    expect(load).toHaveBeenCalledWith("m1");
    expect(useAppStore.getState().selectedModelId).toBe("cloud:x");
  });

  it("starts nothing for a model that is not running", async () => {
    useAppStore.setState({ loadedModelId: "other" });
    await useAppStore.getState().setModelVisionFile("m1", null);
    expect(load).not.toHaveBeenCalled();
  });
});

describe("a download with a vision file", () => {
  it("fills one bar over both files", async () => {
    const seen: unknown[] = [];
    const entry = { id: "g", name: "G", url: "u", quant: "q", size_mb: 3000, mmproj_url: "v", mmproj_mb: 1000 };
    download.mockImplementation(async (_: unknown, onProgress: (p: DownloadProgress) => void) => {
      const at = (label: string, received: number) => {
        onProgress({ label, received, total: 100 } as DownloadProgress);
        seen.push(useAppStore.getState().modelDownloads.g);
      };
      at("Getting your model ready", 100);
      at("Getting its eyes ready", 0);
      at("Getting its eyes ready", 100);
    });
    await useAppStore.getState().downloadCatalogModel(entry as CatalogEntry);
    expect(seen).toEqual([75, 75, 100]);
  });
});

describe("a model downloaded before vision files came with it", () => {
  it("gets its vision file once a session, unasked, and the running engine is loaded with it", async () => {
    const library = [
      { id: "old", name: "Gemma", vision: false, vision_download_mb: 811 },
      { id: "sees", name: "Gemma 4", vision: true, vision_download_mb: null },
    ] as ModelEntry[];
    useAppStore.setState({ libraryModels: library, loadedModelId: "old", selectedModelId: "old" });
    const seen: unknown[] = [];
    fetchEyes.mockImplementation(async (_: string, onProgress: (p: DownloadProgress) => void) => {
      onProgress({ label: "Getting its eyes ready", received: 50, total: 100 } as DownloadProgress);
      seen.push(useAppStore.getState().modelDownloads["eyes:old"]);
    });
    useAppStore.getState().fetchVisionFiles();
    useAppStore.getState().fetchVisionFiles();
    await vi.waitFor(() => expect(load).toHaveBeenCalledWith("old"));
    expect(fetchEyes).toHaveBeenCalledTimes(1);
    expect(fetchEyes.mock.calls[0][0]).toBe("old");
    expect(seen).toEqual([50]);
    expect(useAppStore.getState().modelDownloads).toEqual({});
  });
});
