// What the voice control bar shows (`VC-UI-2`), as plain data: the events of its turn are folded
// into `Work`, and `barView` turns everything the bar knows into two lines and their buttons.

import type { AgentEvent, Decision, PermissionRequest } from "../lib/api";
import { capabilityChoices } from "../lib/permissionChoices";
import type { VoiceFloor } from "../lib/voice/voiceStore";

/** A question of the bar's turn that waits: a permission card, or one of the model's own. */
export type Asked =
  | { id: string; request: PermissionRequest }
  | { id: string; runId: string; question: string; options: { label: string }[] };

/** The turn the bar started, as far as the bar shows it. */
export interface Work {
  working: boolean;
  /** The steps that run now, the newest last. */
  steps: { id: string; text: string }[];
  answer: string;
  /** The oldest first. */
  questions: Asked[];
  error: string | null;
  stopped: boolean;
  /** It is a reply of the live model, which has said its own words. */
  live?: boolean;
}

export const AT_REST: Work = { working: false, steps: [], answer: "", questions: [], error: null, stopped: false };

/** Words went out: what the last turn said is over. */
export const started = (): Work => ({ ...AT_REST, working: true });

const without = (work: Work, id: string): Work => ({ ...work, steps: work.steps.filter((s) => s.id !== id) });

const asks = (work: Work, asked: Asked): Work => ({ ...work, questions: [...work.questions, asked] });
const answered = (work: Work, id: string): Work => ({ ...work, questions: work.questions.filter((q) => q.id !== id) });

/** What a helper's events may tell the bar: that it asks something, or no longer does. */
const FROM_HELPERS = ["permission", "question", "permission_gone", "question_gone"];

export function fold(work: Work, event: AgentEvent): Work {
  switch (event.type) {
    case "sub":
      return FROM_HELPERS.includes(event.event.type) ? fold(work, event.event) : work;
    case "turn_saved":
      return started();
    case "step_start":
      return {
        ...work,
        steps: [...work.steps, { id: event.id, text: `${event.verb} ${event.target}`.trim() }],
        // What was said before a step led up to it. The answer is what comes after the last one.
        answer: "",
      };
    case "step_done":
    case "step_error":
      return without(work, event.id);
    case "token":
      return { ...work, answer: work.answer + event.text };
    case "permission":
      return asks(work, { id: event.request.id, request: event.request });
    case "question":
      return asks(work, { id: event.id, runId: event.run_id, question: event.question, options: event.options });
    case "permission_gone":
    case "question_gone":
      return answered(work, event.id);
    case "cancelled":
      return { ...work, stopped: true };
    case "error":
      return { ...work, error: event.message };
    case "turn_finalized":
      return { ...work, working: false, steps: [], questions: [] };
    default:
      return work;
  }
}

/** Something the person has to put right first. */
export interface Trouble {
  kind: "no-model" | "tier" | "other";
  text: string;
}

export type Hearing = { kind: "missing"; size: string } | { kind: "downloading"; percent: number | null } | null;

export interface BarFacts {
  floor: VoiceFloor;
  muted: boolean;
  /** The person's words. */
  user: string;
  work: Work;
  trouble: Trouble | null;
  hearing: Hearing;
  /** The mic or the hearing failed: there is nothing to listen with. */
  deaf: string | null;
  /** The bar was asked to close while I work. */
  closing: boolean;
  /** A line beside the buttons of the open question. */
  note: string | null;
  /** The live model listens (`true`), or could not go on (`false`). */
  live?: boolean | null;
  /** What the live model answers while a job runs. */
  liveText?: string;
  /** The bar shows what a phone does: its name and what was said to it (`VC-UI-12`). */
  from?: { label: string; said: string } | null;
}

export type Action =
  | "download"
  | "models"
  | "voice"
  | "poiesis"
  | "retry"
  | "stop-and-close"
  | "keep-going"
  | { permission: string; decision: Decision }
  | { question: string; runId: string; choice: string };

export interface Button {
  label: string;
  action: Action;
  primary: boolean;
}

export interface BarView {
  /** A question takes the place of both lines. */
  question: string | null;
  line1: { text: string; quiet: boolean };
  line2: { text: string; tone: "working" | "answer" | "error" | "quiet" };
  actions: Button[];
  note: string | null;
  stop: boolean;
}

/** What the model answers to words that were not meant for it (`CONTROL_GUIDANCE`). */
const NOT_FOR_ME = /^\(not for me\)\.?$/i;

/** The cards the bar can answer itself (`VC-6`). Every other one is answered in Poiesis. */
const BAR_KINDS = ["desktop", "desktop-on", "takeover", "step", "open-app"];

/** A spoken yes does not answer this one (`D2`). */
export const CLICK_PLEASE = "Click the button, please. I don't take a spoken yes for this.";

/** The finished answer, when it is one to say out loud (`VC-UI-3`). */
export function spokenAnswer(work: Work): string | null {
  const text = work.answer.replace(/\s+/g, " ").trim();
  return work.working || work.stopped || work.error || work.live || !text || NOT_FOR_ME.test(text) ? null : text;
}

