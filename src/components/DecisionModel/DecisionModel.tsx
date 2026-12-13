import { useCallback, useEffect, useState } from "react";
import {
  calibrateDecide,
  decideCalibration,
  decideCalibrationUnfinished,
  decideModels,
  decidePolicy,
  decideStatus,
  deleteDecideModel,
  downloadDecideModel,
  inTauri,
  FIT_LABEL,
  setDecideBackend,
  setDecidePlacement,
  setDecidePurposeCloud,
  setDefaultDecideModel,
  type DecideModelRow,
  type CalibrateProgress,
  type CalibrationReport,
  type DecideModels,
  type DecidePlacement,
  type DecidePolicyRow,
  type CloudDecisionStatus,
  type DecideStatus,
  type DownloadProgress,
} from "../../lib/api";
import { useAppStore } from "../../lib/store";
import { useKept } from "../../lib/useKept";
import ConfirmDialog from "../Confirm/ConfirmDialog";
import AddModels, { type Door } from "../Models/AddModels";
import { CatalogRow, ChoiceRow } from "../Models/ModelRows";
import { Row, Rows, Section, State } from "../RuntimeParts/RuntimeParts";
import { formatBytes } from "../ImageModels/ImageModels";
import { CloudModels, cloudLine, useCloudStatus } from "./CloudDecisions";
import "./DecisionModel.css";

/** Where a decision model would run, in the words the screen uses (`DEC-UI-1`). */
export function fitText(row: Pick<DecideModelRow, "fit">, chatModel: string | null): string {
  if (row.fit === "gpu") {
    return chatModel ? `Fits on your graphics card next to ${chatModel}` : "Fits on your graphics card";
  }
  if (row.fit === "cpu") return "Runs on the processor, in the background only";
  return "Won't fit in this PC's memory";
}

/** The status line of `DEC-UI-2`: a dot and what it means. */
export function statusLine(s: DecideStatus | null): { tone: "idle" | "starting" | "running" | "failed"; text: string } {
  if (!s || !s.model_installed) return { tone: "idle", text: "Not set up" };
  if (s.state === "ready") {
    const where = s.gpu === null ? "" : s.gpu ? " · graphics card" : " · processor";
    const ms = s.median_ms !== null ? ` · ${s.median_ms} ms` : "";
    return { tone: "running", text: `Ready${where}${ms}` };
  }
  if (s.state === "starting") return { tone: "starting", text: "Starting…" };
  if (s.state === "failed") return { tone: "failed", text: `Couldn't start: ${s.error ?? "unknown reason"}` };
  return { tone: "idle", text: "Starts when needed" };
}

/** `CTL-4`: what one purpose's calibration says, in the words the screen uses. */
export function calibrationText(r: CalibrationReport): string {
  if (!r.fit) return "Not measured yet";
  const ece = r.fit.ece.toFixed(2);
  const was = r.ece_before !== null ? `, was ${r.ece_before.toFixed(2)}` : "";
  if (r.calibrated) return `Calibrated · error ${ece}${was} · ${r.fit.n} examples`;
  if (r.fit.n < 40) return `Not enough examples yet (${r.fit.n} of 40)`;
  return `Measured, still off · error ${ece}${was} · ${r.fit.n} examples`;
}

