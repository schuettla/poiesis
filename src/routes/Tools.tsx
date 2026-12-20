import { useEffect, useState, type ReactElement } from "react";
import {
  getSetting,
  inTauri,
  listToolsets,
  setSetting,
  setToolsetEnabled,
  getToolStats,
  listIndexRoots,
  rereadIndex,
  formatDiskSize,
  type ToolsetInfo,
  type ToolsetReliability,
  type IndexProgress,
  type IndexRootView,
  type ExecPolicy,
} from "../lib/api";
import { useAppStore, useExpert } from "../lib/store";
import { useKept } from "../lib/useKept";
import DelegationCaps from "../components/Personas/DelegationCaps";
import { Rows, Section } from "../components/RuntimeParts/RuntimeParts";
import Toggle from "../components/Toggle/Toggle";
import ToolSetting from "../components/Tools/ToolSetting";
import {
  BookmarkIcon,
  CodeIcon,
  DesktopIcon,
  DocumentIcon,
  FileIcon,
  FilterIcon,
  FolderIcon,
  GlobeIcon,
  ImageIcon,
  LayersIcon,
  LayoutIcon,
  MessageIcon,
  PlayIcon,
  SearchIcon,
  SectionIcon,
  TeamIcon,
  type IconProps,
} from "../components/Icons/Icons";
import { estimateText, spaceModelName, useEstimate } from "../components/Embedding/folderReading";
import "./Surface.css";
import "./Tools.css";

/** The cards, and the tools in each. A tool the backend adds later and nobody has
 * placed yet lands in the last card, so it is never missing from this page. */
const GROUPS: { title: string; ids: string[] }[] = [
  { title: "Files and code", ids: ["filesystem", "indexing", "code_exec", "code_run"] },
  { title: "Web and this computer", ids: ["web_search", "browser", "mail", "system"] },
  { title: "Making things", ids: ["artifacts", "image_gen", "present"] },
  { title: "Memory and skills", ids: ["recall", "memory", "skills"] },
  { title: "Bigger jobs", ids: ["subagents", "decide"] },
];
const PLACED = new Set(GROUPS.flatMap((g) => g.ids));

const GLYPHS: Record<string, (p: IconProps) => ReactElement> = {
  filesystem: FolderIcon,
  indexing: FileIcon,
  code_exec: CodeIcon,
  code_run: PlayIcon,
  web_search: SearchIcon,
  browser: GlobeIcon,
  mail: (p) => <SectionIcon view="mail" {...p} />,
  system: DesktopIcon,
  artifacts: DocumentIcon,
  image_gen: ImageIcon,
  present: LayoutIcon,
  recall: MessageIcon,
  memory: BookmarkIcon,
  skills: (p) => <SectionIcon view="skills" {...p} />,
  subagents: TeamIcon,
  decide: FilterIcon,
};

/** What a marked (`sensitive`) tool does that the others don't. */
const MARKS: Record<string, string> = {
  web_search: "Leaves your device",
  browser: "Leaves your device",
  mail: "Leaves your device",
  code_exec: "Runs code",
  code_run: "Runs code",
  system: "Sees the screen, opens apps",
};

/** `RPC-1`: the one thing under Code execution that widens what a snippet can
 * reach. Off by default, and it lives beside the switch that made the sandbox
 * possible rather than in an advanced panel — this is the only place in the app
 * where code the agent wrote reaches the tool layer with no turn in between. */
const SCRIPT_RPC_KEY = "tools.script_rpc";

function ScriptToolsSwitch() {
  const [on, setOn] = useState(false);

  useEffect(() => {
    getSetting(SCRIPT_RPC_KEY)
      .then((v) => setOn(v === "true" || v === "1"))
      .catch(() => {});
  }, []);

  return (
    <ToolSetting
      title="Let a script I write call my own tools"
      hint="It still asks you for anything that needs asking, and every call it makes shows up in the timeline under the step that ran it. Useful when a job is the same thing over many items: one script instead of one turn each. It cannot start another script."
    >
      <Toggle
        checked={on}
        onChange={(next) => {
          setOn(next);
          setSetting(SCRIPT_RPC_KEY, next ? "true" : "false").catch(() => {});
        }}
      />
    </ToolSetting>
  );
}