const button = (label: string, action: Action, primary = true): Button => ({ label, action, primary });

/** The question that takes both lines, and its buttons. */
function question(asked: Asked, note: string | null): Pick<BarView, "question" | "actions" | "note"> {
  if (!("request" in asked)) {
    const actions = asked.options
      .slice(0, 3)
      .map((o, i) => button(o.label, { question: asked.id, runId: asked.runId, choice: o.label }, i === 0));
    return { question: asked.question, actions, note: null };
  }
  const { summary, capability, path, tool } = asked.request;
  if (!capability || !BAR_KINDS.includes(capability)) {
    return { question: "I have a question in Poiesis.", actions: [button("Open Poiesis", "poiesis")], note: null };
  }
  const actions = capabilityChoices(capability, path, tool).map((c) =>
    button(c.label, { permission: asked.id, decision: c.decision }, !!c.primary)
  );
  return { question: summary, actions, note };
}

/** My answer as plain text on one or two lines. */
function said(answer: string): string {
  const text = answer.replace(/\s+/g, " ").trim();
  return NOT_FOR_ME.test(text) ? "I took that as not for me." : text;
}

function firstLine(f: BarFacts): BarView["line1"] {
  if (f.floor === "off" || f.floor === "starting") return { text: "Getting ready", quiet: true };
  if (f.muted) return { text: "Mic is off", quiet: true };
  if (f.user) return { text: f.user, quiet: false };
  return { text: f.live ? "Live with Gemini. Say what you want." : "Listening. Say what you want.", quiet: true };
}

function secondLine({ work, live, liveText }: BarFacts): BarView["line2"] {
  if (live === false && !work.working && !work.answer && !work.error && !work.stopped) {
    return { text: "Live is not available. I am listening on this computer.", tone: "quiet" };
  }
  if (work.error) return { text: work.error, tone: "error" };
  if (work.stopped) return { text: "Stopped.", tone: "quiet" };
  if (work.working) {
    // They asked it something: its answer comes before the step I am at.
    if (liveText) return { text: said(liveText), tone: "answer" };
    const step = work.steps[work.steps.length - 1];
    if (step) return { text: step.text, tone: "working" };
    const answer = said(work.answer);
    return answer ? { text: answer, tone: "answer" } : { text: "Thinking", tone: "working" };
  }
  return { text: said(work.answer), tone: "answer" };
}

/** A phone has the session. There is no mic here, and its questions are answered on the phone. */
function phoneView(f: BarFacts, from: { label: string; said: string }): BarView {
  const stop: BarView = {
    question: null,
    line1: { text: from.said ? `From ${from.label}: ${from.said}` : `From ${from.label}`, quiet: !from.said },
    line2: f.work.questions.length > 0 ? { text: `Asking on ${from.label}.`, tone: "quiet" } : secondLine(f),
    actions: [],
    note: null,
    stop: f.work.working,
  };
  if (!f.closing || !f.work.working) return stop;
  return {
    ...stop,
    question: "Stop what I am doing?",
    actions: [button("Stop and close", "stop-and-close"), button("Keep going", "keep-going", false)],
    stop: false,
  };
}

export function barView(f: BarFacts): BarView {
  if (f.from) return phoneView(f, f.from);
  const view: BarView = {
    question: null,
    line1: firstLine(f),
    line2: secondLine(f),
    actions: [],
    note: null,
    stop: f.work.working,
  };
  if (f.closing && f.work.working) {
    return {
      ...view,
      question: "Stop what I am doing?",
      actions: [button("Stop and close", "stop-and-close"), button("Keep going", "keep-going", false)],
      stop: false,
    };
  }
  if (f.work.questions.length > 0) return { ...view, ...question(f.work.questions[0], f.note) };
  if (f.hearing?.kind === "missing") {
    const size = f.hearing.size ? ` (${f.hearing.size.replace(/^About/, "about")})` : "";
    return { ...view, question: `I need my hearing first${size}.`, actions: [button("Download", "download")] };
  }
  if (f.hearing?.kind === "downloading") {
    const percent = f.hearing.percent === null ? "" : ` ${f.hearing.percent}%`;
    return { ...view, line1: { text: "Getting my hearing", quiet: true }, line2: { text: `Downloading${percent}`, tone: "quiet" } };
  }
  if (f.deaf) {
    return { ...view, question: f.deaf, actions: [button("Try again", "retry")] };
  }
  if (f.trouble) {
    // A missing default is set in Models, a model for voice control alone on the Voice page.
    const fix =
      f.trouble.kind === "no-model"
        ? button("Open Models", "models")
        : f.trouble.kind === "tier"
          ? button("Pick another", "voice")
          : null;
    // With a button it takes the room of a question, unless I work. A plain line keeps the words above it.
    if (fix && !f.work.working) return { ...view, question: f.trouble.text, actions: [fix] };
    return { ...view, line2: { text: f.trouble.text, tone: "error" } };
  }
  return view;
}
