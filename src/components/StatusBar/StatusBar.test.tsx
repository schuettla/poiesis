/**
 * @vitest-environment jsdom
 *
 * The status bar: long work stays visible after leaving the page that started it.
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { follow, useProgress, type Report } from "../../lib/progress";
import { useAppStore } from "../../lib/store";
import StatusBar from "./StatusBar";

const m = vi.hoisted(() => ({
  runtimeStatus: vi.fn(),
  embedEngineStatus: vi.fn(),
  rerankEngineStatus: vi.fn(),
  runningReads: vi.fn(),
}));

vi.mock("../../lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/api")>()),
  inTauri: () => true,
  ...m,
}));

const embed = {
  engine_installed: true,
  model_installed: true,
  model_name: "embeddinggemma-2",
  model_path: "C:\m\e.gguf",
  running: true,
  source_kind: "local" as const,
  space_id: "embeddinggemma-2",
  last_error: null,
  source_label: null,
  port: 51234,
  loaded_path: "C:\m\e.gguf",
  on_disk: null,
};

/** A job that runs until the test ends it. */
function start(title: string) {
  let report!: Report;
  let finish!: () => void;
  let fail!: (e: Error) => void;
  const done = follow({ kind: "reading", title }, (r) => {
    report = r;
    return new Promise<void>((res, rej) => {
      finish = res;
      fail = rej;
    });
  });
  done.catch(() => {});
  return { report, finish, fail, done };
}

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

const text = () => container.textContent ?? "";
const label = () => container.querySelector(".status-bar")!.getAttribute("aria-label");
const show = () => act(async () => root.render(<StatusBar />));
const press = () => act(async () => container.querySelector<HTMLButtonElement>(".status-bar")!.click());

describe("StatusBar", () => {
  beforeEach(() => {
    useProgress.setState({ jobs: [] });
    useAppStore.setState({ engineReady: false, engineFailed: false, loadingModel: null, embedStatus: null });
    m.runtimeStatus.mockResolvedValue({ running: false, port: null, model_path: null });
    m.embedEngineStatus.mockResolvedValue(embed);
    m.rerankEngineStatus.mockResolvedValue({ enabled: false, running: false });
    m.runningReads.mockResolvedValue([]);
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });
  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it("says what the runtime and embedding are doing", async () => {
    await show();
    expect(text()).toContain("Runtime idle");
    expect(text()).toContain("Embedding ready");
  });

  it("shows a folder being read, with its progress and details", async () => {
    await show();
    let job!: ReturnType<typeof start>;
    await act(async () => {
      job = start("Reading nexus");
      job.report("12 of 48 files", 0.25);
    });
    // One line: beside a job the engines are dots, named on hover and for a reader.
    expect(label()).toBe("Runtime idle, Embedding working, Reading nexus");
    expect(text()).toBe("Reading nexus25%");

    await press();
    expect(text()).toContain("12 of 48 files");
    expect(text()).toContain("127.0.0.1:51234, this PC only");

    await act(async () => {
      job.finish();
      await job.done;
    });
    expect(text()).not.toContain("Reading nexus");
  });

  // The window was reloaded, or never started it: the backend still says so.
  it("shows a read this window knows nothing about", async () => {
    m.runningReads.mockResolvedValue([{ path: "C:\\work\\moweco", files_done: 161, files_total: 294 }]);
    await show();
    expect(label()).toContain("Embedding working");
    expect(text()).toBe("Reading moweco55%");
    await press();
    expect(text()).toContain("161 of 294 files");
  });

  it("keeps a failure until it has been seen", async () => {
    await show();
    let job!: ReturnType<typeof start>;
    await act(async () => {
      job = start("Reading nexus");
    });
    await act(async () => {
      job.fail(new Error("The key was refused."));
      await job.done.catch(() => {});
    });
    expect(text()).toContain("Reading nexus failed");

    await press();
    expect(text()).toContain("The key was refused.");
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    });
    expect(text()).not.toContain("Reading nexus failed");
  });

  it("marks a download and says its size", async () => {
    await show();
    let finish!: () => void;
    let done!: Promise<void>;
    await act(async () => {
      done = follow({ kind: "download", title: "Qwen3 8B" }, (report) => {
        report("Getting your model ready", 0.5, { done: 2 * 1024 ** 3, total: 4 * 1024 ** 3 });
        return new Promise<void>((res) => (finish = res));
      });
    });
    expect(container.querySelector(".status-kind svg")).not.toBeNull();
    expect(label()).toContain("Downloading Qwen3 8B");

    await press();
    expect(text()).toContain("2.0 GB of 4.0 GB");
    await act(async () => {
      finish();
      await done;
    });
    expect(container.querySelector(".status-kind")).toBeNull();
  });

  it("lists a quiet job only once something downloads", async () => {
    await follow({ kind: "download", title: "Runtime", quiet: true }, async () => {
      expect(useProgress.getState().jobs).toHaveLength(0);
    });
    await follow({ kind: "download", title: "Runtime", quiet: true }, async (report) => {
      report("Getting the engine ready", 0.5);
      expect(useProgress.getState().jobs).toHaveLength(1);
    });
    expect(useProgress.getState().jobs).toHaveLength(0);
  });
});