/** `COD-UI-6`: how project tasks run when a project has not chosen for itself,
 * and, in expert mode only, whether free-form commands exist at all. The
 * description says what the confinement does and what it does not. */
const TASK_POLICY_KEY = "code_run.default_policy";
const RUN_COMMAND_KEY = "code_run.run_command";

const TASK_POLICIES: { id: ExecPolicy; label: string; blurb: string }[] = [
  { id: "ask", label: "Ask each time", blurb: "Every run asks, unless you always allowed that task in its project." },
  { id: "allow", label: "Run declared tasks", blurb: "Tasks the project declares run without asking. Scheduled runs still need the project's own allow." },
  { id: "off", label: "Off", blurb: "No task runs unless a project turns it on for itself." },
];

function TaskPolicy() {
  const expert = useExpert();
  const [policy, setPolicy] = useState<ExecPolicy>("ask");
  const [commands, setCommands] = useState(false);

  useEffect(() => {
    getSetting(TASK_POLICY_KEY)
      .then((v) => {
        if (v === "off" || v === "ask" || v === "allow") setPolicy(v);
      })
      .catch(() => {});
    getSetting(RUN_COMMAND_KEY)
      .then((v) => setCommands(v === "true" || v === "1"))
      .catch(() => {});
  }, []);

  const choose = (id: ExecPolicy) => {
    setPolicy(id);
    setSetting(TASK_POLICY_KEY, id).catch(() => {});
  };

  return (
    <>
      <ToolSetting
        group
        title="How project tasks run"
        hint={
          <>
            {TASK_POLICIES.find((p) => p.id === policy)?.blurb} A task runs in the project folder with a
            time limit, a memory cap and a cap on how many processes it starts, and Stop ends all of them.
            Secret-looking environment variables are left out. It is not a full sandbox: a task can still
            reach the network and write anywhere your account can. A read-only folder never runs one.
          </>
        }
      >
        <span className="segmented" role="group" aria-label="How project tasks run">
          {TASK_POLICIES.map((p) => (
            <button
              key={p.id}
              className="segmented-item"
              aria-pressed={policy === p.id}
              title={p.blurb}
              onClick={() => choose(p.id)}
            >
              {p.label}
            </button>
          ))}
        </span>
      </ToolSetting>
      {expert && (
        <ToolSetting
          title="Run any command"
          hint="Lets me ask to run a command the project does not declare, in projects that opt in from their header. Every one asks, shows the exact command, and never goes through a shell. Only allow commands you would type yourself."
        >
          <Toggle
            checked={commands}
            onChange={(next) => {
              setCommands(next);
              setSetting(RUN_COMMAND_KEY, next ? "true" : "false").catch(() => {});
            }}
          />
        </ToolSetting>
      )}
    </>
  );
}

/** `HRN-5`: the step limit for a turn you started yourself.
 *
 * It was a constant, which made "step 3 of 12" read as a law of the app rather
 * than a number someone chose. Delegated agents already had their own cap in
 * `DelegationCaps`; this is the same control for the run at the top, and it
 * sits above the toolset list because it governs any turn that uses tools, not
 * one of them. */
const MAX_STEPS_KEY = "agent.max_steps";

function StepLimit() {
  const [value, setValue] = useState("");

  useEffect(() => {
    getSetting(MAX_STEPS_KEY)
      .then((v) => setValue(v ?? "12"))
      .catch(() => {});
  }, []);

  const commit = (raw: string) => {
    const n = Number(raw);
    // Same clamp as the backend, so the box can never show a number the run
    // would not actually use.
    const clamped = Number.isFinite(n) && raw.trim() !== "" ? Math.min(50, Math.max(1, Math.round(n))) : 12;
    setValue(String(clamped));
    setSetting(MAX_STEPS_KEY, String(clamped)).catch(() => {});
  };

  return (
    <Section title="Steps">
      <Rows>
        <ToolSetting
          title="How many steps I take by default"
          hint={
            <>
              A step is one round of tool calls. When the count runs out I stop and answer with what I
              have, rather than failing. Work with a plan is not held to it: I go on while its steps
              get done, and stop when 10 steps pass without one, or after 100. For one message, type{" "}
              <code>/steps 30</code> to hold me to that number.
            </>
          }
        >
          <input
            className="field-input"
            type="number"
            min={1}
            max={50}
            value={value}
            onChange={(e) => setValue(e.target.value)}
            onBlur={(e) => commit(e.target.value)}
          />
        </ToolSetting>
      </Rows>
    </Section>
  );
}

