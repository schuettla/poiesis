/**
 * Long work the window started: downloads and folder reading. Each screen shows
 * its own bar while it is open; this list is what the status bar at the foot of
 * the Rail reads, so the work stays visible after leaving that screen. `api.ts`
 * reports into it, which covers every caller.
 */
import { create } from "zustand";

export interface Job {
  id: number;
  kind: "download" | "reading";
  title: string;
  /** What it is doing right now. */
  step: string;
  /** 0 to 1, null while the size isn't known. */
  part: number | null;
  /** A download's size so far and in all. */
  bytes?: { done: number; total: number | null };
  /** Set when it failed. It then stays until it has been seen. */
  error: string | null;
}

export const useProgress = create<{ jobs: Job[] }>(() => ({ jobs: [] }));

export type Report = (step: string, part: number | null, bytes?: Job["bytes"]) => void;

let nextId = 0;

const without = (id: number) => (jobs: Job[]) => jobs.filter((j) => j.id !== id);

/**
 * Run `work` as a listed job. `quiet` lists it only once it reports something:
 * loading a model usually downloads nothing, and the runtime line says the rest.
 */
export async function follow<T>(
  job: { kind: Job["kind"]; title: string; quiet?: boolean },
  work: (report: Report) => Promise<T>
): Promise<T> {
  const id = ++nextId;
  let row: Job = { id, kind: job.kind, title: job.title, step: "Starting…", part: null, error: null };
  const put = (next: Partial<Job>) => {
    row = { ...row, ...next };
    useProgress.setState(({ jobs }) => ({
      // A new try replaces the failure of the last one.
      jobs: jobs.some((j) => j.id === id)
        ? jobs.map((j) => (j.id === id ? row : j))
        : [...jobs.filter((j) => !(j.error && j.title === row.title)), row],
    }));
  };
  if (!job.quiet) put({});
  try {
    const result = await work((step, part, bytes) => put({ step, part, bytes }));
    useProgress.setState(({ jobs }) => ({ jobs: without(id)(jobs) }));
    return result;
  } catch (e) {
    put({ error: String(e).replace(/^Error: /, "") });
    throw e;
  }
}

/** Failures are dropped once they have been on screen. */
export function clearFailed() {
  useProgress.setState(({ jobs }) => ({ jobs: jobs.filter((j) => !j.error) }));
}
