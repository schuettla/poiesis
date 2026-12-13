import { useEffect, useRef, useState } from "react";
import { useAppStore, useSelectedModel } from "../../lib/store";
import { inTauri, modelPickReady, type PickReady } from "../../lib/api";
import type { Model } from "../../lib/types";
import { availableFavorites, isMediaModel } from "../../lib/modelPrefs";
import { AUTO_ID, autoBlocked, autoChoices, chatNeedsPick } from "../../lib/autoModel";
import { StarButton } from "../Models/ModelRows";
import { tierTag } from "../../lib/tier";
import { ChevronIcon } from "../Icons/Icons";
import "./ModelPicker.css";

function Dot({ provenance }: { provenance: Model["provenance"] }) {
  return <span className={`provenance-dot ${provenance}`} aria-hidden="true" />;
}

const CLOUD_LIMIT = 60;

/**
 * `compact` shrinks the trigger for its home in the composer's footer row;
 * `dropUp` opens the list above it, since there is nothing but the window edge
 * below.
 */
export default function ModelPicker({
  compact = false,
  dropUp = false,
}: {
  compact?: boolean;
  dropUp?: boolean;
} = {}) {
  const selected = useSelectedModel();
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    function onDoc(e: MouseEvent) {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    }
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") setOpen(false);
    }
    document.addEventListener("mousedown", onDoc);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDoc);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  return (
    <div
      className={`model-picker ${compact ? "compact" : ""} ${dropUp ? "up" : ""}`}
      ref={ref}
    >
      <button
        className="model-picker-trigger"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={`Model: ${selected.name}`}
        title={`Model: ${selected.name}`}
        onClick={() => setOpen((o) => !o)}
      >
        <Dot provenance={selected.provenance} />
        <span className="model-picker-name">{selected.name}</span>
        <span className="caret" aria-hidden="true">
          <ChevronIcon dir={dropUp ? "up" : "down"} size={10} strokeWidth={1.8} />
        </span>
      </button>

      {open && (
        <div className="model-dropdown open" role="listbox" aria-label="Choose a model">
          <ModelList onDone={() => setOpen(false)} />
        </div>
      )}
    </div>
  );
}

/** The filter, favorites and grouped rows — shared by this picker and the
 * composer's combined model control. `onDone` runs after a choice. */
