/**
 * @vitest-environment jsdom
 *
 * `CU-UI-1`: the desktop experiment's card downloads the driver when asked, and only then.
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DesktopStatus, ExperimentInfo } from "../lib/api";
import { experiment } from "../lib/experiments.fixture";

const install = vi.fn<() => Promise<DesktopStatus>>();
const list = vi.fn<() => Promise<ExperimentInfo[]>>();
const allow = vi.fn<(which: string) => Promise<void>>(() => Promise.resolve());
vi.mock("../lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/api")>()),
  inTauri: () => true,
  installDesktopDriver: () => install(),
  experimentsList: () => list(),
  experimentsSeen: () => Promise.resolve(),
  experimentReport: () => new Promise(() => {}),
  askMacPermission: (which: string) => allow(which),
}));

import Experiments from "./Experiments";
import { useAppStore } from "../lib/store";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const desktop = (met: boolean): ExperimentInfo =>
  experiment({
    id: "desktop",
    title: "Use apps on your desktop",
    requires: [
      { kind: "desktop-system", label: "64-bit Windows", met: true, fix_view: null },
      { kind: "desktop-driver", label: "The desktop driver (33 MB)", met, fix_view: "desktop-driver" },
    ],
    can_turn_on: met,
  });

let container: HTMLDivElement;
let root: Root;

const button = (label: string) =>
  Array.from(container.querySelectorAll("button")).find((b) => b.textContent?.trim() === label);

beforeEach(() => {
  install.mockReset();
  allow.mockClear();
  list.mockReset().mockResolvedValue([desktop(false)]);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  useAppStore.setState({ experiments: [desktop(false)] });
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const render = () => act(async () => root.render(<Experiments />));

/** The card as a Mac shows it before anything is allowed. */
const onMac = (): ExperimentInfo => ({
  ...desktop(false),
  requires: [
    { kind: "desktop-system", label: "A Mac with an Apple chip", met: true, fix_view: null },
    { kind: "desktop-driver", label: "The desktop driver (72 MB)", met: true, fix_view: null },
    { kind: "mac-accessibility", label: "Accessibility allowed for Poiesis", met: false, fix_view: null },
    { kind: "mac-screen", label: "Screen Recording allowed for Poiesis", met: false, fix_view: null },
  ],
});

const show = async (e: ExperimentInfo) => {
  list.mockResolvedValue([e]);
  useAppStore.setState({ experiments: [e] });
  await render();
};

const allows = () => Array.from(container.querySelectorAll("button")).filter((b) => b.textContent === "Allow");

describe("what a system needs from its card", () => {
  it("shows the note only when there is one", async () => {
    await render();
    expect(container.querySelector(".exp-system-note")).toBeNull();
    await show({ ...desktop(false), note: "Your desktop runs on Wayland." });
    expect(container.querySelector(".exp-system-note")?.textContent).toBe("Your desktop runs on Wayland.");
  });

  it("asks macOS for the permission of that row, and says what to do after", async () => {
    await show(onMac());
    expect(allows()).toHaveLength(2);
    expect(container.textContent).not.toContain("Turn on Poiesis");
    await act(async () => allows()[1].click());
    expect(allow).toHaveBeenLastCalledWith("screen");
    await act(async () => allows()[0].click());
    expect(allow).toHaveBeenLastCalledWith("accessibility");
    expect(container.textContent).toContain("Turn on Poiesis in the list that opened.");
  });

  it("reads the needs again when the window gets the focus back", async () => {
    await show(onMac());
    const read = list.mock.calls.length;
    await act(async () => void window.dispatchEvent(new Event("focus")));
    expect(list.mock.calls.length).toBe(read + 1);
  });

  it("has no Allow where nothing is to be allowed", async () => {
    await render();
    expect(allows()).toHaveLength(0);
  });
});

describe("the desktop driver on its card", () => {
  it("offers Download for the unmet need, and nothing on opening", async () => {
    await render();
    expect(button("Download")).toBeTruthy();
    expect(button("Set up")).toBeUndefined();
    expect(install).not.toHaveBeenCalled();
  });

  it("downloads, then reads the list again", async () => {
    let finish!: (s: DesktopStatus) => void;
    install.mockReturnValue(new Promise((r) => (finish = r)));
    await render();
    await act(async () => button("Download")!.click());
    expect(button("Getting it ready\u2026")!.disabled).toBe(true);
    list.mockResolvedValue([desktop(true)]);
    await act(async () => finish({ installed: true, version: "0.73.7", size_mb: 33 }));
    expect(install).toHaveBeenCalledTimes(1);
    expect(useAppStore.getState().experiments![0].can_turn_on).toBe(true);
    expect(button("Download")).toBeUndefined();
  });

  it("follows the download under way after leaving and coming back", async () => {
    let fail!: (e: string) => void;
    install.mockReturnValue(new Promise((_, r) => (fail = r)));
    await render();
    await act(async () => button("Download")!.click());
    act(() => root.unmount());
    root = createRoot(container);
    await render();
    expect(button("Getting it ready\u2026")!.disabled).toBe(true);
    await act(async () => fail("The download did not match. Nothing was installed."));
    expect(install).toHaveBeenCalledTimes(1);
    expect(container.querySelector(".exp-error")?.textContent).toContain("did not match");
    expect(button("Download")!.disabled).toBe(false);
  });
});
