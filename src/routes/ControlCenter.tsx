import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type MouseEvent, type RefObject } from "react";
import { convertFileSrc } from "@tauri-apps/api/core";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import * as api from "../lib/api";
import { stillWorking } from "../lib/api";
import { boardIds, groupOf, type BoardGroup } from "../lib/board";
import { chatNow, chatSince, chatState, planWaits } from "../lib/chatState";
import { leaderName } from "../lib/commands";
import { agentLogoUrl, planWhen } from "../lib/engines";
import { leaderOf } from "../lib/leaders";
import { clockText, stepTime, stepWords } from "../lib/liveWords";
import { openQuestions } from "../lib/runs";
import { useAppStore, type AppState } from "../lib/store";
import { shortTime } from "../lib/time";
import type { AgentStep, Conversation } from "../lib/types";
import AppLogo from "../components/Apps/AppLogo";
import { StoppedNote } from "../components/Conversation/AgentRun";
import QuestionCard from "../components/Conversation/QuestionCard";
import RunText from "../components/Conversation/RunText";
import PersonaGlyph, { PoiesisGlyph, TeamGlyph } from "../components/Personas/PersonaGlyph";
import { CheckIcon, PlusIcon, SendIcon } from "../components/Icons/Icons";
import PoiesisMark from "../components/Mark/PoiesisMark";
import { ChatSlot } from "../components/Rail/ChatState";
import { PermissionPrompt } from "../components/SidePanel/PermissionPanel";
import Ticker from "../components/Ticker/Ticker";
import { WaitingEntry } from "../components/Waiting/WaitingDialog";
import ChangesPanel from "../components/Workbench/ChangesPanel";
import { ArtifactPreview, kindGroup } from "./Library";
import "./ControlCenter.css";

const GROUPS: { id: BoardGroup; title: string }[] = [
  { id: "needs", title: "Needs an answer" },
  { id: "review", title: "Ready to review" },
  { id: "working", title: "Working" },
];
const NEXT_MS = 7 * 24 * 3600 * 1000;
const NEXT_MOST = 3;
/** How often the saved facts are read again while something works. */
const AGAIN_MS = 5000;
const STEPS_SHOWN = 6;

// The page draws again with every word any session writes. What does not change with it is
// not worked out again.
const Answer = memo(RunText);
const Preview = memo(ArtifactPreview);
const Changes = memo(ChangesPanel);

const folderName = (path: string) => path.split(/[\\/]/).filter(Boolean).pop() ?? path;
const costText = (usd: number) => (usd < 0.01 ? "under $0.01" : `$${usd.toFixed(2)}`);
const count = (n: number, one: string) => `${n}\u00a0${one}${n === 1 ? "" : "s"}`;
/** Whole minutes once there are any: seconds say nothing about a job of an hour. */
const roughTime = (ms: number) => stepTime(ms).replace(/m \d+s$/, "m");
/** More steps than this are one line, not one segment each. */
const SEGMENTS = 14;

type Cards = Record<BoardGroup, Conversation[]>;

/** The sessions under their headings, newest first. */
function sorted(s: AppState): Cards {
  const out: Cards = { needs: [], review: [], working: [] };
  for (const id of boardIds(s)) {
    const group = groupOf(s, id);
    const conv = group && s.conversations.find((c) => c.id === id);
    if (group && conv) out[group].push(conv);
  }
  for (const list of Object.values(out)) list.sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
  return out;
}

const signature = (cards: Cards) => GROUPS.map((g) => cards[g.id].map((c) => c.id).join(",")).join("|");

/** The run ended with an error. The window only knows this of a run it saw. */
const failedIn = (s: AppState, convId: string) =>
  chatState(s, convId) === "failed" || (chatState(s, convId) === "done-unseen" && s.board[convId]?.stop_reason === "error");

/** The page's clock: by the second while something on it counts, else slowly for "2 min ago". */
function useNow(counting: boolean) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), counting ? 1000 : 30_000);
    return () => clearInterval(timer);
  }, [counting]);
  return now;
}

/**
 * The list moves the way a hand would move it. Cards that change place glide there, a new one
 * rises in, and the one frame around the chosen card glides to the next. What leaves is gone at
 * once. The time comes from the tokens, so reduced motion makes all of it instant.
 */
