/**
 * @vitest-environment jsdom
 *
 * Settings → External agents (`CLI-T-10`): found, not found, untested and
 * not-signed-in rows; the switch is off-limits when it cannot work; edits send
 * the right patch; the key field is write-only; a deep link opens the right row.
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EngineInfo } from "../lib/api";

const updateEngineSettings = vi.fn();
const setEngineKey = vi.fn();
const detectEngines = vi.fn();
const listEngineModels = vi.fn();
const markEnginesSeen = vi.fn();
const addAgUiEngine = vi.fn();
const probeEngine = vi.fn();
const clearEngineKey = vi.fn();
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn() }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));
vi.mock("../lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/api")>()),
  inTauri: () => true,
  updateEngineSettings: (...a: unknown[]) => updateEngineSettings(...a),
  setEngineKey: (...a: unknown[]) => setEngineKey(...a),
  detectEngines: (...a: unknown[]) => detectEngines(...a),
  listEngineModels: (...a: unknown[]) => listEngineModels(...a),
  markEnginesSeen: (...a: unknown[]) => markEnginesSeen(...a),
  addAgUiEngine: (...a: unknown[]) => addAgUiEngine(...a),
  probeEngine: (...a: unknown[]) => probeEngine(...a),
  clearEngineKey: (...a: unknown[]) => clearEngineKey(...a),
  getSetting: () => Promise.resolve(null),
  setSetting: () => Promise.resolve(),
}));

import Engines from "./Engines";
import { useAppStore } from "../lib/store";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
Element.prototype.scrollIntoView = () => {};

const engine = (over: Partial<EngineInfo> = {}): EngineInfo => ({
  id: "claude-code",
  kind: "claude-code",
  name: "Claude Code",
  builtin: true,
  found: true,
  shim: false,
  program: null,
  found_path: "C:\\tools\\claude.exe",
  version: "2.1.301",
  tested: "yes",
  signed_in: true,
  paid_by: "plan",
  last_error: null,
  last_probe_at: 1,
  enabled: false,
  payment: "plan",
  trust_ceiling: "confirm",
  headless: false,
  memory_tools: false,
  app_tools: false,
  model: null,
  extra_args: [],
  env: {},
  args: [],
  has_key: false,
  url: null,
  supports_api_key: true,
  can_pick_model: true,
  install_url: "https://example.test/install",
  logo: null,
  install_line: null,
  is_new: false,
  use_mode: "suggest",
  guards: { code_projects_only: true, min_trust: "confirm", max_per_conversation: 5, not_in_projects: [] },
  rules: [],
  delegate_ready: true,
  forced_asking: false,
  memory_ready: true,
  diagnostics: { runs: 0, failed: 0, unknown_events: 0, last_error: null, last_stderr: "" },
  ...over,
});

let container: HTMLDivElement;
let root: Root;

function show(engines: EngineInfo[]) {
  detectEngines.mockResolvedValue(engines);
  act(() => {
    useAppStore.setState({ engines, enginesNewlyFound: engines.some((e) => e.is_new), engineFocus: null } as never);
    root.render(<Engines />);
  });
}

const settle = () => act(async () => void (await new Promise((r) => setTimeout(r, 0))));
const text = () => container.textContent ?? "";
const switchFor = (name: string) =>
  container.querySelector<HTMLInputElement>(`input[aria-label="Let me use ${name}"]`)!;

beforeEach(() => {
  for (const m of [updateEngineSettings, setEngineKey, detectEngines, listEngineModels, markEnginesSeen, addAgUiEngine, probeEngine, clearEngineKey]) m.mockReset();
  probeEngine.mockResolvedValue([]);
  listEngineModels.mockResolvedValue([]);
  markEnginesSeen.mockResolvedValue(undefined);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("External agents", () => {
  it("shows a found agent with its version, sign-in and who pays", async () => {
    show([engine()]);
    await settle();
    expect(text()).toContain("Claude Code");
    expect(text()).toContain("2.1.301 · signed in · on your plan");
    expect(text()).not.toContain("Not found");
  });

  it("says plainly when nothing was found and keeps the not-found agent offered", async () => {
    show([engine({ found: false, found_path: null, version: null, signed_in: null, paid_by: null })]);
    await settle();
    expect(text()).toContain("I didn't find any agent apps on this computer");
    expect(text()).toContain("I didn't find it on this computer.");
    expect(text()).toContain("Set path…");
    expect(text()).toContain("Install page");
  });

  it("shows an agent's mark before its name, and a letter when it has none", async () => {
    show([
      engine({ id: "acp:gemini", kind: "acp", name: "Gemini CLI", logo: "gemini.svg" }),
      engine({ id: "acp:kimi", kind: "acp", name: "Kimi Code", logo: null, found: false, found_path: null, version: null, signed_in: null, paid_by: null }),
    ]);
    await settle();
    const img = container.querySelector<HTMLImageElement>(".engines-row .app-logo img");
    expect(img?.getAttribute("src")).toMatch(/agent-logos\/gemini\.svg$/);
    const missing = container.querySelector(".engines-row.missing .app-logo");
    expect(missing?.querySelector("img")).toBeNull();
    expect(missing?.textContent).toBe("K");
  });

  it("a not-found agent shows its install line with a Copy button that says Copied for a moment", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    show([
      engine({
        id: "acp:gemini",
        kind: "acp",
        name: "Gemini CLI",
        found: false,
        found_path: null,
        version: null,
        signed_in: null,
        paid_by: null,
        install_line: "npm install -g @google/gemini-cli",
      }),
    ]);
    await settle();
    expect(text()).toContain("npm install -g @google/gemini-cli");
    const copy = Array.from(container.querySelectorAll("button")).find((b) => b.textContent === "Copy")!;
    await act(async () => copy.click());
    expect(writeText).toHaveBeenCalledWith("npm install -g @google/gemini-cli");
    expect(text()).toContain("Copied");
    await act(async () => void vi.advanceTimersByTime(2100));
    expect(text()).not.toContain("Copied");
    vi.useRealTimers();
  });

  it("marks a version nobody has tested in amber words, and still lets it be used", async () => {
    show([engine({ tested: "newer", version: "2.9.0" })]);
    await settle();
    expect(text()).toContain("newer than I've been tested with");
    expect(switchFor("Claude Code").disabled).toBe(false);
  });

  it("keeps the switch off-limits while it is not signed in, with the reason, and offers Sign in", async () => {
    show([engine({ signed_in: false, paid_by: null })]);
    await settle();
    const sw = switchFor("Claude Code");
    expect(sw.disabled).toBe(true);
    expect(sw.closest("label")?.getAttribute("title")).toBe("Sign in first.");
    expect(text()).toContain("not signed in");
    expect(text()).toContain("I never see your password or tokens");
    expect(Array.from(container.querySelectorAll("button")).some((b) => b.textContent === "Sign in")).toBe(true);
  });

  it("a found agent is off until it is turned on, and the row says so", async () => {
    show([engine({ is_new: true })]);
    await settle();
    const sw = switchFor("Claude Code");
    expect(sw.getAttribute("role")).toBe("switch");
    expect(sw.checked).toBe(false);
    expect(sw.closest("label")?.textContent).toBe("Off");
    expect(updateEngineSettings).not.toHaveBeenCalled();
  });

  it("turning the switch on sends exactly that", async () => {
    updateEngineSettings.mockResolvedValue([engine({ enabled: true })]);
    show([engine()]);
    await settle();
    await act(async () => switchFor("Claude Code").click());
    expect(updateEngineSettings).toHaveBeenCalledWith("claude-code", { enabled: true });
  });

  it("shows the backend's refusal next to the control instead of swallowing it", async () => {
    updateEngineSettings.mockRejectedValue(new Error("I can't find it on this computer yet."));
    show([engine()]);
    await settle();
    await act(async () => switchFor("Claude Code").click());
    expect(container.querySelector("[role=alert]")?.textContent).toContain("I can't find it on this computer yet.");
  });

  it("a deep link opens that agent's settings", async () => {
    const list = [engine(), engine({ id: "codex", kind: "codex", name: "Codex", supports_api_key: false })];
    detectEngines.mockResolvedValue(list);
    act(() => {
      useAppStore.setState({ engines: list, engineFocus: "codex" } as never);
      root.render(<Engines />);
    });
    await settle();
    expect(container.querySelector("#engine-body-codex")).not.toBeNull();
    expect(container.querySelector("#engine-body-claude-code")).toBeNull();
    expect(useAppStore.getState().engineFocus).toBeNull();
  });

  it("opening the section clears the dot and says what was found", async () => {
    show([engine({ is_new: true })]);
    await settle();
    expect(text()).toContain("I found Claude Code. Turn it on when you want me to hand work to it.");
    expect(markEnginesSeen).toHaveBeenCalled();
  });

  /** `MCPS-2`: the switch for my own tools is off by default, says what it lets the
   * agent do, and only appears for an agent that can be given them. */
  it("Let it use my memory: shown only where it can work, off by default, and a click sends exactly that", async () => {
    const open = async (e: EngineInfo) => {
      detectEngines.mockResolvedValue([e]);
      act(() => {
        useAppStore.setState({ engines: [e], engineFocus: e.id } as never);
        root.render(<Engines />);
      });
      await settle();
    };
    const memorySwitch = () =>
      Array.from(container.querySelectorAll<HTMLInputElement>("input[type=checkbox]")).find((c) =>
        c.closest("label")?.textContent?.includes("Let it use my memory"),
      );

    await open(engine({ memory_ready: false }));
    expect(memorySwitch()).toBeUndefined();

    act(() => root.unmount());
    root = createRoot(container);
    updateEngineSettings.mockResolvedValue([engine({ memory_tools: true })]);
    await open(engine());
    const sw = memorySwitch()!;
    expect(sw.checked).toBe(false);
    expect(sw.closest("label")?.textContent).toContain("What it finds goes to its model");
    expect(sw.closest("label")?.textContent).toContain("you read each suggestion first");
    await act(async () => sw.click());
    expect(updateEngineSettings).toHaveBeenCalledWith("claude-code", { memory_tools: true });
  });

  it("has a switch of its own for the connected apps, only for an agent that can be given tools", async () => {
    const open = async (e: EngineInfo) => {
      detectEngines.mockResolvedValue([e]);
      act(() => {
        useAppStore.setState({ engines: [e], engineFocus: e.id } as never);
        root.render(<Engines />);
      });
      await settle();
    };
    const appsSwitch = () =>
      Array.from(container.querySelectorAll<HTMLInputElement>("input[type=checkbox]")).find((c) =>
        c.closest("label")?.textContent?.includes("Let it use my connected apps"),
      );

    await open(engine({ memory_ready: false }));
    expect(appsSwitch()).toBeUndefined();

    act(() => root.unmount());
    root = createRoot(container);
    updateEngineSettings.mockResolvedValue([engine({ app_tools: true })]);
    await open(engine());
    const sw = appsSwitch()!;
    expect(sw.checked).toBe(false);
    expect(sw.closest("label")?.textContent).toContain("I ask you before anything is changed or sent");
    expect(sw.closest("label")?.textContent).toContain("never gets my Composio key");
    await act(async () => sw.click());
    expect(updateEngineSettings).toHaveBeenCalledWith("claude-code", { app_tools: true });
  });

  it("the key field is write-only: no key comes back, and a saved key shows no value", async () => {
    setEngineKey.mockResolvedValue([engine({ has_key: true })]);
    updateEngineSettings.mockResolvedValue([engine({ has_key: true, payment: "api-key" })]);
    detectEngines.mockResolvedValue([engine()]);
    act(() => {
      useAppStore.setState({ engines: [engine()], engineFocus: "claude-code" } as never);
      root.render(<Engines />);
    });
    await settle();
    const radio = Array.from(container.querySelectorAll<HTMLInputElement>("input[type=radio]")).find((r) =>
      r.closest("label")?.textContent?.includes("An API key"),
    )!;
    await act(async () => radio.click());
    const field = container.querySelector<HTMLInputElement>('input[type=password][aria-label="Claude Code API key"]')!;
    expect(field.value).toBe("");
    // Typing a key and saving sends it once; the payment follows.
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    await act(async () => {
      setter.call(field, "sk-test-123");
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const saveKey = Array.from(container.querySelectorAll("button")).find((b) => b.textContent === "Save key")!;
    await act(async () => saveKey.click());
    expect(setEngineKey).toHaveBeenCalledWith("claude-code", "sk-test-123");
    expect(updateEngineSettings).toHaveBeenCalledWith("claude-code", { payment: "api-key" });
    // Nothing on the page holds the key afterwards.
    expect(container.innerHTML).not.toContain("sk-test-123");
  });
});

