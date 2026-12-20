/**
 * @vitest-environment jsdom
 *
 * `VC-UI-7`: while the voice control bar is open it has the microphone. The main
 * window says so, and offers to close it.
 */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";

const close = vi.hoisted(() => vi.fn(() => Promise.resolve()));

vi.mock("../../lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/api")>()),
  voiceControlClose: close,
}));

import MicIndicator from "./MicIndicator";
import { useAppStore } from "../../lib/store";
import { BAR_HAS_MIC, openVoice } from "../../lib/voice/controller";
import { useVoiceStore } from "../../lib/voice/voiceStore";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

describe("while the voice control bar is open", () => {
  it("voice mode does not open the mic, and says why", async () => {
    useAppStore.setState({ view: "chat", voiceBarOpen: true });
    expect(await openVoice()).toBe("error");
    expect(useVoiceStore.getState().error).toBe(BAR_HAS_MIC);
  });

  it("the top bar shows the mic, and a click closes the bar", async () => {
    useAppStore.setState({ voiceBarOpen: true });
    const container = document.createElement("div");
    const root = createRoot(container);
    await act(async () => root.render(<MicIndicator />));
    const mic = container.querySelector("button")!;
    expect(mic.getAttribute("aria-label")).toBe("The microphone is on. Close voice control");
    await act(async () => mic.click());
    expect(close).toHaveBeenCalled();
    expect(useAppStore.getState().voiceBarOpen).toBe(false);
    expect(container.querySelector("button")).toBeNull();
    act(() => root.unmount());
  });
});