export function ModelList({ onDone, auto }: { onDone: () => void; auto?: boolean }) {
  const models = useAppStore((s) => s.models);
  const selected = useSelectedModel();
  const pickModel = useAppStore((s) => s.pickModel);
  const filter = useAppStore((s) => s.modelFilter);
  const setFilter = useAppStore((s) => s.setModelFilter);
  const openProviders = useAppStore((s) => s.openProviders);
  const openRuntime = useAppStore((s) => s.openRuntime);
  const prefs = useAppStore((s) => s.modelPrefs);
  const [cloudQuery, setCloudQuery] = useState("");
  const autoChosen = useAppStore(
    (s) => !!auto && chatNeedsPick(s.conversations.find((c) => c.id === s.activeConversationId), s.modelPrefs, s.personas)
  );
  const isChosen = (m: Model) => !autoChosen && m.id === selected.id;

  const isMedia = isMediaModel;
  const localOnly = filter === "local";
  const cloudOnly = filter === "cloud";
  // `MOD-4`: favorites lead, in the user's order, and are never cut by
  // `CLOUD_LIMIT`. They are shown once, here, and not repeated below.
  const favorites = [
    ...availableFavorites(models, prefs, "chat"),
    ...availableFavorites(models, prefs, "media"),
  ].filter((m) => (localOnly ? m.provenance !== "cloud" : cloudOnly ? m.provenance === "cloud" : true));
  const favIds = new Set(favorites.map((m) => m.id));
  const notFav = (m: Model) => !favIds.has(m.id);
  const localModels = models.filter((m) => m.provenance === "local" && !isMedia(m) && notFav(m));
  // A user's own connected server (Ollama, LM Studio, ...) never leaves the
  // machine, so it counts as "local" for the filter even though it's routed
  // like a cloud model.
  const endpointModels = models.filter((m) => m.provenance === "endpoint" && !isMedia(m) && notFav(m));
  const allCloud = models.filter((m) => m.provenance === "cloud" && !isMedia(m) && notFav(m));
  const anyCloud = models.some((m) => m.provenance === "cloud" && !isMedia(m));
  // `PIK-1`: media models get their own group below chat models, not folded
  // into "On this device" / "Cloud" — picking one changes what *sending*
  // does, which chat models never do, so they read differently on purpose.
  const mediaModels = models.filter((m) => isMedia(m) && notFav(m));
  const visibleMedia = localOnly
    ? mediaModels.filter((m) => m.provenance === "local")
    : cloudOnly
      ? mediaModels.filter((m) => m.provenance === "cloud")
      : mediaModels;

  const q = cloudQuery.trim().toLowerCase();
  const filteredCloud = q
    ? allCloud.filter((m) => m.name.toLowerCase().includes(q) || (m.meta ?? "").toLowerCase().includes(q))
    : allCloud;
  const cloudModels = filteredCloud.slice(0, CLOUD_LIMIT);
  const cloudHidden = filteredCloud.length - cloudModels.length;

  function choose(m: Model) {
    pickModel(m.id);
    onDone();
  }

  // `PRV-6`: keys live on Providers, own servers on Runtime → Your servers.
  function goToProviders() {
    openProviders();
    onDone();
  }
  function goToServers() {
    openRuntime("servers");
    onDone();
  }

  return (
    <>
    <div className="filter-row">
      {(
        [
          ["all", "All"],
          ["local", "On this PC"],
          ["cloud", "Cloud"],
        ] as const
      ).map(([id, label]) => (
        <button
          key={id}
          className={`filter-chip ${filter === id ? "active" : ""}`}
          aria-pressed={filter === id}
          onClick={() => setFilter(id)}
        >
          {label}
        </button>
      ))}
    </div>

    {auto && <AutoOption onDone={onDone} />}

    {favorites.length > 0 && (
      <>
        <div className="model-group-label">Favorites</div>
        {favorites.map((m) => (
          <ModelRow key={m.id} model={m} selected={isChosen(m)} onClick={() => choose(m)} />
        ))}
      </>
    )}

    {!cloudOnly && localModels.length > 0 && (
      <>
        <div className="model-group-label">On this PC</div>
        {localModels.map((m) => (
          <ModelRow key={m.id} model={m} selected={isChosen(m)} onClick={() => choose(m)} />
        ))}
      </>
    )}

    {/* A user's own connected server — shown under both filters, since
        it runs on their machine like the row above. Omitted entirely
        when nothing is connected, so a fresh install looks unchanged. */}
    {!cloudOnly && endpointModels.length > 0 && (
      <>
        <div className="model-group-label">Your servers</div>
        {endpointModels.map((m) => (
          <ModelRow key={m.id} model={m} selected={isChosen(m)} onClick={() => choose(m)} />
        ))}
      </>
    )}

    {!localOnly && (
      <>
        <div className="model-group-label">Cloud · your accounts</div>
        {allCloud.length > 8 && (
          <input
            className="cloud-search"
            placeholder="Filter cloud models…"
            value={cloudQuery}
            onChange={(e) => setCloudQuery(e.target.value)}
          />
        )}
        {!anyCloud ? (
          <div className="add-key-row">
            <a href="#" onClick={(e) => (e.preventDefault(), goToProviders())}>
              + Connect an account
            </a>{" "}
            to use cloud models with your own key, or{" "}
            <a href="#" onClick={(e) => (e.preventDefault(), goToServers())}>
              + connect a local server
            </a>{" "}
            like Ollama or LM Studio
          </div>
        ) : (
          <>
            {cloudModels.map((m) => (
              <ModelRow
                key={m.id}
                model={m}
                selected={isChosen(m)}
                onClick={() => choose(m)}
              />
            ))}
            {cloudHidden > 0 && (
              <div className="model-group-label">+{cloudHidden} more — refine the filter</div>
            )}
          </>
        )}
      </>
    )}

    {/* `PIK-1`: omitted entirely when empty, so a fresh install with no
        engine and no key sees today's picker unchanged. */}
    {visibleMedia.length > 0 && (
      <>
        <div className="model-group-label">Images &amp; video</div>
        {visibleMedia.map((m) => (
          <ModelRow key={m.id} model={m} selected={isChosen(m)} onClick={() => choose(m)} />
        ))}
      </>
    )}
    </>
  );
}

