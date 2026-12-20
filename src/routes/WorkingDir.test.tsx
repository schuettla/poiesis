/**
 * @vitest-environment jsdom
 *
 * Settings → Working dir: Open builds the path the way the system writes it.
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const openPath = vi.fn();
let path = "";
vi.mock("../lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/api")>()),
  inTauri: () => true,
  dataDirOverview: () =>
    Promise.resolve({ path, total_bytes: 10, entries: [{ name: "models", is_dir: true, size_bytes: 10 }] }),
  openPath: (...a: unknown[]) => openPath(...a),
}));

import WorkingDir from "./WorkingDir";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  openPath.mockReset();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("Open", () => {
  it.each([
    ["C:\\Users\\you\\poiesis", "C:\\Users\\you\\poiesis\\models"],
    ["/home/you/.local/share/poiesis", "/home/you/.local/share/poiesis/models"],
  ])("opens an entry of %s", async (dir, expected) => {
    path = dir;
    await act(async () => root.render(<WorkingDir />));
    const open = [...container.querySelectorAll("button")].find((b) => b.textContent === "Open")!;
    act(() => open.click());
    expect(openPath).toHaveBeenCalledWith(expected);
  });
});
