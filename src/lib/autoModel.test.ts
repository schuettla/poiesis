import { describe, expect, it } from "vitest";
import { AUTO_ID, LEVEL_EFFORT, askable, autoBlocked, autoChoices, chatLevel, chatNeedsPick, otherChoices, pickChoice, strongerOffer } from "./autoModel";
import { EMPTY_PREFS, setDefault, type ModelPrefs } from "./modelPrefs";
import type { Conversation, Message, Model } from "./types";
import type { Persona } from "./api";

const model = (id: string, extra: Partial<Model> = {}): Model => ({
  id,
  name: id,
  provenance: "cloud",
  vision: true,
  tools: true,
  available: true,
  ...extra,
});
const cheap = model("cheap", { promptPerMtok: 1, outputPerMtok: 2, score: 30 });
const mid = model("mid", { promptPerMtok: 3, outputPerMtok: 15, score: 50 });
const big = model("big", { promptPerMtok: 15, outputPerMtok: 75, score: 65 });
const local = model("local", { provenance: "local", vision: false });

const prefs = (over: Partial<ModelPrefs> = {}): ModelPrefs => ({
  ...EMPTY_PREFS,
  defaults: { chat: "mid", image: null },
  favorites: { chat: ["mid", "local", "cheap", "big"], media: [] },
  ...over,
});
const auto = (since: number | null = 100) => prefs({ auto: { since, quick: null, deep: null } });
const chat = (extra: Partial<Conversation> = {}): Conversation => ({ id: "c", title: "t", updatedAt: 0, messages: [], ...extra });
const said = (createdAt: number): Message => ({ id: "m", role: "assistant", text: "x", createdAt });
const needs = { pictures: false, tools: true, busy: () => false };

describe("Auto's three choices", () => {
  it("start from the favorites: cheapest cloud, the default, the highest score", () => {
    const c = autoChoices([local, cheap, mid, big], [], prefs())!;
    expect([c.quick.id, c.everyday.id, c.deep.id]).toEqual(["cheap", "mid", "big"]);
  });

  it("never take a free local model as the quick one unless it is the default", () => {
    const c = autoChoices([local, mid], [], prefs())!;
    expect(c.quick.id).toBe("mid");
    // A local default with no cloud favorite beside it is all three.
    const own = autoChoices([local], [], prefs({ defaults: { chat: "local", image: null } }))!;
    expect(own.quick.id).toBe("local");
  });

  it("keep what the person chose, and start again when it is gone", () => {
    const chosen = prefs({ auto: { since: 1, quick: "big", deep: "gone" } });
    const c = autoChoices([cheap, mid, big], [], chosen)!;
    expect([c.quick.id, c.deep.id]).toEqual(["big", "big"]);
  });

  it("cannot be the default without a decider or with one model", () => {
    const three = autoChoices([cheap, mid, big], [], prefs());
    const one = autoChoices([mid], [], prefs());
    expect(autoBlocked(three, "none")).toBe("Needs a decision model.");
    expect(autoBlocked(three, "slow")).toContain("never answers in time");
    expect(autoBlocked(one, "ready")).toBe("Choose at least two different models.");
    expect(autoBlocked(three, "ready")).toBeNull();
  });

  it("go off when a real model is made the default", () => {
    expect(setDefault(auto(), big).auto.since).toBeNull();
  });
});