/** `IDX-UI-4` + `EMR-UI-4`: one folder I have read — which model read it, a
 * "Read again" when it is out of date, and the way to forget it. */
function ReadFolder({
  root,
  onChanged,
  onForget,
}: {
  root: IndexRootView;
  onChanged: (next: IndexRootView) => void;
  onForget: () => void;
}) {
  const embed = useAppStore((s) => s.embedStatus);
  const [progress, setProgress] = useState<IndexProgress | null>(null);
  const [error, setError] = useState<string | null>(null);
  const reading = progress !== null || root.state === "building";
  const outdated = !reading && root.state === "stale" && !!embed?.space_id;
  // Reading it with a provider sends it there: say what that is first (S4).
  const provider = embed?.source_kind === "cloud" ? embed.source_label : null;
  const asks = outdated && root.stale_reason === "model" && provider !== null;
  const estimate = useEstimate(asks ? { path: root.path } : null);

  async function readAgain() {
    setError(null);
    setProgress({ files_done: 0, files_total: 0 });
    try {
      onChanged(await rereadIndex(root.path, setProgress));
    } catch (e) {
      setError(String(e));
    } finally {
      setProgress(null);
    }
  }

  const model = root.model ? spaceModelName(root.model) : "";
  const meta = reading
    ? progress && progress.files_total > 0
      ? `Reading… ${progress.files_done} of ${progress.files_total}`
      : "Reading…"
    : root.state === "stale" && root.stale_reason === "model"
      ? `read with ${model}, an earlier model`
      : [
          model,
          root.state !== "stale"
            ? formatDiskSize(root.size_bytes)
            : root.stale_reason === "unfinished"
              ? "not finished"
              : "files changed",
        ]
          .filter(Boolean)
          .join(" · ");

  return (
    <li className="tools-folder">
      <span className="tools-folder-path" title={root.path}>
        {root.path}
      </span>
      <span className="tools-folder-meta">{meta}</span>
      {outdated && (
        <button className="link-button inline" onClick={readAgain} disabled={asks && estimate === undefined}>
          Read again
        </button>
      )}
      <button className="link-button inline" onClick={onForget}>
        Forget this folder
      </button>
      {asks && provider && estimate !== undefined && (
        <span className="tools-folder-note">
          {estimate ? `Reading it again is ${estimateText(estimate, provider)}.` : `Reading it again sends its text to ${provider}.`}
        </span>
      )}
      {error && <span className="tools-folder-note error">{error}</span>}
    </li>
  );
}

