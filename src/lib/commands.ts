/**
 * The command registry, frontend side (`REG-3`).
 *
 * One manifest (`shared/commands.json`) names every `/` command; this file gives
 * each one a handler over a store action that already exists, decides which are
 * available right now and why not (Rule 5), and parses what the user typed.
 * `+` adds content to a message, `/` does something to the conversation or the
 * run — the two never share an item.
 */
import manifest from "../../shared/commands.json";
import apps from "../../shared/apps.json";
import { watchSignIn } from "./signin";
import { cloudTarget, useAppStore, type AppState } from "./store";
import * as api from "./api";
import { ranked } from "./fuzzy";
import { leaderOf } from "./leaders";
import { sessionAge } from "./engines";
import { addressableMembers, ledTeamOf, matchMember, membersWithoutLine } from "./members";
import { EFFORTS } from "./effort";
import { proposedDraft, scheduleDraft } from "./when";
import { experimentOn, workspaceAvailable } from "./experiments";
import { openVoice } from "./voice/controller";
import type { Model } from "./types";
import { AUTO_ID, autoBlocked, autoChoices } from "./autoModel";
import { busyIn, shownRun } from "./runs";

export type CommandKind = "ui" | "action" | "modifier" | "skill";
export type CommandSection =
  | "turn"
  | "conversation"
  | "me"
  | "modes"
  | "agents"
  | "create"
  | "work"
  | "inspect"
  | "skills";
export type ArgSource =
  | "effort"
  | "leaders"
  | "members"
  | "models"
  | "turns"
  | "facts"
  | "skills"
  | "onoff"
  | "apps"
  | "agents"
  | "outside"
  | "styles";
export type Need = "conv" | "run" | "norun" | "folder" | "changes" | "interrupted" | "turn" | "engines" | "desktop" | "voice-control";

export interface CommandArgs {
  type: "none" | "text" | "choice" | "number";
  hint?: string;
  required?: boolean;
  source?: ArgSource;
  /** An optional first word chosen from a source, then free text: `/delegate
   * [agent] task` (`CLI-UI-6`). */
  lead?: ArgSource;
}

export interface CommandSpec {
  name: string;
  /** What the menu calls it. The name is for typing; this is for reading. */
  title: string;
  aliases: string[];
  section: CommandSection;
  kind: CommandKind;
  args: CommandArgs;
  summary: string;
  who: "user" | "both";
  agentClass?: string;
  suggestible?: boolean;
  needs: Need[];
  trace?: boolean;
}

export interface CommandView extends CommandSpec {
  /** Why it can't run right now, or `null`. Shown in place of the summary. */
  disabledReason: string | null;
  /** Meaningless in this state (`/stop` with no run): left out of the menu. */
  hidden: boolean;
  source: "builtin" | "skill" | "mcp";
  skill?: api.SkillView;
  /** The connector's prompt behind a `mcp` command. */
  prompt?: api.McpPromptView;
}

export interface ParsedCommand {
  name: string;
  args: string;
  spec: CommandView;
}

export type CommandResult =
  /** Finished. `note` is what the transcript says about it. */
  | { kind: "done"; note?: string }
  /** A chip for the next message; the input is cleared. With `send`, the words
   * after the argument go out as the message at once (`/plan add dark mode`). */
  | { kind: "modifier"; send?: string }
  /** A skill command: send this as the user's message. `delegateTo` is the agent
   * `/delegate` named. */
  | { kind: "send"; text: string; skill?: string; skillArgs?: string; delegateTo?: string; resumeSession?: string }
  /** The command needs an argument the user has not given: back to the argument
   * phase, with `keep` (an agent already named) left in the box. */
  | { kind: "needsArg"; message?: string; keep?: string }
  /** Ask first, then run. */
  | { kind: "confirm"; title: string; body?: string; confirmLabel: string; run: () => Promise<CommandResult | void> }
  /** `/help`: open the whole menu. */
  | { kind: "help" }
  | { kind: "error"; message: string };

export const SECTION_ORDER: CommandSection[] = [
  "turn",
  "conversation",
  "me",
  "modes",
  "agents",
  "create",
  "work",
  "inspect",
  "skills",
];

export const SECTION_LABEL: Record<CommandSection, string> = {
  turn: "This message",
  conversation: "This chat",
  me: "What I know",
  modes: "How I work",
  agents: "Helpers and later",
  create: "Make something",
  work: "Your project",
  inspect: "Look inside",
  skills: "My skills",
};

export const SPECS: CommandSpec[] = (manifest as unknown as CommandSpec[]).map((c) => ({
  ...c,
  title: c.title ?? c.name,
  aliases: c.aliases ?? [],
  needs: c.needs ?? [],
}));

const BY_NAME = new Map<string, CommandSpec>();
for (const spec of SPECS) {
  BY_NAME.set(spec.name, spec);
  for (const alias of spec.aliases) BY_NAME.set(alias, spec);
}

export function isBuiltinName(name: string): boolean {
  return BY_NAME.has(name.toLowerCase());
}

// ---- state the `needs` list asks about ----

const INTERRUPTED = new Set(["aborted", "timeout", "max_steps", "stuck"]);

/** The persisted assistant turns of the active chat, newest last. */
function answers(s: AppState) {
  const conv = s.conversations.find((c) => c.id === s.activeConversationId);
  return (conv?.messages ?? []).filter(
    (m) => m.role === "assistant" && !m.streaming && !m.id.startsWith("a-") && m.text.trim().length > 0
  );
}

/** Why a need is not met, or `null` when it is. */
function unmet(need: Need, s: AppState): { reason: string; hide: boolean } | null {
  const convId = s.activeConversationId;
  const conv = s.conversations.find((c) => c.id === convId);
  switch (need) {
    case "conv":
      return conv ? null : { reason: "needs a conversation", hide: false };
    case "run":
      return shownRun(s) ? null : { reason: "nothing is running", hide: true };
    case "norun":
      return busyIn(s, convId) ? { reason: "I'm busy right now", hide: false } : null;
    case "folder":
      return conv?.folderPath ? null : { reason: "needs a working folder", hide: false };
    case "changes": {
      const set = convId ? s.changeSets[convId] : undefined;
      return set && set.files.length > 0
        ? null
        : { reason: "I haven't changed any files", hide: false };
    }
    case "interrupted": {
      const last = conv?.messages[conv.messages.length - 1];
      return last?.role === "assistant" && !last.streaming && last.stopReason && INTERRUPTED.has(last.stopReason)
        ? null
        : { reason: "nothing to continue", hide: true };
    }
    case "turn":
      return answers(s).length > 0 ? null : { reason: "nothing to go on yet", hide: false };
    case "engines":
      // Only worth a line in the menu once an agent app can take a job.
      return s.engines.some((e) => e.enabled && e.delegate_ready)
        ? null
        : { reason: "No external agents are set up. See Settings → External agents.", hide: true };
    case "desktop":
      // Only once the experiment is on, which also means the driver was there to turn it on.
      return experimentOn(s, "desktop")
        ? null
        : { reason: "Turn on Use apps on your desktop in Settings, Experiments.", hide: true };
    case "voice-control":
      return experimentOn(s, "voice-control")
        ? null
        : { reason: "Turn on Voice control in Settings, Experiments.", hide: true };
  }
}

function resolveNeeds(needs: Need[], s: AppState): { disabledReason: string | null; hidden: boolean } {
  let reason: string | null = null;
  for (const n of needs) {
    const u = unmet(n, s);
    if (!u) continue;
    if (u.hide) return { disabledReason: u.reason, hidden: true };
    reason = reason ?? u.reason;
  }
  return { disabledReason: reason, hidden: false };
}

