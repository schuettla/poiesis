import { useEffect, useRef, useState } from "react";
import * as api from "../lib/api";
import { useAppStore } from "../lib/store";
import ConfirmDialog from "../components/Confirm/ConfirmDialog";
import { ChevronIcon, SectionIcon } from "../components/Icons/Icons";
import { Row, Rows, Section } from "../components/RuntimeParts/RuntimeParts";
import Toggle from "../components/Toggle/Toggle";
import "./Surface.css";
import "./Tools.css";
import "./Skills.css";

/** The cards, one for each place a skill comes from. Yours is always there,
 * because it says where to put one. */
const GROUPS: { source: api.SkillView["source"]; title: string }[] = [
  { source: "personal", title: "Yours" },
  { source: "app", title: "Mine" },
  { source: "project", title: "From this chat's folder" },
];

/** How long a line like "Copied 3 skills in." stays. */
const NOTE_MS = 6_000;

type Form = { name: string; description: string; whenToUse: string; body: string };
const EMPTY: Form = { name: "", description: "", whenToUse: "", body: "" };

const keyOf = (s: api.SkillView) => `${s.source}/${s.name}`;
const plural = (n: number) => `${n} skill${n === 1 ? "" : "s"}`;

/**
 * Settings > Skills (`SKL-UI-1`). The same cards and rows as Tools: the switch at
 * the right end of each skill, and a skill opens in place to show the rest of it.
 */
