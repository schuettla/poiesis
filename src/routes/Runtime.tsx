import { useCallback, useEffect, useState } from "react";
import {
  runtimeOverview,
  setBackendOverride,
  checkRuntimeUpdate,
  inTauri,
  type RuntimeOverview,
  type UpdateInfo,
} from "../lib/api";
import { useAppStore } from "../lib/store";
import { QuickDecisionsCard } from "../components/DecisionModel/DecisionModel";
import ImageRuntime from "../components/ImageModels/ImageRuntime";
import EmbeddingRuntime from "../components/Embedding/EmbeddingRuntime";
import VoiceRuntime from "../components/VoiceRuntime/VoiceRuntime";
import YourServers from "../components/YourServers/YourServers";
import { Choice, Row, Rows, Section, State } from "../components/RuntimeParts/RuntimeParts";
import type { RuntimeTab } from "../lib/types";
import "./Surface.css";
import "./Models.css";
import "./Runtime.css";

function formatVram(mb: number | null): string {
  if (!mb) return "";
  return mb >= 1024 ? `${(mb / 1024).toFixed(mb % 1024 === 0 ? 0 : 1)} GB` : `${mb} MB`;
}
function basename(path: string | null): string {
  if (!path) return "";
  return path.split(/[\\/]/).pop() ?? path;
}