/** The menu's commands for this moment: built-ins, then the user's skills.
 *
 * Builds a fresh array, so call it inside `useMemo` over stable slices — never
 * inside a zustand selector (v5 compares snapshots by identity and a selector
 * that returns a new array re-renders forever). */
export function commandViews(s: AppState): CommandView[] {
  const views: CommandView[] = SPECS.map((spec) => ({
    ...spec,
    ...resolveNeeds(spec.needs, s),
    source: "builtin" as const,
  }));
  const skills = s.skills
    .filter((sk) => sk.enabled && sk.user_invocable !== false && !isBuiltinName(sk.name))
    // Most used first; the sort is stable, so ties keep the store's order.
    .map((sk, order) => ({ sk, order }))
    .sort((a, b) => b.sk.used - a.sk.used || a.order - b.order)
    .map(({ sk }) => sk);
  for (const sk of skills) {
    views.push({
      name: sk.name,
      title: sk.name,
      aliases: [],
      section: "skills",
      kind: "skill",
      args: { type: "text", hint: sk.argument_hint ?? "details (optional)", required: false },
      summary: skillSummary(sk),
      who: "user",
      needs: [],
      disabledReason: null,
      hidden: false,
      source: "skill",
      skill: sk,
    });
  }
  // A connected server's prompts sit beside the skills (`UCM`). A name that is
  // already a command, a skill, or another prompt gets its connector's name in
  // front, so nothing is ever shadowed or ambiguous.
  // Aliases count too: `/clear` must stay the built-in, since a name match wins
  // over an alias match in `parseCommandLine`.
  const taken = new Set(views.flatMap((v) => [v.name, ...v.aliases].map((n) => n.toLowerCase())));
  for (const p of s.mcpPrompts) {
    let name = commandName(p.name);
    if (!name) continue;
    if (taken.has(name.toLowerCase())) name = commandName(`${p.connector_name}-${p.name}`);
    if (!name || taken.has(name.toLowerCase())) continue;
    taken.add(name.toLowerCase());
    views.push({
      name,
      title: name,
      aliases: [],
      section: "skills",
      kind: "skill",
      args: { type: "text", hint: promptHint(p), required: p.arguments.some((a) => a.required) },
      summary: p.description ? `from ${p.connector_name}: ${p.description}` : `from ${p.connector_name}`,
      who: "user",
      needs: [],
      disabledReason: null,
      hidden: false,
      source: "mcp",
      prompt: p,
    });
  }
  return views;
}

/** A prompt's name as something that can be typed after `/`. */
function commandName(raw: string): string {
  return raw.trim().replace(/[^A-Za-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
}

/** `topic ⟨name⟩` style hint: required arguments plain, optional ones with `?`. */
function promptHint(p: api.McpPromptView): string {
  if (!p.arguments.length) return "details (optional)";
  return p.arguments.map((a) => (a.required ? a.name : `${a.name}?`)).join(" ");
}

/** What a connector's prompt is asked with. `name=value` fills that argument
 * (quote a value with spaces); the words left over go to the first argument that
 * is still empty, so a prompt with one argument just takes what is typed. */
export function parsePromptArgs(
  text: string,
  defs: api.McpPromptView["arguments"]
): { values: Record<string, string>; missing: string[] } {
  const values: Record<string, string> = {};
  const names = new Set(defs.map((d) => d.name));
  let rest = text;
  rest = rest.replace(/(^|\s)([A-Za-z0-9_-]+)=("([^"]*)"|\S+)/g, (whole, lead: string, key: string, raw: string, quoted?: string) => {
    if (!names.has(key)) return whole;
    values[key] = quoted ?? raw;
    return lead;
  });
  rest = rest.trim();
  if (rest) {
    const target = defs.find((d) => values[d.name] === undefined);
    if (target) values[target.name] = rest;
  }
  const missing = defs.filter((d) => d.required && !values[d.name]).map((d) => d.name);
  return { values, missing };
}

/** `YYYY-MM-DD` as `2 Oct`. `null` for anything that is not one. */
function shortDate(iso: string | null | undefined): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso ?? "");
  if (!m) return null;
  const month = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][
    Number(m[2]) - 1
  ];
  return month ? `${Number(m[3])} ${month}` : null;
}

/** What a skill's row says (`CPX-4`). One I wrote myself says where it came
 * from, once, and nothing else — no badge, no count, no highlight. */
function skillSummary(sk: api.SkillView): string {
  if (sk.origin === "poiesis") {
    const when = shortDate(sk.created);
    return when ? `I learned this on ${when}` : "I learned this";
  }
  return sk.when_to_use ? `when: ${sk.when_to_use}` : sk.description;
}

/** Everything the menu may show, hidden ones dropped. */
export const visibleViews = (views: CommandView[]) => views.filter((v) => !v.hidden);

/** Ranked on the name, then aliases, then the summary; name hits come first. */
export function rankCommands(views: CommandView[], query: string): CommandView[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return views;
  const byName = ranked(views, (v) => `${v.name} ${v.title}`, words, 100);
  const rest = views.filter((v) => !byName.includes(v));
  const byAlias = ranked(rest, (v) => v.aliases.join(" "), words, 100);
  const rest2 = rest.filter((v) => !byAlias.includes(v));
  const bySummary = ranked(rest2, (v) => v.summary, words, 100);
  return [...byName, ...byAlias, ...bySummary];
}

/** Only a leading `/` followed by a known name counts. An unknown `/word` (a
 * path, a date, a skill that isn't enabled) is an ordinary message. */
export function parseCommandLine(text: string, views: CommandView[]): ParsedCommand | null {
  const m = /^\/([A-Za-z0-9_-]+)(?:\s+([\s\S]*))?$/.exec(text.trim() === text ? text : text.trimStart());
  if (!m) return null;
  const word = m[1].toLowerCase();
  const spec =
    views.find((v) => v.name.toLowerCase() === word) ??
    views.find((v) => v.aliases.some((a) => a.toLowerCase() === word));
  if (!spec) return null;
  return { name: spec.name, args: (m[2] ?? "").trim(), spec };
}

// ---- argument choices (`CMP-5`) ----

export interface ArgChoice {
  /** What goes after the command name when this is chosen. */
  value: string;
  label: string;
  hint?: string;
  /** Why it cannot be chosen right now. Shown in place of the hint. */
  disabledReason?: string;
  /** For an agent app: choosing it when it is off opens its settings. */
  engineId?: string;
  /** `WRK-3`: which glyph draws it, for a way of working. The same one as the chip's. */
  glyph?: string;
  /** A heading the row sits under in the list; it is drawn when the group changes. */
  group?: string;
  /** `WRK-20`: evolution leaves this way of working alone. */
  locked?: boolean;
  /** `WRK-20`: it branched off another, so its glyph shows a small bud. */
  branch?: boolean;
}

/** The same levels, labels and hints as the model picker's thinking control. */
export const EFFORT_CHOICES: ArgChoice[] = EFFORTS.map(({ value, label, hint }) => ({
  value,
  label,
  hint,
}));

export function isChatModel(m: Model): boolean {
  return !m.modality || m.modality === "chat";
}

/** `WRK-17`: the rows at the end of the `/style` list that are about the ways of
 * working themselves, not a way. They begin with `@`, which no name does. */
