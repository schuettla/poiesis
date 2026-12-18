import { useEffect, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import {
  inTauri,
  listPermissions,
  addPermission,
  revokePermission,
  listCapabilityGrants,
  revokeCapabilityGrant,
  embedEngineStatus,
  rerankEngineStatus,
  installRerankEngine,
  setRerankEnabled,
  type Grant,
  type CapabilityGrant,
  type RerankSetupStatus,
  type EmbedSetupStatus,
  type DownloadProgress,
} from "../lib/api";
import { useAppStore, READING_SCALES, MESSAGE_FONTS, CHAT_WIDTHS, type PlanMode } from "../lib/store";
import Select from "../components/Select/Select";
import { DETAIL_LEVELS, detailLevel } from "../lib/detail";
import { spaceModelName } from "../components/Embedding/folderReading";
import SoulEditor from "../components/Personas/SoulEditor";
import NotifyWaiting from "../components/Waiting/NotifyWaiting";
import StayAlive from "../components/Remote/StayAlive";
import "./Surface.css";
import "./Settings.css";

/** `SMP-3`: Simple mode's single Embedding control. The embedder and the
 * reranker are two engines and two downloads underneath, but to a Simple-mode
 * user they're one thing with a quality choice — `Good` (the default) or
 * `Sharper`, which installs and enables the reranker through the same flow.
 * Expert mode has no use for this: Models → Embedding already has the switch
 * and the models, so this only renders for `!expert` in `Settings`, below.
 * Hidden until there is an embedding model (`SMP-2`) — there's nothing here to
 * sharpen yet. Its first line says which one, and where it runs (`EMR-UI-6`). */
function EmbeddingControl() {
  const openModelsTab = useAppStore((s) => s.openModelsTab);
  const [embed, setEmbed] = useState<EmbedSetupStatus | null>(null);
  const [rerank, setRerank] = useState<RerankSetupStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [prog, setProg] = useState<DownloadProgress | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function refresh() {
    try {
      const [e, r] = await Promise.all([embedEngineStatus(), rerankEngineStatus()]);
      setEmbed(e);
      setRerank(r);
    } catch (err) {
      setError(String(err));
    }
  }

  useEffect(() => {
    refresh();
  }, []);

  async function chooseGood() {
    setBusy(true);
    setError(null);
    try {
      await setRerankEnabled(false);
    } catch (e) {
      setError(String(e));
    } finally {
      await refresh();
      setBusy(false);
    }
  }

  async function chooseSharper() {
    setBusy(true);
    setError(null);
    try {
      if (!rerank?.model_installed) {
        await installRerankEngine((p) => setProg(p));
      }
      await setRerankEnabled(true);
    } catch (e) {
      setError(String(e));
    } finally {
      await refresh();
      setBusy(false);
      setProg(null);
    }
  }

  const local = embed?.source_kind === "local";
  if (!embed?.space_id || (local && !embed.model_installed)) return null;

  const sharper = !!rerank?.enabled;
  const pct = prog?.total ? Math.round((prog.received / prog.total) * 100) : null;

  return (
    <section className="setting-block">
      <h2 className="setting-title">Embedding</h2>
      <p className="setting-help">
        {spaceModelName(embed.space_id)} · {local ? "on this PC" : `at ${embed.source_label}`} ·{" "}
        <button className="link-button inline" onClick={() => openModelsTab("embed")}>
          Change in Models
        </button>
      </p>
      <p className="setting-help">How carefully I re-read what I find before answering from it.</p>
      {error && <p className="hw-note error">{error}</p>}
      {busy && prog ? (
        <div className="dl-progress wide">
          <div className="dl-bar" style={{ width: pct !== null ? `${pct}%` : "40%" }} />
          <span className="dl-pct">{prog.label}</span>
        </div>
      ) : (
        <div className="setting-actions" role="group" aria-label="Search quality">
          <button
            className={`btn-secondary ${!sharper ? "selected" : ""}`}
            aria-pressed={!sharper}
            onClick={chooseGood}
            disabled={busy}
          >
            Good
          </button>
          <button
            className={`btn-secondary ${sharper ? "selected" : ""}`}
            aria-pressed={sharper}
            onClick={chooseSharper}
            disabled={busy}
          >
            Sharper
          </button>
        </div>
      )}
      <p className="rt-note">
        {sharper
          ? "Re-reads the closest matches before answering. A little slower, and another 540 MB."
          : "Matches by meaning. Fast, and usually enough."}
      </p>
    </section>
  );
}

/** What many apps call their script, as `SHARED_NAMES` in `desktop.rs`. */
const SHARED_SCRIPT_NAMES = ["app.asar", "app", "resources", "__main__.py"];

/** `CU-UI-10`: what a desktop app's key reads as: a Mac app without `.app`, a script by its file,
 * or by its folder when many apps call the file the same. */
function desktopAppName(key: string): string {
  const script = /^[^:\\/]+:(.+)$/.exec(key)?.[1];
  if (!script) return key.replace(/\.app$/, "");
  const parts = script.split(/[\\/]/).filter(Boolean).reverse();
  return parts.find((part) => !SHARED_SCRIPT_NAMES.includes(part)) ?? parts[0] ?? script;
}

/** `PLN-UI-4`: whether I work out a plan before starting.
 *
 * It belongs here rather than under Tools: it is not a capability you grant,
 * it is how I go about the work — the same kind of choice as the persona above
 * it. Nothing gets switched on or off by it; only whether I say where I am
 * going before I set off.
 *
 * A segmented group rather than a dropdown, matching Reading size below: three
 * options that all fit on one line should show all three, so the choice can be
 * made in one click and the alternatives are readable without opening
 * anything.
 *
 * *When it helps* is the default and should stay it. Always is noise on "what
 * is 2+2" and costs a round trip before any work starts; never is the right
 * answer for a small model that writes junk plans.
 */
function PlanFirst() {
  const planMode = useAppStore((s) => s.planMode);
  const setPlanMode = useAppStore((s) => s.setPlanMode);
  const planFirstDefault = useAppStore((s) => s.planFirstDefault);
  const setPlanFirstDefault = useAppStore((s) => s.setPlanFirstDefault);

  const options: { value: PlanMode; label: string }[] = [
    { value: "always", label: "Always" },
    { value: "auto", label: "When it helps" },
    { value: "never", label: "Never" },
  ];

  return (
    <section className="setting-block">
      <h2 className="setting-title">How I plan, by default</h2>
      <p className="setting-help">
        When a job has several parts I can write down what I mean to do, show you the list, and
        work through it — so you can see where I am and steer me while I am still going. Writing
        one costs a round trip before any work starts, so on <em>when it helps</em> I only do it
        for jobs big enough to be worth it. This setting decides whether I keep a plan while I
        work. <code>/plan</code> decides whether I may change anything before you approve it.
      </p>
      <p className="setting-help">
        For one message, type <code>/plan</code> to have me plan first and change nothing until
        you approve.
      </p>
      <div className="setting-actions" role="group" aria-label="How I plan, by default">
        {options.map((o) => (
          <button
            key={o.value}
            className={`btn-secondary ${planMode === o.value ? "selected" : ""}`}
            aria-pressed={planMode === o.value}
            onClick={() => void setPlanMode(o.value)}
          >
            {o.label}
          </button>
        ))}
      </div>
      {/* `DEF-4`: planning first as the way every message starts. The chip on a
          message removes it for that message only; this is where it is kept. */}
      <label className="toggle-line">
        <input
          type="checkbox"
          checked={planFirstDefault}
          onChange={(e) => void setPlanFirstDefault(e.target.checked)}
        />
        <span>Plan first for every message (you approve before I change anything)</span>
      </label>
    </section>
  );
}

/** How much the chat shows, in steps from the messages alone to everything there is. */
function ChatDetail() {
  const level = useAppStore(detailLevel);
  const setDetail = useAppStore((s) => s.setDetail);
  const resetFirstTimeExplanations = useAppStore((s) => s.resetFirstTimeExplanations);

  const at = DETAIL_LEVELS.findIndex((l) => l.id === level);
  const last = DETAIL_LEVELS.length - 1;

  return (
    <section className="setting-block">
      <h2 className="setting-title">Chat detail</h2>
      <p className="setting-help">
        How much I show around the messages. Your messages and my answers always stay.
      </p>
      <div className="detail-slider" style={{ "--fill": at / last } as React.CSSProperties}>
        <div className="detail-track" aria-hidden="true">
          {DETAIL_LEVELS.map((l, i) => (
            <span key={l.id} className={i <= at ? "on" : ""} style={{ left: `${(i / last) * 100}%` }} />
          ))}
        </div>
        <input
          type="range"
          aria-label="Chat detail"
          aria-valuetext={DETAIL_LEVELS[at].label}
          min={0}
          max={last}
          step={1}
          value={at}
          onChange={(e) => setDetail(DETAIL_LEVELS[Number(e.target.value)].id)}
        />
      </div>
      <p className="detail-says">
        <strong>{DETAIL_LEVELS[at].label}:</strong> {DETAIL_LEVELS[at].says}
      </p>
      {level === "everything" && (
        <div className="setting-actions">
          <button className="btn-text" onClick={() => resetFirstTimeExplanations()}>
            Explain things to me again
          </button>
        </div>
      )}
    </section>
  );
}

export default function Settings() {
  const setView = useAppStore((s) => s.setView);
  const openPersonas = useAppStore((s) => s.openPersonas);
  const [grants, setGrants] = useState<Grant[]>([]);
  const [capabilityGrants, setCapabilityGrants] = useState<CapabilityGrant[]>([]);
  const openRuntime = useAppStore((s) => s.openRuntime);
  const mode = useAppStore((s) => s.mode);
  const setMode = useAppStore((s) => s.setMode);
  const readingScale = useAppStore((s) => s.readingScale);
  const setReadingScale = useAppStore((s) => s.setReadingScale);
  const chatWidth = useAppStore((s) => s.chatWidth);
  const setChatWidth = useAppStore((s) => s.setChatWidth);
  const messageFont = useAppStore((s) => s.messageFont);
  const setMessageFont = useAppStore((s) => s.setMessageFont);
  const contextBudget = useAppStore((s) => s.contextBudget);
  const autoCompact = useAppStore((s) => s.autoCompact);
  const setAutoCompact = useAppStore((s) => s.setAutoCompact);
  const expert = useAppStore((s) => s.expert);

  useEffect(() => {
    if (!inTauri()) return;
    refreshPermissions();
    listCapabilityGrants().then(setCapabilityGrants).catch(() => {});
  }, []);

  function refreshPermissions() {
    listPermissions().then(setGrants).catch(() => {});
  }

  async function addFolder(mode: "read" | "read-write") {
    const dir = await open({ directory: true, multiple: false });
    if (typeof dir === "string") {
      await addPermission(dir, mode);
      refreshPermissions();
    }
  }

  async function revoke(id: string) {
    await revokePermission(id);
    refreshPermissions();
  }

  async function revokeCapability(id: string) {
    await revokeCapabilityGrant(id);
    setCapabilityGrants((gs) => gs.filter((g) => g.id !== id));
  }

  return (
    <div className="surface">
      <div className="surface-inner">
        <h1>General</h1>
        <p className="lede">Your standing instructions, file access, and how this app looks and behaves.</p>

        {inTauri() && (
          <section className="setting-block" id="settings-soul">
            <h2 className="setting-title">Standing instructions</h2>
            <p className="setting-help">
              Sent with every conversation, whoever leads it.{" "}
              <button className="link-btn" onClick={() => openPersonas("poiesis")}>
                Who Poiesis is, and the personas, are in Personas &amp; teams
              </button>
            </p>
            <SoulEditor />
          </section>
        )}

        {inTauri() && <PlanFirst />}

        <ChatDetail />

        {inTauri() && (
          <section className="setting-block">
            <h2 className="setting-title">Interface</h2>
            {/* `TEAM-21`: the one notification there is. */}
            <NotifyWaiting />
            {/* `REM-UI-2`: staying in the tray, and starting at sign-in, so a phone can reach me. */}
            <StayAlive />
          </section>
        )}

        <section className="setting-block">
          <h2 className="setting-title">Theme</h2>
          <p className="setting-help">
            Switch between light and dark appearance.
          </p>
          <div className="setting-actions" role="group" aria-label="Color theme">
            <button
              className={`btn-secondary ${mode === "light" ? "selected" : ""}`}
              aria-pressed={mode === "light"}
              onClick={() => setMode("light")}
            >
              Daylight
            </button>
            <button
              className={`btn-secondary ${mode === "dark" ? "selected" : ""}`}
              aria-pressed={mode === "dark"}
              onClick={() => setMode("dark")}
            >
              Backlit
            </button>
          </div>
        </section>

        <section className="setting-block">
          <h2 className="setting-title">Reading</h2>
          <p className="setting-help">
            How the conversation looks — your messages, replies, steps and cards together.
            Text reflows — nothing is cut off.
          </p>
          <h3 className="setting-subtitle">Text size</h3>
          <div className="setting-actions" role="group" aria-label="Text size">
            {READING_SCALES.map((opt) => (
              <button
                key={opt.value}
                className={`btn-secondary ${readingScale === opt.value ? "selected" : ""}`}
                aria-pressed={readingScale === opt.value}
                onClick={() => setReadingScale(opt.value)}
              >
                {opt.label}
              </button>
            ))}
          </div>
          <h3 className="setting-subtitle">Chat width</h3>
          <div className="setting-actions" role="group" aria-label="Chat width">
            {CHAT_WIDTHS.map((w) => (
              <button
                key={w.id}
                className={`btn-secondary ${chatWidth === w.id ? "selected" : ""}`}
                aria-pressed={chatWidth === w.id}
                onClick={() => setChatWidth(w.id)}
              >
                {w.label}
              </button>
            ))}
          </div>
          <h3 className="setting-subtitle">Message font</h3>
          <div className="setting-actions">
            <Select
              label="Message font"
              value={messageFont}
              options={MESSAGE_FONTS.map((f) => ({
                value: f.id,
                label: f.label,
                fontFamily: f.stack,
              }))}
              onChange={(id) => void setMessageFont(id)}
            />
          </div>
        </section>

        {/* `PRV-1`: keys and servers moved out. A pointer for one release, so
            nobody who knew where they were is left searching. */}
        {inTauri() && (
          <section className="setting-block">
            <h2 className="setting-title">Cloud keys and model servers</h2>
            <p className="setting-help">
              Cloud keys moved to{" "}
              <button className="link-button inline" onClick={() => setView("providers")}>
                Providers →
              </button>
              , model servers to{" "}
              <button className="link-button inline" onClick={() => openRuntime("servers")}>
                Runtime →
              </button>
            </p>
          </section>
        )}

        {!expert && <EmbeddingControl />}

        <section className="setting-block">
          <h2 className="setting-title">Memory &amp; context</h2>
          <p className="setting-help">
            A model can only hold so much of a conversation at once. When a chat outgrows that,
            Poiesis Agent summarizes the older turns instead of letting them fall off the front.
            Your messages are never deleted — this changes only what the model is shown.
          </p>
          <p className="setting-readout">
            Model context window: {contextBudget.toLocaleString()} tokens
          </p>
          <label className="toggle-line">
            <input
              type="checkbox"
              checked={autoCompact}
              onChange={(e) => setAutoCompact(e.target.checked)}
            />
            <span>Summarize older turns automatically</span>
          </label>
          {/* PRES-3: the self is a place of its own; Settings only points to it. */}
          <button className="settings-self-link" onClick={() => setView("self")}>
            Memory, lessons and autonomy live in my Self panel →
          </button>
        </section>

        <section className="setting-block">
          <h2 className="setting-title">Always-allowed folders</h2>
          <p className="setting-help">
            Folders Poiesis Agent may reach in every chat. Most work happens in a single working
            folder you attach to a conversation from the Workbench panel — these are the standing
            exceptions on top of it.
          </p>
          {grants.length === 0 && <p className="empty-hint">No folders allowed yet.</p>}
          {grants.map((g) => (
            <div className="grant-row" key={g.id}>
              <span className="grant-path">{g.path}</span>
              <span className="grant-mode">{g.mode === "read-write" ? "read & write" : "read"}</span>
              <button className="grant-revoke" onClick={() => revoke(g.id)}>
                Remove
              </button>
            </div>
          ))}
          {inTauri() && (
            <div className="setting-actions">
              <button className="btn-secondary" onClick={() => addFolder("read")}>
                Add a folder (read)
              </button>
              <button className="btn-secondary" onClick={() => addFolder("read-write")}>
                Add a folder (read &amp; write)
              </button>
            </div>
          )}
        </section>

        <section className="setting-block">
          <h2 className="setting-title">Always-allowed sites &amp; apps</h2>
          <p className="setting-help">
            Domains and applications you told Poiesis Agent it never needs to ask about again, from
            the Browser, Screen &amp; apps and Desktop tools.
          </p>
          {/* `VLT-UI-5`: a login that signs in without asking is switched on its own page, in the Vault. */}
          {capabilityGrants.filter((g) => g.kind !== "vault-login").length === 0 && <p className="empty-hint">Nothing standing yet.</p>}
          {capabilityGrants.filter((g) => g.kind !== "vault-login").map((g) => (
            <div className="grant-row" key={g.id}>
              <span className="grant-path">{g.kind === "desktop-app" ? desktopAppName(g.value) : g.value}</span>
              <span className="grant-mode">{g.kind === "domain" ? "site" : g.kind === "desktop-app" ? "app on your desktop" : "app"}</span>
              <button className="grant-revoke" onClick={() => revokeCapability(g.id)}>
                Remove
              </button>
            </div>
          ))}
        </section>

        <section className="setting-block">
          <h2 className="setting-title">Activity</h2>
          <p className="setting-help">
            The log of everything Poiesis Agent did on your computer now has its own section.
          </p>
          <button className="btn-secondary" onClick={() => setView("activity")}>
            Open Activity
          </button>
        </section>
      </div>
    </div>
  );
}
