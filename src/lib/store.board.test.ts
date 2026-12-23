/**
 * `OVR-9`: what the control center's box and "Go ahead" do with a chat that is not on screen.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useAppStore } from "./store";
import type { SendOptions } from "./types";

const real = { send: useAppStore.getState().sendMessage, answer: useAppStore.getState().answerQuestion };
const get = () => useAppStore.getState();

const plan = { items: [{ text: "read the parser", status: "todo" as const }], revisions: 0, awaiting_approval: true };
const chat = (id: string, last: object = {}) => ({
  id,
  title: id,
  updatedAt: 0,
  messages: [{ id: `${id}-a`, role: "assistant" as const, text: "Done.", createdAt: 1, ...last }],
});
const said = (id: string) => get().conversations.find((c) => c.id === id)!.messages.map((m) => m.text);

beforeEach(() => {
  useAppStore.setState({
    sendMessage: real.send,
    answerQuestion: real.answer,
    conversations: [chat("open"), chat("other"), chat("planned", { plan })],
    activeConversationId: "open",
    view: "control",
    unreadIds: ["other"],
    pendingPermissions: [],
    permissionChats: {},
    pendingQuestion: null,
    queuedQuestions: [],
    waiting: [],
    busyChats: {},
    modelNotice: null,
    turnModifiers: { planFirst: true },
    selectedModelId: get().models[0].id,
  });
});

describe("telling a session from the control center", () => {
  it("sends to that chat and leaves the open chat, the page and the composer alone", async () => {
    expect(await get().tellChat("other", "make it shorter")).toBeNull();
    await vi.waitFor(() => expect(said("other")).toContain("make it shorter"));
    expect(said("open")).toEqual(["Done."]);
    expect(get().activeConversationId).toBe("open");
    expect(get().view).toBe("control");
    expect(get().turnModifiers).toEqual({ planFirst: true });
    expect(get().unreadIds).toEqual([]);
  });

  it("answers the open question of that chat instead of sending a message", async () => {
    const answer = vi.fn().mockResolvedValue(true);
    const question = { runId: "r", id: "q", convId: "other", messageId: "other-a", question: "Which?", options: [], multi: false };
    useAppStore.setState({ pendingQuestion: question, answerQuestion: answer });
    expect(await get().tellChat("other", "the second")).toBeNull();
    expect(answer).toHaveBeenCalledWith({ choices: [], text: "the second" }, "q");
    expect(said("other")).toEqual(["Done."]);
  });

  it("does not answer a permission with words", async () => {
    useAppStore.setState({
      pendingPermissions: [{ id: "p", summary: "Run it?", path: "x", mode: "read-write", in_folder: true }],
      permissionChats: { p: "other" },
    });
    expect(await get().tellChat("other", "yes")).toContain("buttons");
    expect(said("other")).toEqual(["Done."]);
  });

  it("gives a waiting plan its Go ahead", async () => {
    const send = vi.fn(async (_text: string, _files?: unknown, opts?: SendOptions) => opts?.taken?.(null));
    useAppStore.setState({ sendMessage: send });
    expect(await get().goAhead("planned")).toBeNull();
    expect(send).toHaveBeenCalledWith("Go ahead with the plan.", [], expect.objectContaining({ approvedPlan: plan, to: "planned" }));
    expect(await get().goAhead("other")).toBe("That plan is not waiting any more.");
  });

  it("says why a chat did not take it, and leaves it on the list", async () => {
    const local = get().models.find((m) => m.provenance === "local")!;
    useAppStore.setState({
      busyChats: { open: "local" },
      conversations: get().conversations.map((c) => (c.id === "open" ? c : { ...c, modelId: local.id })),
    });
    expect(await get().tellChat("other", "make it shorter")).toContain('working in "open"');
    expect(await get().goAhead("planned")).toContain('working in "open"');
    expect(said("other")).toEqual(["Done."]);
    expect(get().unreadIds).toEqual(["other"]);
    expect(get().modelNotice).toBeNull();
  });

  it("starts a new chat without leaving the page or the open chat", async () => {
    const seen: string[] = [];
    const stop = useAppStore.subscribe((s) => seen.push(`${s.view} ${s.activeConversationId}`));
    const { convId, why } = await get().startFromBoard("Plan the opening");
    stop();
    expect(why).toBeNull();
    expect(said(convId)[0]).toBe("Plan the opening");
    expect(new Set(seen)).toEqual(new Set(["control open"]));
  });

  it("leaves no empty chat behind when a new one cannot start", async () => {
    useAppStore.setState({ sendMessage: vi.fn(async (_text: string, _files?: unknown, opts?: SendOptions) => opts?.taken?.("No.")) });
    expect((await get().startFromBoard("Plan the opening")).why).toBe("No.");
    expect(get().conversations.map((c) => c.id)).toEqual(["open", "other", "planned"]);
  });
});