function styleActions(s: AppState): ArgChoice[] {
  const conv = s.conversations.find((c) => c.id === s.activeConversationId);
  const own = conv?.style && conv.style !== "ad-hoc" ? conv.style : null;
  const out: ArgChoice[] = [];
  if (own && conv?.projectId) {
    out.push({ value: "@project", label: "Use for this project too", hint: "New chats in this project start this way", group: "Change" });
  }
  if (own) {
    out.push({ value: "@save", label: "Save as my own…", hint: "A preset of yours, starting from this one", group: "Change" });
  }
  out.push({ value: "@edit", label: "Change what these do…", hint: "Open How I work", group: "Change" });
  return out;
}

/** `TEAM-2`: the rows at the end of the `/lead` list that are about leaders, not a leader.
 * They begin with `@`, which no name does. */
function leaderActions(s: AppState): ArgChoice[] {
  const conv = s.conversations.find((c) => c.id === s.activeConversationId);
  const out: ArgChoice[] = [];
  if (conv?.leader && conv.projectId) {
    out.push({ value: "@project", label: "Use for this project too", hint: "New chats in this project start this way", group: "Change" });
  }
  out.push({ value: "@manage", label: "Manage personas and teams…", hint: "Open Personas & teams", group: "Change" });
  return out;
}

/** The options for a `choice` argument, filtered by what has been typed. */
export function argChoices(
  source: ArgSource,
  typed: string,
  s: AppState,
  extra?: { facts?: api.Fact[] }
): ArgChoice[] {
  const words = typed.toLowerCase().split(/\s+/).filter(Boolean);
  const filter = (list: ArgChoice[]) =>
    words.length ? ranked(list, (c) => `${c.value} ${c.label}`, words, 20) : list;
  switch (source) {
    case "effort":
      return filter(EFFORT_CHOICES);
    case "onoff":
      return filter([
        { value: "on", label: "On" },
        { value: "off", label: "Off" },
      ]);
    case "leaders": {
      // `TEAM-2`: Poiesis first, then the personas under their own heading with a count,
      // then what is about leaders themselves (the rows that begin with `@`).
      const rows = filter([
        { value: "poiesis", label: "Poiesis", hint: "The default: no persona" },
        ...s.personas.map((p) => ({ value: p.name, label: p.name, hint: p.description ?? undefined, group: `Personas · ${s.personas.length}` })),
        // `TEAM-8`: a team leads through its coordinator.
        ...s.teams.map((t) => ({ value: t.name, label: t.name, hint: t.line || undefined, group: `Teams · ${s.teams.length}` })),
      ]);
      return words.length ? rows : [...rows, ...leaderActions(s)];
    }
    case "members": {
      // `TEAM-17`: the members of the team that leads this chat the person has a line to.
      const team = ledTeamOf(s);
      return filter(
        (team ? addressableMembers(team, s.personas) : []).map((m) => ({
          value: m.name,
          label: m.name,
          hint: m.role,
        }))
      );
    }
    case "models": {
      const favourites = new Set(s.modelPrefs.favorites.chat);
      const chat = s.models.filter(isChatModel);
      const sorted = [...chat].sort((a, b) => Number(favourites.has(b.id)) - Number(favourites.has(a.id)));
      const auto = [{ value: "auto", label: "Auto", hint: "choose for me" }];
      return filter([...auto, ...sorted.map((m) => ({ value: m.name, label: m.name, hint: m.provenance }))]);
    }
    case "styles": {
      // `WRK-3`: the name is what is typed, so `/style lean` and the row say the same.
      // `WRK-17`: the ones you made come after the built-in ones, under "Yours".
      // `WRK-20`: a lock after the name, and where one came from beside its line.
      const rows = filter(
        s.presets.map((p) => ({
          value: p.name,
          label: p.name,
          hint: p.lineage ? `${p.line} (${p.lineage})` : p.line,
          glyph: p.glyph,
          group: p.built_in ? undefined : "Yours",
          locked: p.locked && p.slug !== "ad-hoc",
          branch: !!p.parent,
        }))
      );
      return words.length ? rows : [...rows, ...styleActions(s)];
    }
    case "apps":
      return filter(appChoices(s));
    case "agents": {
      // Only what the typed first word is the start of, or is inside: a task's
      // first word must not turn into an agent by fuzzy luck.
      const t = typed.trim().toLowerCase();
      return s.delegateTargets
        .map((a) => ({
          value: a.slug,
          label: a.name,
          hint: a.hint,
          disabledReason: a.disabled_reason ?? undefined,
          engineId: a.engine_id ?? undefined,
        }))
        .filter((c) => !t || c.value.includes(t) || c.label.toLowerCase().includes(t));
    }
    case "outside": {
      // `/resume`: the sessions made outside Poiesis in this folder, newest first. Typed
      // words only narrow the list, as for agents: a task's first word is not a session.
      const t = typed.trim().toLowerCase();
      return s.outsideSessions
        .map((o) => ({
          value: o.token,
          label: `${o.name} · ${o.title}`,
          hint: sessionAge(o.last_at_ms),
        }))
        .filter((c) => !t || c.value.toLowerCase().includes(t) || c.label.toLowerCase().includes(t));
    }
    case "skills":
      return filter(
        s.skills
          .filter((k) => k.enabled && !isBuiltinName(k.name))
          .map((k) => ({ value: k.name, label: k.name, hint: k.description }))
      );
    case "facts":
      return filter(
        (extra?.facts ?? []).map((f) => ({
          value: f.name,
          label: f.name,
          hint: f.description,
        }))
      );
    case "turns":
      // `RWD-UI-3`: your last ten messages, newest first. The number is how far
      // back; the label is what you said.
      return filter(
        userTurns(s)
          .slice(0, 10)
          .map((m, i) => ({ value: String(i + 1), label: `${i + 1} · ${preview(m.text)}`, hint: undefined }))
      );
  }
}

/** `/connect`'s choices: the common apps, with a note on the ones already in.
 * Any other app Composio has can still be typed by its name. */
function appChoices(s: AppState): ArgChoice[] {
  const connected = new Map<string, number>();
  for (const a of s.appAccounts) if (a.status === "ACTIVE") connected.set(a.app, (connected.get(a.app) ?? 0) + 1);
  const all = (apps.apps as { slug: string; label: string; category: string }[]).map((a) => ({
    value: a.slug,
    label: a.label,
    hint: connected.has(a.slug) ? `connected · ${connected.get(a.slug)}` : a.category,
  }));
  // An app connected but not on the common list (learned from use, or signed in
  // elsewhere) is offered too (`CAP-C-F5`).
  const known = new Set(all.map((a) => a.value));
  const extra = s.appAccounts
    .filter((a) => a.status === "ACTIVE" && !known.has(a.app))
    .filter((a, i, list) => list.findIndex((b) => b.app === a.app) === i)
    .map((a) => ({
      value: a.app,
      label: a.app_name,
      hint: `connected · ${connected.get(a.app) ?? 1}`,
    }));
  // The ones already in come first: adding a second account is the common case.
  return [...extra, ...all.filter((a) => connected.has(a.value)), ...all.filter((a) => !connected.has(a.value))];
}

/** The slug an app was typed as: a slug itself, or a name from the common list. */
function appSlug(typed: string): { slug: string; name: string } | null {
  const t = typed.trim().toLowerCase();
  if (!t) return null;
  const list = apps.apps as { slug: string; label: string }[];
  const known = list.find((a) => a.slug === t || a.label.toLowerCase() === t);
  if (known) return { slug: known.slug, name: known.label };
  return /^[a-z0-9_-]+$/.test(t) ? { slug: t, name: t } : null;
}

