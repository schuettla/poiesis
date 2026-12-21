/**
 * `SUB-T9`: a delegated child's events fold into that child's own record, and
 * nowhere else.
 *
 * The second half is the one that matters. A child's steps arrive on the same
 * channel as the lead's, and if they landed in the lead's timeline the user
 * would read three agents' work as one agent's — which is exactly the
 * confusion the `Sub` wrapper exists to prevent.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "./api";
import { stillWorking } from "./api";
import { applySubEvent, useAppStore, withSubRuns } from "./store";
import type { Conversation, SubRun } from "./types";

const CONV = "conv-lead";
const RUN = "run-child";

function child(overrides: Partial<SubRun> = {}): SubRun {
  return {
    runId: RUN,
    conversationId: "conv-child",
    parentConversationId: CONV,
    agent: "researcher",
    task: "read the docs",
    status: "running",
    steps: [],
    text: "",
    startedAt: 0,
    ...overrides,
  };
}

function lead(): Conversation {
  return {
    id: CONV,
    title: "A chat",
    updatedAt: 0,
    folderTrust: "confirm",
    messages: [
      { id: "a-1", role: "assistant", text: "", steps: [], streaming: true, createdAt: 0 },
    ],
  };
}

const set = useAppStore.setState;

beforeEach(() => {
  useAppStore.setState({
    conversations: [lead()],
    subRuns: { [RUN]: child() },
    pendingPermissions: [],
    permissionAgents: {},
  });
});

describe("a child's events", () => {
  it("build up that child's own steps and prose", () => {
    applySubEvent(set, RUN, { type: "step_start", id: "s1", verb: "read", target: "README.md" });
    applySubEvent(set, RUN, { type: "step_done", id: "s1", result: "— 40 lines" });
    applySubEvent(set, RUN, { type: "token", text: "It says " });
    applySubEvent(set, RUN, { type: "token", text: "hello." });

    const run = useAppStore.getState().subRuns[RUN];
    expect(run.steps).toHaveLength(1);
    expect(run.steps[0]).toMatchObject({ verb: "read", status: "done", result: "— 40 lines" });
    expect(run.text).toBe("It says hello.");
  });

  it("never land in the turn that started them", () => {
    applySubEvent(set, RUN, { type: "step_start", id: "s1", verb: "read", target: "README.md" });
    applySubEvent(set, RUN, { type: "token", text: "It says hello." });

    const message = useAppStore.getState().conversations[0].messages[0];
    expect(message.steps).toEqual([]);
    expect(message.text).toBe("");
  });

  it("carry the agent's name onto a permission prompt, and queue rather than replace", () => {
    const request = (id: string) => ({
      id,
      summary: "Read this file?",
      path: "C:\\work",
      mode: "read-only",
      in_folder: false,
    });
    applySubEvent(set, RUN, { type: "permission", request: request("p1") as never });
    applySubEvent(set, RUN, { type: "permission", request: request("p2") as never });

    const s = useAppStore.getState();
    expect(s.pendingPermissions.map((p) => p.id)).toEqual(["p1", "p2"]);
    expect(s.permissionAgents.p1).toBe("researcher");
  });

  /// An agent app that was stopped, or hung up, with a question open: the panel
  /// must not keep asking about something that no longer matters.
  it("take a withdrawn question off the panel and leave the others", () => {
    const request = (id: string) => ({ id, summary: "Run it?", path: "C:\\work", mode: "read-only", in_folder: false });
    applySubEvent(set, RUN, { type: "permission", request: request("p1") as never });
    applySubEvent(set, RUN, { type: "permission", request: request("p2") as never });
    applySubEvent(set, RUN, { type: "permission_gone", id: "p1" });
    expect(useAppStore.getState().pendingPermissions.map((p) => p.id)).toEqual(["p2"]);
  });

  /// `MCPS-2`: an agent app asks you something. The card sits in the turn that
  /// started it, names the agent, a second question waits, and the job ending takes
  /// its question away.
  it("put an agent app's question in the turn that started it, and queue a second", () => {
    useAppStore.setState({
      conversations: [{ ...lead(), messages: [{ ...lead().messages[0], subRunIds: [RUN] }] }],
      subRuns: { [RUN]: child({ agent: "Claude Code" }) },
      pendingQuestion: null,
      queuedQuestions: [],
    });
    const ask = (id: string) =>
      applySubEvent(set, RUN, { type: "question", run_id: RUN, id, question: `Which ${id}?`, options: [{ label: "a" }, { label: "b" }], multi: false });
    ask("q1");
    ask("q2");
    const s = useAppStore.getState();
    expect(s.pendingQuestion).toMatchObject({ id: "q1", runId: RUN, messageId: "a-1", agent: "Claude Code", convId: CONV });
    expect(s.queuedQuestions.map((q) => q.id)).toEqual(["q2"]);

    // Withdrawn: the one waiting behind it comes up.
    applySubEvent(set, RUN, { type: "question_gone", id: "q1" });
    expect(useAppStore.getState().pendingQuestion?.id).toBe("q2");
    expect(useAppStore.getState().queuedQuestions).toEqual([]);

    // The job ends with one still open: it goes with it.
    applySubEvent(set, RUN, { type: "run_ended", run_id: RUN, stop_reason: "aborted", steps: 0, ms: 1, usage: null, cost_usd: null } as never);
    expect(useAppStore.getState().pendingQuestion).toBeNull();
  });

  it("ignore a question from a job that no turn of this chat started", () => {
    useAppStore.setState({ pendingQuestion: null, queuedQuestions: [] });
    applySubEvent(set, RUN, { type: "question", run_id: RUN, id: "q1", question: "?", options: [], multi: false });
    expect(useAppStore.getState().pendingQuestion).toBeNull();
  });

  it("keep what an agent app put on its card, and update it by id", () => {
    applySubEvent(set, RUN, { type: "block", id: "b1", message_id: null, kind: "progress", title: "Tests", data: { current: 1, total: 4 } });
    applySubEvent(set, RUN, { type: "block_update", id: "b1", title: "Tests", data: { current: 3, total: 4 } });
    const blocks = useAppStore.getState().subRuns[RUN].blocks!;
    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toMatchObject({ kind: "progress", data: { current: 3, total: 4 } });
    // A workspace surface is a chat's, never a job card's.
    applySubEvent(set, RUN, { type: "block", id: "s1", message_id: null, kind: "surface", title: "Workspace", data: {} });
    expect(useAppStore.getState().subRuns[RUN].blocks).toHaveLength(1);
  });

  /// `WIRE-2`: an update can be changes to the table the card holds, not the whole table.
  it("apply an update that is a patch to the block the card holds", () => {
    const rows = [["a.rs", "boom"], ["b.rs", "boom"]];
    applySubEvent(set, RUN, { type: "block", id: "b1", message_id: null, kind: "table", title: "Failing", data: { columns: ["file", "error"], rows } });
    applySubEvent(set, RUN, { type: "block_update", id: "b1", title: "Failing", patch: [{ op: "replace", path: "/rows/1/1", value: "fixed" }] });
    const blocks = useAppStore.getState().subRuns[RUN].blocks!;
    expect(blocks[0].data).toEqual({ columns: ["file", "error"], rows: [["a.rs", "boom"], ["b.rs", "fixed"]] });
    expect(rows[1][1]).toBe("boom");
  });

  it("read the block again when a patch does not fit, or the card holds nothing to patch", async () => {
    const whole = { columns: ["file"], rows: [["c.rs"]] };
    const read = vi.spyOn(api, "listBlocks").mockResolvedValue([
      { id: "b1", kind: "table", title: "Failing", data_json: JSON.stringify(whole), state_json: null, message_id: null } as never,
    ]);
    applySubEvent(set, RUN, { type: "block", id: "b1", message_id: null, kind: "table", title: "Failing", data: { columns: ["file"], rows: [] } });
    applySubEvent(set, RUN, { type: "block_update", id: "b1", title: "Failing", patch: [{ op: "replace", path: "/nope/0", value: 1 }] });
    await vi.waitFor(() => expect(useAppStore.getState().subRuns[RUN].blocks![0].data).toEqual(whole));
    expect(read).toHaveBeenCalledWith("conv-child");

    // A patch for a block the card never saw: the same.
    useAppStore.setState({ subRuns: { [RUN]: child() } });
    applySubEvent(set, RUN, { type: "block_update", id: "b1", title: "Failing", patch: [{ op: "replace", path: "/rows/0", value: [] }] });
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));
    read.mockRestore();
  });

  it("are dropped for a run this session never saw, rather than inventing one", () => {
    applySubEvent(set, "run-unknown", { type: "token", text: "hi" });
    expect(Object.keys(useAppStore.getState().subRuns)).toEqual([RUN]);
  });

  /// `HRN-UI-2` reaches a child's own timeline too: a child that runs three
  /// reads at once should not read as three in a row in the Agents tab.
  it("carry a parallel batch onto the steps it announced", () => {
    applySubEvent(set, RUN, { type: "steps_parallel", ids: ["s1", "s2"] });
    applySubEvent(set, RUN, { type: "step_start", id: "s1", verb: "read", target: "a" });
    applySubEvent(set, RUN, { type: "step_start", id: "s2", verb: "read", target: "b" });
    applySubEvent(set, RUN, { type: "step_start", id: "s3", verb: "wrote", target: "c" });

    const steps = useAppStore.getState().subRuns[RUN].steps;
    expect(steps.map((s) => s.parallelGroup)).toEqual(["s1", "s1", undefined]);
  });

  /// `HRN-8`: the whole of a kept result reaches the user even though the model
  /// only ever saw its first couple of kilobytes.
  it("hang a kept result off the step that produced it", () => {
    applySubEvent(set, RUN, { type: "step_start", id: "s1", verb: "searched", target: "repo" });
    applySubEvent(set, RUN, {
      type: "kept_result",
      id: "s1",
      reference: "res_abc123",
      bytes: 42_000,
      text: "the whole thing",
    });
    const step = useAppStore.getState().subRuns[RUN].steps[0];
    expect(step.kept).toEqual({ reference: "res_abc123", bytes: 42_000, text: "the whole thing" });
  });

  /// `RPC-1`: a child can run a script that calls tools of its own. Those steps
  /// belong under the step that ran the script — forty of them arriving as
  /// ordinary rows would read as forty things the agent chose to do.
  it("hang a script's own tool calls under the step that ran it", () => {
    applySubEvent(set, RUN, { type: "step_start", id: "s1", verb: "worked out", target: "the numbers" });
    applySubEvent(set, RUN, { type: "step_start", id: "rpc_1", verb: "searched", target: "a", parent: "s1" });

    const steps = useAppStore.getState().subRuns[RUN].steps;
    expect(steps.map((s) => s.nestedUnder)).toEqual([undefined, "s1"]);
  });

  it("settle the steer mark once the child picks the instruction up", () => {
    useAppStore.setState({ subRuns: { [RUN]: child({ steerPending: true }) } });
    applySubEvent(set, RUN, { type: "steered", run_id: RUN, text: "also check the changelog" });
    expect(useAppStore.getState().subRuns[RUN].steerPending).toBe(false);
  });

  /// `SUB-12`: a background child sits in a queue first. Nothing else tells the
  /// UI it got a slot, so a missed `run_started` would leave it reading as
  /// "waiting its turn" for the whole of its actual run.
  it("turn a queued child into a working one when it gets its slot", () => {
    useAppStore.setState({ subRuns: { [RUN]: child({ status: "queued", startedAt: 0 }) } });
    applySubEvent(set, RUN, { type: "run_started", run_id: RUN, max_steps: 8, context_window: null });

    const run = useAppStore.getState().subRuns[RUN];
    expect(run.status).toBe("running");
    expect(run.startedAt).toBeGreaterThan(0);
  });
});

/// `SUB-10`: queued and working are one thing to every surface — neither is a
/// result. The bug this guards is a waiting agent rendering as a finished one,
/// which would show "done" under a child that has not run a single step.
describe("whether a child still has work to come", () => {
  it("counts a queued child as one that has not answered yet", () => {
    expect(stillWorking("queued")).toBe(true);
    expect(stillWorking("running")).toBe(true);
    for (const done of ["done", "stopped", "error"] as const) {
      expect(stillWorking(done)).toBe(false);
    }
  });
});

/** `RUN-T1b`: what an agent spent reaches the webview wrapped in the lead's
 * stream, and used to be dropped there. */
