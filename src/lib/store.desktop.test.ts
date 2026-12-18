/**
 * @vitest-environment jsdom
 *
 * `CU-UI-4`, `CU-9`: a desktop event fills the panel and names the app for the mark; the end of
 * the run keeps the panel and lets both go quiet. Driven through the fold a remote turn shares.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentEvent, DbMessage } from "./api";

const bus = vi.hoisted(() => ({
  handlers: new Map<string, (payload: unknown) => void>(),
  rows: [] as unknown[],
  chats: [] as unknown[],
  status: { enabled: false, connected: false, senders: [] as unknown[] },
}));

vi.mock("./api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./api")>()),
  inTauri: () => true,
  onAppEvent: (name: string, handler: (payload: unknown) => void) => void bus.handlers.set(name, handler),
  remoteStatus: async () => bus.status,
  listMessages: async () => bus.rows,
  listConversations: async () => bus.chats,
  refreshChanges: async () => {},
}));

import { listenForRemote, useAppStore } from "./store";

const set = (patch: object) => useAppStore.setState(patch as never);
const get = () => useAppStore.getState();
const emit = (name: string, payload: unknown) => bus.handlers.get(name)!(payload);
const settle = () => new Promise((r) => setTimeout(r, 0));

const row = (id: string, role: "user" | "assistant", content: string): DbMessage => ({
  id,
  conversation_id: "c1",
  role,
  content,
  model_name: null,
  model_provenance: null,
  steps_json: null,
  stop_reason: null,
  plan_json: null,
  created_at: 1,
});

const model = { id: "m1", name: "Tiny", provenance: "local", available: true };
const turn = (event: AgentEvent) => emit("poiesis-remote-turn", { conversation_id: "c1", event });

beforeEach(() => {
  bus.handlers.clear();
  bus.rows = [];
  bus.chats = [];
  bus.status = { enabled: false, connected: false, senders: [] };
  set({
    conversations: [{ id: "c1", title: "Phone", updatedAt: 0, messages: [] }],
    models: [model],
    selectedModelId: "m1",
    busyChats: {},
    pendingPermissions: [],
    remoteReachable: false,
  });
  listenForRemote(useAppStore.setState as never, get);
});

describe("a yes to using the desktop in this chat", () => {
  it("turns the chat's switch on in the window too", async () => {
    bus.rows = [row("u1", "user", "Open Notepad"), row("a1", "assistant", "")];
    turn({ type: "turn_saved", user_message_id: "u1", assistant_message_id: "a1" });
    await settle();
    turn({ type: "desktop_on", on: true });
    expect(get().conversations[0].desktopOn).toBe(true);
  });
});

describe("a run that used the desktop", () => {
  const panel = { app: "Notepad", title: "", picture: null, trail: ["looked at Notepad"], live: true, reading: false };

  it.each(["done", "cancelled", "error"] as const)("goes quiet on %s, and keeps the trail", async (end) => {
    bus.rows = [row("u1", "user", "Open Notepad"), row("a1", "assistant", "")];
    set({ desktopSessions: {}, desktopApp: null });
    turn({ type: "turn_saved", user_message_id: "u1", assistant_message_id: "a1" });
    await settle();
    turn({ type: "desktop", state: panel });
    expect(get().desktopSessions.c1?.live).toBe(true);
    expect(get().desktopApp).toBe("Notepad");
    turn((end === "error" ? { type: end, message: "no" } : { type: end }) as AgentEvent);
    expect(get().desktopSessions.c1).toEqual({ ...panel, live: false });
    expect(get().desktopApp).toBeNull();
    turn({ type: "turn_finalized", message_id: "a1", steps_json: null });
    await settle();
  });
});
