import { useCallback, useEffect, useState } from "react";
import { folderName, inTauri, rerankEngineStatus, runningReads, runtimeStatus } from "../../lib/api";
import type { EmbedSetupStatus, EngineStatus, RerankSetupStatus, RunningRead } from "../../lib/api";
import { clearFailed, useProgress, type Job } from "../../lib/progress";
import { useAppStore } from "../../lib/store";
import { spaceModelName } from "../Embedding/folderReading";
import { DownloadIcon } from "../Icons/Icons";
import { formatBytes } from "../ImageModels/ImageModels";
import "./StatusBar.css";

/** The dot's colour, by what it means. */
type Tone = "ready" | "idle" | "busy" | "stopped";
interface State {
  tone: Tone;
  word: string;
}

const LOOK_EVERY_MS = 2000;

const fileName = (path: string | null | undefined) => path?.split(/[\\/]/).pop() ?? "";
const percent = (part: number | null) => (part === null ? "" : `${Math.round(part * 100)}%`);
const here = (port: number) => `127.0.0.1:${port}, this PC only`;
const sizeText = ({ done, total }: NonNullable<Job["bytes"]>) =>
  total ? `${formatBytes(done)} of ${formatBytes(total)}` : formatBytes(done);
/** The job as the bar says it: the icon's meaning, in words, for a reader. */
const spoken = (job: Job) => `${job.kind === "download" ? "Downloading " : ""}${job.title}${job.error ? " failed" : ""}`;

/** A folder being read, as one more job. Its id is negative so it can't meet a job's. */
const readJob = (read: RunningRead, i: number): Job => ({
  id: -1 - i,
  kind: "reading",
  title: `Reading ${folderName(read.path)}`,
  step: read.files_total ? `${read.files_done} of ${read.files_total} files` : "Starting…",
  part: read.files_total ? read.files_done / read.files_total : null,
  error: null,
});

function embeddingState(embed: EmbedSetupStatus, reading: boolean): State {
  if (reading) return { tone: "busy", word: "working" };
  if (!embed.space_id) return { tone: "idle", word: "off" };
  if (embed.last_error) return { tone: "stopped", word: "failed" };
  if (embed.source_kind !== "local") return { tone: "ready", word: "ready" };
  if (!embed.engine_installed) return { tone: "stopped", word: "needs repair" };
  return embed.running ? { tone: "ready", word: "ready" } : { tone: "idle", word: "idle" };
}

/**
 * The foot of the Rail: what is running on this PC and what is still under way,
 * always on one line. While something downloads or a folder is read, the runtime
 * and embedding shrink to their dots and the job takes the room, with its
 * progress along the top edge. Pressing the bar opens the details.
 */
