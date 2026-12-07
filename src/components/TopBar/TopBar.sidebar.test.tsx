/**
 * @vitest-environment jsdom
 *
 * The sidebar toggle is all that is left of a hidden sidebar, so it also says when
 * something in there is waiting or running.
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import TopBar from "./TopBar";
import { useAppStore } from "../../lib/store";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
Element.prototype.scrollTo = () => {};
Element.prototype.scrollIntoView = () => {};

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  useAppStore.setState({
    conversations: [],
    activeConversationId: null,
    view: "chat",
    itemTabs: [],
    activeItemId: null,
    railCollapsed: false,
    runSummaries: {},
    waiting: [],
    runningJob: null,
    changeProposals: [],
    consolidationPending: null,
  } as never);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const toggle = () => container.querySelector<HTMLButtonElement>(".topbar-left .sidebar-toggle")!;
const job = { runningJob: { job_name: "Digest" } } as never;

describe("the sidebar toggle", () => {
  it("hides the sidebar and offers to show it again", () => {
    act(() => root.render(<TopBar />));
    expect(toggle().getAttribute("aria-label")).toBe("Hide sidebar");
    act(() => toggle().click());
    expect(useAppStore.getState().railCollapsed).toBe(true);
    expect(toggle().getAttribute("aria-label")).toBe("Show sidebar");
    expect(toggle().querySelector(".toggle-badge")).toBeNull();
  });

  it("marks a job running behind a hidden sidebar, and only then", () => {
    act(() => useAppStore.setState(job));
    act(() => root.render(<TopBar />));
    expect(toggle().querySelector(".toggle-badge")).toBeNull();
    act(() => useAppStore.setState({ railCollapsed: true }));
    expect(toggle().querySelector(".toggle-badge")).not.toBeNull();
    expect(toggle().getAttribute("aria-label")).toBe("Show sidebar (running “Digest”)");
  });
});
