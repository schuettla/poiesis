/**
 * @vitest-environment jsdom
 *
 * The Recommended door leads with the best few for this PC; the rest are one click away.
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CatalogEntry, Fit } from "../lib/api";

let catalog: CatalogEntry[] = [];

vi.mock("../lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/api")>()),
  inTauri: () => true,
  detectHardware: () => Promise.reject(new Error("off")),
  runtimeOverview: () => Promise.reject(new Error("off")),
  recommendedCatalog: () => Promise.resolve(catalog),
}));

import Models from "./Models";
import { useAppStore } from "../lib/store";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const entry = (name: string, fit: Fit): CatalogEntry => ({
  id: name,
  name,
  description: "",
  quant: "Q4",
  size_mb: 2048,
  vision: true,
  mmproj_mb: 811,
  url: `https://example.com/${name}.gguf`,
  source: "curated",
  license: null,
  fit,
  speed: "",
});

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const names = () => Array.from(container.querySelectorAll(".catalog-row .model-row-name")).map((n) => n.textContent);
const press = (label: string) =>
  act(async () =>
    Array.from(container.querySelectorAll("button"))
      .find((b) => b.textContent?.includes(label))!
      .click()
  );

async function open(list: CatalogEntry[], downloads: Record<string, number> = {}) {
  catalog = list;
  useAppStore.setState({ libraryModels: [], models: [], modelDownloads: downloads });
  await act(async () => root.render(<Models />));
  await press("Recommended for this PC");
}

describe("the Recommended door", () => {
  const list = [entry("a", "great"), entry("b", "great"), entry("c", "slow"), entry("d", "slow"), entry("e", "wont-fit")];

  it("shows the best three, and all of them on request", async () => {
    await open(list);
    expect(names()).toEqual(["a", "b", "c"]);
    await press("Show all 5 models");
    expect(names()).toEqual(["a", "b", "c", "d", "e"]);
    await press("Show fewer");
    expect(names()).toEqual(["a", "b", "c"]);
  });

  it("keeps a running download in sight", async () => {
    await open(list, { d: 40 });
    expect(names()).toEqual(["a", "b", "c", "d"]);
  });

  it("says so when nothing fits", async () => {
    await open([entry("e", "wont-fit")]);
    expect(names()).toEqual([]);
    expect(container.textContent).toContain("None of these fit this PC");
  });

  it("keeps the size column to the size", async () => {
    await open(list);
    expect(container.querySelector(".catalog-size")?.textContent).toBe("2.8 GB");
  });
});
