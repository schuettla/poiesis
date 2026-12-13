import { useEffect, useRef, useState, type ReactNode } from "react";
import { useAppStore } from "../../lib/store";
import type { Model } from "../../lib/types";
import { defaultFor, favoriteTabOf, type FavoriteTab, type ModelPrefs } from "../../lib/modelPrefs";
import { tierTag } from "../../lib/tier";
import { TierControls } from "./TierControls";

/** Whether a row says Default. With Auto as the default no chat model does, though the
 * Everyday one stays the stored default (`PICK-4`). */
export const isShownDefault = (prefs: ModelPrefs, id: string, tab: FavoriteTab) =>
  defaultFor(prefs, tab) === id && !(tab === "chat" && prefs.auto.since);

/** `TIER-UI-2`: the Models page brings a model into view and opens its details,
 * when the composer chip pointed here. */
export function useFocusedRow(model: Model, open: (v: boolean) => void) {
  const focused = useAppStore((s) => s.focusedModelId === model.id);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!focused) return;
    open(true);
    ref.current?.scrollIntoView?.({ block: "center" });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focused]);
  return { focused, ref };
}

/** A chat model is the only kind with features and a window to choose. */
export const hasTierControls = (m: Model) => !m.modality || m.modality === "chat";

const PROVIDER_NAMES: Record<string, string> = {
  openai: "OpenAI",
  openrouter: "OpenRouter",
  anthropic: "Anthropic",
};

/** Where a model runs, in the words every screen uses (`Vocabulary`). */
export function whereItRuns(m: Model): string {
  if (m.provenance === "local") return "On this PC";
  if (m.provenance === "endpoint") return `Your server · ${m.endpointLabel ?? m.meta ?? "server"}`;
  const provider = m.backendLabel ?? PROVIDER_NAMES[m.provider ?? ""] ?? m.meta ?? "the cloud";
  return `Via ${provider}`;
}

function money(v: number): string {
  if (v === 0) return "0";
  return v < 0.1 ? v.toFixed(3).replace(/0+$/, "") : v < 10 ? v.toFixed(2).replace(/\.?0+$/, "") : v.toFixed(0);
}

/** What using it costs, in plain words (`MOD-5`). */
export function costLabel(m: Model): string | null {
  if (m.provenance === "local" || m.provenance === "endpoint") return "Free · private · offline";
  if (m.priceLabel) return m.priceLabel;
  if (m.promptPerMtok !== undefined && m.outputPerMtok !== undefined) {
    if (m.promptPerMtok === 0 && m.outputPerMtok === 0) return "Free tier";
    return `$${money(m.promptPerMtok)} / $${money(m.outputPerMtok)} per 1M`;
  }
  return null;
}

/** Up to two capability chips. */
export function capabilityChips(m: Model): { label: string; title?: string }[] {
  const chips: { label: string; title?: string }[] = [];
  if (m.modality === "image") chips.push({ label: "Image" });
  if (m.modality === "video") chips.push({ label: "Video" });
  if (m.vision) chips.push({ label: "Sees images" });
  const tag = tierTag(m);
  if (tag) chips.push({ label: tag.chip, title: tag.title });
  return chips.slice(0, 2);
}

/** Why a favorite can't be used right now, from its id alone. */
export function unavailableReason(id: string): string {
  if (id.startsWith("cloud:")) {
    const provider = PROVIDER_NAMES[id.split(":")[1]] ?? "its provider";
    return `Connect ${provider} to use it`;
  }
  if (id.startsWith("endpoint:")) return "Its server is off or out of reach";
  if (id.startsWith("media:local/")) return "The file isn't on this PC any more";
  if (id.startsWith("media:")) return "Its provider isn't connected";
  return "Not on this PC any more";
}

/** ★ toggle. The default can't be unstarred, so its star says why instead. */
export function StarButton({ model }: { model: Model }) {
  const favorites = useAppStore((s) => s.modelPrefs.favorites);
  const prefs = useAppStore((s) => s.modelPrefs);
  const toggle = useAppStore((s) => s.toggleFavoriteModel);
  const tab = favoriteTabOf(model);
  const starred = favorites[tab].includes(model.id);
  const isDefault = defaultFor(prefs, tab) === model.id;
  const title = isDefault
    ? "Pick another default first."
    : starred
      ? "Remove from favorites"
      : "Add to favorites";
  return (
    <button
      className={`star-btn ${starred ? "on" : ""}`}
      aria-pressed={starred}
      aria-label={`${title}: ${model.name}`}
      title={title}
      disabled={isDefault}
      onClick={(e) => {
        e.stopPropagation();
        toggle(model.id, model);
      }}
    >
      {starred ? "★" : "☆"}
    </button>
  );
}

