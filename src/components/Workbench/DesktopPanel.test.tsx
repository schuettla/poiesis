/**
 * @vitest-environment jsdom
 *
 * `CU-UI-4`: what the Desktop tab says while I work in an app, and after.
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DesktopPanelState } from "../../lib/api";

const stopRun = vi.fn<(id: string) => Promise<boolean>>(() => Promise.resolve(true));
vi.mock("../../lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/api")>()),
  stopRun: (id: string) => stopRun(id),
}));

import DesktopPanel from "./DesktopPanel";
import { useAppStore } from "../../lib/store";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

const state = (over: Partial<DesktopPanelState> = {}): DesktopPanelState => ({
  app: "Notepad",
  title: "list.txt - Notepad",
  picture: null,
  trail: ["looked at Notepad", "typed into Notepad"],
  live: true,
  reading: false,
  ...over,
});

const show = (over: Partial<DesktopPanelState> = {}, running = true) =>
  act(() => {
    useAppStore.setState({
      desktopSessions: { c1: state(over) },
      liveRuns: running ? ({ c1: { runId: "r1" } } as never) : {},
    });
    root.render(<DesktopPanel conversationId="c1" />);
  });

const title = () => container.querySelector(".wb-desktop-title")?.textContent;
const stop = () => container.querySelector<HTMLButtonElement>(".wb-desktop-stop");

beforeEach(() => {
  stopRun.mockClear();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("the Desktop panel", () => {
  it("says whether I am using, reading, or used the app", () => {
    show();
    expect(title()).toBe("I'm using Notepad.");
    show({ reading: true });
    expect(title()).toBe("I'm reading Notepad.");
    show({ live: false });
    expect(title()).toBe("I used Notepad.");
    expect(container.querySelector(".wb-desktop-trail")?.textContent).toBe("looked at Notepad · typed into Notepad");
  });

  it("has Stop only while I work, and it stops the run", () => {
    show();
    act(() => stop()!.click());
    expect(stopRun).toHaveBeenCalledWith("r1");
    show({ live: false });
    expect(stop()).toBeNull();
    show({}, false);
    expect(stop()).toBeNull();
  });

  it("says what I looked at only when there is a picture", () => {
    show();
    expect(container.querySelector(".wb-desktop-seen")).toBeNull();
    show({ picture: "C:\\s\\desktop-1.png" });
    expect(container.querySelector(".wb-desktop-seen")?.textContent).toBe("This is what I looked at.");
  });
});