export default function Tools() {
  // Kept in the store, so the page opens on what it showed last and refreshes behind it.
  const [toolsets, setToolsets] = useKept<ToolsetInfo[]>("tools.list", []);
  const [reliability, setReliability] = useState<ToolsetReliability[]>([]);
  const [indexRoots, setIndexRoots] = useState<IndexRootView[]>([]);
  const forgetFolderIndex = useAppStore((s) => s.forgetFolderIndex);
  const refreshEmbedStatus = useAppStore((s) => s.refreshEmbedStatus);
  const setView = useAppStore((s) => s.setView);
  const openModelsTab = useAppStore((s) => s.openModelsTab);

  useEffect(() => {
    if (!inTauri()) return;
    listToolsets().then(setToolsets).catch(() => {});
    getToolStats().then(setReliability).catch(() => {});
    listIndexRoots().then(setIndexRoots).catch(() => {});
    void refreshEmbedStatus();
  }, [refreshEmbedStatus, setToolsets]);

  async function toggleToolset(id: string, enabled: boolean) {
    // Shown at once; then read back, which also undoes it when it failed and
    // says what a tool that was just switched on still needs.
    setToolsets(toolsets.map((s) => (s.id === id ? { ...s, enabled } : s)));
    await setToolsetEnabled(id, enabled).catch(() => {});
    await listToolsets().then(setToolsets).catch(() => {});
  }

  async function forgetIndexRoot(path: string) {
    await forgetFolderIndex(path);
    setIndexRoots((list) => list.filter((r) => r.path !== path));
  }

  /** Where a tool that can't be used yet is set up (`LRN-5`). */
  const setUp: Record<string, () => void> = {
    mail: () => setView("mail"),
    image_gen: () => openModelsTab("media"),
    decide: () => setView("experiments"),
  };

  /** What belongs beside one tool's switch, and only while it is on. */
  function settingsOf(s: ToolsetInfo) {
    // `SUB-UI-7`: how many agents, how far each may go, and whether one of them
    // may hand work out again.
    if (s.id === "subagents" && s.enabled) return <DelegationCaps />;
    // `RPC-1`: nothing to attach to unless the sandbox is on.
    if (s.id === "code_exec" && s.enabled) return <ScriptToolsSwitch />;
    if (s.id === "code_run" && s.enabled) return <TaskPolicy />;
    return null;
  }

  function item(s: ToolsetInfo) {
    const Glyph = GLYPHS[s.id] ?? LayersIcon;
    const rel = reliability.find((r) => r.skill_id === s.id);
    const settings = settingsOf(s);
    return (
      <div key={s.id} className={`tools-item ${s.enabled ? "on" : ""}`}>
        <label className="tools-line">
          <span className="tools-glyph" aria-hidden="true">
            <Glyph size={16} />
          </span>
          <span className="tools-text">
            <span className="tools-name">
              {s.label}
              {s.sensitive && (
                <span className="tools-mark">{MARKS[s.id] ?? "Leaves your device or runs code"}</span>
              )}
            </span>
            <span className="tools-desc">{s.description}</span>
          </span>
          <Toggle checked={s.enabled} label={s.label} onChange={(on) => void toggleToolset(s.id, on)} />
        </label>
        {s.needs && (
          <div className="tools-under tools-missing">
            <span className="toolset-needs">{s.needs}</span>{" "}
            {setUp[s.id] && (
              <button className="link-button inline" onClick={setUp[s.id]}>
                Set up
              </button>
            )}
          </div>
        )}
        {rel && (
          <div className="tools-under tools-week">
            {rel.ok_percent}% ok over {rel.calls} call{rel.calls === 1 ? "" : "s"} this week
          </div>
        )}
        {settings && <div className="tools-settings">{settings}</div>}
        {/* IDX-UI-4: the folders this tool has read, wherever they were attached
            from, with the one undo that matters. They
            stay listed while it is off, so they can still be forgotten. */}
        {s.id === "indexing" && indexRoots.length > 0 && (
          <ul className="tools-settings tools-folders">
            {indexRoots.map((r) => (
              <ReadFolder
                key={r.path}
                root={r}
                onChanged={(next) => setIndexRoots((list) => list.map((x) => (x.path === next.path ? next : x)))}
                onForget={() => forgetIndexRoot(r.path)}
              />
            ))}
          </ul>
        )}
      </div>
    );
  }

  return (
    <div className="surface">
      <div className="surface-inner">
        <h1>Tools</h1>
        <p className="lede">
          What I can do beyond chatting, when tools are turned on in a chat. The ones that reach
          outside Poiesis are marked.
        </p>

        {inTauri() && (
          <>
            <StepLimit />
            {GROUPS.map((g, i) => {
              const tools = g.ids.flatMap((id) => toolsets.find((s) => s.id === id) ?? []);
              if (i === GROUPS.length - 1) tools.push(...toolsets.filter((s) => !PLACED.has(s.id)));
              return (
                tools.length > 0 && (
                  <Section key={g.title} title={g.title}>
                    <Rows>{tools.map(item)}</Rows>
                  </Section>
                )
              );
            })}
          </>
        )}
      </div>
    </div>
  );
}
