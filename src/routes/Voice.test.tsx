/**
 * @vitest-environment jsdom
 *
 * `VOC-UI-6`: Settings -> Voice. Voices, the shortcut and voice control.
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
  getSetting: vi.fn(() => Promise.resolve<string | null>(null)),
  bar: { shortcut: "Ctrl+Alt+Space", shortcut_error: null as string | null, speak: false },
  openBar: vi.fn(() => Promise.resolve()),
  // Refused, as when another program has the keys: the backend keeps why.
  liveCheck: vi.fn(() => Promise.resolve("It costs about $0.09 a minute, and more while it looks.")),
  takeShortcut: vi.fn((spec: string) => {
    api.bar.shortcut_error = `Another program uses ${spec}. Pick a different shortcut.`;
    return Promise.reject(api.bar.shortcut_error);
  }),
}));

vi.mock("../lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/api")>()),
  inTauri: () => true,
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
  voicePreview: () => Promise.resolve(new ArrayBuffer(0)),
  setSetting: api.setSetting,
  getSetting: api.getSetting,
  voiceControlState: () => Promise.resolve({ open: false, mode: "light", problem: null, ...api.bar }),
  voiceControlShortcut: api.takeShortcut,
  voiceControlOpen: api.openBar,
  voiceControlLiveCheck: api.liveCheck,
}));

import Voice from "./Voice";
import { useAppStore } from "../lib/store";
import { getVoiceHotkey, setVoiceHotkey } from "../lib/voice/hotkey";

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
  setVoiceHotkey("");
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const render = () => act(async () => root.render(<Voice />));
const button = (label: string, aria?: string) =>
  Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find((b) =>
    aria ? b.getAttribute("aria-label") === aria : b.textContent?.startsWith(label),
  );
const click = (b: HTMLButtonElement | undefined) => act(async () => b?.click());

const rowNames = () =>
  Array.from(container.querySelectorAll(".voice-rt-row .rt-name")).map((n) => n.textContent);

describe("the Voice page", () => {
  it("keeps every voice in one box, starting with the language of the voice in use", async () => {
    await render();
    expect(Array.from(container.querySelectorAll("h2")).filter((h) => h.textContent === "Voices")).toHaveLength(1);
    // The active voice is German, so German is shown first.
    expect(rowNames()).toEqual(["Thorsten", "Kerstin"]);
    expect(container.querySelector(".voice-rt-row.active .rt-name")?.textContent).toBe("Thorsten");
    expect(container.querySelector(".select-value")?.textContent).toContain("German");
  });

  it("offers a download for a voice that is not installed, and a choice for one that is", async () => {
    await render();
    await click(button("Download", "Download Kerstin"));
    expect(api.voiceDownload).toHaveBeenCalledWith("voice", "piper-de-kerstin", expect.any(Function));
    expect(button("Hear it")).toBeTruthy();
    expect(container.querySelector<HTMLButtonElement>(".voice-rt-row:not(.active) .voice-rt-pick")?.disabled).toBe(true);
  });

  it("removes a voice, and tells when a removal takes a whole set", async () => {
    await render();
    await click(button("", "Remove Thorsten"));
    expect(api.deleteVoice).toHaveBeenCalledWith("voice", "piper-de-thorsten");
  });

  it("moves to another installed voice, same language first, when the one in use is removed", async () => {
    api.status = { ...api.status, voices: ["piper-de-thorsten", "kokoro-en", "piper-de-kerstin"] };
    await render();
    await click(button("", "Remove Thorsten"));
    expect(api.setSetting).toHaveBeenCalledWith("voice.voice_id", "piper-de-kerstin");
  });

  it("switches the list by language and shows where English voices come from", async () => {
    await render();
    // The select is a real dropdown, not the system one.
    expect(container.querySelector("select")).toBeNull();
    await click(container.querySelector<HTMLButtonElement>('button[aria-label="Which voices to show"]') ?? undefined);
    const options = Array.from(container.querySelectorAll('[role="option"]'));
    expect(options.map((o) => o.querySelector(".select-option-label")?.textContent)).toEqual([
      "Installed voices",
      "All languages",
      "English",
      "French · Français",
      "German · Deutsch",
    ]);
    await act(async () => (options[2] as HTMLElement).click());
    expect(rowNames()).toEqual(["Heart", "Emma"]);
    // Two English regions: each voice says which.
    const meta = Array.from(container.querySelectorAll(".voice-rt-meta")).map((m) => m.textContent);
    expect(meta[0]).toContain("United States");
    expect(meta[1]).toContain("United Kingdom");
  });

  it("names the hearing in use and leads to Runtime for it", async () => {
    await render();
    expect(container.textContent).toContain("Standard hearing");
    await click(button("Manage in Runtime"));
    expect(useAppStore.getState().view).toBe("runtime");
    expect(useAppStore.getState().runtimeTab).toBe("voice");
  });

  it("changes the shortcut to the next key combination and starts using it", async () => {
    await render();
    expect(container.querySelector("kbd")?.textContent).toBe("Ctrl+Shift+Space");
    await click(button("Change"));
    expect(container.querySelector("kbd")?.textContent).toContain("Press");
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true, altKey: true }));
    });
    expect(api.setSetting).toHaveBeenCalledWith("voice.hotkey", "Ctrl+Alt+K");
    expect(getVoiceHotkey()).toBe("Ctrl+Alt+K");
  });

  it("gives up on Escape without changing anything", async () => {
    await render();
    await click(button("Change"));
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    });
    expect(api.setSetting).not.toHaveBeenCalled();
    expect(container.querySelector("kbd")?.textContent).toBe("Ctrl+Shift+Space");
  });
});

describe("voice control on the Voice page", () => {
  const model = (id: string, name: string) => ({ id, name, provenance: "local" });
  const experiment = (on: boolean) =>
    useAppStore.setState({
      experiments: [{ id: "voice-control", on }],
      models: [model("m1", "Quick one"), model("m2", "Deep one")],
    } as never);
  const control = () => container.querySelector<HTMLElement>("#voice-rt-control-model");

  it("is offered only while the experiment is on", async () => {
    experiment(false);
    await render();
    expect(control()).toBeNull();
  });

  it("starts as the default and keeps what the person picks", async () => {
    experiment(true);
    await render();
    expect(control()?.textContent).toContain("Same as my default");
    await act(async () => control()!.click());
    const deep = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]')).find((o) =>
      o.textContent?.includes("Deep one")
    );
    await act(async () => deep!.click());
    expect(api.setSetting).toHaveBeenCalledWith("voice_control.model", "m2");
    expect(control()?.textContent).toContain("Deep one");
  });

  const press = (init: KeyboardEventInit) =>
    act(async () => void window.dispatchEvent(new KeyboardEvent("keydown", init)));

  it("says why a shortcut can't be had, and keeps the old one", async () => {
    api.bar = { shortcut: "Ctrl+Alt+Space", shortcut_error: null, speak: false };
    experiment(true);
    await render();
    // The second "Change" is the bar's, under the voice mode's own.
    const change = Array.from(container.querySelectorAll("button")).filter((b) => b.textContent === "Change")[1];
    await click(change);
    await press({ key: "j", ctrlKey: true, altKey: true });
    expect(api.takeShortcut).toHaveBeenCalledWith("Ctrl+Alt+J");
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      "Another program uses Ctrl+Alt+J. Pick a different shortcut.",
    );
    expect(Array.from(container.querySelectorAll("kbd")).map((k) => k.textContent)).toContain("Ctrl+Alt+Space");
  });

  const pickLive = async () => {
    await act(async () => container.querySelector<HTMLElement>("#voice-rt-listener")!.click());
    const live = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]')).find((o) =>
      o.textContent?.includes("Live, with Gemini")
    );
    await act(async () => live!.click());
  };

  it("asks with the price before the live model listens", async () => {
    api.bar = { shortcut: "Ctrl+Alt+Space", shortcut_error: null, speak: false, live_key: true } as typeof api.bar;
    experiment(true);
    await render();
    await pickLive();
    expect(document.body.textContent).toContain("Let Gemini listen and look?");
    expect(document.body.textContent).toContain("$0.09 a minute");
    expect(api.setSetting).not.toHaveBeenCalled();
    await click(button("Let Gemini listen"));
    expect(api.setSetting).toHaveBeenCalledWith("voice_control.listener", "live");
  });

  it("keeps this computer when the key may not use the live model", async () => {
    api.bar = { shortcut: "Ctrl+Alt+Space", shortcut_error: null, speak: false, live_key: true } as typeof api.bar;
    api.liveCheck.mockImplementationOnce(() => Promise.reject("Your OpenRouter key can't use live models yet."));
    experiment(true);
    await render();
    await pickLive();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("can't use live models yet");
    expect(api.setSetting).not.toHaveBeenCalled();
    expect(container.querySelector("#voice-rt-listener")?.textContent).toContain("This computer");
  });

  it("does not offer it without an OpenRouter key", async () => {
    api.bar = { shortcut: "Ctrl+Alt+Space", shortcut_error: null, speak: false };
    experiment(true);
    await render();
    expect(container.querySelector("#voice-rt-listener")).toBeNull();
  });

  it("keeps the switch for spoken answers and opens the bar", async () => {
    api.bar = { shortcut: "Ctrl+Alt+Space", shortcut_error: null, speak: false };
    experiment(true);
    await render();
    const speak = Array.from(container.querySelectorAll("label")).find((l) =>
      l.textContent?.startsWith("Say my answers out loud"),
    );
    await act(async () => speak!.querySelector("input")!.click());
    expect(api.setSetting).toHaveBeenCalledWith("voice_control.speak", "on");
    await click(button("Open the bar"));
    expect(api.openBar).toHaveBeenCalled();
  });
});