describe("a child's spend (RUN-1b)", () => {
  it("run_progress keeps the cost so far, priced by the side that knows its model", () => {
    applySubEvent(set, RUN, {
      type: "run_progress",
      run_id: RUN,
      step: 1,
      max_steps: 8,
      ms: 10,
      context_tokens: 100,
      usage: { prompt_tokens: 500, output_tokens: 50 },
      cost_usd: 0.004,
    });
    const run = useAppStore.getState().subRuns[RUN];
    expect(run.costUsd).toBe(0.004);
    expect(run.usage).toEqual({ prompt_tokens: 500, output_tokens: 50 });
  });

  it("run_ended keeps the final figure", () => {
    applySubEvent(set, RUN, {
      type: "run_ended",
      run_id: RUN,
      stop_reason: "completed",
      steps: 3,
      ms: 100,
      usage: { prompt_tokens: 900, output_tokens: 90 },
      cost_usd: 0.01,
      plan: null,
    });
    expect(useAppStore.getState().subRuns[RUN].costUsd).toBe(0.01);
  });

  it("an agent that cannot be priced stays null, never zero", () => {
    applySubEvent(set, RUN, {
      type: "run_ended",
      run_id: RUN,
      stop_reason: "completed",
      steps: 3,
      ms: 100,
      usage: null,
      cost_usd: null,
      plan: null,
    });
    expect(useAppStore.getState().subRuns[RUN].costUsd).toBeNull();
  });

  it("does not change the child's status: that is told elsewhere", () => {
    applySubEvent(set, RUN, {
      type: "run_ended",
      run_id: RUN,
      stop_reason: "completed",
      steps: 1,
      ms: 1,
      usage: null,
      cost_usd: null,
      plan: null,
    });
    expect(useAppStore.getState().subRuns[RUN].status).toBe("running");
  });
});

describe("runs read back after a reload", () => {
  const msg = (id: string, subRunIds?: string[]) => ({ id, role: "assistant" as const, text: "", steps: [], createdAt: 0, ...(subRunIds ? { subRunIds } : {}) });

  it("are hung off the turn that started them when the messages arrive after the runs", () => {
    const runs = { a: child({ runId: "a", parentMessageId: "m2" }), b: child({ runId: "b", parentMessageId: "m2" }), c: child({ runId: "c" }) };
    const out = withSubRuns([msg("m1"), msg("m2")], runs);
    expect(out[0].subRunIds).toBeUndefined();
    expect(out[1].subRunIds).toEqual(["a", "b"]);
  });

  it("keep the runs a turn already had, and leave a message alone that has them all", () => {
    const runs = { a: child({ runId: "a", parentMessageId: "m1" }) };
    const had = msg("m1", ["live"]);
    expect(withSubRuns([had], runs)[0].subRunIds).toEqual(["live", "a"]);
    const full = msg("m1", ["a"]);
    expect(withSubRuns([full], runs)[0]).toBe(full);
  });
});