/** The persisted messages you wrote in the active chat, newest first. */
export function userTurns(s: AppState) {
  const conv = s.conversations.find((c) => c.id === s.activeConversationId);
  return (conv?.messages ?? [])
    .filter((m) => m.role === "user" && !m.id.startsWith("u-") && m.text.trim().length > 0)
    .reverse();
}

function preview(text: string): string {
  const first = (text.split(/\r?\n/)[0] ?? "").trim();
  return first.length > 48 ? `${first.slice(0, 47).trimEnd()}…` : first;
}

// ---- live controls ----
//
// A few commands are a setting more than an action: a switch, or one choice out
// of a short list. The menu shows their current state on the row and changes it
// in place, without closing. Each one still goes through the command's own
// handler, so the typed `/tools off` and the click do exactly the same thing.

export type LiveControl =
  /** On or off. */
  | { kind: "switch"; on: boolean }
  /** A few choices that fit on the row. `value` is the one in force, if any. */
  | { kind: "segments"; options: ArgChoice[]; value: string | null }
  /** Too many to fit: the row names the current one and opens a list. */
  | { kind: "pick"; options: ArgChoice[]; value: string | null; current: string };

const STEP_CHOICES: ArgChoice[] = ["5", "10", "25", "50"].map((n) => ({ value: n, label: n }));

/** The state behind a command's control, or `null` when it has none.
 *
 * `effort` is the level in force: the chip for this message, else the stored
 * default, which lives in settings rather than the store. The model dialog shows
 * that same level, so the row must too. */
export function controlFor(name: string, s: AppState, now?: { effort?: string }): LiveControl | null {
  switch (name) {
    case "workspace":
      return { kind: "switch", on: s.workspaceMode };
    case "tools":
      return { kind: "switch", on: s.toolsEnabled };
    case "focus":
      return { kind: "switch", on: s.focusMode };
    case "external":
      return { kind: "switch", on: !s.conversations.find((c) => c.id === s.activeConversationId)?.enginesOff };
    case "desktop":
      return { kind: "switch", on: !!s.conversations.find((c) => c.id === s.activeConversationId)?.desktopOn };
    case "plan":
      return { kind: "switch", on: !!s.turnModifiers.planFirst };
    case "effort":
      return {
        kind: "segments",
        options: EFFORT_CHOICES,
        value: s.turnModifiers.effort ?? now?.effort ?? null,
      };
    case "steps":
      return {
        kind: "segments",
        options: STEP_CHOICES,
        value: s.turnModifiers.maxSteps ? String(s.turnModifiers.maxSteps) : null,
      };
    case "style": {
      const options = argChoices("styles", "", s);
      const slug = s.conversations.find((c) => c.id === s.activeConversationId)?.style ?? "ad-hoc";
      const name = s.presets.find((p) => p.slug === slug)?.name ?? "Ad hoc";
      return { kind: "pick", options, value: name, current: name };
    }
    case "lead": {
      const options = argChoices("leaders", "", s);
      const conv = s.conversations.find((c) => c.id === s.activeConversationId);
      const name = leaderName(s, conv ? leaderOf(conv) : "poiesis");
      return { kind: "pick", options, value: name, current: name };
    }
    case "model": {
      const options = argChoices("models", "", s);
      const model = s.models.find((m) => m.id === s.selectedModelId);
      return { kind: "pick", options, value: model?.name ?? null, current: model?.name ?? "Not chosen" };
    }
    default:
      return null;
  }
}

/** Change a control's setting. A switch takes `on` or `off`; a choice takes one of
 * its values, and the one already in force takes the chip off again. */
export async function applyControl(name: string, value: string, s: AppState): Promise<CommandResult> {
  const control = controlFor(name, s);
  if (!control) return fail(`I can't change ${name} from here.`);
  try {
    if (name === "plan") {
      if (value === "off") {
        s.clearTurnModifier("planFirst");
        return done();
      }
      return await HANDLERS.plan("", s);
    }
    // Tapping the chip that is already set takes it off. The stored default is
    // not a chip: tapping it sets one, like any other level.
    if (name === "effort" && s.turnModifiers.effort === value) {
      s.clearTurnModifier("effort");
      return done();
    }
    if (name === "steps" && String(s.turnModifiers.maxSteps) === value) {
      s.clearTurnModifier("maxSteps");
      return done();
    }
    // The row has no dialog to put a button in, so it says where to go (`EXP-3`).
    if (name === "workspace" && value !== "off" && !s.workspaceMode && !workspaceAvailable(s)) {
      return fail("Workspace is an experiment. Turn it on in Settings → Experiments.");
    }
    return await HANDLERS[name](value, s);
  } catch (e) {
    return fail(String(e));
  }
}

// ---- handlers ----

type Handler =(args: string, s: AppState) => Promise<CommandResult> | CommandResult;

const done = (note?: string): CommandResult => ({ kind: "done", note });
const fail = (message: string): CommandResult => ({ kind: "error", message });

function activeId(s: AppState): string | null {
  return s.activeConversationId;
}

function lastAnswer(s: AppState) {
  const list = answers(s);
  return list[list.length - 1];
}

/** `/effort high add tests` → `high` and `add tests`. */
function splitFirst(args: string): { head: string; tail: string } {
  const t = args.trim();
  const i = t.search(/\s/);
  return i < 0 ? { head: t, tail: "" } : { head: t.slice(0, i), tail: t.slice(i).trim() };
}

function onOff(args: string): boolean | null | "bad" {
  const a = args.trim().toLowerCase();
  if (!a) return null;
  if (["on", "yes", "true", "1"].includes(a)) return true;
  if (["off", "no", "false", "0"].includes(a)) return false;
  return "bad";
}

function findByName<T extends { name: string }>(list: T[], typed: string): T | undefined {
  const t = typed.trim().toLowerCase();
  return (
    list.find((x) => x.name.toLowerCase() === t) ??
    ranked(list, (x) => x.name, t.split(/\s+/).filter(Boolean), 1)[0]
  );
}

/** `/style mission command fix it` -> the preset and the words after its name. A name
 * can be more than one word, so every preset is tried, longest name first. */
export function matchPreset(
  presets: api.PresetView[],
  typed: string
): { preset: api.PresetView; rest: string } | null {
  const lower = typed.trim().toLowerCase();
  const byLength = [...presets].sort((a, b) => b.name.length - a.name.length);
  for (const preset of byLength) {
    for (const key of [preset.name.toLowerCase(), preset.slug]) {
      if (lower === key) return { preset, rest: "" };
      if (lower.startsWith(`${key} `)) return { preset, rest: typed.trim().slice(key.length).trim() };
    }
  }
  return null;
}

/** `/lead mira fix the intro` -> who, and the words after the name. Names can be more than
 * one word, so every one is tried, longest first. `none` and `no persona` still mean Poiesis:
 * that is what `/persona none` said. */
/** Who a leader string (`poiesis`, `persona:<id>`, `team:<slug>`) is, by name. */
export function leaderName(s: Pick<AppState, "personas" | "teams">, leader: string): string {
  if (leader.startsWith("persona:")) return s.personas.find((p) => p.id === leader.slice(8))?.name ?? "Poiesis";
  if (leader.startsWith("team:")) return s.teams.find((t) => t.slug === leader.slice(5))?.name ?? "Poiesis";
  return "Poiesis";
}

