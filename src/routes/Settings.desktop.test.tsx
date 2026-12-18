/**
 * @vitest-environment jsdom
 *
 * `CU-UI-7`: an app I may always use on the desktop is listed, and can be taken back.
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CapabilityGrant } from "../lib/api";

const revoke = vi.fn<(id: string) => Promise<void>>(() => Promise.resolve());
const grants: CapabilityGrant[] = [
  { id: "g1", kind: "desktop-app", value: "notepad.exe", created_at: 0 },
  { id: "g2", kind: "desktop-app", value: "slack.app", created_at: 0 },
  { id: "g3", kind: "desktop-app", value: "python3:/home/a/tool.py", created_at: 0 },
  { id: "g4", kind: "desktop-app", value: "electron37:/opt/signal/resources/app.asar", created_at: 0 },
];
vi.mock("../lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/api")>()),
  inTauri: () => true,
  listCapabilityGrants: () => Promise.resolve(grants),
  revokeCapabilityGrant: (id: string) => revoke(id),
  listPermissions: () => Promise.resolve([]),
}));

import Settings from "./Settings";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  revoke.mockClear();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("a standing answer for a desktop app", () => {
  it("names a Mac app without .app and a script by its file", async () => {
    await act(async () => root.render(<Settings />));
    const names = Array.from(container.querySelectorAll(".grant-path")).map((p) => p.textContent);
    expect(names).toEqual(expect.arrayContaining(["notepad.exe", "slack", "tool.py", "signal"]));
  });

  it("reads as an app on your desktop, and Remove takes it back", async () => {
    await act(async () => root.render(<Settings />));
    const row = Array.from(container.querySelectorAll(".grant-row")).find((r) => r.textContent?.includes("notepad.exe"))!;
    expect(row.querySelector(".grant-mode")?.textContent).toBe("app on your desktop");
    await act(async () => row.querySelector<HTMLButtonElement>(".grant-revoke")!.click());
    expect(revoke).toHaveBeenCalledWith("g1");
    expect(container.textContent).not.toContain("notepad.exe");
  });
});