/** `PICK-6`: Auto as a choice for this chat, first in the composer's list. Chosen here it
 * is this chat's only, whatever the default is. */
function AutoOption({ onDone }: { onDone: () => void }) {
  const models = useAppStore((s) => s.models);
  const library = useAppStore((s) => s.libraryModels);
  const prefs = useAppStore((s) => s.modelPrefs);
  const personas = useAppStore((s) => s.personas);
  const conv = useAppStore((s) => s.conversations.find((c) => c.id === s.activeConversationId));
  const setConversationModel = useAppStore((s) => s.setConversationModel);
  const [ready, setReady] = useState<PickReady | null>(null);
  useEffect(() => {
    if (!inTauri()) return;
    modelPickReady()
      .then(setReady)
      .catch(() => setReady("none"));
  }, []);
  if (!conv) return null;
  const choices = autoChoices(models, library, prefs);
  const undecided = chatNeedsPick(conv, prefs, personas);
  const blocked = ready === null ? null : autoBlocked(choices, ready);
  const off = !undecided && (ready === null || !!blocked);
  const picked = conv.messages.some((m) => m.autoPick && m.autoPick.modelId === conv.modelId);
  const name = models.find((m) => m.id === conv.modelId)?.name;
  const line =
    !undecided && blocked
      ? blocked
      : !undecided && picked && name
        ? `picked ${name} for this chat`
        : choices && [choices.quick, choices.everyday, choices.deep].map((m) => m.name).join(" · ");
  function choose() {
    if (off) return;
    if (!undecided) void setConversationModel(conv!.id, AUTO_ID);
    onDone();
  }
  return (
    <div
      className={`model-option ${undecided ? "selected" : ""} ${off ? "disabled" : ""}`}
      role="option"
      aria-selected={undecided}
      aria-disabled={off || undefined}
      title={blocked ? `${blocked} Set it up in Models.` : undefined}
      tabIndex={0}
      onClick={choose}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          choose();
        }
      }}
    >
      <span className="auto-glyph" aria-hidden="true">
        ✦
      </span>
      <span className="name">Auto</span>
      <span className="meta">{line}</span>
    </div>
  );
}

function ModelRow({
  model,
  selected,
  onClick,
}: {
  model: Model;
  selected: boolean;
  onClick: () => void;
}) {
  return (
    <div
      className={`model-option ${selected ? "selected" : ""}`}
      role="option"
      aria-selected={selected}
      tabIndex={0}
      onClick={onClick}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onClick();
        }
      }}
    >
      <Dot provenance={model.provenance} />
      <span className="name">{model.name}</span>
      {model.meta && <span className="meta">{model.meta}</span>}
      {(() => {
        const tag = tierTag(model);
        return (
          tag && (
            <span className="meta no-tools" title={tag.title}>
              {tag.label}
            </span>
          )
        );
      })()}
      {model.priceLabel && <span className="price">{model.priceLabel}</span>}
      {model.modality && model.modality !== "chat" && !model.priceLabel && (
        <span className="price">free</span>
      )}
      <StarButton model={model} />
    </div>
  );
}
