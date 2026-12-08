import { useCallback, useEffect, useState } from "react";
import {
  embedEngineStatus,
  inTauri,
  installEmbedEngine,
  installRerankEngine,
  rerankEngineStatus,
  stopEmbedServer,
  stopRerankServer,
  type DownloadProgress,
  type EmbedSetupStatus,
  type RerankSetupStatus,
} from "../../lib/api";
import { useAppStore } from "../../lib/store";
import { Progress, Row, Rows, Section, State } from "../RuntimeParts/RuntimeParts";

const basename = (path: string | null) => path?.split(/[\\/]/).pop() ?? "";

/** The "Embedding" tab of the Runtime view (`EMR-UI-3`): the local server
 * processes and nothing else. Which model they run is chosen in Models. */
export default function EmbeddingRuntime() {
  const openModelsTab = useAppStore((s) => s.openModelsTab);
  const [embed, setEmbed] = useState<EmbedSetupStatus | null>(null);
  const [rerank, setRerank] = useState<RerankSetupStatus | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [prog, setProg] = useState<DownloadProgress | null>(null);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    if (!inTauri()) return;
    try {
      const [e, r] = await Promise.all([embedEngineStatus(), rerankEngineStatus()]);
      setEmbed(e);
      setRerank(r);
    } catch (err) {
      setError(String(err));
    }
  }, []);

  // They start on their own and stop when idle, so the card keeps looking.
  useEffect(() => {
    void refresh();
    const id = window.setInterval(refresh, 4000);
    return () => window.clearInterval(id);
  }, [refresh]);

  async function run(label: string, job: () => Promise<unknown>) {
    setBusy(label);
    setError(null);
    try {
      await job();
    } catch (e) {
      setError(String(e));
    } finally {
      await refresh();
      setBusy(null);
      setProg(null);
    }
  }

  if (!embed) return error ? <p className="hw-note error">{error}</p> : null;

  const choose = (
    <button className="link-button" onClick={() => openModelsTab("embed")}>
      Choose in Models →
    </button>
  );
  const remote = embed.source_kind !== "local";

  return (
    <>
      {error && <p className="hw-note error">{error}</p>}

      {remote ? (
        <Section title="Embedding server" aside={<State tone="idle">Not used</State>}>
          <Rows>
            <Row label="Model" action={choose}>
              Your embedding model runs at {embed.source_label}.
            </Row>
          </Rows>
        </Section>
      ) : !embed.model_installed ? (
        <Section title="Embedding server" aside={<State tone="idle">Not used</State>}>
          <Rows>
            <Row label="Model" action={choose}>
              No embedding model is set up.
            </Row>
          </Rows>
        </Section>
      ) : (
        <Server
          title="Embedding server"
          status={embed}
          choose={choose}
          busy={busy}
          prog={busy?.endsWith("embed") ? prog : null}
          onStop={() => void run("stop-embed", stopEmbedServer)}
          onRepair={() => void run("repair-embed", () => installEmbedEngine(setProg))}
          kind="embed"
        />
      )}

      {rerank?.enabled && (
        <Server
          title="Rerank server"
          status={rerank}
          choose={choose}
          busy={busy}
          prog={busy?.endsWith("rerank") ? prog : null}
          onStop={() => void run("stop-rerank", stopRerankServer)}
          onRepair={() => void run("repair-rerank", () => installRerankEngine(setProg))}
          kind="rerank"
        />
      )}
    </>
  );
}

/** One local engine: what it holds, where it listens, and stop or repair. */
function Server({
  title,
  kind,
  status,
  choose,
  busy,
  prog,
  onStop,
  onRepair,
}: {
  title: string;
  kind: "embed" | "rerank";
  status: Pick<EmbedSetupStatus, "engine_installed" | "running" | "port" | "loaded_path">;
  choose: React.ReactNode;
  busy: string | null;
  prog: DownloadProgress | null;
  onStop: () => void;
  onRepair: () => void;
}) {
  const broken = !status.engine_installed;
  const state = broken ? "Needs repair" : status.running ? "Running" : "Idle";
  return (
    <Section title={title} aside={<State tone={broken ? "failed" : status.running ? "running" : "idle"}>{state}</State>}>
      <Rows>
        <Row label="Loaded model" action={choose}>
          {(status.running && basename(status.loaded_path)) || "—"}
        </Row>
        <Row label="Address">
          {status.running && status.port ? `127.0.0.1:${status.port} · this PC only` : "Not listening"}
        </Row>
        <Row label="When idle">Stops after 5 minutes without work</Row>
      </Rows>
      {broken && (
        <p className="rt-note">
          My engine files are missing, so I can't start this. Repair fetches them; the downloaded model stays put.
        </p>
      )}
      {prog ? (
        <Progress prog={prog} />
      ) : (
        (broken || status.running) && (
          <div className="rt-actions">
            {broken ? (
              <button className="btn-primary" onClick={onRepair} disabled={!!busy}>
                {busy === `repair-${kind}` ? "Repairing…" : "Repair"}
              </button>
            ) : (
              <button className="btn-secondary" onClick={onStop} disabled={!!busy}>
                {busy === `stop-${kind}` ? "Stopping…" : "Stop"}
              </button>
            )}
          </div>
        )
      )}
    </Section>
  );
}
