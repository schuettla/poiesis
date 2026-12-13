/** Auto (`PICK`): the default model setting that gives each new chat one of three
 * models the person chose. Pure rules, so they are tested without the store or an engine.
 * The decision model only says how hard a message is; everything else is here. */
import type { Conversation, Model } from "./types";
import type { ModelEntry, Persona, PickReady } from "./api";
import { availableFavorites, isChatModel, resolveChatModel, type ModelPrefs } from "./modelPrefs";

export type Level = "quick" | "everyday" | "deep";
export type Choices = Record<Level, Model>;

/** A chat's `modelId` when the person asked Auto to choose for it, which a chat nobody
 * touched (`null`) did not. */
export const AUTO_ID = "auto";

export const LEVEL_NAMES: Record<Level, string> = { quick: "Quick", everyday: "Everyday", deep: "Deep" };

export const LEVEL_WHY: Record<Level, string> = {
  quick: "this looks quick",
  everyday: "this looks like everyday work",
  deep: "this looks like hard work",
};

/** The three models. A choice nobody made yet, or whose model is gone, starts from the
 * person's own favorites. `null` when there is no chat model at all. */
export function autoChoices(models: Model[], library: ModelEntry[], prefs: ModelPrefs): Choices | null {
  const chat = (id: string | null) => models.find((m) => m.id === id && isChatModel(m));
  const everyday = chat(resolveChatModel(models, library, prefs).id ?? null);
  if (!everyday) return null;
  const favorites = availableFavorites(models, prefs, "chat").filter(isChatModel);
  const price = (m: Model) => (m.promptPerMtok ?? 0) + (m.outputPerMtok ?? 0);
  const priced = favorites.filter((m) => m.provenance === "cloud" && m.outputPerMtok !== undefined);
  const cheapest = [...priced].sort((a, b) => price(a) - price(b))[0];
  const best = favorites.filter((m) => m.score !== undefined).sort((a, b) => b.score! - a.score!)[0];
  const dearest = [...priced].sort((a, b) => price(b) - price(a))[0];
  return {
    quick: chat(prefs.auto.quick) ?? cheapest ?? everyday,
    everyday,
    deep: chat(prefs.auto.deep) ?? best ?? dearest ?? everyday,
  };
}

/** `PICK-7`: how hard Auto thinks a level is, lowest first. */
export const LEVEL_RANK: Record<Level, number> = { quick: 0, everyday: 1, deep: 2 };

/** `PICK-7`: the effort Auto's level asks for. Everyday leaves the person's own setting. */
export const LEVEL_EFFORT: Record<Level, string | null> = { quick: "low", everyday: null, deep: "high" };

/** The level Auto gave this chat: the newest pick or offer taken whose model the chat is
 * on now. `null` for a chat whose model was picked by hand, or not yet chosen. */
export function chatLevel(conv: Conversation | undefined): Level | null {
  if (!conv?.modelId) return null;
  for (const m of [...conv.messages].reverse()) {
    if (m.autoOffer?.taken && m.autoOffer.modelId === conv.modelId) return m.autoOffer.level;
    if (m.autoPick && m.autoPick.modelId === conv.modelId) return m.autoPick.level;
  }
  return null;
}

/** `PICK-7`: the stronger model to offer for a later message read at `level`, or `null`:
 * not harder than the chat's level, already on it, or offered in this chat before. */
export function strongerOffer(conv: Conversation, choices: Choices, level: Level): Model | null {
  const now = chatLevel(conv);
  if (!now || LEVEL_RANK[level] <= LEVEL_RANK[now]) return null;
  const model = choices[level];
  if (model.id === conv.modelId || conv.messages.some((m) => m.autoOffer?.modelId === model.id)) return null;
  return model;
}

/** Why Auto cannot be chosen, or `null` when it can. */
export function autoBlocked(choices: Choices | null, ready: PickReady): string | null {
  if (ready === "none") return "Needs a decision model.";
  if (ready === "slow") return "Your decision model can't use the graphics card here, so it never answers in time. A cloud one works.";
  if (!choices || new Set([choices.quick.id, choices.everyday.id, choices.deep.id]).size < 2) {
    return "Choose at least two different models.";
  }
  return null;
}

/** Whether Auto still has to choose for this chat. A chat given to Auto by hand always is,
 * Auto the default or not. Otherwise only while Auto is the default: a chat that had
 * messages before it was turned on keeps the model it used, and a persona's own model stands. */
export function chatNeedsPick(conv: Conversation | undefined, prefs: ModelPrefs, personas: Persona[]): boolean {
  if (!conv) return false;
  if (conv.modelId === AUTO_ID) return true;
  const since = prefs.auto.since;
  if (!since || conv.modelId) return false;
  if (personas.find((p) => p.id === conv.personaId)?.model_id) return false;
  return !conv.messages.some((m) => m.createdAt < since);
}

/** Long enough to judge, and not a `/` command. Mirrors `typing::askable` in Rust. */
export function askable(text: string): boolean {
  const t = text.trim();
  return Array.from(t).length >= 12 && !t.startsWith("/");
}

/** What a choice must be able to do for this message. */
export interface Needs {
  pictures: boolean;
  tools: boolean;
  /** A local model another chat is working on (`PAR-8`). */
  busy: (m: Model) => boolean;
}

export function usable(m: Model, needs: Needs): boolean {
  return m.available !== false && !(needs.pictures && !m.vision) && !(needs.tools && m.tools === false) && !needs.busy(m);
}

/** The level's own model, or the next one up, then down, when it cannot take this message. */
export function pickChoice(choices: Choices, level: Level, needs: Needs): Model | undefined {
  const order: Record<Level, Level[]> = {
    quick: ["quick", "everyday", "deep"],
    everyday: ["everyday", "deep", "quick"],
    deep: ["deep", "everyday", "quick"],
  };
  return order[level].map((l) => choices[l]).find((m) => usable(m, needs));
}

/** What "Answer again with" offers after Auto picked `modelId` at `level`: one step down
 * from Deep, one up from Quick, both from Everyday. */
export function otherChoices(choices: Choices, level: Level, modelId: string): { model: Model; tooWeak: boolean }[] {
  const offers: { model: Model; tooWeak: boolean }[] =
    level === "quick"
      ? [{ model: choices.everyday, tooWeak: true }]
      : level === "deep"
        ? [{ model: choices.everyday, tooWeak: false }]
        : [
            { model: choices.quick, tooWeak: false },
            { model: choices.deep, tooWeak: true },
          ];
  return offers.filter((o, i) => o.model.id !== modelId && offers.findIndex((x) => x.model.id === o.model.id) === i);
}