export function matchLeader(
  s: Pick<AppState, "personas" | "teams">,
  typed: string
): { leader: string; name: string; rest: string } | null {
  const lower = typed.trim().toLowerCase();
  const known = [
    ...s.personas.map((p) => ({ key: p.name.toLowerCase(), leader: `persona:${p.id}`, name: p.name })),
    ...s.teams.map((t) => ({ key: t.name.toLowerCase(), leader: `team:${t.slug}`, name: t.name })),
    ...["poiesis", "none", "no persona"].map((key) => ({ key, leader: "poiesis", name: "Poiesis" })),
  ].sort((a, b) => b.key.length - a.key.length);
  for (const k of known) {
    if (lower === k.key) return { leader: k.leader, name: k.name, rest: "" };
    if (lower.startsWith(`${k.key} `)) return { leader: k.leader, name: k.name, rest: typed.trim().slice(k.key.length).trim() };
  }
  return null;
}

/** `/goal make the tests pass until npm test exits 0`, or `/goal stop`. The words before
 * `until` are the work; what follows is what done means. With no `until`, the goal is its
 * own condition. */
export function parseGoalArgs(args: string): { text: string; until: string } | "stop" | null {
  const t = args.trim();
  if (!t) return null;
  if (/^(stop|cancel|clear)$/i.test(t)) return "stop";
  const at = t.search(/\s+until\s+/i);
  if (at < 0) return { text: t, until: t };
  const text = t.slice(0, at).trim();
  const until = t.slice(at).replace(/^\s+until\s+/i, "").trim();
  // "until" with nothing on one side is not a split: the whole line is the goal.
  return text && until ? { text, until } : { text: t, until: t };
}

/** One tidy-up at a time: it is a model call, and the input stays put while it runs. */
let tidying = false;

