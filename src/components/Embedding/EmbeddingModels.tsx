import { useCallback, useEffect, useState, type ReactNode } from "react";
import {
  deleteEmbedModel,
  deleteRerankModel,
  downloadEmbedModel,
  downloadRerankModel,
  embedCatalog,
  embedCloudCatalog,
  embedEngineStatus,
  embedSwitchImpact,
  inTauri,
  installRerankEngine,
  listEmbedModels,
  listRerankModels,
  rerankCatalog,
  rerankEngineStatus,
  setDefaultRerankModel,
  setEmbedSource,
  setRerankEnabled,
  type CloudEmbedModel,
  type DownloadProgress,
  type EmbedCatalogEntry,
  type EmbedCloudCatalog,
  type EmbedSetupStatus,
  type EmbedSwitchImpact,
  type ModelEntry,
  type RerankCatalogEntry,
  type RerankSetupStatus,
} from "../../lib/api";
import { useAppStore } from "../../lib/store";
import { useKept } from "../../lib/useKept";
import ConfirmDialog from "../Confirm/ConfirmDialog";
import AddModels, { type Door } from "../Models/AddModels";
import { CatalogRow, ChoiceRow, ProviderSection, type CatalogState } from "../Models/ModelRows";
import { formatBytes } from "../ImageModels/ImageModels";
import Select from "../Select/Select";
import Toggle from "../Toggle/Toggle";
import SwitchDialog, { type SwitchAsk, type Where } from "./SwitchDialog";
import "../../routes/Runtime.css";
import "./Embedding.css";

/** The size a model that can be shortened is asked for (D2). */
const PREFERRED_SIZE = 768;
const SIZES = [768, 1536, 3072];
/** The local model the app suggests (D1). */
const RECOMMENDED = "embeddinggemma-2";

/** `openrouter:openai/x@768` → the source and its size. */
export function parseSpace(space: string): { id: string; size: number | null } {
  const sized = /^(.*)@(\d+)$/.exec(space);
  return sized ? { id: sized[1], size: Number(sized[2]) } : { id: space, size: null };
}

export function embedPriceText(price: number | null): string {
  if (price === null) return "price not listed";
  if (price === 0) return "free";
  return `$${price < 0.01 ? price.toFixed(3) : price.toFixed(2)} / M tokens`;
}

const percent = (p: DownloadProgress | null) => (p?.total ? Math.round((p.received / p.total) * 100) : 0);

interface Choice {
  /** The row it belongs to: where progress and errors show. */
  row: string;
  /** What the impact is counted for; null is removing the model in use. */
  target: string | null;
  ask: SwitchAsk;
  run: (onProgress: (p: DownloadProgress) => void) => Promise<unknown>;
}

/** `EMR-UI-1`: the Embedding tab in Models, the one place an embedding model is
 * chosen. Laid out like the Chat tab: On this PC, one group per own server and
 * per provider, then "Add models". `filter` is the page's All / On this PC / Cloud. */