/** Pick a model and go back to chatting with it, as "Use" always did. */
export function useUseModel() {
  const pickModel = useAppStore((s) => s.pickModel);
  const setView = useAppStore((s) => s.setView);
  return (id: string) => {
    pickModel(id);
    setView("chat");
  };
}

/** Copies a cloud model's id. */
export function CopyId({ id, name }: { id: string; name: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      className="btn-text"
      title="Copy model id"
      aria-label={`Copy the model id of ${name}`}
      onClick={() => {
        navigator.clipboard?.writeText(id).catch(() => {});
        setCopied(true);
        setTimeout(() => setCopied(false), 1400);
      }}
    >
      {copied ? "Copied" : "⧉"}
    </button>
  );
}

/** How many rows a provider group shows before "show all". */
const GROUP_PREVIEW = 8;

/** One provider's group, the same on every tab: count, its own search when the
 * list is long (`MOD-6`), and "show all". */
export function ProviderSection<T>({
  label,
  items,
  textOf,
  preview,
  forceAll,
  tools,
  className,
  row,
  children,
}: {
  label: string;
  items: T[];
  /** What the search looks through. */
  textOf: (item: T) => string;
  /** What shows before "show all"; the first few when not said. */
  preview?: T[];
  forceAll?: boolean;
  tools?: ReactNode;
  className?: string;
  row: (item: T) => ReactNode;
  children?: ReactNode;
}) {
  const [all, setAll] = useState(false);
  const [query, setQuery] = useState("");
  const q = query.trim().toLowerCase();
  const found = q ? items.filter((i) => textOf(i).toLowerCase().includes(q)) : items;
  const visible = all || forceAll || q ? found : (preview ?? found.slice(0, GROUP_PREVIEW));
  return (
    <section className={`model-section ${className ?? ""}`}>
      <div className="section-head">
        <h2 className="section-title">
          <span className="provenance-dot cloud" aria-hidden="true" /> Via {label}
        </h2>
        <span className="group-tools">
          <span className="disk-total">
            {q ? `${found.length} of ${items.length}` : items.length} {items.length === 1 ? "model" : "models"}
          </span>
          {tools}
          {items.length > GROUP_PREVIEW && (
            <input
              className="models-search"
              type="search"
              placeholder={`Search ${label}`}
              aria-label={`Search ${label} models`}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          )}
        </span>
      </div>
      <div className="model-rows">{visible.map(row)}</div>
      {q && found.length === 0 && (
        <p className="add-help group-empty">
          No {label} model matches "{query.trim()}".
        </p>
      )}
      {visible.length < found.length && (
        <button className="link-button" onClick={() => setAll(true)}>
          … show all {found.length}
        </button>
      )}
      {children}
    </section>
  );
}

/** A row on the tabs where one model is the choice (Decision, Embedding): the
 * same parts in the same order as a chat row, without favorites. */