function useListMotion(list: RefObject<HTMLDivElement | null>, frame: RefObject<HTMLDivElement | null>, order: string, open: string | null) {
  const places = useRef<Map<string, number> | null>(null);

  const settle = useCallback(() => {
    const cards = [...(list.current?.querySelectorAll<HTMLElement>(".cc-card") ?? [])];
    places.current = new Map(cards.map((el) => [el.dataset.id!, el.offsetTop]));
    const chosen = cards.find((el) => el.dataset.id === open);
    const box = frame.current;
    if (!box) return;
    box.style.opacity = chosen ? "1" : "0";
    if (!chosen) return;
    box.style.transform = `translateY(${chosen.offsetTop}px)`;
    box.style.height = `${chosen.offsetHeight}px`;
  }, [list, frame, open]);

  useLayoutEffect(() => {
    const before = places.current;
    settle();
    const root = list.current;
    if (!before || !root) return;
    const css = getComputedStyle(root);
    const duration = parseFloat(css.getPropertyValue("--dur-slow")) * (css.getPropertyValue("--dur-slow").trim().endsWith("ms") ? 1 : 1000);
    if (!duration) return;
    const easing = css.getPropertyValue("--ease-out").trim() || "ease-out";
    for (const el of root.querySelectorAll<HTMLElement>(".cc-card")) {
      const was = before.get(el.dataset.id!);
      if (was === el.offsetTop) continue;
      const from = was === undefined ? { opacity: 0, transform: "translateY(8px)" } : { transform: `translateY(${was - el.offsetTop}px)` };
      el.animate([from, { transform: "none" }], { duration, easing });
    }
  }, [order, settle, list]);

  // A card grows when something is asked: the frame grows with it.
  useEffect(() => {
    if (typeof ResizeObserver === "undefined" || !list.current) return;
    const seen = new ResizeObserver(settle);
    list.current.querySelectorAll(".cc-card").forEach((el) => seen.observe(el));
    return () => seen.disconnect();
  }, [order, settle, list]);
}

/**
 * `OVR-6`..`OVR-10`: every session that has something for you, and the result of one.
 * It is where an outcome is looked at; the work itself stays in the session.
 */