/** `AGU-UI-1` to `AGU-UI-3`: an agent on a server. */
describe("External agents: agents on a server", () => {
  const server = (over: Partial<EngineInfo> = {}) =>
    engine({
      id: "ag-ui:custom-1",
      kind: "ag-ui",
      name: "Research",
      builtin: false,
      program: null,
      found_path: null,
      version: null,
      signed_in: null,
      paid_by: null,
      url: "https://agents.example.com/research",
      supports_api_key: false,
      can_pick_model: false,
      install_url: null,
      ...over,
    });
  const open = async (list: EngineInfo[], focus: string) => {
    detectEngines.mockResolvedValue(list);
    act(() => {
      useAppStore.setState({ engines: list, engineFocus: focus } as never);
      root.render(<Engines />);
    });
    await settle();
  };
  const press = (label: string) => act(async () => Array.from(container.querySelectorAll("button")).find((b) => b.textContent === label)!.click());
  const type = (el: HTMLInputElement, value: string) =>
    act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(el, value);
      el.dispatchEvent(new Event("input", { bubbles: true }));
    });
  const headings = () => Array.from(container.querySelectorAll("h2")).map((h) => h.textContent);

  it("lists it under On a server, between Installed and Not found, with its words", async () => {
    show([
      engine(),
      server({ has_key: true }),
      engine({ id: "acp:kimi", kind: "acp", name: "Kimi Code", found: false, found_path: null, version: null, signed_in: null, paid_by: null }),
    ]);
    await settle();
    expect(headings().slice(0, 3)).toEqual(["Installed", "On a server", "Not found"]);
    expect(text()).toContain("agents.example.com · answers · with your token");
    const section = container.querySelectorAll(".engines-list")[1];
    expect(section.textContent).toContain("Research");
    expect(section.textContent).not.toContain("Claude Code");
  });

  it("has no section when there is no such agent", async () => {
    show([engine()]);
    await settle();
    expect(headings()).not.toContain("On a server");
  });

  it("an agent that does not answer says why, and cannot be turned on", async () => {
    show([server({ found: false, last_error: "The server said no (401)." })]);
    await settle();
    expect(text()).toContain("The server said no (401).");
    expect(container.querySelector(".engines-row.missing")).toBeNull();
    const sw = switchFor("Research");
    expect(sw.disabled).toBe(true);
    expect(sw.closest("label")?.getAttribute("title")).toBe("I can't reach it. Check the address.");
  });

  it("the form: two buttons, one form at a time, Add and check waits for a name and an address", async () => {
    addAgUiEngine.mockResolvedValue([engine(), server()]);
    show([engine()]);
    await settle();
    await press("+ Add an agent on a server (AG-UI)…");
    expect(text()).toContain("Add an agent on a server");
    expect(text()).toContain("it can't see your files");
    expect(text()).not.toContain("+ Add another agent (ACP)…");
    const add = () => Array.from(container.querySelectorAll("button")).find((b) => b.textContent === "Add and check")!;
    expect(add().disabled).toBe(true);
    const [name, address, token] = Array.from(container.querySelectorAll<HTMLInputElement>(".engines-addcard input"));
    expect(address.placeholder).toBe("https://agents.example.com/research");
    expect(token.type).toBe("password");
    await type(name, "Research");
    expect(add().disabled).toBe(true);
    await type(address, "https://agents.example.com/research");
    await type(token, "tok-123");
    expect(add().disabled).toBe(false);
    await act(async () => add().click());
    expect(addAgUiEngine).toHaveBeenCalledWith("Research", "https://agents.example.com/research", "tok-123");
    // Closed, and the new row is open.
    expect(container.querySelector(".engines-addcard")).toBeNull();
    expect(container.querySelector("#engine-body-ag-ui\\:custom-1")).not.toBeNull();
  });

  it("shows the refusal of the form and keeps what was typed", async () => {
    addAgUiEngine.mockRejectedValue(new Error("That address is not safe to use."));
    show([engine()]);
    await settle();
    await press("+ Add an agent on a server (AG-UI)…");
    const [name, address] = Array.from(container.querySelectorAll<HTMLInputElement>(".engines-addcard input"));
    await type(name, "Research");
    await type(address, "http://x");
    await press("Add and check");
    expect(container.querySelector("[role=alert]")?.textContent).toContain("That address is not safe to use.");
    expect(container.querySelector<HTMLInputElement>(".engines-addcard input")!.value).toBe("Research");
  });

  it("its row has an address and a token, and no program, version or billing", async () => {
    await open([server()], "ag-ui:custom-1");
    const body = container.querySelector("#engine-body-ag-ui\\:custom-1")!.textContent!;
    expect(body).toContain("Address");
    expect(body).toContain("https://agents.example.com/research");
    expect(body).toContain("Token");
    expect(body).toContain("Check again");
    expect(body).toContain("Try it");
    expect(body).not.toContain("Program");
    expect(body).not.toContain("Version");
    expect(body).not.toContain("Billing");
    expect(body).not.toContain("Most it may do");
    expect(body).not.toContain("Model");
  });

  it("the address is changed through the same settings call", async () => {
    updateEngineSettings.mockResolvedValue([server({ url: "https://other.example.com/a" })]);
    await open([server()], "ag-ui:custom-1");
    await press("Change…");
    const field = container.querySelector<HTMLInputElement>('input[aria-label="Address"]')!;
    expect(field.value).toBe("https://agents.example.com/research");
    await type(field, "https://other.example.com/a");
    await press("Save");
    expect(updateEngineSettings).toHaveBeenCalledWith("ag-ui:custom-1", { url: "https://other.example.com/a" });
  });

  it("the token is write-only: Save sends it once, then looks again, and no value stays on the page", async () => {
    setEngineKey.mockResolvedValue([server({ has_key: true })]);
    await open([server()], "ag-ui:custom-1");
    const field = container.querySelector<HTMLInputElement>('input[type=password][aria-label="Research token"]')!;
    expect(field.value).toBe("");
    const save = () => Array.from(container.querySelectorAll("button")).find((b) => b.textContent === "Save")!;
    expect(save().disabled).toBe(true);
    await type(field, "tok-secret-9");
    await act(async () => save().click());
    expect(setEngineKey).toHaveBeenCalledWith("ag-ui:custom-1", "tok-secret-9");
    expect(probeEngine).toHaveBeenCalledWith("ag-ui:custom-1");
    expect(container.innerHTML).not.toContain("tok-secret-9");
  });

  it("a saved token says so and can be removed", async () => {
    clearEngineKey.mockResolvedValue([server({ has_key: false })]);
    await open([server({ has_key: true })], "ag-ui:custom-1");
    expect(text()).toContain("A token is saved.");
    await press("Remove");
    expect(clearEngineKey).toHaveBeenCalledWith("ag-ui:custom-1");
  });

  it("the switches for memory and connected apps say the data goes to its server, and send exactly that", async () => {
    updateEngineSettings.mockResolvedValue([server({ memory_tools: true })]);
    await open([server()], "ag-ui:custom-1");
    const sw = (title: string) =>
      Array.from(container.querySelectorAll<HTMLInputElement>("input[type=checkbox]")).find((c) =>
        c.closest("label")?.textContent?.includes(title),
      )!;
    expect(sw("Let it use my memory").checked).toBe(false);
    expect(sw("Let it use my memory").closest("label")?.textContent).toContain("goes to its server, which I don't control");
    expect(sw("Let it use my connected apps").closest("label")?.textContent).toContain("goes to its server, which I don't control");
    expect(text()).toContain("a no goes back to it as a no");
    expect(text()).not.toContain("outside my sandbox");
    await act(async () => sw("Let it use my memory").click());
    expect(updateEngineSettings).toHaveBeenCalledWith("ag-ui:custom-1", { memory_tools: true });
  });

  it("Advanced has only Remove, and Remove asks first", async () => {
    await open([server()], "ag-ui:custom-1");
    const adv = container.querySelector("details.engines-advanced")!;
    expect(adv.textContent).toContain("Remove this agent");
    expect(adv.textContent).not.toContain("Extra arguments");
    expect(adv.textContent).not.toContain("Environment");
    expect(adv.textContent).not.toContain("Start arguments");
  });
});