export default function EmbeddingModels({ filter = "all" }: { filter?: "all" | "local" | "cloud" }) {
  const openProviders = useAppStore((s) => s.openProviders);
  const rereadFolders = useAppStore((s) => s.rereadFolders);
  const [status, setStatus] = useKept<EmbedSetupStatus | null>("embed.status", null);
  const [catalog, setCatalog] = useKept<EmbedCatalogEntry[]>("embed.catalog", []);
  const [library, setLibrary] = useKept<ModelEntry[]>("embed.library", []);
  const [cloud, setCloud] = useKept<EmbedCloudCatalog | null>("embed.cloud", null);
  const [busy, setBusy] = useState<string | null>(null);
  const [prog, setProg] = useState<DownloadProgress | null>(null);
  const [failure, setFailure] = useState<{ row: string; text: string } | null>(null);
  const [pending, setPending] = useState<{ choice: Choice; impact: EmbedSwitchImpact } | null>(null);
  const [deleting, setDeleting] = useState<{ row: string; model: ModelEntry } | null>(null);
  /** The size picked on a row that isn't in use yet. */
  const [sizes, setSizes] = useState<Record<string, number>>({});
  const [door, setDoor] = useState<Door | null>(null);
  const openRuntime = useAppStore((s) => s.openRuntime);
  const recheck = useRecheck();

  const fail = (row: string, e: unknown) => setFailure({ row, text: String(e).replace(/^Error: /, "") });

  const refresh = useCallback(async () => {
    try {
      const [s, m] = await Promise.all([embedEngineStatus(), listEmbedModels()]);
      setStatus(s);
      setLibrary(m);
    } catch (e) {
      fail("page", e);
    }
  }, []);

  const loadCloud = useCallback(async (again = false) => {
    try {
      setCloud(await embedCloudCatalog(again));
    } catch (e) {
      fail("page", e);
    }
  }, []);

  useEffect(() => {
    if (!inTauri()) return;
    embedCatalog()
      .then(setCatalog)
      .catch((e) => fail("page", e));
    void refresh();
    void loadCloud();
  }, [refresh, loadCloud]);

  if (!inTauri() || !status) return failure ? <p className="hw-note error">{failure.text}</p> : null;

  const remote = status.source_kind !== "local" && status.space_id ? parseSpace(status.space_id) : null;
  const localInUse = remote ? undefined : library.find((m) => m.is_default);

  /** The name of what embeds now, for the dialog. */
  function currentName(): string {
    if (!remote) return localInUse?.name ?? "the current model";
    const listed = cloud?.models.find((m) => m.source === remote.id);
    return listed?.name ?? remote.id.split(":").slice(remote.id.startsWith("endpoint:") ? 2 : 1).join(":");
  }

  async function run(choice: Choice, folders: string[]) {
    setBusy(choice.row);
    setFailure(null);
    try {
      await choice.run(setProg);
      // Not awaited: the reading goes on while the person does other things.
      if (folders.length > 0) void rereadFolders(folders);
    } catch (e) {
      fail(choice.row, e);
    } finally {
      await refresh();
      await loadCloud();
      setBusy(null);
      setProg(null);
    }
  }

  /** `EMR-6b`: every path that drops what was embedded is counted first. */
  async function choose(choice: Choice) {
    setFailure(null);
    try {
      const impact = await embedSwitchImpact(choice.target);
      const toProvider = choice.ask.action !== "remove" && choice.ask.where.kind === "cloud";
      // Nothing to lose and nothing leaving this PC: nothing to ask.
      if (choice.ask.action !== "remove" && (impact.same_space || (impact.pieces === 0 && !toProvider))) {
        await run(choice, []);
        return;
      }
      setPending({ choice, impact });
    } catch (e) {
      fail(choice.row, e);
    }
  }

  function chooseLocal(row: string, model: ModelEntry) {
    void choose({
      row,
      target: `local:${model.id}`,
      ask: { action: "switch", name: model.name, from: currentName(), where: { kind: "local" } },
      run: () => setEmbedSource(`local:${model.id}`),
    });
  }

  /** Downloading switches nothing, except that the first model there is to use
   * is the one used. */
  function download(entry: EmbedCatalogEntry) {
    void run(
      {
        row: `local:${entry.name}`,
        target: null,
        ask: { action: "switch", name: entry.name, from: currentName(), where: { kind: "local" } },
        run: (onProgress) => downloadEmbedModel(entry, onProgress),
      },
      []
    );
  }

  function chooseRemote(source: string, name: string, where: Where, size: number | null, resize: boolean) {
    const target = size ? `${source}@${size}` : source;
    void choose({
      row: source,
      target,
      ask:
        resize && size
          ? { action: "size", name, from: `${name} at ${remote?.size}`, size, where }
          : { action: "switch", name, from: currentName(), where },
      run: () => setEmbedSource(target),
    });
  }

  async function removeLocal(row: string, model: ModelEntry) {
    if (model.id !== localInUse?.id) {
      setDeleting({ row, model });
      return;
    }
    const choice: Choice = {
      row,
      target: null,
      ask: { action: "remove", name: model.name },
      run: () => deleteEmbedModel(model.id),
    };
    try {
      const impact = await embedSwitchImpact(null);
      if (impact.pieces === 0) setDeleting({ row, model });
      else setPending({ choice, impact });
    } catch (e) {
      fail(row, e);
    }
  }

  /** What follows a row: why it failed, and the standing rule. */
  function below(row: string, inUse: boolean): ReactNode {
    return (
      <>
        {failure?.row === row && (
          <p className="model-row-note error" role="alert">
            {failure.text}
          </p>
        )}
        {inUse && (
          <p className="model-row-note">
            Notes and folders are embedded with this model. Another model can't use them, so switching means embedding
            them again.
          </p>
        )}
      </>
    );
  }

  const switching = (row: string) => (busy === row ? "Switching…" : undefined);

  function providerGroup(provider: "openrouter" | "openai", host: string, hasKey: boolean) {
    const listed = cloud!.models.filter((m) => m.provider === provider);
    // The model in use stays visible even when the list doesn't have it.
    const mine = remote?.id.startsWith(`${provider}:`) ? remote.id : null;
    // Without a key there is no group, as on the Chat tab.
    if (!hasKey && !mine) return null;
    const all: CloudEmbedModel[] =
      mine && !listed.some((m) => m.source === mine)
        ? [
            {
              source: mine,
              provider,
              model: mine.slice(provider.length + 1),
              name: mine.slice(provider.length + 1),
              context: 0,
              price_per_mtok: null,
              shortens: false,
              native_dims: null,
            },
            ...listed,
          ]
        : listed;
    // The one in use leads, so it never hides behind "show all".
    const models = [...all].sort((a, b) => Number(b.source === mine) - Number(a.source === mine));
    const where: Where = { kind: "cloud", host };
    return (
      <ProviderSection
        key={provider}
        label={host}
        items={models}
        textOf={(m) => `${m.name} ${m.model}`}
        tools={
          provider === "openrouter" && (
            <button className="btn-text" disabled={!!busy} onClick={() => void loadCloud(true)}>
              Read the list again
            </button>
          )
        }
        row={(m) => {
          const inUse = remote?.id === m.source;
          const size = inUse ? remote!.size : (sizes[m.source] ?? PREFERRED_SIZE);
          return (
            <ChoiceRow
              key={m.source}
              provenance="cloud"
              name={m.name}
              title={m.model}
              cost={embedPriceText(m.price_per_mtok)}
              unavailable={!hasKey}
              inUse={inUse}
              useLabel={switching(m.source)}
              useDisabled={!!busy || !hasKey}
              onUse={() => chooseRemote(m.source, m.name, where, m.shortens ? size : null, false)}
              copyId={m.model}
              details={
                m.shortens && (
                  <span className="embed-size">
                    Vector size
                    <Select
                      label={`Vector size for ${m.name}`}
                      value={String(size)}
                      options={SIZES.filter((n) => !m.native_dims || n <= m.native_dims).map((n) => ({
                        value: String(n),
                        label: String(n),
                      }))}
                      onChange={(v) => {
                        if (inUse) chooseRemote(m.source, m.name, where, Number(v), true);
                        else setSizes((s) => ({ ...s, [m.source]: Number(v) }));
                      }}
                    />
                  </span>
                )
              }
            >
              {below(m.source, inUse)}
            </ChoiceRow>
          );
        }}
      >
        {!hasKey && (
          <p className="add-help">
            <button className="link-button inline" onClick={() => openProviders(provider)}>
              Add an {host} key in Providers
            </button>{" "}
            to use these.
          </p>
        )}
        {provider === "openrouter" && cloud!.error && <p className="hw-note error">{cloud!.error}</p>}
      </ProviderSection>
    );
  }

  const showLocal = filter !== "cloud" && library.length > 0;
  const servers = filter !== "cloud" ? (cloud?.servers ?? []) : [];
  const showCloud =
    filter !== "local" && !!cloud && (cloud.openrouter_key || cloud.openai_key || !!remote?.id.startsWith("open"));
  const canRecheck = !!status.space_id;
  // A download from the Recommended door says what it is doing, or why it failed, there.
  const fromDoor = (row: string | null | undefined) =>
    catalog.some((e) => `local:${e.name}` === row) && !library.some((m) => `local:${m.name}` === row);

  return (
    <div className="embed-models">
      <section className="model-section">
        <div className="section-head">
          <h2 className="section-title">Embedding model</h2>
          <span className="section-note">
            {remote
              ? `${currentName()} · ${status.source_label ?? ""}`
              : (localInUse?.name ?? "Not set up")}
          </span>
        </div>
        <p className="add-help">
          It turns notes and files into something I can search by meaning, not only by keyword. It is not the model you
          chat with.
        </p>
        {failure?.row === "page" && <p className="hw-note error">{failure.text}</p>}
      </section>

      {showLocal && (
        <section className="model-section">
          <div className="section-head">
            <h2 className="section-title">
              <span className="provenance-dot local" aria-hidden="true" /> On this PC
            </h2>
            <span className="disk-total">
              {formatBytes(library.reduce((s, m) => s + (m.size_bytes ?? 0), 0))} on disk
            </span>
          </div>
          <div className="model-rows">
            {library.map((model) => {
              const row = `local:${model.name}`;
              const entry = catalog.find((c) => c.name === model.name);
              const inUse = model.id === localInUse?.id;
              return (
                <ChoiceRow
                  key={model.id}
                  provenance="local"
                  name={model.name}
                  chips={entry ? [entry.languages] : []}
                  cost="Free · private · offline"
                  inUse={inUse}
                  useLabel={switching(row)}
                  useDisabled={!!busy}
                  onUse={() => chooseLocal(row, model)}
                  details={
                    <>
                      <span>
                        {[model.quant, model.size_bytes ? formatBytes(model.size_bytes) : null, entry?.note]
                          .filter(Boolean)
                          .join(" · ")}
                      </span>
                      <span className="model-row-path">{model.path}</span>
                      <span className="model-row-tools">
                        <button
                          className="btn-text danger"
                          disabled={!!busy}
                          onClick={() => void removeLocal(row, model)}
                        >
                          Delete from this PC
                        </button>
                      </span>
                    </>
                  }
                >
                  {below(row, inUse)}
                </ChoiceRow>
              );
            })}
          </div>
        </section>
      )}

      {servers.map((server) => {
        const prefix = `endpoint:${server.id}:`;
        const mine = remote?.id.startsWith(prefix) ? remote.id.slice(prefix.length) : null;
        const models = mine && !server.models.includes(mine) ? [mine, ...server.models] : server.models;
        return (
          <section className="model-section" key={server.id}>
            <div className="section-head">
              <h2 className="section-title">
                <span className="provenance-dot endpoint" aria-hidden="true" /> Your server · {server.label}
              </h2>
              <button className="link-button" onClick={() => openRuntime("servers")}>
                Manage in Runtime →
              </button>
            </div>
            {models.length === 0 ? (
              <p className="add-help">
                {server.reachable ? "No embedding model on this server." : `${server.label} didn't answer.`}
              </p>
            ) : (
              <div className="model-rows">
                {models.map((model) => {
                  const source = prefix + model;
                  const inUse = remote?.id === source;
                  return (
                    <ChoiceRow
                      key={source}
                      provenance="endpoint"
                      name={model}
                      cost="Free · private · offline"
                      inUse={inUse}
                      useLabel={switching(source)}
                      useDisabled={!!busy}
                      onUse={() => chooseRemote(source, model, { kind: "server", host: server.label }, null, false)}
                    >
                      {below(source, inUse)}
                    </ChoiceRow>
                  );
                })}
              </div>
            )}
          </section>
        );
      })}

      {filter !== "local" && cloud && (
        <>
          {providerGroup("openrouter", "OpenRouter", cloud.openrouter_key)}
          {providerGroup("openai", "OpenAI", cloud.openai_key)}
        </>
      )}

      {cloud && !showLocal && !showCloud && servers.length === 0 && (
        <p className="add-help">
          {filter === "cloud"
            ? "Nothing matches. Clear the filter to see everything."
            : "No embedding models yet. Add one below."}
        </p>
      )}

      {filter !== "cloud" && <Recheck recheck={recheck} embeddingSetUp={canRecheck} />}

      <AddModels
        door={door}
        onDoor={setDoor}
        accounts={["openrouter", "openai"]}
        recommended={
          <>
            <div className="model-rows catalog-list">
              {catalog.map((entry) => {
                const row = `local:${entry.name}`;
                const state: CatalogState = library.some((m) => m.name === entry.name)
                  ? "owned"
                  : busy === row
                    ? percent(prog)
                    : "idle";
                return (
                  <CatalogRow
                    key={row}
                    name={entry.name}
                    description={entry.note}
                    chips={[entry.languages, ...(entry.name === RECOMMENDED ? ["Recommended"] : [])]}
                    size={entry.size_label}
                    details={[entry.quant, entry.dim ? `${entry.dim} dimensions` : ""]}
                    state={state}
                    busy={!!busy}
                    onDownload={() => download(entry)}
                  />
                );
              })}
              {canRecheck &&
                recheck.catalog.map((entry) => (
                  <CatalogRow
                    key={`rerank:${entry.name}`}
                    name={entry.name}
                    description={entry.note}
                    chips={["Re-check"]}
                    size={entry.size_label}
                    details={[]}
                    state={
                      recheck.library.some((m) => m.name === entry.name)
                        ? "owned"
                        : recheck.busy === entry.name
                          ? percent(recheck.prog)
                          : "idle"
                    }
                    busy={!!recheck.busy}
                    onDownload={() => void recheck.run(entry.name, () => downloadRerankModel(entry, recheck.setProg))}
                  />
                ))}
            </div>
            {fromDoor(busy) && prog && (
              <p className="add-help" role="status">
                {prog.label}
              </p>
            )}
            {failure && fromDoor(failure.row) && (
              <p className="hw-note error" role="alert">
                {failure.text}
              </p>
            )}
          </>
        }
      />

      {pending && (
        <SwitchDialog
          ask={pending.choice.ask}
          impact={pending.impact}
          onCancel={() => setPending(null)}
          onConfirm={(reread) => {
            const { choice, impact } = pending;
            setPending(null);
            void run(choice, reread ? impact.folders.map((f) => f.path) : []);
          }}
        />
      )}
      {deleting && (
        <ConfirmDialog
          title={`Delete ${deleting.model.name}?`}
          body="Its file is removed from this PC. You can download it again later."
          onCancel={() => setDeleting(null)}
          onConfirm={() => {
            const { row, model } = deleting;
            setDeleting(null);
            void run(
              { row, target: null, ask: { action: "remove", name: model.name }, run: () => deleteEmbedModel(model.id) },
              []
            );
          }}
        />
      )}
    </div>
  );
}