export default function ControlCenter() {
  const state = useAppStore();
  const refreshBoard = useAppStore((s) => s.refreshBoard);
  const refreshScheduler = useAppStore((s) => s.refreshScheduler);
  const live = sorted(state);
  const key = signature(live);

  useEffect(() => {
    void refreshScheduler();
  }, [refreshScheduler]);

  // Cards do not move while the pointer or the focus is on the list. The focus is asked of the
  // page each time: a focused card that leaves the list sends no blur.
  const listRef = useRef<HTMLDivElement>(null);
  const over = useRef(false);
  const [, setLeft] = useState(0);
  const shownRef = useRef(live);
  const held = over.current || !!listRef.current?.contains(document.activeElement);
  shownRef.current = held ? keepOrder(shownRef.current, live) : live;
  const shown = shownRef.current;
  const groupNow = new Map(GROUPS.flatMap((g) => live[g.id].map((c) => [c.id, g.id] as const)));
  const order = GROUPS.flatMap((g) => shown[g.id].map((c) => c.id));

  const working = live.working.length > 0;
  useEffect(() => {
    void refreshBoard();
    if (!working) return;
    const timer = setInterval(() => void refreshBoard(), AGAIN_MS);
    return () => clearInterval(timer);
  }, [key, working, refreshBoard]);

  const [chosen, setChosen] = useState<string | null>(null);
  const [picked, setPicked] = useState<string[]>([]);
  const [fresh, setFresh] = useState(false);
  const byDefault = live.review[0]?.id ?? live.needs[0]?.id ?? live.working[0]?.id ?? null;
  // A session stays on the right after it left the list, until another is chosen.
  const open = chosen && state.conversations.some((c) => c.id === chosen) ? chosen : byDefault;
  useEffect(() => {
    if (!chosen && byDefault) setChosen(byDefault);
  }, [chosen, byDefault]);

  function choose(id: string) {
    setChosen(id);
    setPicked([]);
    setFresh(false);
  }

  function pick(e: MouseEvent, id: string) {
    if (!e.ctrlKey && !e.metaKey) return choose(id);
    const base = picked.length ? picked : open ? [open] : [];
    const next = base.includes(id) ? base.filter((x) => x !== id) : [...base, id];
    setPicked(next.length > 1 ? next : []);
    if (next.length) setChosen(next[next.length - 1]);
    setFresh(false);
  }

  /** After "Looks good": the next one to look at. */
  function nextAfter(id: string) {
    const rest = [...shown.review, ...shown.needs, ...shown.working].map((c) => c.id);
    const at = rest.indexOf(id);
    const next = rest.slice(at + 1).find((x) => x !== id) ?? rest.find((x) => x !== id) ?? null;
    setChosen(next);
    setPicked([]);
  }

  function onListKey(e: KeyboardEvent<HTMLDivElement>) {
    const target = e.target as HTMLElement;
    if (!target.classList.contains("cc-card")) return;
    if (e.key === "Enter") {
      e.preventDefault();
      choose(target.dataset.id!);
      return;
    }
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    e.preventDefault();
    const at = order.indexOf(target.dataset.id!);
    const id = order[at + (e.key === "ArrowDown" ? 1 : -1)];
    if (id) e.currentTarget.querySelector<HTMLElement>(`[data-id="${quoted(id)}"]`)?.focus();
  }

  const frame = useRef<HTMLDivElement>(null);
  useListMotion(listRef, frame, signature(shown), picked.length || fresh ? null : open);

  const now = useNow(working || live.needs.length > 0);
  const jobs = state.scheduledJobs
    .filter((j) => j.enabled && !j.built_in && j.next_run_at > now && j.next_run_at - now < NEXT_MS)
    .sort((a, b) => a.next_run_at - b.next_run_at)
    .slice(0, NEXT_MOST);
  const conv = open ? state.conversations.find((c) => c.id === open) : undefined;
  const targets = picked.length ? picked.filter((id) => state.conversations.some((c) => c.id === id)) : conv ? [conv.id] : [];

  return (
    <main className="cc-page" aria-label="Control center">
      <div
        className="cc-list"
        ref={listRef}
        onPointerEnter={() => (over.current = true)}
        onPointerLeave={() => {
          over.current = false;
          setLeft((n) => n + 1);
        }}
        onBlur={(e) => !e.currentTarget.contains(e.relatedTarget) && setLeft((n) => n + 1)}
        onKeyDown={onListKey}
      >
        <h1>Control center</h1>
        <div className="cc-frame" ref={frame} aria-hidden="true" />
        {/* With no result on the right either, the line stands there. */}
        {order.length === 0 && conv && !fresh && <p className="cc-none">Nothing to review</p>}
        {GROUPS.map(
          (g) =>
            shown[g.id].length > 0 && (
              <section key={g.id} aria-label={g.title}>
                <h2>
                  {g.title} <span>{shown[g.id].length}</span>
                </h2>
                {shown[g.id].map((c) => (
                  <SessionCard
                    key={c.id}
                    conv={c}
                    group={groupNow.get(c.id) ?? g.id}
                    now={now}
                    selected={picked.length ? picked.includes(c.id) : c.id === open && !fresh}
                    several={picked.length > 0}
                    onPick={(e) => pick(e, c.id)}
                    onSettled={() => c.id === open && nextAfter(c.id)}
                  />
                ))}
              </section>
            )
        )}
        {jobs.length > 0 && (
          <section aria-label="Next">
            <h2>Next</h2>
            <ul className="cc-next">
              {jobs.map((j) => (
                <li key={j.id}>
                  <b>{j.name}</b>
                  <time>{planWhen(j.next_run_at, now)}</time>
                </li>
              ))}
            </ul>
          </section>
        )}
      </div>
      <div className="cc-view">
        <div className="cc-result">
          {conv && !fresh ? (
            <Result key={conv.id} conv={conv} now={now} onSettled={() => nextAfter(conv.id)} />
          ) : (
            <div className="cc-blank">
              <PoiesisMark size={44} />
              <p>{fresh ? "What should be done?" : "Nothing to review"}</p>
              <small>{fresh ? "The new chat works on its own. Its result comes back here." : "What finishes while you are away comes here."}</small>
            </div>
          )}
        </div>
        <Dock targets={targets} fresh={fresh || !conv} canSwitch={!!conv} onSwitch={() => setFresh((f) => !f)} onStarted={choose} />
      </div>
    </main>
  );
}

