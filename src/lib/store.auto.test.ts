/** `PICK-5`: what a send does when Auto is the default: choose, say so, and keep the choice. */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelPick, TurnInput } from "./api";
import type { Model } from "./types";

let sent: TurnInput | null = null;
let answer: ModelPick;
const pickModel = vi.fn(async () => answer);
const setConversationModel = vi.fn(async () => {});

vi.mock("./api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./api")>()),
  inTauri: () => true,
  conversationLeader: () => Promise.resolve(null),
  renameConversation: () => Promise.resolve(),
  saveTurn: () => Promise.resolve({ userMessageId: "m-user", assistantMessageId: "m-reply" }),
  finalizeMessage: () => Promise.resolve(),
  runTurn: async (input: TurnInput) => {
    sent = input;
  },
  pickModel: () => pickModel(),
  setConversationModel: () => setConversationModel(),
}));

import { useAppStore } from "./store";
import { EMPTY_PREFS } from "./modelPrefs";

const cloud = (id: string): Model => ({
  id,
  name: id,
  provenance: "cloud",
  provider: "openrouter",
  cloudModel: id,
  vision: true,
  tools: true,
  available: true,
});

const chat = () => useAppStore.getState().conversations[0];
const reply = () => chat().messages[1];

beforeEach(() => {
  sent = null;
  pickModel.mockClear();
  setConversationModel.mockClear();
  answer = { level: "deep", sure: true, decision: "d1" };
  useAppStore.setState({
    models: [cloud("mid"), cloud("cheap"), cloud("big")],
    modelPrefs: {
      ...EMPTY_PREFS,
      defaults: { chat: "mid", image: null },
      auto: { since: 1, quick: "cheap", deep: "big" },
    },
    selectedModelId: "mid",
    conversations: [{ id: "c1", title: "t", updatedAt: 0, messages: [] }],
    activeConversationId: "c1",
    personas: [],
    turnModifiers: {},
    pendingActions: {},
    busyChats: {},
    modelNotice: null,
    effortByHand: [],
  });
});

describe("a send while Auto is the default", () => {
  it("answers on the picked model, keeps it for the chat and says why", async () => {
    await useAppStore.getState().sendMessage("plan the database move");
    expect(sent!.model.name).toBe("big");
    expect(reply().model?.name).toBe("big");
    expect(reply().choosing).toBeUndefined();
    expect(reply().autoPick).toEqual({ level: "deep", modelId: "big", decision: "d1" });
    expect(chat().modelId).toBe("big");
    expect(useAppStore.getState().selectedModelId).toBe("big");
    expect(setConversationModel).toHaveBeenCalled();
  });

  it("does not keep an unsure pick, so the next message is asked again", async () => {
    answer = { level: "everyday", sure: false, decision: "d1" };
    await useAppStore.getState().sendMessage("something rather vague");
    expect(sent!.model.name).toBe("mid");
    expect(chat().modelId).toBeUndefined();
  });

  it("uses the default and says so when it cannot choose", async () => {
    answer = { level: null, sure: false, decision: null };
    await useAppStore.getState().sendMessage("plan the database move");
    expect(sent!.model.name).toBe("mid");
    expect(reply().autoPick).toBeUndefined();
    expect(useAppStore.getState().modelNotice).toBe("I couldn't choose in time, so I used mid.");
    expect(chat().modelId).toBeUndefined();
  });

  it("is not asked about a greeting, or in a chat that has its model", async () => {
    await useAppStore.getState().sendMessage("hi");
    useAppStore.setState({ conversations: [{ id: "c1", title: "t", updatedAt: 0, messages: [], modelId: "mid" }] });
    await useAppStore.getState().sendMessage("plan the database move");
    expect(pickModel).not.toHaveBeenCalled();
    expect(sent!.model.name).toBe("mid");
  });

  it("a model picked by hand is this chat's alone", () => {
    useAppStore.getState().pickModel("cheap");
    expect(chat().modelId).toBe("cheap");
    expect(useAppStore.getState().modelPrefs.defaults.chat).toBe("mid");
    expect(useAppStore.getState().modelPrefs.auto.since).toBe(1);
  });
});

describe("later in a chat Auto chose for (PICK-7)", () => {
  /** The chat after Auto picked `level`'s model for its first message. */
  async function pickedFirst(level: "quick" | "deep") {
    answer = { level, sure: true, decision: "d1" };
    await useAppStore.getState().sendMessage("first message, long enough");
  }
  const flush = () => new Promise((r) => setTimeout(r, 0));

  it("thinks as hard as the level asks: high for Deep, low for Quick", async () => {
    await pickedFirst("deep");
    expect(sent!.options?.effort).toBe("high");
    useAppStore.setState({ conversations: [{ id: "c1", title: "t", updatedAt: 0, messages: [] }] });
    await pickedFirst("quick");
    expect(sent!.options?.effort).toBe("low");
  });

  it("leaves the effort alone once the person set it, for the message or the chat", async () => {
    await pickedFirst("deep");
    useAppStore.setState({ turnModifiers: { effort: "medium" } });
    await useAppStore.getState().sendMessage("a second message here");
    expect(sent!.options?.effort).toBe("medium");
    useAppStore.getState().markEffortByHand("c1");
    await useAppStore.getState().sendMessage("a third message here");
    expect(sent!.options?.effort).toBeUndefined();
  });

  it("offers the stronger model under the answer when a later message reads harder", async () => {
    await pickedFirst("quick");
    expect(chat().modelId).toBe("cheap");
    answer = { level: "deep", sure: true, decision: "d2" };
    await useAppStore.getState().sendMessage("now redesign the whole storage layer");
    await flush();
    // The answer is on the chat's model: Auto never switches by itself.
    expect(sent!.model.name).toBe("cheap");
    const offered = chat().messages[chat().messages.length - 1];
    expect(offered.autoOffer).toEqual({ level: "deep", modelId: "big" });
    await useAppStore.getState().takeAutoOffer(offered.id);
    expect(chat().modelId).toBe("big");
    expect(chat().messages[chat().messages.length - 1].autoOffer?.taken).toBe(true);
  });
});