export const HANDLERS: Record<string, Handler> = {
  // ---- this turn ----
  effort: (args, s) => {
    const { head, tail } = splitFirst(args);
    const v = head.toLowerCase();
    if (!v) return { kind: "needsArg" };
    if (!EFFORT_CHOICES.some((c) => c.value === v)) return fail("Say off, low, medium, high or provider.");
    s.setTurnModifier({ effort: v });
    return { kind: "modifier", send: tail || undefined };
  },
  steps: (args, s) => {
    const { head, tail } = splitFirst(args);
    if (!head) return { kind: "needsArg" };
    const n = Number(head);
    if (!Number.isFinite(n) || n < 1) return fail("Give me a number of steps from 1 to 50.");
    s.setTurnModifier({ maxSteps: Math.min(50, Math.round(n)) });
    return { kind: "modifier", send: tail || undefined };
  },
  plan: (args, s) => {
    // `PLF`: the next run may read but not change anything. `/plan add dark mode`
    // sets the chip and sends the words at once.
    s.setTurnModifier({ planFirst: true, planFirstIsDefault: undefined });
    return { kind: "modifier", send: args.trim() || undefined };
  },
  style: async (args, s) => {
    // `WRK-3`: `/style lean` sets how this chat works; `/style lean fix the export`
    // works that message the lean way and leaves the chat as it was.
    const id = activeId(s);
    if (!id) return fail("Start a conversation first.");
    const typed = args.trim();
    if (!typed) return { kind: "needsArg" };
    // `WRK-17`: the rows at the end of the list.
    if (typed.startsWith("@")) {
      const conv = s.conversations.find((c) => c.id === id);
      const own = conv?.style ?? null;
      if (typed === "@edit") {
        s.openSelf("ways");
      } else if (typed === "@save" && own) {
        s.openPresetDialog({ mode: "new", from: own });
      } else if (typed === "@project" && own && conv?.projectId) {
        await api.setStyleDefault(`project:${conv.projectId}`, own);
        await s.loadPresets();
      } else {
        return fail("That does not apply here.");
      }
      return done();
    }
    const hit = matchPreset(s.presets, typed);
    if (!hit) return fail(`I don't have a way of working called "${typed.split(/\s+/)[0]}".`);
    if (hit.rest) {
      s.setTurnModifier({ style: hit.preset.slug });
      return { kind: "modifier", send: hit.rest };
    }
    // Ad hoc chosen here is a choice like the others, kept so a default cannot override it.
    await s.setConversationStyle(id, hit.preset.slug);
    return done();
  },
  btw: (args, s) => {
    const q = args.trim();
    if (!q) return { kind: "needsArg" };
    if (!api.inTauri()) return fail("I can only answer on the side in the desktop app.");
    // `BTW-1`: it never touches a live run; the card is not the conversation.
    void s.askSide(q);
    return done();
  },
  stop: (_args, s) => {
    s.stopGenerating();
    return done();
  },
  continue: async (_args, s) => {
    await s.resumeLastRun();
    return done();
  },
  retry: async (_args, s) => {
    const last = lastAnswer(s);
    if (!last) return fail("There is nothing to try again yet.");
    await s.retryAnswer(last.id);
    return done();
  },

  // ---- conversation ----
  new: async (args, s) => {
    const typed = args.trim();
    if (!typed) {
      await s.newConversation();
      return done();
    }
    const skill = findByName(
      s.skills.filter((k) => k.enabled),
      typed
    );
    if (!skill) return fail(`I don't have a skill called "${typed}".`);
    await s.startFromSkill(skill);
    return done();
  },
  rename: async (args, s) => {
    const id = activeId(s);
    const title = args.trim();
    if (!id) return fail("Start a conversation first.");
    if (!title) return { kind: "needsArg" };
    await s.renameConversation(id, title);
    return done(`renamed this chat to "${title}"`);
  },
  fork: async (_args, s) => {
    const id = activeId(s);
    const last = lastAnswer(s);
    if (!id || !last || !api.inTauri()) return fail("There is nothing to branch yet.");
    // `UCM-2`: the branch is the conversation exactly as it stands.
    const conversation = await api.forkConversation(id, last.id);
    await s.openSessionFromFork(conversation);
    return done("branched this chat");
  },
  rewind: (args, s) => {
    const turns = userTurns(s);
    const n = Number(args.trim());
    if (!args.trim()) return { kind: "needsArg" };
    const turn = Number.isInteger(n) && n >= 1 ? turns[n - 1] : undefined;
    if (!turn) return fail("I can't find that turn. Pick one from the list.");
    // `RWD-UI-1`: the same dialog as the button on a turn.
    s.requestRewind(turn.id);
    return done();
  },
  export: async (_args, s) => {
    const id = activeId(s);
    if (!id) return fail("Start a conversation first.");
    if (!api.inTauri()) return fail("I can only save files in the desktop app.");
    // Leaving the dialog without choosing a place saves nothing, and says nothing.
    await s.exportConversation(id);
    return done();
  },
  compact: async (args, s) => {
    const id = activeId(s);
    if (!id || !api.inTauri()) return fail("Start a conversation first.");
    const note = await s.compactNow(id, args.trim() || undefined);
    return note ? fail(note) : done();
  },
  context: (_args, s) => {
    const id = activeId(s);
    if (!id) return fail("Start a conversation first.");
    s.openContextUsage(id);
    return done();
  },
  why: (_args, s) => {
    const id = activeId(s);
    const last = lastAnswer(s);
    if (!id || !last) return fail("I haven't answered anything yet.");
    s.openContextPanel({ conversationId: id, messageId: last.id });
    return done();
  },
  talk: () => {
    // `VOC-UI-2`: voice mode lives over the chat, so the mic is always seen
    // (VXP-3). In a workspace chat `openVoice` steps out to the chat view first.
    // The voice surface says itself what is missing or went wrong.
    void openVoice();
    return done();
  },
  control: async () => {
    // `VC-UI-6`: the bar is a window of its own, with a chat of its own.
    if (!api.inTauri()) return fail("Voice control works in the desktop app.");
    try {
      await api.voiceControlOpen();
    } catch (e) {
      return fail(String(e));
    }
    return done();
  },

  // ---- me ----
  self: (_args, s) => {
    s.openSelf("memory");
    return done();
  },
  autonomy: (_args, s) => {
    s.openSelf("autonomy");
    return done();
  },
  ways: (_args, s) => {
    s.openSelf("ways");
    return done();
  },

  remember: async (args, s) => {
    const text = args.trim();
    if (!text) return { kind: "needsArg" };
    if (!api.inTauri()) return fail("I can only keep notes in the desktop app.");
    const saved = await api.rememberFact(activeId(s), text);
    // `INT-1`: a reminder for a time is the schedule's. Nothing was saved; the task
    // form opens with the words in it, as for a schedule I proposed.
    if (saved.outcome === "schedule") {
      const id = activeId(s);
      const conv = s.conversations.find((c) => c.id === id);
      useAppStore.setState({
        taskDraft: proposedDraft(conv?.title ?? "New task", id ?? "", saved.other ?? undefined, saved.description),
      });
      s.setView("tasks");
      return done(`opened a task for “${saved.description}”`);
    }
    if (saved.outcome === "reminder") {
      useAppStore.setState({
        memoryToast: {
          op: "remind",
          name: saved.name,
          description: `${saved.description}, when ${saved.other ?? "it comes up"}`,
          collection: "facts",
          undoToken: "",
        },
      });
      void s.refreshSelf();
      return done(`will remind you about “${saved.description}”`);
    }
    // The same toast, and the same Undo, as a fact I saved myself (`MEM-UI-3`).
    // `BLF-2`: when it replaced or disputed an older note, the toast says so and
    // its Undo puts the older note back (`other` rides in `undoToken`).
    const op =
      saved.outcome === "replaced"
        ? "replace"
        : saved.outcome === "contested"
          ? "contest"
          : saved.outcome === "merged"
            ? "merge"
            : "save";
    useAppStore.setState({
      memoryToast: {
        op,
        name: saved.name,
        description: saved.description,
        collection: "facts",
        undoToken: op === "replace" || op === "contest" ? (saved.other ?? "") : "",
      },
    });
    await s.refreshMemoryContext();
    s.noteGlobalFactChange();
    void s.maybeOfferEmbed();
    return done(`remembered “${saved.description}”`);
  },
  forget: async (args, s) => {
    const typed = args.trim();
    if (!typed) return { kind: "needsArg" };
    if (!api.inTauri()) return fail("I can only forget notes in the desktop app.");
    const facts = await api.listMemoryFacts();
    const exact = facts.find((f) => f.name.toLowerCase() === typed.toLowerCase());
    const matches = exact
      ? [exact]
      : ranked(facts, (f) => `${f.name} ${f.description}`, typed.toLowerCase().split(/\s+/).filter(Boolean), 5);
    if (matches.length === 0) return fail(`I don't know anything like "${typed}".`);
    if (matches.length > 1) return fail("That fits more than one thing I know. Pick one from the list.");
    const fact = matches[0];
    const token = await api.forgetMemoryFact(fact.name);
    useAppStore.setState({
      memoryToast: {
        op: "forget",
        name: fact.name,
        description: fact.description,
        collection: "facts",
        undoToken: token,
      },
    });
    await s.refreshMemoryContext();
    return done(`forgot “${fact.description || fact.name}”`);
  },
  always: async (args, s) => {
    const text = args.trim();
    if (!text) return { kind: "needsArg" };
    if (!api.inTauri()) return fail("I can only keep standing instructions in the desktop app.");
    // `UCM-7`: the user owns the soul, so this is a write, not a proposal. The
    // text it replaces rides on the toast so Undo can put it back exactly.
    const prior = (await api.getMemoryContext()).soul;
    const next = `${prior.trimEnd()}${prior.trim() ? "\n" : ""}- ${text}`;
    await api.setSoul(next);
    useAppStore.setState({
      memoryToast: {
        op: "always",
        name: "standing instructions",
        description: text,
        collection: "facts",
        undoToken: prior,
      },
    });
    await s.refreshMemoryContext();
    return done(`I'll always: ${text}`);
  },
  reflect: (_args, s) => {
    const id = activeId(s);
    if (!id) return fail("Start a conversation first.");
    // Thinking back is a couple of model calls. The rail's mark shows it going
    // (`PRES-2`), so the composer is not held up waiting for it.
    void s.reflectConversation(id);
    return done("thought back over this conversation");
  },
  checkup: (_args, s) => {
    if (!api.inTauri()) return fail("I can only check myself in the desktop app.");
    // Traced by `runCheckup` itself: its result is a card, persisted in the note.
    void s.runCheckup();
    return done();
  },
  tidy: async (_args, s) => {
    if (!api.inTauri()) return fail("I can only tidy my notes in the desktop app.");
    if (tidying) return fail("I'm already tidying.");
    tidying = true;
    try {
      // A real model call, routed like a chat turn. Nothing is applied: what I
      // propose waits on the Self panel for a yes.
      await api.consolidateMemory(cloudTarget());
      await s.refreshChangeProposals();
    } finally {
      tidying = false;
    }
    s.openSelf("memory");
    return done("tidied up my memory");
  },

  // ---- modes and persona ----
  workspace: (args, s) => {
    const want = onOff(args);
    if (want === "bad") return fail("Say on or off.");
    // `EXP-3`: while the experiment is off, turning it on is a pointer to where
    // that is done. Off still works: nothing here ever traps someone in the mode.
    if (want !== false && !s.workspaceMode && !workspaceAvailable(s)) {
      return {
        kind: "confirm",
        title: "Workspace is an experiment",
        body: "Turn it on in Settings → Experiments.",
        confirmLabel: "Open Experiments",
        run: async () => {
          s.setView("experiments");
        },
      };
    }
    // The mode can be on with the message stream showing. Asking for the
    // workspace then brings the canvas back rather than switching the mode off.
    if (s.workspaceMode && !s.workspaceShown && want !== false) {
      s.setWorkspaceShown(true);
      return done("opened the Workspace");
    }
    const next = want === null ? !s.workspaceMode : want;
    // Turning it on turns tools on too: Workspace needs `render_ui`.
    s.setWorkspaceMode(next);
    return done(next ? "turned Workspace mode on" : "turned Workspace mode off");
  },
  tools: (args, s) => {
    const want = onOff(args);
    if (want === null) return { kind: "needsArg" };
    if (want === "bad") return fail("Say on or off.");
    if (!want && s.workspaceMode) return fail("Workspace mode needs my tools. Turn it off first.");
    s.setToolsEnabled(want);
    return done(want ? "let me use my tools" : "took my tools away");
  },
  focus: (args, s) => {
    // The stream shows the messages and nothing around them. How the chat is read,
    // not how it works, so it is on screen for every chat and leaves no note behind.
    const want = onOff(args);
    if (want === "bad") return fail("Say on or off.");
    s.setFocusMode(want === null ? !s.focusMode : want);
    return done();
  },
  external: async (args, s) => {
    // `CLI-UI-6`: this chat only. The agent apps stay set up; this chat stops
    // handing work to them.
    const id = activeId(s);
    if (!id) return fail("Start a conversation first.");
    const want = onOff(args);
    if (want === null) return { kind: "needsArg" };
    if (want === "bad") return fail("Say on or off.");
    await s.setEnginesOff(id, !want);
    return done(want ? "let me hand work to external agents again" : "stopped handing work to external agents in this chat");
  },
  desktop: async (args, s) => {
    // `CU-5`: this chat only. The first time I touch an app I still ask.
    const id = activeId(s);
    if (!id) return fail("Start a conversation first.");
    const want = onOff(args);
    if (want === null) return { kind: "needsArg" };
    if (want === "bad") return fail("Say on or off.");
    await s.setDesktopOn(id, want);
    return done(want ? "may use the apps on your desktop in this chat" : "stopped using your desktop in this chat");
  },
  lead: async (args, s) => {
    // `TEAM-2`: `/lead mira` hands this chat to Mira; `/lead mira fix the intro` lets Mira
    // lead that message alone and leaves the chat as it was. `/lead poiesis` and the old
    // `/persona none` hand it back to Poiesis.
    const id = activeId(s);
    if (!id) return fail("Start a conversation first.");
    const typed = args.trim();
    if (!typed) return { kind: "needsArg" };
    const conv = s.conversations.find((c) => c.id === id);
    if (typed.startsWith("@")) {
      if (typed === "@manage") {
        s.openPersonas();
      } else if (typed === "@project" && conv?.leader && conv.projectId) {
        await api.setLeaderDefault(`project:${conv.projectId}`, conv.leader);
      } else {
        return fail("That does not apply here.");
      }
      return done();
    }
    const hit = matchLeader(s, typed);
    if (!hit) return fail(`I don't know anyone called "${typed.split(/\s+/)[0]}".`);
    if (hit.rest) {
      // A team works on a task with its members and their chats, which one message cannot lend.
      if (hit.leader.startsWith("team:")) return fail(`${hit.name} leads a whole chat. Use /lead ${hit.name}, then write the task.`);
      s.setTurnModifier({ leader: hit.leader });
      return { kind: "modifier", send: hit.rest };
    }
    const before = conv?.leader ?? (conv?.personaId ? `persona:${conv.personaId}` : "poiesis");
    await s.setConversationLeader(id, hit.leader);
    // `TEAM-3`: handing a chat that has begun to someone else is said in the chat, one plain
    // line. In a chat with nothing in it there is nothing to hand over.
    const handover = !!conv?.messages.length && before !== hit.leader;
    return done(handover ? `${hit.name} leads this chat from here.` : `${hit.name} leads this chat`);
  },
  ask: (args, s) => {
    // `TEAM-17`: `/ask kai is the copy fine?` speaks to Kai with that message alone; `/ask kai` makes
    // the next message Kai's. The team keeps leading either way.
    const id = activeId(s);
    if (!id) return fail("Start a conversation first.");
    const typed = args.trim();
    if (!typed) return { kind: "needsArg" };
    const team = ledTeamOf(s);
    if (!team) return fail("No team leads this chat. Use /lead to pick one.");
    const members = addressableMembers(team, s.personas);
    // `TEAM-23`: a member the person has no line to is what Poiesis offers to draw one for, after three chats.
    const unreachable = matchMember(membersWithoutLine(team, s.personas), typed);
    if (unreachable && !matchMember(members, typed)) {
      void api.teamAsked(id, unreachable.member.role);
      return fail(`You have no line to ${unreachable.member.name} in ${team.name}. Draw one in Personas & teams.`);
    }
    if (members.length === 0) return fail(`You have no line to speak to anyone in ${team.name} but the coordinator. Draw one in Personas & teams.`);
    const hit = matchMember(members, typed);
    if (!hit) return fail(`I don't know anyone called "${typed.split(/\s+/)[0]}" in ${team.name} that you can speak to.`);
    s.setTurnModifier({ addressed: hit.member.role });
    return hit.rest ? { kind: "modifier", send: hit.rest } : done(`your next message goes to ${hit.member.name}`);
  },
  model: async (args, s) => {
    const typed = args.trim();
    if (!typed) return { kind: "needsArg" };
    // `PICK-6`: let Auto choose for this chat, from the next message. Not when it cannot:
    // every message would then go to the default with the wrong reason.
    if (typed.toLowerCase() === "auto" && s.activeConversationId) {
      const ready = api.inTauri() ? await api.modelPickReady().catch(() => "none" as const) : "ready";
      const blocked = autoBlocked(autoChoices(s.models, s.libraryModels, s.modelPrefs), ready);
      if (blocked) return fail(`Auto can't choose here. ${blocked}`);
      void s.setConversationModel(s.activeConversationId, AUTO_ID);
      return done("Auto chooses with your next message");
    }
    const model = findByName(s.models.filter(isChatModel), typed);
    if (!model) return fail(`I don't have a model called "${typed}".`);
    s.pickModel(model.id);
    return done(`switched to ${model.name}`);
  },

  // ---- agents and time ----
  agents: (_args, s) => {
    s.setDockView("agents");
    s.setDockOpen(true);
    return done();
  },
  schedule: (args, s) => {
    const id = activeId(s);
    if (!id) return fail("Start a conversation first.");
    const task = args.trim();
    if (!task) {
      s.scheduleConversation(id);
      return done();
    }
    // `UCM-8`: with words, open Tasks with a draft that already says them.
    // Nothing is scheduled until the user presses Save.
    const conv = s.conversations.find((c) => c.id === id);
    useAppStore.setState({ taskDraft: scheduleDraft(conv?.title ?? "New task", id, task) });
    s.setView("tasks");
    return done();
  },

  // ---- create ----
  image: (args, s) => createCommand("image", args, s),
  video: (args, s) => createCommand("video", args, s),

  // ---- work ----
  goal: (args, s) => {
    // `WRK-12`: a goal is Mission Command with its one criterion. You set the goal and
    // what done means; the run finds the way, and its answer is held to that at the end
    // by someone who never saw the path. `/goal x until y` is `/style mission command x`
    // with `y` already agreed.
    const id = activeId(s);
    if (!id) return fail("Start a conversation first.");
    const parsed = parseGoalArgs(args);
    if (parsed === null) {
      return {
        kind: "needsArg",
        message: "Say what you want and when it is done, like /goal fix the build until npm test exits 0.",
      };
    }
    if (parsed === "stop") {
      if (!busyIn(s, id)) return fail("I'm not working toward a goal here.");
      s.stopGenerating();
      return done("stopped working toward the goal");
    }
    if (busyIn(s, id)) return fail("I'm busy right now");
    s.setTurnModifier({ style: "mission-command", criteria: [parsed.until] });
    return { kind: "modifier", send: parsed.text };
  },
  changes: (_args, s) => {
    s.setDockView("changes");
    s.setDockOpen(true);
    return done();
  },
  undo: (args, s) => {
    const id = activeId(s);
    if (!id) return fail("Start a conversation first.");
    const files = s.changeSets[id]?.files ?? [];
    const typed = args.trim();
    const target = typed
      ? files.find((f) => f.path.toLowerCase().endsWith(typed.toLowerCase()))
      : undefined;
    if (typed && !target) return fail(`I didn't change a file called "${typed}".`);
    const n = target ? 1 : files.length;
    return {
      kind: "confirm",
      title: target
        ? `Take back my changes to ${target.path.split(/[\\/]/).pop()}?`
        : `Take back my changes to ${n} file${n === 1 ? "" : "s"}?`,
      body: "The files go back to how they were before I touched them.",
      confirmLabel: "Take back",
      run: async () => {
        try {
          await s.undoChanges(id, target?.path);
        } catch (e) {
          return fail(String(e));
        }
        return done(target ? "took back my changes to one file" : "took back my file changes");
      },
    };
  },
  keep: async (_args, s) => {
    const id = activeId(s);
    if (!id) return fail("Start a conversation first.");
    await s.keepChanges(id);
    return done("kept my file changes");
  },
  permissions: (_args, s) => {
    s.setView("settings");
    return done();
  },

  // ---- inspect ----
  usage: (_args, s) => {
    s.openUsage(activeId(s));
    return done();
  },
  activity: (_args, s) => {
    s.setView("activity");
    return done();
  },
  apps: (_args, s) => {
    s.setView("apps");
    return done();
  },
  // `CA-UI-7`: sign in to an app from the menu. The sign-in opens in the browser;
  // the toast says when it is done. Asking me to connect one in a message does the
  // same thing through a card in the chat.
  connect: async (args, s) => {
    const { head, tail } = splitFirst(args);
    const app = appSlug(head);
    if (!head) return { kind: "needsArg" };
    if (!app) return fail(`I don't know an app called ${head}. Browse the apps under Apps.`);
    try {
      const status = await api.composioStatus();
      if (!status.configured) {
        s.setView("apps");
        return fail("Add your Composio key under Apps first, then I can connect apps.");
      }
      // A Connect key has no labels: anything typed after the app is ignored.
      const account = await api.composioConnect(app.slug, status.mode === "connect" ? undefined : tail || undefined);
      void s.refreshApps();
      if (account.status === "ACTIVE") return done(`${account.app_name || app.name} is connected already`);
      watchSignIn(account);
      return done(`opened ${account.app_name || app.name}'s sign-in in your browser`);
    } catch (e) {
      return fail(String(e).replace(/^Error:\s*/, ""));
    }
  },
  help: () => ({ kind: "help" }),
};