export default function StatusBar() {
  const engineReady = useAppStore((s) => s.engineReady);
  const engineFailed = useAppStore((s) => s.engineFailed);
  const loadingModel = useAppStore((s) => s.loadingModel);
  const embed = useAppStore((s) => s.embedStatus);
  const refreshEmbedStatus = useAppStore((s) => s.refreshEmbedStatus);
  const openRuntime = useAppStore((s) => s.openRuntime);
  const own = useProgress((s) => s.jobs);
  const [reads, setReads] = useState<RunningRead[]>([]);
  const [open, setOpen] = useState(false);
  const [engine, setEngine] = useState<EngineStatus | null>(null);
  const [rerank, setRerank] = useState<RerankSetupStatus | null>(null);

  const look = useCallback(async () => {
    if (!inTauri()) return;
    void refreshEmbedStatus?.();
    try {
      setReads(await runningReads());
      setEngine(await runtimeStatus());
      setRerank(await rerankEngineStatus());
    } catch {
      // A background look: keep what was known.
    }
  }, [refreshEmbedStatus]);

  // The engines start on their own and stop when idle, so the bar keeps looking.
  // Also at once when a job starts or ends, and when the details open.
  useEffect(() => {
    void look();
    const id = window.setInterval(look, LOOK_EVERY_MS);
    return () => window.clearInterval(id);
  }, [look, own.length, open]);

  const close = useCallback(() => {
    setOpen(false);
    clearFailed();
  }, []);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && close();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, close]);

  if (!inTauri()) return null;

  // The runtime can be started from the backend too, so its own answer counts.
  const runtime: State = loadingModel
    ? { tone: "busy", word: "starting" }
    : engineReady || engine?.running
      ? { tone: "ready", word: "ready" }
      : engineFailed
        ? { tone: "stopped", word: "stopped" }
        : { tone: "idle", word: "idle" };
  const jobs = [...own, ...reads.map(readJob)];
  const running = jobs.filter((j) => !j.error);
  const embedding = embed ? embeddingState(embed, running.some((j) => j.kind === "reading")) : null;
  // A failure is the thing to say; otherwise the newest job.
  const shown = jobs.find((j) => j.error) ?? running[running.length - 1];

  const go = (tab: "chat" | "embedding") => {
    close();
    openRuntime(tab);
  };

  return (
    <div className="status-bar-wrap">
      {open && (
        <>
          <div className="status-backdrop" onClick={close} />
          <div className="status-pop" role="dialog" aria-label="Status">
            {jobs.length > 0 && (
              <section>
                <h3>In progress</h3>
                {jobs.map((job) => (
                  <JobRow key={job.id} job={job} />
                ))}
              </section>
            )}

            <section>
              <Head title="Runtime" state={runtime} onOpen={() => go("chat")} />
              {loadingModel && <p>{loadingModel.label}</p>}
              {engine?.running ? (
                <dl>
                  <dt>Model</dt>
                  <dd>{fileName(engine.model_path)}</dd>
                  {engine.port && (
                    <>
                      <dt>Address</dt>
                      <dd>{here(engine.port)}</dd>
                    </>
                  )}
                  {!!engine.restarts_session && (
                    <>
                      <dt>Restarts</dt>
                      <dd>{engine.restarts_session} since launch</dd>
                    </>
                  )}
                </dl>
              ) : (
                !loadingModel && <p>Starts when you use a model on this PC.</p>
              )}
            </section>

            {embed && embedding && (
              <section>
                <Head title="Embedding" state={embedding} onOpen={() => go("embedding")} />
                {embed.space_id ? (
                  <dl>
                    <dt>Model</dt>
                    <dd>
                      {embed.source_kind === "local" ? embed.model_name : spaceModelName(embed.space_id)}
                    </dd>
                    <dt>Runs on</dt>
                    <dd>{embed.source_kind === "local" ? "This PC" : embed.source_label}</dd>
                    {embed.source_kind === "local" && (
                      <>
                        <dt>Server</dt>
                        <dd>{embed.running && embed.port ? here(embed.port) : "Starts when needed"}</dd>
                      </>
                    )}
                    {rerank?.enabled && (
                      <>
                        <dt>Re-check</dt>
                        <dd>{rerank.running ? "Running" : "Starts when needed"}</dd>
                      </>
                    )}
                  </dl>
                ) : (
                  <p>No embedding model is set up.</p>
                )}
                {embed.last_error && <p className="status-error">{embed.last_error}</p>}
              </section>
            )}
          </div>
        </>
      )}

      <button
        type="button"
        className="status-bar"
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-label={[
          `Runtime ${runtime.word}`,
          embedding && `Embedding ${embedding.word}`,
          shown && spoken(shown),
        ]
          .filter(Boolean)
          .join(", ")}
        onClick={() => (open ? close() : setOpen(true))}
      >
        {shown && !shown.error && <Bar part={shown.part} />}
        <Mark state={runtime} name={`Runtime ${runtime.word}`}>
          {shown ? null : loadingModel ? (
            loadingModel.label
          ) : (
            <>
              Runtime <span className="status-word">{runtime.word}</span>
            </>
          )}
        </Mark>
        {embedding && (
          <Mark state={embedding} name={`Embedding ${embedding.word}`}>
            {shown || loadingModel ? null : (
              <>
                Embedding <span className="status-word">{embedding.word}</span>
              </>
            )}
          </Mark>
        )}
        {shown && (
          <>
            {shown.kind === "download" && (
              <span className="status-kind" title="Download">
                <DownloadIcon size={12} />
              </span>
            )}
            <span className={`status-text status-job ${shown.error ? "status-error" : ""}`}>
              {shown.error ? `${shown.title} failed` : shown.title}
            </span>
            {!shown.error && (
              <span className="status-num">
                {percent(shown.part)}
                {running.length > 1 ? ` +${running.length - 1}` : ""}
              </span>
            )}
          </>
        )}
      </button>
    </div>
  );
}

/** A dot and, while there is room, its words. `name` says it on hover. */
function Mark({ state, name, children }: { state: State; name: string; children: React.ReactNode }) {
  return (
    <span className={`status-mark ${state.tone}`} title={name}>
      <span className="status-dot" aria-hidden="true" />
      {children && <span className="status-text">{children}</span>}
    </span>
  );
}

function Head({ title, state, onOpen }: { title: string; state: State; onOpen: () => void }) {
  return (
    <div className="status-head">
      <h3>{title}</h3>
      <span className={`status-mark ${state.tone}`}>
        <span className="status-dot" aria-hidden="true" />
        {state.word}
      </span>
      <button type="button" className="btn-text" onClick={onOpen} aria-label={`Open Runtime, ${title}`}>
        Open
      </button>
    </div>
  );
}

function Bar({ part }: { part: number | null }) {
  return (
    <span className={`status-track ${part === null ? "unknown" : ""}`} aria-hidden="true">
      <span style={part === null ? undefined : { transform: `scaleX(${part})` }} />
    </span>
  );
}

function JobRow({ job }: { job: Job }) {
  return (
    <div className="status-row">
      <span className="status-line">
        <span className="status-text">{job.title}</span>
        {!job.error && <span className="status-num">{percent(job.part)}</span>}
      </span>
      {job.error ? (
        <p className="status-error">{job.error}</p>
      ) : (
        <>
          <Bar part={job.part} />
          <p>{job.step}</p>
          {job.bytes && <p className="status-num">{sizeText(job.bytes)}</p>}
        </>
      )}
    </div>
  );
}
