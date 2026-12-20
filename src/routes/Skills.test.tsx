/**
 * @vitest-environment jsdom
 *
 * Settings → Skills (`SKL-UI-1`): a card for each place a skill comes from, the
 * switch on every row, and a skill that opens in place. Only mine can be changed.
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SkillView } from "../lib/api";

const setSkillEnabled = vi.fn();
const forgetSkill = vi.fn();
const updateSkill = vi.fn();
let skills: SkillView[] = [];
vi.mock("../lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/api")>()),
  inTauri: () => true,
  listSkills: () => Promise.resolve(skills),
  personalSkillsDir: () => Promise.resolve("/skills"),
  skillBody: (name: string) => Promise.resolve(`steps of ${name}`),
  setSkillEnabled: (...a: unknown[]) => setSkillEnabled(...a),
  forgetSkill: (...a: unknown[]) => forgetSkill(...a),
  updateSkill: (...a: unknown[]) => updateSkill(...a),
}));

import Skills from "./Skills";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const skill = (over: Partial<SkillView>): SkillView => ({
  name: "weekly-report",
  description: "Draft the report.",
  when_to_use: "On Fridays.",
  source: "app",
  dir: "/skills/weekly-report",
  enabled: true,
  unsupported: [],
  used: 0,
  rough: 0,
  risk: 0,
  risk_flags: [],
  ...over,
});

let container: HTMLDivElement;
let root: Root;

beforeEach(async () => {
  for (const m of [setSkillEnabled, forgetSkill, updateSkill]) m.mockReset().mockResolvedValue(undefined);
  skills = [skill({}), skill({ name: "pdf-forms", source: "personal" })];
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => root.render(<Skills />));
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const button = (text: string) =>
  [...container.querySelectorAll("button")].find((b) => b.textContent?.trim().startsWith(text));
const click = (text: string) => act(async () => button(text)!.click());

describe("Skills", () => {
  it("groups the skills by where they come from", () => {
    const titles = [...container.querySelectorAll(".section-title")].map((t) => t.textContent);
    expect(titles).toEqual(["Add a skill", "Yours", "Mine"]);
  });

  it("switches a skill from its row, without opening it", async () => {
    const box = container.querySelector<HTMLInputElement>('input[aria-label="pdf-forms"]')!;
    await act(async () => box.click());
    expect(setSkillEnabled.mock.calls[0].slice(0, 3)).toEqual(["personal", "pdf-forms", false]);
    expect(container.querySelector(".skill-details")).toBeNull();
  });

  it("opens in place with its steps, and offers Edit and Forget only for mine", async () => {
    await click("pdf-forms");
    expect(container.querySelector(".skill-steps")?.textContent).toBe("steps of pdf-forms");
    expect(button("Forget")).toBeUndefined();
    await click("weekly-report");
    expect(container.querySelector(".skill-steps")?.textContent).toBe("steps of weekly-report");
    expect(button("Edit")).toBeDefined();
  });

  it("saves an edit under the same name", async () => {
    updateSkill.mockResolvedValue(skill({}));
    await click("weekly-report");
    await click("Edit");
    await click("Save");
    expect(updateSkill).toHaveBeenCalledWith(
      "weekly-report",
      "Draft the report.",
      "On Fridays.",
      "steps of weekly-report"
    );
  });

  it("asks before it forgets one", async () => {
    await click("weekly-report");
    await click("Forget");
    expect(forgetSkill).not.toHaveBeenCalled();
    await click("Forget skill");
    expect(forgetSkill).toHaveBeenCalledWith("weekly-report");
  });
});