export default function Runtime() {
  // `RTM-8`: Chat · Images · Hearing · Embedding · Your servers. `runtimeTab` is the deep
  // link (the picker and Models' "Your server" groups open `servers`).
  const runtimeTab = useAppStore((s) => s.runtimeTab);
  const [tab, setTab] = useState<RuntimeTab>(runtimeTab ?? "chat");
  const [ov, setOv] = useState<RuntimeOverview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [update, setUpdate] = useState<UpdateInfo | null>(null);
  const libraryModels = useAppStore((s) => s.libraryModels);
  const loadModelById = useAppStore((s) => s.loadModelById);
  const stopEngine = useAppStore((s) => s.stopEngine);
  const loadingModel = useAppStore((s) => s.loadingModel);
  const engineReady = useAppStore((s) => s.engineReady);
  const loadedModelId = useAppStore((s) => s.loadedModelId);
  const setView = useAppStore((s) => s.setView);

  const refresh = useCallback(async () => {
    if (!inTauri()) return;
    try {
      setOv(await runtimeOverview());
    } catch (e) {
      setError(String(e));
    }
  }, []);

  useEffect(() => {
    refresh();
  }, [refresh, engineReady, loadingModel]);

  useEffect(() => {
    if (!runtimeTab) return;
    setTab(runtimeTab);
    useAppStore.setState({ runtimeTab: null });
  }, [runtimeTab]);

  const defaultModelId = () =>
    libraryModels.find((m) => m.is_default)?.id ?? libraryModels[0]?.id;

  async function start() {
    const id = loadedModelId ?? defaultModelId();
    if (!id) {
      setError("No model on this PC yet. Download one from Models first.");
      return;
    }
    setError(null);
    await loadModelById(id).catch((e) => setError(String(e)));
    await refresh();
  }

  async function stop() {
    setBusyAction("stop");
    setError(null);
    await stopEngine().catch((e) => setError(String(e)));
    await refresh();
    setBusyAction(null);
  }

  async function chooseBackend(backend: string, recommended: boolean) {
    if (!ov) return;
    setError(null);
    setBusyAction(backend);
    try {
      // Clearing the override (null) returns to the recommended backend.
      await setBackendOverride(recommended ? null : backend);
      await refresh();
      // If an engine is running, restart it on the newly selected backend
      // (this downloads that backend the first time).
      if (loadedModelId) await loadModelById(loadedModelId);
      await refresh();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusyAction(null);
    }
  }

  async function doCheckUpdate() {
    setBusyAction("update");
    setError(null);
    try {
      setUpdate(await checkRuntimeUpdate());
    } catch (e) {
      setError(`Couldn't check for updates: ${e}`);
    } finally {
      setBusyAction(null);
    }
  }

  if (!inTauri()) {
    return (
      <div className="surface">
        <div className="surface-inner">
          <h1>Runtime</h1>
          <p className="lede">The local runtime runs in the desktop app.</p>
        </div>
      </div>
    );
  }

  const running = ov?.engine.running ?? false;
  const starting = !!loadingModel;

  return (
    <div className="surface">
      <div className="surface-inner">
        <h1>Runtime</h1>
        <p className="lede">
          The local runtime runs open models on your PC. It downloads by itself and is matched to
          your hardware — <strong>llama.cpp</strong> for chat and embedding,{" "}
          <strong>stable-diffusion.cpp</strong> for images.
        </p>

        <div className="model-tabs" role="tablist" aria-label="Runtime type">
          {(
            [
              ["chat", "Chat"],
              ["images", "Images"],
              ["voice", "Hearing"],
              ["embedding", "Embedding"],
              ["servers", "Your servers"],
            ] as [RuntimeTab, string][]
          ).map(([id, label]) => (
            <button
              key={id}
              className={`model-tab ${tab === id ? "on" : ""}`}
              role="tab"
              aria-selected={tab === id}
              onClick={() => setTab(id)}
            >
              {label}
            </button>
          ))}
        </div>

        {tab === "images" && <ImageRuntime />}
        {tab === "servers" && <YourServers />}
        {tab === "embedding" && <EmbeddingRuntime />}
        {tab === "voice" && <VoiceRuntime />}

        {tab === "chat" && (
          <>
        {error && <p className="hw-note error">{error}</p>}

        {/* Runtime status + lifecycle */}
        <Section
          title="Status"
          aside={
            <State tone={starting ? "starting" : running ? "running" : "idle"}>
              {starting ? loadingModel?.label : running ? "Running" : "Stopped"}
            </State>
          }
        >
          <Rows>
            <Row
              label="Loaded model"
              action={
                <button className="link-button" onClick={() => setView("models")}>
                  Choose in Models →
                </button>
              }
            >
              {running ? basename(ov?.engine.model_path ?? null) || "—" : "—"}
            </Row>
            <Row label="Address">
              {running && ov?.engine.port ? `127.0.0.1:${ov.engine.port} · this PC only` : "Not listening"}
            </Row>
            <Row
              label="Structured tool output"
              labelTitle="Whether the runtime forces tool calls into valid JSON. When it can't, I check each call and retry."
            >
              {running && ov?.engine.structured_tool_output ? "enforced ✓" : "validate + retry"}
            </Row>
            {/* HEAL-1: self-repair is only worth mentioning once it happened. */}
            {!!ov?.engine.restarts_session && (
              <Row label="Self-healing">
                {ov.engine.self_heal_gave_up
                  ? `I couldn't keep my runtime alive after ${ov.engine.restarts_session} tries — I've stopped trying.`
                  : `Self-healed ${ov.engine.restarts_session}× this session`}
              </Row>
            )}
          </Rows>
          <div className="rt-actions">
            {running ? (
              <button className="btn-secondary" onClick={stop} disabled={busyAction === "stop"}>
                {busyAction === "stop" ? "Stopping…" : "Stop runtime"}
              </button>
            ) : (
              <button className="btn-primary" onClick={start} disabled={starting}>
                {starting ? loadingModel?.label : "Start runtime"}
              </button>
            )}
          </div>
        </Section>

        {/* `DEC-UI-2`: the small model behind quick decisions */}
        <QuickDecisionsCard />

        {/* Acceleration backend (manual override) */}
        <Section title="Acceleration" help={ov?.recommended.rationale}>
          <Rows>
            {ov?.options.map((opt) => (
              <Choice
                key={opt.backend}
                active={opt.backend === ov.active_backend}
                disabled={busyAction === opt.backend}
                onClick={() => chooseBackend(opt.backend, opt.recommended)}
                name={opt.label}
              >
                <span className="rt-meta">
                  {[
                    opt.recommended && "Recommended",
                    busyAction === opt.backend ? "Applying…" : opt.installed ? "Installed" : "Downloads on use",
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                </span>
              </Choice>
            ))}
          </Rows>
          <p className="rt-note">
            Most people should keep the recommended option. Switching downloads that build the first
            time and restarts it if it’s running.
          </p>
        </Section>

        {/* Installed runtime build + updates */}
        <Section title="Runtime build">
          <Rows>
            <Row
              label="Version"
              action={
                <button className="btn-secondary" onClick={doCheckUpdate} disabled={busyAction === "update"}>
                  {busyAction === "update" ? "Checking…" : "Check for updates"}
                </button>
              }
            >
              llama.cpp <code>{ov?.recommended.build_tag}</code> ·{" "}
              {ov?.installed ? "installed" : "not yet downloaded"}
            </Row>
            {ov?.install_path && (
              <div className="rt-row">
                <span className="rt-label">Location</span>
                <span className="rt-value path">{ov.install_path}</span>
              </div>
            )}
          </Rows>
          {update && (
            <p className="rt-note">
              {update.update_available
                ? `A newer build (${update.latest}) is available. Poiesis Agent pins a tested build (${update.current}) for stability.`
                : `You’re on the latest tested build (${update.current}).`}
            </p>
          )}
        </Section>

        {/* Hardware */}
        <Section title="Your hardware">
          {ov && (
            <Rows>
              <Row label="Processor">
                {ov.hardware.cpu.brand} · {ov.hardware.cpu.physical_cores} cores
                {ov.hardware.cpu.avx512 ? " · AVX-512" : ov.hardware.cpu.avx2 ? " · AVX2" : ""}
              </Row>
              <Row label="Memory">{(ov.hardware.ram_mb / 1024).toFixed(1)} GB RAM</Row>
              {ov.hardware.gpus.map((g, i) => (
                <Row label="Graphics" key={i}>
                  {g.name}
                  {g.vram_mb ? ` · ${formatVram(g.vram_mb)}` : ""}
                </Row>
              ))}
            </Rows>
          )}
        </Section>
          </>
        )}
      </div>
    </div>
  );
}
