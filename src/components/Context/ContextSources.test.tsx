// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ContextLayer } from "../../lib/api";
import ContextSources, { notesOf } from "./ContextSources";

const layer = (label: string, text: string, over: Partial<ContextLayer> = {}): ContextLayer => ({
  label,
  text,
  sources: [],
  always_on: true,
  ...over,
});

describe("the lines of a note layer", () => {
  it("are split into text and, on a past answer, the reason", () => {
    const line = "- [lives-in-hamburg] (fact) Lives in Hamburg \u2014 you named Hamburg\n";
    expect(notesOf(line, true)).toEqual([
      { name: "lives-in-hamburg", text: "Lives in Hamburg", why: "you named Hamburg" },
    ]);
    expect(notesOf("- [tea] (fact) Tea \u2014 never coffee", false)?.[0].text).toBe("Tea \u2014 never coffee");
    expect(notesOf("Be brief.\n- and kind", true)).toBeNull();
    expect(notesOf("", true)).toBeNull();
  });
});

describe("what I'm working from", () => {
  let root: ReturnType<typeof createRoot>;
  let container: HTMLElement;
  const onEdit = vi.fn();
  beforeEach(async () => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    container = document.body.appendChild(document.createElement("div"));
    root = createRoot(container);
    const layers = [
      layer("Soul (standing instructions)", "# How I work\nNever guess."),
      layer("Persona / system prompt", "You are a careful editor.", { sources: ["Editor"] }),
      layer("About you", ""),
      layer("Remembered (notes)", "- [tea] (fact) Drinks tea\n- [hh] (fact) Lives in Hamburg\n"),
      layer("Remembered (when relevant)", "", { sources: ["forgotten"], always_on: false }),
      layer("Learned (lessons)", "- [hdr] (lesson) Check the header\n", { always_on: false }),
    ];
    await act(async () =>
      root.render(<ContextSources layers={layers} past={false} expert={false} onEdit={onEdit} />)
    );
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });
  const row = (name: string) =>
    [...container.querySelectorAll<HTMLButtonElement>(".cu-row")].find((b) => b.textContent!.startsWith(name))!;

  it("says in each row what it holds, and names what is empty", () => {
    expect([...container.querySelectorAll(".cu-row")].map((r) => r.textContent)).toEqual([
      "Standing instructionsHow I work",
      "PersonaEditor",
      "Notes2 entries",
      "LessonsCheck the header",
    ]);
    expect(container.querySelector(".cu-note")?.textContent).toBe("Nothing from: About you.");
  });

  it("opens a row to its text, and sends the person to where it is edited", async () => {
    await act(async () => row("Persona").click());
    expect(container.querySelector(".cs-text")?.textContent).toBe("You are a careful editor.");
    await act(async () => container.querySelector<HTMLButtonElement>(".cs-open .btn-text")!.click());
    expect(onEdit).toHaveBeenCalledWith("personas");
    await act(async () => row("Notes").click());
    expect([...container.querySelectorAll(".cs-notes li")].map((n) => n.textContent)).toEqual([
      "Drinks tea",
      "Lives in Hamburg",
    ]);
  });
});
