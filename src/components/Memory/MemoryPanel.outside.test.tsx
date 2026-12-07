/**
 * @vitest-environment jsdom
 *
 * `VLT-14`: a fact saved in a turn that had read outside content says so, until it is kept or edited.
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Fact } from "../../lib/api";

const entry = (name: string, origin: string | null): Fact =>
  ({ name, description: name, kind: "fact", created: "2026-12-01", source_conversation: null, body: `body of ${name}`, scope: "global", origin }) as Fact;

vi.mock("../../lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/api")>()),
  inTauri: () => true,
  listMemoryFacts: () => Promise.resolve([entry("from-a-page", "outside"), entry("said-by-you", null)]),
  listEarlierVersions: () => Promise.resolve([]),
  listUnsure: () => Promise.resolve([]),
  listLetGo: () => Promise.resolve([]),
  listRecentChanges: () => Promise.resolve([]),
  getProfile: () => Promise.resolve(null),
  getPendingConsolidation: () => Promise.resolve(null),
}));

import { useAppStore } from "../../lib/store";
import MemoryPanel from "./MemoryPanel";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
const flush = () => act(async () => void (await Promise.resolve()));

beforeEach(() => {
  useAppStore.setState({
    refreshMemoryContext: () => Promise.resolve(),
    refreshChangeProposals: () => Promise.resolve(),
    conversations: [],
    personas: [],
    selfTabRequest: null,
  } as never);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("facts learned while reading outside content", () => {
  it("carry one muted line, and only that fact does", async () => {
    act(() => root.render(<MemoryPanel />));
    await flush();
    await flush();
    const cards = Array.from(container.querySelectorAll(".memory-card"));
    const line = "Learned while reading outside content";
    expect(cards.find((c) => c.textContent?.includes("from-a-page"))!.textContent).toContain(line);
    expect(cards.find((c) => c.textContent?.includes("said-by-you"))!.textContent).not.toContain(line);
  });
});