/** When the last run finished, from the newest fit: "Last run 10 Dec, 14:32." */
export function lastRunText(reports: CalibrationReport[] | null): string {
  const at = Math.max(0, ...(reports ?? []).map((r) => r.fit?.fitted_at ?? 0));
  if (!at) return "";
  const when = new Date(at).toLocaleString(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
  return `Last run ${when}.`;
}

/** The button: a run cut off is continued, a model measured before is measured again. */
export function calibrateLabel(reports: CalibrationReport[] | null, unfinished: boolean): string {
  if (unfinished) return "Continue calibrating";
  return reports?.some((r) => r.fit) ? "Calibrate again" : "Calibrate now";
}

/** The line under "Calibration": how many questions are calibrated, and what that means. */
export function calibrationSummary(reports: CalibrationReport[] | null): string {
  if (!reports || reports.length === 0 || reports.every((r) => !r.fit)) {
    return "Not measured yet. Until it is, a quick decision can only make me more careful, never less.";
  }
  const done = reports.filter((r) => r.calibrated).length;
  if (done === reports.length) return "Measured for every question. I trust its numbers as they are.";
  return `Measured for ${done} of ${reports.length} questions. For the rest a quick decision can only make me more careful.`;
}

/** Everything both screens do with the decision model, in one place. */
function useDecide() {
  const [data, setData] = useKept<DecideModels | null>("decide.models", null);
  const [busy, setBusy] = useState<string | null>(null);
  const [prog, setProg] = useState<DownloadProgress | null>(null);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    if (!inTauri()) return;
    try {
      setData(await decideModels());
    } catch (e) {
      setError(String(e));
    }
  }, [setData]);

  useEffect(() => {
    refresh();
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

  return {
    data,
    busy,
    prog,
    error,
    refresh,
    download: (name: string) => run(name, () => downloadDecideModel(name, setProg)),
    makeDefault: (id: string) =>
      run(id, async () => {
        await setDefaultDecideModel(id);
        // Choosing a model on this computer is choosing this computer.
        await setDecideBackend("local");
      }),
    remove: (id: string) => run(id, () => deleteDecideModel(id)),
    place: (p: DecidePlacement) => run("placement", () => setDecidePlacement(p)),
  };
}

/** The badge at the top of the Decision model tab: where quick decisions run now. */
export function panelState(
  cloud: Pick<CloudDecisionStatus, "backend"> | null,
  local: Pick<DecideModelRow, "name"> | undefined
): { tone: "idle" | "running"; text: string } {
  if (cloud?.backend === "cloud") return { tone: "running", text: "Running in the cloud" };
  if (local) return { tone: "running", text: "Running on this computer" };
  return { tone: "idle", text: "Not set up" };
}

/** A decision model's fit as the catalog badge. */
const FIT_BADGE = { gpu: "great", cpu: "slow", "wont-fit": "wont-fit" } as const;

/** `DEC-UI-1`: the Decision model tab in Models. It is laid out like the Chat and
 * Images tabs: what is on this PC, then the provider's models, then "Add models".
 * "Use" on a local or a cloud model is the whole choice, with no second switch in
 * Runtime. `filter` is the page's All / On this PC / Cloud. */
export function DecisionModelGroup({ filter = "all" }: { filter?: "all" | "local" | "cloud" }) {
  const d = useDecide();
  const cloud = useCloudStatus();
  const [removing, setRemoving] = useState<DecideModelRow | null>(null);
  const [door, setDoor] = useState<Door | null>(null);
  if (!inTauri() || !d.data) return null;
  const local = d.data.models.find((m) => m.is_default);
  const state = panelState(cloud.status, local);
  const inCloud = cloud.status?.backend === "cloud";
  const installed = d.data.models.filter((m) => m.installed);
  const showLocal = filter !== "cloud" && installed.length > 0;
  const showCloud = filter !== "local" && (!!cloud.status?.key_set || inCloud);

  async function useLocal(row: DecideModelRow) {
    await d.makeDefault(row.id!);
    await cloud.refresh();
  }

  return (
    <>
      <section className="model-section">
        <div className="section-head">
          <h2 className="section-title">Decision model</h2>
          <span className="section-note">{state.text}</span>
        </div>
        <p className="add-help">
          A small model I ask quick yes/no and pick-one questions, like "do these results answer
          the question?". It is not the model you chat with. Without one I ask your chat model, as
          before. Experiments such as Fast &amp; slow thinking need it.
        </p>
      </section>

      {showLocal && (
        <section className="model-section">
          <div className="section-head">
            <h2 className="section-title">
              <span className="provenance-dot local" aria-hidden="true" /> On this PC
            </h2>
            <span className="disk-total">
              {formatBytes(installed.reduce((s, m) => s + m.size_mb, 0) * 1048576)} on disk
            </span>
          </div>
          <div className="model-rows">
            {installed.map((row) => (
              <ChoiceRow
                key={row.name}
                provenance="local"
                name={row.name}
                cost="Free · private · offline"
                inUse={row.is_default && !inCloud}
                useDisabled={!!d.busy}
                onUse={() => void useLocal(row)}
                details={
                  <>
                    <span>{[row.size_label, fitText(row, d.data!.chat_model), row.note].filter(Boolean).join(" · ")}</span>
                    <span className="model-row-tools">
                      <button className="btn-text danger" disabled={!!d.busy} onClick={() => setRemoving(row)}>
                        Delete from this PC
                      </button>
                    </span>
                  </>
                }
              />
            ))}
          </div>
        </section>
      )}

      {filter !== "local" && <CloudModels />}

      {(installed.length > 0 || (inCloud && !!cloud.status?.key_set)) && (
        <Calibration cloud={inCloud} />
      )}

      {!showLocal && !showCloud && (
        <p className="add-help">
          {filter === "cloud"
            ? "Nothing matches. Clear the filter to see everything."
            : "No decision models yet. Add one below."}
        </p>
      )}

      <AddModels
        door={door}
        onDoor={setDoor}
        accounts={["openrouter"]}
        recommended={
          <>
            <div className="model-rows catalog-list">
              {d.data.models.map((row) => (
                <CatalogRow
                  key={row.name}
                  name={row.name}
                  description={row.note}
                  fit={FIT_BADGE[row.fit]}
                  fitLabel={FIT_LABEL[FIT_BADGE[row.fit]]}
                  size={row.size_label}
                  details={[fitText(row, d.data!.chat_model)]}
                  state={
                    row.installed
                      ? "owned"
                      : d.busy === row.name
                        ? d.prog?.total
                          ? Math.round((d.prog.received / d.prog.total) * 100)
                          : 0
                        : "idle"
                  }
                  busy={!!d.busy}
                  onDownload={() => void d.download(row.name)}
                />
              ))}
            </div>
            {d.data.models.some((m) => m.name === d.busy) && (
              <p className="add-help" role="status">
                {d.prog?.label ?? "Checking that it can make decisions…"}
              </p>
            )}
          </>
        }
      >
        {d.error && <p className="hw-note error">{d.error}</p>}
      </AddModels>

      {removing && (
        <ConfirmDialog
          title={`Delete ${removing.name}?`}
          body="Its files are removed from this PC. You can download it again later."
          onCancel={() => setRemoving(null)}
          onConfirm={() => {
            const row = removing;
            setRemoving(null);
            if (row.id) d.remove(row.id);
          }}
        />
      )}
    </>
  );
}

/** `CTL-4`: how sure the decision model in use is, measured on made-up examples. It is
 * on the Decision model tab because it measures the model, wherever it runs. */
function Calibration({ cloud }: { cloud: boolean }) {
  const [reports, setReports] = useState<CalibrationReport[] | null>(null);
  const [running, setRunning] = useState<CalibrateProgress | "starting" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [each, setEach] = useState(false);
  const [unfinished, setUnfinished] = useState(false);
  const [justDone, setJustDone] = useState(false);

  useEffect(() => {
    decideCalibration().then(setReports).catch(() => {});
    decideCalibrationUnfinished().then(setUnfinished).catch(() => {});
  }, []);

  async function run() {
    setError(null);
    setJustDone(false);
    setRunning("starting");
    try {
      setReports(await calibrateDecide(setRunning));
      setJustDone(true);
    } catch (e) {
      setError(String(e));
    } finally {
      setRunning(null);
      decideCalibrationUnfinished().then(setUnfinished).catch(() => {});
    }
  }

  return (
    <section className="model-section">
      <div className="section-head">
        <h2 className="section-title">Calibration</h2>
        <button
          className="btn-secondary"
          disabled={running !== null}
          onClick={run}
          title={
            cloud
              ? "Runs 40 made-up examples for each question. The cloud ones use your OpenRouter key and cost a little. Nothing of yours is sent."
              : "Runs 40 made-up examples for each question on this computer. Seconds on a graphics card, minutes on the processor. Nothing leaves this computer."
          }
        >
          {running === null
            ? calibrateLabel(reports, unfinished)
            : running === "starting"
              ? "Starting…"
              : `Measuring ${running.done} of ${running.total}…`}
        </button>
      </div>
      <p className="add-help" role="status">
        {running !== null
          ? running === "starting"
            ? "Starting…"
            : `Now: ${running.label}`
          : unfinished
            ? "The last run stopped before the end. Continue measures only the questions it had not done."
            : [justDone ? "Finished." : "", calibrationSummary(reports), lastRunText(reports)].filter(Boolean).join(" ")}
      </p>
      {error && <p className="hw-note error">{error}</p>}
      {reports && reports.length > 0 && (
        <button className="link-button" aria-expanded={each} onClick={() => setEach((e) => !e)}>
          {each ? "Hide each question" : "Each question"}
        </button>
      )}
      {each && reports && (
        <table className="decide-policy">
          <tbody>
            {reports.map((r) => (
              <tr key={r.purpose}>
                <td>{r.label}</td>
                <td>{calibrationText(r)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}

/** The Details table's last column: a decision that runs on its own stays on this
 * computer unless the person allows the cloud for it by name (decision 12). */
export function cloudCell(
  r: Pick<DecidePolicyRow, "purpose" | "background" | "backend_override">,
  keySet: boolean,
  toggle: (purpose: string, allow: boolean) => void
) {
  if (!r.background) return "follows the choice above";
  return (
    <label className={keySet ? undefined : "disabled"} title={keySet ? undefined : "Add an OpenRouter key in Providers first"}>
      <input
        type="checkbox"
        checked={r.backend_override === "cloud"}
        disabled={!keySet && r.backend_override !== "cloud"}
        onChange={(e) => toggle(r.purpose, e.target.checked)}
      />{" "}
      Allow the cloud
    </label>
  );
}

const PLACEMENTS: [DecidePlacement, string][] = [
  ["auto", "Automatic"],
  ["gpu", "Graphics card"],
  ["cpu", "Processor"],
];

/** `DEC-UI-2`: the "Decision" card in Runtime. */
export function QuickDecisionsCard() {
  const d = useDecide();
  const openModelsTab = useAppStore((s) => s.openModelsTab);
  const [status, setStatus] = useState<DecideStatus | null>(null);
  const [policy, setPolicy] = useState<DecidePolicyRow[] | null>(null);
  const [policyError, setPolicyError] = useState<string | null>(null);
  const cloud = useCloudStatus();
  const [advanced, setAdvanced] = useState(false);

  useEffect(() => {
    if (!inTauri()) return;
    let live = true;
    const tick = () =>
      decideStatus()
        .then((s) => live && setStatus(s))
        .catch(() => {});
    tick();
    const id = window.setInterval(tick, 4000);
    return () => {
      live = false;
      window.clearInterval(id);
    };
  }, []);

  useEffect(() => {
    if (advanced && !policy) decidePolicy().then(setPolicy).catch(() => {});
  }, [advanced, policy]);

  async function toggleCloud(purpose: string, allow: boolean) {
    setPolicyError(null);
    try {
      await setDecidePurposeCloud(purpose, allow);
      setPolicy(await decidePolicy());
    } catch (e) {
      setPolicyError(String(e));
    }
  }

  if (!inTauri()) return null;
  const line = statusLine(status);
  const model = d.data?.models.find((m) => m.is_default);
  const inCloud = cloud.status?.backend === "cloud";
  const cloudState = cloudLine(cloud.status);
  const placement = d.data?.placement ?? "auto";

  return (
    <Section
      title="Decision"
      aside={<State tone={line.tone}>{line.text}</State>}
      help="A small model for my quick yes/no and pick-one questions. It is not the model you chat with."
    >
      <Rows>
        <Row
          label="Model"
          action={
            <button className="link-button" onClick={() => openModelsTab("decide")}>
              {model || inCloud ? "Change in Models" : "Get one in Models"}
            </button>
          }
        >
          {inCloud ? "A cloud model via OpenRouter." : model ? model.name : "None yet. The chat model answers these."}
        </Row>
        {cloudState && (
          <Row label="Cloud">
            <span className={`decide-cloud-line ${cloudState.tone}`}>{cloudState.text}</span>
          </Row>
        )}
        <Row
          label={inCloud ? "Local fallback" : "Runs on"}
          labelTitle="Automatic picks the graphics card when the model fits next to your chat model."
        >
          <span className="segmented" role="group" aria-label="Where the decision model runs">
            {PLACEMENTS.map(([id, label]) => (
              <button
                key={id}
                className="segmented-item"
                aria-pressed={placement === id}
                disabled={d.busy === "placement"}
                onClick={() => d.place(id)}
              >
                {label}
              </button>
            ))}
          </span>
          {placement === "cpu" && <span className="decide-hint">Background only.</span>}
        </Row>
      </Rows>

      {inCloud && (
        <p className="rt-note">
          Hints while you type come from the cloud too, so what you type goes there before you send it.
        </p>
      )}
      {d.error && <p className="hw-note error">{d.error}</p>}

      <div className="rt-actions">
        <button className="link-button" aria-expanded={advanced} onClick={() => setAdvanced((a) => !a)}>
          {advanced ? "Hide details" : "Details for each question"}
        </button>
      </div>
      {advanced && (
        <>
          <table className="decide-policy">
            <thead>
              <tr>
                <th>Question</th>
                <th>Cloud</th>
              </tr>
            </thead>
            <tbody>
              {(policy ?? []).map((r) => (
                <tr key={r.purpose}>
                  <td>{r.label}</td>
                  <td>{cloudCell(r, cloud.status?.key_set ?? false, toggleCloud)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
      {advanced && policyError && <p className="hw-note error">{policyError}</p>}
    </Section>
  );
}
