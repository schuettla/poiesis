import { useEffect, useState } from "react";
import { useAppStore } from "../../lib/store";
import * as api from "../../lib/api";
import { isChatModel } from "../../lib/modelPrefs";
import { LEVEL_NAMES, autoBlocked, autoChoices, type Level } from "../../lib/autoModel";
import Select, { type SelectOption } from "../Select/Select";
import { whereItRuns } from "./ModelRows";

const LEVELS: Level[] = ["quick", "everyday", "deep"];

/** Who decides (`null` when no decision model is set up), and whether it answers in time. */
interface Decider {
  name: string;
  cloud: boolean;
}

export async function findDecider(): Promise<{ decider: Decider | null; ready: api.PickReady }> {
  const [local, cloud, ready] = await Promise.all([api.decideStatus(), api.decideCloudStatus(), api.modelPickReady()]);
  if (cloud.backend === "cloud" && cloud.key_set) return { decider: { name: cloud.model, cloud: true }, ready };
  const decider = local.model_installed ? { name: local.model_name ?? "the decision model", cloud: false } : null;
  return { decider, ready };
}

/** `PICK-4`: Auto, first among the chat favorites: one more thing that can be the default,
 * and the three models it chooses between. */
export default function AutoRow() {
  const models = useAppStore((s) => s.models);
  const library = useAppStore((s) => s.libraryModels);
  const prefs = useAppStore((s) => s.modelPrefs);
  const setAutoDefault = useAppStore((s) => s.setAutoDefault);
  const setAutoChoice = useAppStore((s) => s.setAutoChoice);
  const openModelsTab = useAppStore((s) => s.openModelsTab);
  const [found, setFound] = useState<{ decider: Decider | null; ready: api.PickReady } | undefined>(undefined);
  const [opened, setOpened] = useState<boolean | null>(null);

  useEffect(() => {
    findDecider()
      .then(setFound)
      .catch(() => setFound({ decider: null, ready: "none" }));
  }, []);
  const decider = found?.decider;

  const on = !!prefs.auto.since;
  const choices = autoChoices(models, library, prefs);
  const open = opened ?? on;
  const blocked = found === undefined ? null : autoBlocked(choices, found.ready);
  const options: SelectOption[] = models.filter(isChatModel).map((m) => ({
    value: m.id,
    label: m.name,
    hint: m.score !== undefined ? `score ${Math.round(m.score)}` : whereItRuns(m),
  }));

  return (
    <div className="auto-row">
      <div className="model-row">
        <span className="auto-glyph" aria-hidden="true">
          ✦
        </span>
        <span className="model-row-name">Auto</span>
        <span className="fav-where">Picks Quick, Everyday or Deep for each new chat</span>
        <span className="model-row-actions">
          {on ? (
            <span className="default-tag">Default</span>
          ) : (
            <button
              className="btn-text"
              disabled={found === undefined || !!blocked}
              onClick={() => void setAutoDefault()}
            >
              Make default
            </button>
          )}
          <button className="btn-text" aria-expanded={open} aria-label="Choices for Auto" onClick={() => setOpened(!open)}>
            Choices {open ? "▴" : "▾"}
          </button>
        </span>
      </div>
      {blocked && (
        <p className="model-row-note">
          {blocked}{" "}
          {found?.ready !== "ready" && (
            <button className="link-button" onClick={() => openModelsTab("decide")}>
              Set one up →
            </button>
          )}
          {on && " Until then every chat gets your Everyday model."}
        </p>
      )}
      {open && choices && (
        <div className="auto-choices">
          {LEVELS.map((level) => (
            <div className="auto-choice" key={level}>
              <span className="auto-level">{LEVEL_NAMES[level]}</span>
              <Select
                label={`${LEVEL_NAMES[level]} model`}
                value={choices[level].id}
                options={options}
                onChange={(id) => void setAutoChoice(level, id)}
              />
              <span className="auto-score">
                {choices[level].score !== undefined ? `score ${Math.round(choices[level].score!)}` : ""}
              </span>
            </div>
          ))}
          <p className="section-note">
            {options.length} models to choose from.
            {decider && ` Decides with ${decider.name}, ${decider.cloud ? "through OpenRouter" : "on this computer"}.`}
            {decider?.cloud && " Your first message in a chat is read by OpenRouter to choose."}
          </p>
        </div>
      )}
    </div>
  );
}
