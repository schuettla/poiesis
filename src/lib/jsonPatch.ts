/** RFC 6902 changes to a block's data (`WIRE-2`). Poiesis sends `add`, `remove`
 * and `replace`, which is all `json_patch::diff` writes. Any other op, or one that
 * does not fit the data, makes the whole patch fail. */
export type JsonPatchOp = { op: "add" | "remove" | "replace"; path: string; value?: unknown };

const copy = (v: unknown): unknown => JSON.parse(JSON.stringify(v));
const unescape = (s: string) => s.replace(/~1/g, "/").replace(/~0/g, "~");
const own = (o: object, k: string) => Object.prototype.hasOwnProperty.call(o, k);
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isIndex = (k: string) => /^(0|[1-9]\d*)$/.test(k);

function child(node: unknown, key: string): unknown {
  if (Array.isArray(node)) return isIndex(key) && Number(key) < node.length ? node[Number(key)] : undefined;
  if (isObject(node) && own(node, key)) return node[key];
  return undefined;
}

/** One op on `root`. Returns the new root, or `undefined` when the op does not fit. */
function step(root: unknown, op: JsonPatchOp): { root: unknown } | undefined {
  if (!op || typeof op.path !== "string") return undefined;
  if (op.op !== "add" && op.op !== "remove" && op.op !== "replace") return undefined;
  if (op.op !== "remove" && !("value" in op)) return undefined;
  const value = op.op === "remove" ? undefined : copy(op.value);
  if (op.path === "") return op.op === "remove" ? undefined : { root: value };
  if (!op.path.startsWith("/")) return undefined;
  const keys = op.path.slice(1).split("/").map(unescape);
  const last = keys.pop() as string;
  let parent: unknown = root;
  for (const k of keys) {
    parent = child(parent, k);
    if (parent === undefined) return undefined;
  }
  if (Array.isArray(parent)) {
    const at = op.op === "add" && last === "-" ? parent.length : isIndex(last) ? Number(last) : -1;
    if (at < 0) return undefined;
    if (op.op === "add") {
      if (at > parent.length) return undefined;
      parent.splice(at, 0, value);
    } else {
      if (at >= parent.length) return undefined;
      if (op.op === "remove") parent.splice(at, 1);
      else parent[at] = value;
    }
    return { root };
  }
  if (isObject(parent) && last !== "__proto__") {
    if (op.op !== "add" && !own(parent, last)) return undefined;
    if (op.op === "remove") delete parent[last];
    else parent[last] = value;
    return { root };
  }
  return undefined;
}

/** `doc` with all of `ops` applied, or `null` when any op fails. `doc` is not changed. */
export function applyPatch(doc: unknown, ops: JsonPatchOp[]): unknown | null {
  if (!Array.isArray(ops)) return null;
  try {
    let root = copy(doc);
    for (const op of ops) {
      const next = step(root, op);
      if (!next) return null;
      root = next.root;
    }
    return root === undefined ? null : root;
  } catch {
    return null;
  }
}
