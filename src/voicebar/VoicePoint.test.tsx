// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";

const points = vi.fn();
vi.mock("../lib/api", () => ({ voiceControlPoints: () => points() }));
vi.mock("@tauri-apps/api/event", () => ({ listen: async () => () => {} }));

import VoicePoint, { place } from "./VoicePoint";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const ring = { label: "Bold", x: 300, y: 150, w: 60, h: 30 };

describe("the ring on the screen", () => {
  it("is where the screen says at 100, 150 and 200 percent", () => {
    expect(place(ring, 1)).toEqual({ left: 300, top: 150, width: 60, height: 30 });
    expect(place(ring, 1.5)).toEqual({ left: 200, top: 100, width: 40, height: 20 });
    expect(place(ring, 2)).toEqual({ left: 150, top: 75, width: 30, height: 15 });
  });

  it("numbers two or three", async () => {
    points.mockResolvedValue({ scale: 1, mode: "dark", items: [ring, { ...ring, label: "Italic", x: 400 }] });
    const container = document.createElement("div");
    const root = createRoot(container);
    await act(async () => root.render(<VoicePoint />));
    const labels = [...container.querySelectorAll(".voicepoint-label")].map((l) => l.textContent);
    expect(labels).toEqual(["1Bold", "2Italic"]);
    expect(document.documentElement.dataset.mode).toBe("dark");
    act(() => root.unmount());
  });
});
