/**
 * @vitest-environment jsdom
 *
 * `VOC-UI-6`: the Hearing tab of Runtime. Two kinds of hearing can be installed, the person
 * picks which one is used.
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const hearing = (id: string, name: string) => ({
  id,
  family: id.startsWith("moon") ? "moonshine" : "parakeet",
  name,
  note: "A note.",
  size_label: "About 100 MB",
  languages: ["en"],
});

const voiceModel = (id: string, license: string, voices: [string, string, string][]) => ({
  id,
  note: "A note.",
  size_label: "About 21 MB",
  license,
  voices: voices.map(([vid, name, locale]) => ({ id: vid, name, sid: 0, language: locale.split("_")[0], locale })),
});

const settings = {
  hearing_model: "parakeet-v3",
  voice_id: "piper-de-thorsten",
  speed: 1,
  language: "auto",
  cut_in: true,
  hotkey: "Ctrl+Shift+Space",
  threads: 2,
};

const api = vi.hoisted(() => ({
  status: { hearing: "parakeet-v3", hearings: ["parakeet-v3"], voices: ["piper-de-thorsten"] as string[], loaded: false },
  // Answers with what is left, as the real command does.
  deleteVoice: vi.fn((_kind: string, id: string) =>
    Promise.resolve({ ...api.status, voices: api.status.voices.filter((v) => v !== id) }),
  ),
  setSetting: vi.fn(() => Promise.resolve()),
  voiceDownload: vi.fn(() => Promise.resolve()),
}));

vi.mock("../../lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/api")>()),
  voiceCatalog: () =>
    Promise.resolve({
      hearing: [hearing("parakeet-v3", "Standard hearing"), hearing("moonshine-en", "Light hearing")],
      voices: [
        voiceModel("kokoro-en", "Apache 2.0", [
          ["af_heart", "Heart", "en_US"],
          ["bf_emma", "Emma", "en_GB"],
        ]),
        voiceModel("piper-de-thorsten", "CC0", [["piper-de-thorsten", "Thorsten", "de_DE"]]),
        voiceModel("piper-de-kerstin", "CC0", [["piper-de-kerstin", "Kerstin", "de_DE"]]),
        voiceModel("piper-fr-siwis", "CC BY 4.0", [["piper-fr-siwis", "Siwis", "fr_FR"]]),
      ],
    }),
  voiceStatus: () => Promise.resolve({ ...api.status }),
  voiceSettings: () => Promise.resolve({ ...settings }),
  voiceDownload: api.voiceDownload,
  voiceDelete: api.deleteVoice,
  setSetting: api.setSetting,
}));

import VoiceRuntime from "./VoiceRuntime";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  api.setSetting.mockClear();
  api.voiceDownload.mockClear();
  api.deleteVoice.mockClear();
  api.status = { hearing: "parakeet-v3", hearings: ["parakeet-v3"], voices: ["piper-de-thorsten"], loaded: false };
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const render = () => act(async () => root.render(<VoiceRuntime />));
const button = (label: string, aria?: string) =>
  Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find((b) =>
    aria ? b.getAttribute("aria-label") === aria : b.textContent?.startsWith(label),
  );
const click = (b: HTMLButtonElement | undefined) => act(async () => b?.click());

describe("the Hearing tab", () => {
  it("offers each hearing on its own card", async () => {
    await render();
    const titles = Array.from(container.querySelectorAll("h2")).map((h) => h.textContent);
    expect(titles).toContain("Standard hearing");
    expect(titles).toContain("Light hearing");
    expect(button("Download (about 100 mb)")).toBeTruthy();
  });

  it("keeps the hearing in use when a second one is downloaded", async () => {
    await render();
    await click(button("Download"));
    expect(api.voiceDownload).toHaveBeenCalledWith("hearing", "moonshine-en", expect.any(Function));
    expect(api.setSetting).not.toHaveBeenCalledWith("voice.hearing_model", "moonshine-en");
  });

  it("lets the person pick between two installed hearings", async () => {
    api.status = { ...api.status, hearings: ["parakeet-v3", "moonshine-en"] };
    await render();
    expect(button("In use")).toBeTruthy();
    await click(button("Use this one"));
    expect(api.setSetting).toHaveBeenCalledWith("voice.hearing_model", "moonshine-en");
  });
});