export function ChoiceRow({
  provenance,
  name,
  title,
  chips = [],
  cost,
  inUse,
  tag,
  onUse,
  useLabel,
  useDisabled,
  actions,
  copyId,
  details,
  unavailable,
  children,
}: {
  provenance: "local" | "cloud" | "endpoint";
  name: string;
  title?: string;
  chips?: string[];
  cost?: string;
  inUse: boolean;
  /** Said instead of the Use button when it is chosen but switched off. */
  tag?: string;
  onUse?: () => void;
  useLabel?: string;
  useDisabled?: boolean;
  actions?: ReactNode;
  copyId?: string;
  details?: ReactNode;
  unavailable?: boolean;
  /** Lines under the row. */
  children?: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  return (
    <div className="model-row-wrap">
      <div className={`model-row ${inUse ? "in-use" : ""} ${unavailable ? "unavailable" : ""}`}>
        <span className={`provenance-dot ${provenance}`} aria-hidden="true" />
        <span className="model-row-name" title={title ?? name}>
          {name}
        </span>
        <span className="model-row-chips">
          {chips.map((c) => (
            <span key={c} className="cap-chip">
              {c}
            </span>
          ))}
        </span>
        {cost && <span className="model-row-cost">{cost}</span>}
        <span className="model-row-actions">
          {inUse || tag ? (
            <span className="default-tag">{inUse ? "In use" : tag}</span>
          ) : (
            onUse && (
              <button className="btn-use" disabled={useDisabled} onClick={onUse}>
                {useLabel ?? "Use"}
              </button>
            )
          )}
          {actions}
          {copyId && <CopyId id={copyId} name={name} />}
          {details && (
            <button
              className="btn-text"
              aria-expanded={open}
              aria-label={`Details for ${name}`}
              onClick={() => setOpen((o) => !o)}
            >
              Details {open ? "▴" : "▾"}
            </button>
          )}
        </span>
      </div>
      {children}
      {open && details && <div className="model-row-details">{details}</div>}
    </div>
  );
}

/** One compact row, for the long lists (servers, cloud, media). */
export function ModelRow({ model }: { model: Model }) {
  const prefs = useAppStore((s) => s.modelPrefs);
  const selectedModelId = useAppStore((s) => s.selectedModelId);
  const makeDefault = useAppStore((s) => s.setDefaultModelPref);
  const use = useUseModel();
  const [open, setOpen] = useState(false);
  const { focused, ref } = useFocusedRow(model, setOpen);
  const tab = favoriteTabOf(model);
  const isDefault = isShownDefault(prefs, model.id, tab);
  const cost = costLabel(model);
  const controls = hasTierControls(model);

  return (
    <div className={`model-row-wrap ${focused ? "just-added" : ""}`} ref={ref}>
      <div className={`model-row ${model.id === selectedModelId ? "in-use" : ""}`}>
        <span className={`provenance-dot ${model.provenance}`} aria-hidden="true" />
        <span className="model-row-name" title={model.name}>
          {model.name}
        </span>
        <span className="model-row-chips">
          {capabilityChips(model).map((c) => (
            <span key={c.label} className="cap-chip" title={c.title}>
              {c.label}
            </span>
          ))}
        </span>
        {cost && <span className="model-row-cost">{cost}</span>}
        <span className="model-row-actions">
          {isDefault ? (
            <span className="default-tag">Default</span>
          ) : (
            model.modality !== "video" && (
              <button className="btn-text" onClick={() => makeDefault(model.id, model)}>
                Make default
              </button>
            )
          )}
          <button className="btn-use" onClick={() => use(model.id)}>
            {model.id === selectedModelId ? "In use" : "Use"}
          </button>
          <StarButton model={model} />
          {model.cloudModel && <CopyId id={model.cloudModel} name={model.name} />}
          {controls && (
            <button
              className="btn-text"
              aria-expanded={open}
              aria-label={`Details for ${model.name}`}
              onClick={() => setOpen((o) => !o)}
            >
              Details {open ? "▴" : "▾"}
            </button>
          )}
        </span>
      </div>
      {open && controls && (
        <div className="model-row-details">
          <TierControls model={model} />
        </div>
      )}
    </div>
  );
}

/** Where a catalog download stands: on disk already, not started, a percent,
 * or just finished. */
export type CatalogState = "owned" | "idle" | "done" | number;

/** One model you could download (`MOD-7` door 1), in the page's row style:
 * what it is and whether it fits this PC up front, the technical bits under
 * Details. */
export function CatalogRow({
  name,
  description,
  chips = [],
  fit,
  fitLabel,
  size,
  details,
  state,
  busy,
  onDownload,
}: {
  name: string;
  description: string;
  chips?: string[];
  /** Left out for models small enough to run anywhere. */
  fit?: string;
  fitLabel?: string;
  size: string;
  details: string[];
  state: CatalogState;
  /** Something else is downloading and only one can at a time. */
  busy?: boolean;
  onDownload: () => void;
}) {
  const [open, setOpen] = useState(false);
  const detailLine = details.filter(Boolean).join(" · ");
  return (
    <div className={`model-row-wrap catalog-row ${fit === "wont-fit" ? "wont-fit" : ""}`}>
      <div className="model-row">
        <span className="catalog-text">
          <span className="catalog-name-line">
            <span className="model-row-name">{name}</span>
            {chips.map((c) => (
              <span key={c} className="cap-chip">
                {c}
              </span>
            ))}
          </span>
          {description && <span className="catalog-desc">{description}</span>}
        </span>
        {fit && <span className={`fit-badge fit-${fit}`}>{fitLabel}</span>}
        <span className="model-row-cost catalog-size">{size}</span>
        <span className="model-row-actions">
          {detailLine && (
            <button
              className="btn-text"
              aria-expanded={open}
              aria-label={`Details for ${name}`}
              onClick={() => setOpen((o) => !o)}
            >
              Details {open ? "▴" : "▾"}
            </button>
          )}
          <span className="catalog-action">
            {state === "owned" ? (
              <span className="owned-note">On this PC</span>
            ) : state === "done" ? (
              <span className="owned-note">Downloaded</span>
            ) : state === "idle" ? (
              <button
                className="btn-use"
                disabled={busy || fit === "wont-fit"}
                title={fit === "wont-fit" ? "Too big for this PC" : undefined}
                onClick={onDownload}
              >
                Download
              </button>
            ) : (
              <span className="dl-progress" role="progressbar" aria-valuenow={state} aria-label={`Downloading ${name}`}>
                <span className="dl-bar" style={{ width: `${state}%` }} />
                <span className="dl-pct">{state}%</span>
              </span>
            )}
          </span>
        </span>
      </div>
      {open && detailLine && (
        <div className="model-row-details">
          <span>{detailLine}</span>
        </div>
      )}
    </div>
  );
}

/** `MOD-4`: the Favorites section, first on each tab. Reorder by dragging the
 * handle, or with ↑/↓ while a row has focus. */
export function FavoritesSection({ tab, models, lead }: { tab: FavoriteTab; models: Model[]; lead?: ReactNode }) {
  const prefs = useAppStore((s) => s.modelPrefs);
  const move = useAppStore((s) => s.moveFavoriteModel);
  const reorder = useAppStore((s) => s.reorderFavoriteModels);
  const toggle = useAppStore((s) => s.toggleFavoriteModel);
  const makeDefault = useAppStore((s) => s.setDefaultModelPref);
  const use = useUseModel();
  const [dragId, setDragId] = useState<string | null>(null);

  const autoOn = tab === "chat" && !!prefs.auto.since;
  const ids = prefs.favorites[tab];
  const byId = new Map(models.map((m) => [m.id, m]));
  const def = defaultFor(prefs, tab);

  return (
    <section className="model-section favorites">
      <div className="section-head">
        <h2 className="section-title">Favorites</h2>
        {ids.length > 1 && <span className="section-note">Drag to reorder · these lead the model picker</span>}
      </div>
      {lead}
      {ids.length === 0 ? (
        <p className="add-help">
          Star models you use often. They'll lead the model picker, and I'll fall back to them in
          order if your default isn't available.
        </p>
      ) : (
        <ol className="fav-list">
          {ids.map((id, i) => {
            const m = byId.get(id);
            const isDefault = id === def;
            const pinned = isDefault && i === 0;
            return (
              <li
                key={id}
                className={`fav-row ${m ? "" : "unavailable"} ${dragId === id ? "dragging" : ""}`}
                tabIndex={0}
                draggable={!pinned}
                aria-label={`${i + 1}. ${m?.name ?? prefs.labels[id] ?? id}`}
                onDragStart={() => setDragId(id)}
                onDragEnd={() => setDragId(null)}
                onDragOver={(e) => e.preventDefault()}
                onDrop={(e) => {
                  e.preventDefault();
                  if (!dragId || dragId === id) return;
                  const next = ids.filter((x) => x !== dragId);
                  next.splice(next.indexOf(id) + (ids.indexOf(dragId) < i ? 1 : 0), 0, dragId);
                  reorder(tab, next);
                  setDragId(null);
                }}
                onKeyDown={(e) => {
                  if (e.target !== e.currentTarget) return;
                  if (e.key === "ArrowUp" || e.key === "ArrowDown") {
                    e.preventDefault();
                    move(tab, id, e.key === "ArrowUp" ? -1 : 1);
                  }
                }}
              >
                <span className={`drag-handle ${pinned ? "pinned" : ""}`} aria-hidden="true">
                  {pinned ? "" : "⠿"}
                </span>
                <span className="fav-pos">{i + 1}</span>
                <span className={`provenance-dot ${m?.provenance ?? "none"}`} aria-hidden="true" />
                <span className="model-row-name">{m?.name ?? prefs.labels[id] ?? id}</span>
                <span className="fav-where">{m ? whereItRuns(m) : `Not available · ${unavailableReason(id)}`}</span>
                <span className="model-row-actions">
                  {isDefault && !autoOn ? (
                    <span className="default-tag">Default</span>
                  ) : (
                    m &&
                    m.modality !== "video" && (
                      <button className="btn-text" onClick={() => makeDefault(id, m)}>
                        Make default
                      </button>
                    )
                  )}
                  {m && (
                    <button className="btn-use" onClick={() => use(id)}>
                      Use
                    </button>
                  )}
                  <button
                    className="star-btn on"
                    aria-label={isDefault ? "Pick another default first." : `Remove ${m?.name ?? id} from favorites`}
                    title={isDefault ? "Pick another default first." : "Remove from favorites"}
                    disabled={isDefault}
                    onClick={() => toggle(id, m)}
                  >
                    ★
                  </button>
                </span>
              </li>
            );
          })}
        </ol>
      )}
      {ids.length > 0 && (
        <p className="section-note">
          {tab === "chat"
            ? "If your default isn't available, I'll use the next favorite that is."
            : "If your default image model isn't available, I'll use the next image favorite that is."}
        </p>
      )}
    </section>
  );
}