export default function Skills() {
  const skills = useAppStore((s) => s.skills);
  const refresh = useAppStore((s) => s.refreshSkills);
  const setEnabled = useAppStore((s) => s.setSkillEnabled);
  const forget = useAppStore((s) => s.forgetSkill);
  const revealInSystem = useAppStore((s) => s.revealInSystem);
  const conversations = useAppStore((s) => s.conversations);
  const activeConversationId = useAppStore((s) => s.activeConversationId);
  const folderPath = conversations.find((c) => c.id === activeConversationId)?.folderPath ?? null;

  /** What is open in the first card, and the one skill that is open below it. */
  const [adding, setAdding] = useState<"write" | "import" | null>(null);
  const [openKey, setOpenKey] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [form, setForm] = useState<Form>(EMPTY);
  const [steps, setSteps] = useState<{ key: string; text: string } | null>(null);
  const [forgetting, setForgetting] = useState<api.SkillView | null>(null);
  const firstRef = useRef<HTMLInputElement>(null);

  // Resolved (and created) on open, so the path shown is always real.
  const [personalDir, setPersonalDir] = useState("");

  // `SKL-4` import: what other agents on this machine have lying around.
  // Scanned only when the user asks for it: Poiesis doesn't survey the disk for
  // other products' folders in the background.
  const [found, setFound] = useState<api.ImportableSkill[]>([]);
  const [scanning, setScanning] = useState(false);
  const [chosen, setChosen] = useState<Set<string>>(new Set());

  useEffect(() => {
    refresh();
  }, [refresh]);

  useEffect(() => {
    if (!api.inTauri()) return;
    api
      .personalSkillsDir()
      .then(setPersonalDir)
      .catch(() => {});
  }, []);

  const opened = skills.find((s) => keyOf(s) === openKey) ?? null;

  // The steps of the open skill, read again whenever the list is.
  useEffect(() => {
    if (!opened || !api.inTauri()) return;
    let gone = false;
    const key = keyOf(opened);
    api
      .skillBody(opened.name, folderPath)
      .then((text) => !gone && setSteps({ key, text }))
      .catch((e) => !gone && setError(String(e)));
    return () => {
      gone = true;
    };
  }, [opened, folderPath]);

  useEffect(() => {
    if (note === null) return;
    const t = setTimeout(() => setNote(null), NOTE_MS);
    return () => clearTimeout(t);
  }, [note]);

  useEffect(() => {
    if (adding === "write" || editing) firstRef.current?.focus();
  }, [adding, editing]);

  /** Run one action: one at a time, and what goes wrong is said on the page. */
  async function act(run: () => Promise<void>) {
    setBusy(true);
    setError(null);
    setNote(null);
    try {
      await run();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }

  /** Open one skill, or close it. */
  function toggleOpen(key: string) {
    setError(null);
    setEditing(false);
    setOpenKey(openKey === key ? null : key);
  }

  /** Show a skill that was just written, changed or added. */
  async function show(skill: api.SkillView) {
    await refresh();
    setAdding(null);
    setEditing(false);
    setOpenKey(keyOf(skill));
  }

  function startWrite() {
    setError(null);
    setEditing(false);
    setForm(EMPTY);
    setAdding(adding === "write" ? null : "write");
  }

  const startEdit = (skill: api.SkillView) =>
    act(async () => {
      const body = await api.skillBody(skill.name, folderPath);
      setForm({ name: skill.name, description: skill.description, whenToUse: skill.when_to_use ?? "", body });
      setAdding(null);
      setEditing(true);
    });

  const save = () =>
    act(async () => {
      const write = editing ? api.updateSkill : api.createSkill;
      await show(await write(form.name.trim(), form.description.trim(), form.whenToUse.trim(), form.body));
    });

  const addFromFolder = () =>
    act(async () => {
      const dir = await api.pickFolder();
      if (dir) await show(await api.installSkill(dir));
    });

  const addFromZip = () =>
    act(async () => {
      const archive = await api.pickZipFile();
      if (archive) await show(await api.installSkillZip(archive));
    });

  async function scanForImports(extraRoot?: string) {
    setScanning(true);
    await act(async () => {
      const rows = await api.discoverableSkillImports(extraRoot ? [extraRoot] : undefined);
      setFound(rows);
      setChosen(new Set(rows.filter((r) => !r.already_have).map((r) => r.dir)));
    });
    setScanning(false);
  }

  function startImport() {
    setEditing(false);
    setAdding("import");
    void scanForImports();
  }

  async function browseForImports() {
    const dir = await api.pickFolder().catch(() => null);
    if (dir) await scanForImports(dir);
  }

  const runImport = () =>
    act(async () => {
      const failed = await api.importSkills([...chosen]);
      const done = chosen.size - failed.length;
      await refresh();
      setAdding(null);
      if (done > 0) setNote(`Copied ${plural(done)} in. The originals are untouched.`);
      if (failed.length > 0) setError(`I couldn't copy: ${failed.join("; ")}.`);
    });

  const toggle = (skill: api.SkillView) => act(() => setEnabled(skill.source, skill.name, !skill.enabled));

  function remove(skill: api.SkillView) {
    setForgetting(null);
    void act(async () => {
      await forget(skill.name);
      setOpenKey(null);
    });
  }

  if (!api.inTauri()) {
    return (
      <div className="surface">
        <div className="surface-inner">
          <h1>Skills</h1>
          <p className="lede">Skills run in the desktop app.</p>
        </div>
      </div>
    );
  }

  const field = (key: keyof Form) => ({
    value: form[key],
    onChange: (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) =>
      setForm({ ...form, [key]: e.target.value }),
  });
  const canSave = !busy && Object.values(form).every((v) => v.trim() !== "");

  const formView = (cancel: () => void) => (
    <form
      className="skill-form"
      onSubmit={(e) => {
        e.preventDefault();
        if (canSave) void save();
      }}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          cancel();
        }
      }}
    >
      {!editing && (
        <label className="skill-field">
          <span className="field-label">Name</span>
          <input className="field-input" ref={firstRef} placeholder="weekly-report" {...field("name")} />
        </label>
      )}
      <label className="skill-field">
        <span className="field-label">What it does</span>
        <input
          className="field-input"
          ref={editing ? firstRef : undefined}
          placeholder="One line"
          {...field("description")}
        />
      </label>
      <label className="skill-field">
        <span className="field-label">When to use it</span>
        <input className="field-input" placeholder="One line: when I should reach for it" {...field("whenToUse")} />
      </label>
      <label className="skill-field">
        <span className="field-label">Steps</span>
        <textarea
          className="field-input skill-steps-input"
          rows={12}
          placeholder={"1. Read the notes of this week.\n2. Group them by project."}
          {...field("body")}
        />
      </label>
      <div className="skill-buttons">
        <button type="submit" className="btn-primary" disabled={!canSave}>
          {editing ? "Save" : "Save skill"}
        </button>
        <button type="button" className="btn-secondary" onClick={cancel}>
          Cancel
        </button>
      </div>
    </form>
  );

  const importView = (
    <div className="skill-form">
      <p className="tools-setting-hint">
        Skills that other agents on this computer already have. I don't read their folders on my own. Copying a skill in
        is what makes it mine.
      </p>
      {found.length > 0 ? (
        <div className="skill-found">
          {found.map((f) => (
            <label className="skill-found-row" key={f.dir}>
              <input
                type="checkbox"
                checked={chosen.has(f.dir)}
                onChange={(e) => {
                  const next = new Set(chosen);
                  if (e.target.checked) next.add(f.dir);
                  else next.delete(f.dir);
                  setChosen(next);
                }}
              />
              <span className="tools-text">
                <span className="tools-name">
                  {f.name}
                  <span className="tools-mark">{f.agent}</span>
                </span>
                <span className="tools-desc">{f.description}</span>
                {f.already_have && <span className="tools-desc">I already have one. Importing replaces mine.</span>}
                {f.risk > 0 && (
                  <span className="tools-desc">Reads like instructions to me. I found: {f.risk_flags.join(", ")}.</span>
                )}
              </span>
            </label>
          ))}
        </div>
      ) : (
        <p className="tools-setting-hint">
          {scanning ? "Looking…" : "I didn't find any skills from other agents on this computer."}
        </p>
      )}
      <div className="skill-buttons">
        <button className="btn-primary" onClick={() => void runImport()} disabled={busy || chosen.size === 0}>
          {chosen.size > 0 ? `Copy ${plural(chosen.size)} in` : "Copy in"}
        </button>
        <button className="btn-secondary" onClick={() => setAdding(null)}>
          Cancel
        </button>
        <button className="btn-text" onClick={() => void browseForImports()} disabled={busy}>
          Look in another folder…
        </button>
      </div>
    </div>
  );

  const details = (s: api.SkillView) => (
    <>
      {s.when_to_use && <Row label="When to use it">{s.when_to_use}</Row>}
      {/* `SKC-1`: what makes a skill a `/` command. */}
      <Row label="Command">
        {s.user_invocable === false ? (
          "None. Only I can use it."
        ) : (
          <>
            <code>
              /{s.name}
              {s.argument_hint ? ` ${s.argument_hint}` : ""}
            </code>
            {s.model_invocable === false && " Only you can run it. I never start it myself."}
          </>
        )}
      </Row>
      <Row label="Used">
        {s.used === 0
          ? "Not yet"
          : `${s.used} time${s.used === 1 ? "" : "s"}${s.rough > 0 ? `, ${s.rough} rough` : ""}`}
      </Row>
      {s.unsupported.length > 0 && <Row label="Partly supported">I ignore: {s.unsupported.join(", ")}</Row>}
      {s.risk > 0 && (
        <Row label="Worth a look">It reads like instructions to me. I found: {s.risk_flags.join(", ")}.</Row>
      )}
      <Row
        label="Folder"
        action={
          <button className="link-button" onClick={() => void revealInSystem(s.dir)}>
            Show the folder
          </button>
        }
      >
        <code>{s.dir}</code>
      </Row>
      <div className="skill-steps-block">
        <div className="rt-label">Steps</div>
        <pre className="skill-steps">
          {steps?.key === keyOf(s) ? steps.text : error ? "I couldn't read them." : "Reading…"}
        </pre>
      </div>
      {s.source === "app" && (
        <div className="skill-buttons">
          <button className="btn-secondary" onClick={() => void startEdit(s)} disabled={busy}>
            Edit
          </button>
          <button className="btn-text danger" onClick={() => setForgetting(s)} disabled={busy}>
            Forget
          </button>
        </div>
      )}
    </>
  );

  const item = (s: api.SkillView) => {
    const open = keyOf(s) === openKey;
    return (
      <div key={keyOf(s)} className={`tools-item ${s.enabled ? "on" : ""}`}>
        <div className="tools-line skill-line">
          <button className="skill-open" aria-expanded={open} onClick={() => toggleOpen(keyOf(s))}>
            <span className="tools-glyph" aria-hidden="true">
              <SectionIcon view="skills" size={16} />
            </span>
            <span className="tools-text">
              <span className="tools-name">
                {s.name}
                {s.unsupported.length > 0 && <span className="tools-mark">Partly supported</span>}
                {/* SKL-4: said beside the switch, before it is turned on. Provenance,
                    not an alarm: no warning colour, and it never blocks anything. */}
                {s.risk > 0 && <span className="tools-mark">Reads like instructions to me</span>}
                <span className="skill-caret" aria-hidden="true">
                  <ChevronIcon dir={open ? "down" : "right"} size={12} />
                </span>
              </span>
              <span className="tools-desc">{s.description}</span>
            </span>
          </button>
          <Toggle checked={s.enabled} disabled={busy} label={s.name} onChange={() => void toggle(s)} />
        </div>
        {open && (
          <div className="tools-settings skill-details">
            {editing ? formView(() => setEditing(false)) : details(s)}
          </div>
        )}
      </div>
    );
  };

  return (
    <div className="surface">
      <div className="surface-inner">
        <h1>Skills</h1>
        <p className="lede">
          Step-by-step procedures I can read before doing a task, mine or yours. Before I keep a new one of my own, I ask
          you.
        </p>

        {error && (
          <p className="hw-note error skill-error" role="alert">
            {error}
          </p>
        )}

        <Section title="Add a skill">
          <div className="skill-buttons">
            <button className="btn-primary" aria-expanded={adding === "write"} onClick={startWrite}>
              Write a skill
            </button>
            <button className="btn-secondary" aria-expanded={adding === "import"} onClick={startImport}>
              From another agent…
            </button>
            <button className="btn-secondary" onClick={() => void addFromFolder()}>
              From a folder…
            </button>
            <button className="btn-secondary" onClick={() => void addFromZip()}>
              From a zip file…
            </button>
          </div>
          {note && (
            <p className="rt-note" role="status">
              {note}
            </p>
          )}
          {adding === "write" && formView(() => setAdding(null))}
          {adding === "import" && importView}
        </Section>

        {GROUPS.map((g) => {
          const mine = skills.filter((s) => s.source === g.source);
          const yours = g.source === "personal";
          if (mine.length === 0 && !yours) return null;
          return (
            <Section
              key={g.source}
              title={g.title}
              // The folder has to be reachable: dropping a skill in is the main way
              // one arrives, and asking for the path made sure it exists.
              aside={
                yours && (
                  <button
                    className="link-button"
                    title={personalDir}
                    disabled={!personalDir}
                    onClick={() => void revealInSystem(personalDir)}
                  >
                    Open skills folder
                  </button>
                )
              }
              help={
                yours && (
                  <>
                    Anything you drop into your skills folder shows up here. A <code>SKILL.md</code> folder written for
                    another agent works as it is.
                  </>
                )
              }
            >
              {mine.length > 0 && <Rows>{mine.map(item)}</Rows>}
            </Section>
          );
        })}
      </div>
      {forgetting && (
        <ConfirmDialog
          title={`Forget “${forgetting.name}”?`}
          body="Its folder is deleted, and I can no longer use it. This can't be undone."
          confirmLabel="Forget skill"
          onConfirm={() => remove(forgetting)}
          onCancel={() => setForgetting(null)}
        />
      )}
    </div>
  );
}