/** The re-check models and what is being done with them, shared by their
 * section and the Recommended door. */
function useRecheck() {
  const [status, setStatus] = useKept<RerankSetupStatus | null>("rerank.status", null);
  const [catalog, setCatalog] = useKept<RerankCatalogEntry[]>("rerank.catalog", []);
  const [library, setLibrary] = useKept<ModelEntry[]>("rerank.library", []);
  const [busy, setBusy] = useState<string | null>(null);
  const [prog, setProg] = useState<DownloadProgress | null>(null);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      const [s, m] = await Promise.all([rerankEngineStatus(), listRerankModels()]);
      setStatus(s);
      setLibrary(m);
    } catch (e) {
      setError(String(e));
    }
  }, []);

  useEffect(() => {
    if (!inTauri()) return;
    rerankCatalog()
      .then(setCatalog)
      .catch((e) => setError(String(e)));
    void refresh();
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

  return { status, catalog, library, busy, prog, setProg, error, run };
}

/** The second pass over the closest matches (the reranker): on or off, and which
 * model does it. It reads text, so it works with any embedding model (`EMR-7`). */
function Recheck({ recheck, embeddingSetUp }: { recheck: ReturnType<typeof useRecheck>; embeddingSetUp: boolean }) {
  const { status, library, busy, prog, setProg, error, run } = recheck;
  const [deleting, setDeleting] = useState<ModelEntry | null>(null);
  const on = !!status?.enabled;

  function toggle(next: boolean) {
    void run("switch", async () => {
      if (next && !status?.model_installed) await installRerankEngine(setProg);
      await setRerankEnabled(next);
    });
  }

  return (
    <section className="model-section">
      <div className="section-head">
        <h2 className="section-title">Re-check the top matches</h2>
        <label className="embed-recheck-switch">
          <span>{on ? "On" : "Off"}</span>
          <Toggle
            checked={on}
            disabled={!!busy || (!embeddingSetUp && !on)}
            label="Re-check the top matches"
            onChange={toggle}
          />
        </label>
      </div>
      <p className="add-help">
        {embeddingSetUp
          ? "Re-reads the closest matches before answering. A little slower, and it runs on this PC."
          : "Set up an embedding model first — there's nothing to re-check without it."}
      </p>
      {library.length > 0 && (
        <div className="model-rows">
          {library.map((model) => {
            const entry = recheck.catalog.find((c) => c.name === model.name);
            return (
              <ChoiceRow
                key={model.id}
                provenance="local"
                name={model.name}
                cost="Free · private · offline"
                inUse={model.is_default && on}
                tag={model.is_default ? "Default" : undefined}
                useDisabled={!!busy || !embeddingSetUp}
                onUse={() => void run(model.name, () => setDefaultRerankModel(model.id))}
                details={
                  <>
                    <span>
                      {[model.quant, model.size_bytes ? formatBytes(model.size_bytes) : null, entry?.note]
                        .filter(Boolean)
                        .join(" · ")}
                    </span>
                    <span className="model-row-path">{model.path}</span>
                    <span className="model-row-tools">
                      <button className="btn-text danger" disabled={!!busy} onClick={() => setDeleting(model)}>
                        Delete from this PC
                      </button>
                    </span>
                  </>
                }
              />
            );
          })}
        </div>
      )}
      {busy === "switch" && prog && (
        <p className="add-help" role="status">
          {prog.label} {percent(prog)}%
        </p>
      )}
      {error && <p className="hw-note error">{error}</p>}
      {deleting && (
        <ConfirmDialog
          title={`Delete ${deleting.name}?`}
          body="Its file is removed from this PC. You can download it again later."
          onCancel={() => setDeleting(null)}
          onConfirm={() => {
            const model = deleting;
            setDeleting(null);
            void run(model.name, () => deleteRerankModel(model.id));
          }}
        />
      )}
    </section>
  );
}
