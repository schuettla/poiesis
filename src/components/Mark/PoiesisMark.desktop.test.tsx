/**
 * @vitest-environment jsdom
 *
 * `CU-UI-6`: while I work in an app on the desktop, the mark wears a short arc and says where.
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import PoiesisMark from "./PoiesisMark";
import { useAppStore } from "../../lib/store";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() =>
    useAppStore.setState({ presence: "active", remoteReachable: false, runSummaries: {}, subRuns: {}, desktopApp: null })
  );
  act(() => root.render(<PoiesisMark />));
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  act(() => useAppStore.setState({ desktopApp: null }));
});

const mark = () => container.querySelector("svg.poiesis-mark")!;

describe("the mark while I am on the desktop", () => {
  it("says which app, with an arc, and drops both after", () => {
    expect(mark().querySelector(".mark-desktop")).toBeNull();
    act(() => useAppStore.setState({ desktopApp: "Notepad" }));
    expect(mark().querySelectorAll(".mark-desktop")).toHaveLength(1);
    expect(mark().getAttribute("aria-label")).toBe("Poiesis Agent — working · using Notepad on your desktop");
    act(() => useAppStore.setState({ desktopApp: null }));
    expect(mark().querySelector(".mark-desktop")).toBeNull();
    expect(mark().getAttribute("aria-label")).toBe("Poiesis Agent — working");
  });
});