/** `claude-code fix the tests` → the agent named first, and the task after it.
 * A first word that is no agent's name is part of the task. */
export function splitLead(
  args: string,
  targets: api.DelegateTarget[]
): { agent: api.DelegateTarget | null; task: string } {
  const text = args.trim();
  const m = /^(\S+)(?:\s+([\s\S]*))?$/.exec(text);
  const agent = m ? targets.find((t) => t.slug === m[1].toLowerCase()) : undefined;
  return agent && m ? { agent, task: (m[2] ?? "").trim() } : { agent: null, task: text };
}

/** `cc-1a2b3c4d fix the tests` → the session its first word picks, and the task after it.
 * The first word is a token or it is nothing: `session` is `null` for anything else. */
export function splitOutside(
  args: string,
  sessions: api.OutsideSession[]
): { session: api.OutsideSession | null; task: string } {
  const text = args.trim();
  const m = /^(\S+)(?:\s+([\s\S]*))?$/.exec(text);
  const session = m ? sessions.find((o) => o.token === m[1].toLowerCase()) : undefined;
  return session && m ? { session, task: (m[2] ?? "").trim() } : { session: null, task: text };
}

/** The message a skill command goes out as: just the words after it, or
 * `Run /name` when there are none. The skill body itself is loaded by the
 * backend before the first token, from `skill` and `skillArgs`. */