/** An id inside a quoted selector. `CSS.escape` is not in every test DOM. */
const quoted = (id: string) => id.replace(/["\\]/g, "\\$&");

/** Every card keeps the place it has on screen, even when its state changed; what is new comes
 * at the end of its group, what left is gone. */
function keepOrder(before: Cards, after: Cards): Cards {
  const still = new Map(GROUPS.flatMap((g) => after[g.id].map((c) => [c.id, c] as const)));
  const placed = new Set(GROUPS.flatMap((g) => before[g.id].map((c) => c.id)));
  const out: Cards = { needs: [], review: [], working: [] };
  for (const { id: group } of GROUPS) {
    out[group] = [...before[group].flatMap((c) => still.get(c.id) ?? []), ...after[group].filter((c) => !placed.has(c.id))];
  }
  return out;
}

/** The face and name of who leads a session. */
function Leader({ conv }: { conv: Conversation }) {
  const personas = useAppStore((s) => s.personas);
  const teams = useAppStore((s) => s.teams);
  const leader = leaderOf(conv);
  const name = leaderName({ personas, teams }, leader);
  const persona = personas.find((p) => `persona:${p.id}` === leader);
  const team = teams.find((t) => `team:${t.slug}` === leader);
  return (
    <span className="cc-who-item" title={`Led by ${name}`}>
      {team ? (
        <TeamGlyph coordinator={personas.find((p) => `persona:${p.id}` === team.coordinator)} size={14} />
      ) : persona ? (
        <PersonaGlyph name={persona.name} look={persona.look} size={14} />
      ) : (
        <PoiesisGlyph size={14} />
      )}
      {/* The mark is the name of the usual one. Who else leads is worth a word. */}
      {leader === "poiesis" ? null : name}
    </span>
  );
}

/** A plan as segments that fill, one for each step; the step it is on breathes while it works. */
function PlanMeter({ done, total, live }: { done: number; total: number; live: boolean }) {
  return (
    <div className={`cc-plan ${live ? "live" : ""}`} role="img" aria-label={`${done} of ${total} steps done`}>
      <span className="cc-plan-bar">
        {total <= SEGMENTS ? (
          Array.from({ length: total }, (_, i) => <i key={i} className={i < done ? "done" : i === done ? "next" : ""} />)
        ) : (
          <i className="whole" style={{ "--part": done / total } as CSSProperties} />
        )}
      </span>
      <span className="cc-plan-count">
        {done} of {total}
      </span>
    </div>
  );
}

/** What stands for the time on a card: how long it runs or waits, or when it finished. */
function timeOf(s: AppState, convId: string, group: BoardGroup, now: number): string {
  const card = s.board[convId];
  if (group === "working") {
    const since = chatSince(s, convId);
    return since ? clockText(now - since) : "";
  }
  if (group === "needs") {
    const asked = s.waiting.find((p) => p.session_id === convId)?.created_at;
    const since = asked ?? chatSince(s, convId) ?? (planWaits(s, convId) ? (card?.finished_at ?? null) : null);
    return since ? `waits ${roughTime(now - since)}` : "";
  }
  return card?.finished_at ? shortTime(card.finished_at, now) : "";
}

function SessionCard({
  conv,
  group,
  now,
  selected,
  several,
  onPick,
  onSettled,
}: {
  conv: Conversation;
  group: BoardGroup;
  now: number;
  selected: boolean;
  /** One of several chosen: each has its own frame then. */
  several: boolean;
  onPick: (e: MouseEvent) => void;
  onSettled: () => void;
}) {
  const s = useAppStore();
  const card = s.board[conv.id];
  const failed = group === "review" && failedIn(s, conv.id);
  // A question or a permission says itself in its box; only a waiting plan needs the line.
  const boxed =
    group === "needs" &&
    (s.pendingPermissions.some((p) => s.permissionChats[p.id] === conv.id) ||
      openQuestions(s).some((q) => q.convId === conv.id) ||
      s.waiting.some((p) => p.session_id === conv.id));
  const project = s.projects.find((p) => p.id === conv.projectId)?.name ?? (conv.folderPath ? folderName(conv.folderPath) : null);
  const line =
    group === "review"
      ? failed || card?.stop_reason
        ? `Stopped: ${card?.line || "the answer did not finish"}`
        : (card?.line ?? "")
      : boxed
        ? ""
        : (chatNow(s, conv.id) ?? "");

  const apps = new Map((card?.apps ?? []).map((a) => [a.id, a]));
  for (const r of Object.values(s.subRuns)) {
    const e = r.parentConversationId === conv.id ? r.engine : undefined;
    if (e && !apps.has(e.id)) apps.set(e.id, { id: e.id, name: e.name, logo: e.logo ?? null });
  }

  const facts: string[] = [];
  if (card?.working_ms) facts.push(`Worked\u00a0${roughTime(card.working_ms)}`);
  const plan = card && card.plan_total > 0 && card.plan_done < card.plan_total;
  if (card?.helpers) facts.push(count(card.helpers, "helper"));
  if (card?.made) facts.push(`${card.made}\u00a0made`);
  if (card?.files) facts.push(count(card.files, "file"));
  if (card?.cost_usd != null) facts.push(costText(card.cost_usd));

  const running = group === "working" && chatState(s, conv.id) === "running";
  const stop = (e: MouseEvent) => e.stopPropagation();
  /** The chat's own run, and the helpers it left working, which a chat's Stop lets carry on. */
  function stopAll() {
    s.stopGenerating(conv.id);
    for (const r of Object.values(s.subRuns)) {
      if (r.parentConversationId === conv.id && stillWorking(r.status)) void s.stopSubRun(r.runId);
    }
  }
  return (
    <article
      className={`cc-card ${selected ? "selected" : ""} ${selected && several ? "picked" : ""} ${failed ? "failed" : ""}`}
      data-id={conv.id}
      data-group={group}
      tabIndex={0}
      aria-current={selected || undefined}
      onClick={onPick}
    >
      <div className="cc-card-head">
        <ChatSlot state={chatState(s, conv.id)} />
        <b className="cc-title">
          {conv.title}
          {project && <small>{project}</small>}
        </b>
        <time className="cc-time">{timeOf(s, conv.id, group, now)}</time>
        <span className="cc-hover" onClick={stop}>
          {group === "review" && (
            <button className="btn-text" onClick={() => void s.settleChat(conv.id, !failed).then(onSettled)}>
              {!failed && <CheckIcon size={12} />}
              {failed ? "Close" : "Looks good"}
            </button>
          )}
          {group === "working" && (
            <button className="btn-text" onClick={stopAll}>
              Stop
            </button>
          )}
        </span>
      </div>
      {line && <div className="cc-line">{group === "working" ? <Ticker text={line} live={running} quiet /> : line}</div>}
      {group === "needs" && (
        <div className="cc-asks" onClick={stop}>
          <Asks convId={conv.id} />
        </div>
      )}
      {plan && <PlanMeter done={card.plan_done} total={card.plan_total} live={running} />}
      <p className="cc-who">
        <Leader conv={conv} />
        {card?.model && <span className="cc-who-item" title="Model">{card.model}</span>}
        {[...apps.values()].map((a) => (
          <span className="cc-who-item" key={a.id} title="Agent app">
            <AppLogo slug={a.id} name={a.name} src={agentLogoUrl(a.logo)} />
            {a.name}
          </span>
        ))}
        {facts.length > 0 && <span className="cc-facts">{facts.join(" · ")}</span>}
      </p>
    </article>
  );
}

/** `OVR-8`: what a session asks, answered on its card. */
function Asks({ convId }: { convId: string }) {
  const permissions = useAppStore((s) => s.pendingPermissions);
  const chats = useAppStore((s) => s.permissionChats);
  const waiting = useAppStore((s) => s.waiting);
  const pendingQuestion = useAppStore((s) => s.pendingQuestion);
  const queuedQuestions = useAppStore((s) => s.queuedQuestions);
  const plan = useAppStore((s) => planWaits(s, convId));
  const goAhead = useAppStore((s) => s.goAhead);
  const openSession = useAppStore((s) => s.openSession);
  const [error, setError] = useState<string | null>(null);

  const permission = permissions.find((p) => chats[p.id] === convId);
  const question = openQuestions({ pendingQuestion, queuedQuestions }).find((q) => q.convId === convId);
  const asks = waiting.filter((p) => p.session_id === convId);
  return (
    <>
      {permission && <PermissionPrompt key={permission.id} request={permission} />}
      {question && <QuestionCard key={question.id} q={question} keys={false} />}
      {asks.length > 0 && (
        <ul className="waiting-list">
          {asks.map((p) => (
            <WaitingEntry key={p.id} p={p} />
          ))}
        </ul>
      )}
      {plan && (
        <div className="cc-plan-ask">
          <button className="btn-primary" onClick={() => void goAhead(convId).then(setError)}>
            Go ahead
          </button>
          <button className="btn-text" onClick={() => void openSession(convId)}>
            Read the plan
          </button>
          {error && <p className="cc-error">{error}</p>}
        </div>
      )}
    </>
  );
}

/** The last thing said in a session: from the open messages while it runs, else from the disk. */
function useAnswer(conv: Conversation, stamp: number | null) {
  const messages = conv.messages ?? [];
  const lastOf = <T extends { role: string }>(list: T[], role: string) => [...list].reverse().find((m) => m.role === role);
  const held = messages.length > 0;
  const [saved, setSaved] = useState<api.DbMessage[]>([]);
  useEffect(() => {
    if (held || !api.inTauri()) return;
    let gone = false;
    void api
      .listMessages(conv.id)
      .then((rows) => !gone && setSaved(rows))
      .catch(() => {});
    return () => {
      gone = true;
    };
  }, [conv.id, held, stamp]);
  if (held) {
    const answer = lastOf(messages, "assistant");
    return {
      asked: lastOf(messages, "user")?.text ?? "",
      answer: answer?.text ?? "",
      steps: answer?.streaming ? (answer.steps ?? []) : [],
    };
  }
  return { asked: lastOf(saved, "user")?.content ?? "", answer: lastOf(saved, "assistant")?.content ?? "", steps: [] };
}

/** What a session does now: its last steps, and what each helper is on. */
function Now({ convId, steps }: { convId: string; steps: AgentStep[] }) {
  const s = useAppStore();
  const helpers = Object.values(s.subRuns).filter((r) => r.parentConversationId === convId && stillWorking(r.status));
  const last = steps.slice(-STEPS_SHOWN);
  const words = chatNow(s, convId) ?? "Working";
  return (
    <ol className="cc-steps">
      {last.map((x) => (
        <li key={x.id} className={x.status === "running" ? "on" : ""}>
          <span className={x.status === "running" ? "live-words" : ""}>{stepWords(x)}</span>
        </li>
      ))}
      {helpers.map((r) => (
        <li key={r.runId} className="on">
          <b>{r.engine?.name ?? (r.agent === "general" ? "Helper" : r.agent)}</b>
          <Ticker text={chatNow(s, r.conversationId) ?? "Working"} live quiet />
        </li>
      ))}
      {!helpers.length && !last.some((x) => x.status === "running") && (
        <li className="on">
          <Ticker text={words} live={chatState(s, convId) === "running"} quiet />
        </li>
      )}
    </ol>
  );
}

function Result({ conv, now, onSettled }: { conv: Conversation; now: number; onSettled: () => void }) {
  const state = useAppStore((s) => chatState(s, conv.id));
  const failed = useAppStore((s) => failedIn(s, conv.id));
  const card = useAppStore((s) => s.board[conv.id]);
  const unread = useAppStore((s) => s.unreadIds.includes(conv.id));
  const openSession = useAppStore((s) => s.openSession);
  const settleChat = useAppStore((s) => s.settleChat);
  const refreshChanges = useAppStore((s) => s.refreshChanges);
  const changed = useAppStore((s) => s.changeSets[conv.id]?.files.length ?? 0);
  const storeArtifacts = useAppStore((s) => s.artifacts[conv.id]);
  const busy = state === "running" || state === "held";
  const { asked, answer, steps } = useAnswer(conv, card?.finished_at ?? null);

  const [saved, setSaved] = useState<api.Artifact[]>([]);
  useEffect(() => {
    void refreshChanges(conv.id).catch(() => {});
    if (!api.inTauri()) return;
    let gone = false;
    void api
      .listArtifacts(conv.id)
      .then((rows) => !gone && setSaved(rows))
      .catch(() => {});
    return () => {
      gone = true;
    };
  }, [conv.id, card?.made, card?.files, card?.finished_at, refreshChanges]);
  // What a live run just made is in the store before the disk was asked again.
  const made = useMemo(() => {
    const byId = new Map(saved.map((a) => [a.id, a]));
    for (const a of storeArtifacts ?? []) byId.set(a.id, a);
    return [...byId.values()].sort((a, b) => a.created_at - b.created_at);
  }, [saved, storeArtifacts]);

  const [big, setBig] = useState<string | null>(null);
  const back = useCallback(() => setBig(null), []);
  const opened = made.find((a) => a.id === big);
  const since = useAppStore((s) => chatSince(s, conv.id));

  return (
    <div className="cc-in">
      <header className="cc-head">
        <h2>{conv.title}</h2>
        <button className="btn-secondary" onClick={() => void openSession(conv.id)}>
          Open chat
        </button>
        {!failed && (state === "done-unseen" || (state === "idle" && (unread || changed > 0))) && (
          <button className="btn-primary" onClick={() => void settleChat(conv.id, true).then(onSettled)}>
            <CheckIcon size={13} />
            Looks good
          </button>
        )}
        {failed && (
          <button className="btn-secondary" onClick={() => void settleChat(conv.id, false).then(onSettled)}>
            Close
          </button>
        )}
      </header>
      {(asked || card?.asked) && <p className="cc-asked">{asked || card?.asked}</p>}
      {answer ? (
        <div className="cc-answer">
          <Answer text={answer} streaming={busy} />
        </div>
      ) : (
        !busy && <p className="cc-asked">No answer yet.</p>
      )}
      {card?.stop_reason && !busy && <StoppedNote reason={card.stop_reason} />}
      {card?.check && !busy && (
        <p className={`cc-check ${card.check.ok ? "ok" : "warn"}`}>
          {card.check.ok && <CheckIcon size={12} />}
          {card.check.text}
        </p>
      )}

      {busy && (
        <>
          <h3 className="cc-label">
            Now{since ? <span>{clockText(now - since)}</span> : null}
          </h3>
          <Now convId={conv.id} steps={steps} />
        </>
      )}

      {made.length > 0 && (
        <>
          <h3 className="cc-label">{busy ? "Made so far" : "Made"}</h3>
          {opened ? (
            <Opened artifact={opened} onBack={back} />
          ) : (
            <ul className="cc-made">
              {made.map((a) => (
                <li key={a.id}>
                  <button className="artifact-card cc-art" data-kind={kindGroup(a.kind)} onClick={() => setBig(a.id)}>
                    <span className="artifact-preview" aria-hidden="true">
                      <span className="artifact-sheet">
                        <Preview kind={a.kind} content={a.content} />
                      </span>
                    </span>
                    <span className="cc-art-name">
                      {a.title}
                      {a.by && <small>by {a.by}</small>}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </>
      )}

      {changed > 0 && (
        <>
          <h3 className="cc-label">Changed files</h3>
          <Changes conversationId={conv.id} history={false} tabs={false} />
        </>
      )}
    </div>
  );
}

/** One thing that was made, whole, in place. */
const Opened = memo(function Opened({ artifact, onBack }: { artifact: api.Artifact; onBack: () => void }) {
  const { kind, content, title } = artifact;
  return (
    <div className="cc-open">
      <header>
        <b>{title}</b>
        <button className="btn-text" onClick={onBack}>
          Back
        </button>
      </header>
      <div className="cc-open-body">
        {kind === "image" ? (
          <img src={convertFileSrc(content)} alt={title} />
        ) : kind === "video" ? (
          <video src={convertFileSrc(content)} controls />
        ) : kind === "html" || kind === "svg" ? (
          <iframe title={title} sandbox="" srcDoc={content} />
        ) : kind === "markdown" ? (
          <div className="cc-open-text">
            <ReactMarkdown remarkPlugins={[remarkGfm]}>{content}</ReactMarkdown>
          </div>
        ) : (
          <pre className="cc-open-text">{content}</pre>
        )}
      </div>
    </div>
  );
});

/** `OVR-9`, `OVR-10`: say something to the chosen sessions, or start a new one. */
function Dock({
  targets,
  fresh,
  canSwitch,
  onSwitch,
  onStarted,
}: {
  targets: string[];
  fresh: boolean;
  canSwitch: boolean;
  onSwitch: () => void;
  onStarted: (convId: string) => void;
}) {
  const tellChat = useAppStore((s) => s.tellChat);
  const startFromBoard = useAppStore((s) => s.startFromBoard);
  const conversations = useAppStore((s) => s.conversations);
  const states = useAppStore((s) => targets.map((id) => chatState(s, id)).join(","));
  const [text, setText] = useState("");
  const [note, setNote] = useState<string | null>(null);
  const sending = useRef(false);
  const many = !fresh && targets.length > 1;
  const one = states.split(",")[0];
  const title = conversations.find((c) => c.id === targets[0])?.title ?? "";
  const placeholder = fresh
    ? "What should be done?"
    : many
      ? "Tell all of them the same thing"
      : one === "needs-you"
        ? "Or write your answer"
        : one === "running" || one === "held"
          ? "Tell it something while it works"
          : "What should be different?";

  // What was said about the last choice says nothing about this one.
  useEffect(() => setNote(null), [targets.join(","), fresh]);

  async function send() {
    const body = text.trim();
    // A second Enter while the first is on its way would say it twice.
    if (!body || sending.current) return;
    sending.current = true;
    setNote(null);
    setText("");
    const refused = await deliver(body).catch((e) => String(e));
    sending.current = false;
    if (refused === null) return;
    // Not taken: the words come back, unless new ones are there already.
    setText((now) => now || body);
    setNote(refused);
  }

  /** Null when it was taken. A sentence for what was not, when nobody took it. */
  async function deliver(body: string): Promise<string | null> {
    if (fresh) {
      const { convId, why } = await startFromBoard(body);
      if (!why) onStarted(convId);
      return why;
    }
    const notes: string[] = [];
    let took = 0;
    const each = states.split(",");
    for (const [i, id] of targets.entries()) {
      // An open question is never answered by a message to several chats.
      if (many && each[i] === "needs-you") {
        notes.push("An open question stays open.");
        continue;
      }
      const why = await tellChat(id, body);
      if (why) notes.push(why);
      else took++;
    }
    const said = [...new Set(notes)].join(" ");
    if (!took) return said;
    setNote(said || null);
    return null;
  }

  return (
    <div className="cc-dock">
      <form
        className="cc-box"
        onSubmit={(e) => {
          e.preventDefault();
          void send();
        }}
      >
        <button
          type="button"
          className="cc-to"
          disabled={!canSwitch}
          onClick={onSwitch}
          title={fresh ? "Back to the chosen chat" : "Write to a new chat instead"}
        >
          {fresh && <PlusIcon size={12} />}
          <Ticker text={fresh ? "New chat" : many ? `${targets.length} chats` : title} quiet />
        </button>
        <textarea
          rows={1}
          aria-label="Message"
          placeholder={placeholder}
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key !== "Enter" || e.shiftKey || e.nativeEvent.isComposing) return;
            e.preventDefault();
            void send();
          }}
        />
        <button type="submit" className="cc-send" disabled={!text.trim()} aria-label="Send">
          <SendIcon size={14} />
        </button>
      </form>
      <p className="cc-hint" role="status">
        {note ?? (many ? "Each chat gets this on its own." : "")}
      </p>
    </div>
  );
}