describe("which chats Auto chooses for", () => {
  it("a new chat, not one from before it was on, and not one that has a model", () => {
    expect(chatNeedsPick(chat(), auto(), [])).toBe(true);
    expect(chatNeedsPick(chat({ messages: [said(50)] }), auto(), [])).toBe(false);
    expect(chatNeedsPick(chat({ messages: [said(150)] }), auto(), [])).toBe(true);
    expect(chatNeedsPick(chat({ modelId: "mid" }), auto(), [])).toBe(false);
    expect(chatNeedsPick(chat(), auto(null), [])).toBe(false);
  });

  it("a chat the person gave to Auto, whatever its age, and with Auto not the default", () => {
    expect(chatNeedsPick(chat({ modelId: AUTO_ID, messages: [said(50)] }), auto(), [])).toBe(true);
    expect(chatNeedsPick(chat({ modelId: AUTO_ID }), auto(null), [])).toBe(true);
  });

  it("not one whose persona pins a model, unless the person gave it to Auto", () => {
    const mira = { id: "p1", model_id: "big" } as Persona;
    expect(chatNeedsPick(chat({ personaId: "p1" }), auto(), [mira])).toBe(false);
    expect(chatNeedsPick(chat({ personaId: "p1", modelId: AUTO_ID }), auto(), [mira])).toBe(true);
  });

  it("only a message long enough to judge", () => {
    expect(askable("hi there")).toBe(false);
    expect(askable("/model opus please")).toBe(false);
    expect(askable("plan the database move")).toBe(true);
  });
});

describe("the pick", () => {
  const choices = { quick: cheap, everyday: mid, deep: big };

  it("takes the level's model, else the next one up, then down", () => {
    expect(pickChoice(choices, "quick", needs)?.id).toBe("cheap");
    expect(pickChoice(choices, "quick", { ...needs, busy: (m) => m.id === "cheap" })?.id).toBe("mid");
    expect(pickChoice(choices, "deep", { ...needs, busy: (m) => m.id === "big" })?.id).toBe("mid");
    expect(pickChoice({ ...choices, quick: local }, "quick", { ...needs, pictures: true })?.id).toBe("mid");
    expect(pickChoice(choices, "deep", { ...needs, busy: () => true })).toBeUndefined();
  });

  it("offers one step the other way, or both from everyday", () => {
    const ids = (level: "quick" | "everyday" | "deep", id: string) =>
      otherChoices(choices, level, id).map((o) => [o.model.id, o.tooWeak]);
    expect(ids("deep", "big")).toEqual([["mid", false]]);
    expect(ids("quick", "cheap")).toEqual([["mid", true]]);
    expect(ids("everyday", "mid")).toEqual([
      ["cheap", false],
      ["big", true],
    ]);
  });
});

describe("a chat Auto chose for, later on (PICK-7)", () => {
  const picked = (level: "quick" | "everyday" | "deep", modelId: string): Message => ({
    id: "a1",
    role: "assistant",
    text: "x",
    createdAt: 1,
    autoPick: { level, modelId, decision: "d" },
  });
  const choices = { quick: cheap, everyday: mid, deep: big };

  it("has the level of the pick whose model it is on", () => {
    expect(chatLevel(chat({ modelId: "cheap", messages: [picked("quick", "cheap")] }))).toBe("quick");
    // Picked by hand since: Auto's level is gone.
    expect(chatLevel(chat({ modelId: "big", messages: [picked("quick", "cheap")] }))).toBeNull();
    expect(chatLevel(chat({ messages: [picked("quick", "cheap")] }))).toBeNull();
  });

  it("takes the level of an offer the person took", () => {
    const took: Message = { id: "a2", role: "assistant", text: "y", createdAt: 2, autoOffer: { level: "deep", modelId: "big", taken: true } };
    expect(chatLevel(chat({ modelId: "big", messages: [picked("quick", "cheap"), took] }))).toBe("deep");
  });

  it("offers a stronger model only for a harder message, and once a chat", () => {
    const quickChat = chat({ modelId: "cheap", messages: [picked("quick", "cheap")] });
    expect(strongerOffer(quickChat, choices, "quick")).toBeNull();
    expect(strongerOffer(quickChat, choices, "deep")?.id).toBe("big");
    const offered: Message = { id: "a2", role: "assistant", text: "y", createdAt: 2, autoOffer: { level: "deep", modelId: "big" } };
    expect(strongerOffer({ ...quickChat, messages: [...quickChat.messages, offered] }, choices, "deep")).toBeNull();
    expect(strongerOffer(chat({ modelId: "big" }), choices, "deep")).toBeNull();
  });

  it("thinks less for Quick and more for Deep, and leaves Everyday to the person", () => {
    expect(LEVEL_EFFORT).toEqual({ quick: "low", everyday: null, deep: "high" });
  });
});