async function skillSend(cmd: ParsedCommand, s: AppState): Promise<CommandResult> {
  const args = cmd.args.trim();
  if (cmd.spec.args.required && !args) return { kind: "needsArg" };
  // `/delegate [agent] task`: a first word that names an agent here chooses it.
  if (cmd.spec.args.lead === "agents") {
    const { agent, task } = splitLead(args, await s.loadDelegateTargets());
    if (agent) {
      if (agent.disabled_reason) return fail(`${agent.name} can't take this: ${agent.disabled_reason.toLowerCase()}.`);
      if (!task) return { kind: "needsArg", message: `What should ${agent.name} do?`, keep: agent.slug };
      return { kind: "send", text: task, skill: cmd.name, skillArgs: task, delegateTo: agent.slug };
    }
  }
  // `/resume [session] task`: the first word must be a session of this folder. It goes
  // out as `/delegate` to that session's agent, which continues the session (`XA-13`).
  if (cmd.spec.args.lead === "outside") {
    const { session, task } = splitOutside(args, await s.loadOutsideSessions());
    if (!session) return fail("I don't know that session. Type /resume and pick one from the list.");
    if (!task) return { kind: "needsArg", message: `What should ${session.name} do next in "${session.title}"?`, keep: session.token };
    // The agent may have been switched off or have hit its limit since the list was read.
    const target = (await s.loadDelegateTargets()).find((t) => t.slug === session.agent);
    if (target?.disabled_reason) return fail(`${target.name} can't take this: ${target.disabled_reason.toLowerCase()}.`);
    return { kind: "send", text: task, skill: "delegate", skillArgs: task, delegateTo: session.agent, resumeSession: session.session_id };
  }
  return {
    kind: "send",
    text: args || `Run /${cmd.name}`,
    skill: cmd.name,
    skillArgs: args || undefined,
  };
}

/** A connector's prompt: the server builds the text, with what was typed filled
 * in, and it goes out as the user's message. A server that cannot is said, not
 * swallowed. */
async function mcpSend(cmd: ParsedCommand): Promise<CommandResult> {
  const prompt = cmd.spec.prompt;
  if (!prompt) return fail(`I don't know how to run /${cmd.name} yet.`);
  const { values, missing } = parsePromptArgs(cmd.args, prompt.arguments);
  if (missing.length) {
    return { kind: "needsArg", message: `${cmd.name} needs ${missing.join(", ")}.` };
  }
  try {
    return { kind: "send", text: await api.getMcpPrompt(prompt.connector_id, prompt.name, values) };
  } catch (e) {
    return fail(`${prompt.connector_name} couldn't give me that prompt: ${String(e)}`);
  }
}

/** `/image` and `/video`: pin the intent (the existing chip), or with a prompt
 * make it straight away on the first model for that kind. */
function createCommand(kind: "image" | "video", args: string, s: AppState): CommandResult {
  const prompt = args.trim();
  if (!prompt) {
    useAppStore.setState({ composerPin: { intent: kind, nonce: Date.now() } });
    return done();
  }
  const candidates = s.models.filter((m) => m.modality === kind);
  const model = candidates.find((m) => m.provenance === "local") ?? candidates[0];
  if (!model) return fail(`I don't have a ${kind} model yet.`);
  void s.createMedia({ prompt, modelId: model.id });
  return done();
}

/** Run one parsed command. Skill commands are not handled here: they send a
 * message, which `useCommandInput` does with the result. */
export async function runCommand(cmd: ParsedCommand, s: AppState): Promise<CommandResult> {
  if (cmd.spec.disabledReason) return fail(cmd.spec.disabledReason);
  // `SKC-2`: a skill command sends a message with that skill preloaded, so the
  // model is not trusted to call `skill` itself.
  if (cmd.spec.source === "mcp") return mcpSend(cmd);
  if (cmd.spec.kind === "skill") return skillSend(cmd, s);
  const handler = HANDLERS[cmd.name];
  if (!handler) return fail(`I don't know how to run /${cmd.name} yet.`);
  try {
    return await handler(cmd.args, s);
  } catch (e) {
    return fail(String(e));
  }
}
