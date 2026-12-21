import { describe, expect, it } from "vitest";
import { applyPatch, type JsonPatchOp } from "./jsonPatch";

const doc = () => ({ a: 1, list: [10, 20, 30], deep: { x: "y", "a/b": 1, "m~n": 2 } });

describe("applyPatch", () => {
  it("replaces, adds and removes in an object", () => {
    const out = applyPatch(doc(), [
      { op: "replace", path: "/a", value: 2 },
      { op: "add", path: "/b", value: "new" },
      { op: "remove", path: "/deep/x" },
    ]);
    expect(out).toEqual({ a: 2, b: "new", list: [10, 20, 30], deep: { "a/b": 1, "m~n": 2 } });
  });

  it("works on array items: add at an index, add at the end, remove, replace", () => {
    const out = applyPatch(doc(), [
      { op: "add", path: "/list/1", value: 15 },
      { op: "add", path: "/list/-", value: 40 },
      { op: "remove", path: "/list/0" },
      { op: "replace", path: "/list/1", value: 99 },
    ]) as { list: number[] };
    expect(out.list).toEqual([15, 99, 30, 40]);
  });

  it("reads ~1 as / and ~0 as ~ in a path", () => {
    const out = applyPatch(doc(), [
      { op: "replace", path: "/deep/a~1b", value: 5 },
      { op: "replace", path: "/deep/m~0n", value: 6 },
    ]) as { deep: Record<string, number> };
    expect(out.deep["a/b"]).toBe(5);
    expect(out.deep["m~n"]).toBe(6);
  });

  it("replaces the whole value for an empty path", () => {
    expect(applyPatch(doc(), [{ op: "replace", path: "", value: { z: 1 } }])).toEqual({ z: 1 });
  });

  it("returns null when any op fails, and does not change the input", () => {
    const input = doc();
    const bad: JsonPatchOp[][] = [
      [{ op: "replace", path: "/a", value: 2 }, { op: "replace", path: "/missing", value: 1 }],
      [{ op: "remove", path: "/nope" }],
      [{ op: "add", path: "/list/9", value: 1 }],
      [{ op: "replace", path: "/list/3", value: 1 }],
      [{ op: "add", path: "/nope/deeper", value: 1 }],
      [{ op: "add", path: "/__proto__", value: 1 }],
      [{ op: "replace", path: "/a" }],
      [{ op: "move", path: "/a", from: "/b" } as unknown as JsonPatchOp],
      [{ op: "remove", path: "" }],
    ];
    for (const ops of bad) expect(applyPatch(input, ops)).toBeNull();
    expect(input).toEqual(doc());
    expect(applyPatch(input, "no" as unknown as JsonPatchOp[])).toBeNull();
  });

  it("does not share the value of an op with the result", () => {
    const value = { n: 1 };
    const out = applyPatch({ a: 0 }, [{ op: "replace", path: "/a", value }]) as { a: { n: number } };
    out.a.n = 2;
    expect(value.n).toBe(1);
  });
});
