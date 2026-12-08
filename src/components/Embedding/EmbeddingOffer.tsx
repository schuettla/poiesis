import { useEffect, useState } from "react";
import { embedCatalog, embedEngineStatus } from "../../lib/api";
import { useAppStore } from "../../lib/store";
import "../Memory/Memory.css";

const DWELL_MS = 4000;

/**
 * SMP-2: the first-need prompt for the embedding model, asked once in the place
 * the user already is (a memory write, a folder attach) instead of behind a
 * settings tab nobody finds. Honest consent (SMP-2d): the size is on the button
 * that downloads (`EMR-UI-5`), and nothing is fetched without that click. Any
 * other model, a provider's included, is chosen in Models.
 */
export default function EmbeddingOffer() {
  const offer = useAppStore((s) => s.embedOffer);
  const accept = useAppStore((s) => s.acceptEmbedOffer);
  const decline = useAppStore((s) => s.declineEmbedOffer);
  const openModelsTab = useAppStore((s) => s.openModelsTab);
  // What the first button does: the install takes a model already on disk,
  // and otherwise downloads the catalog's first entry.
  const [size, setSize] = useState<string | null>(null);
  const [onDisk, setOnDisk] = useState<string | null>(null);
  const asking = offer?.stage === "asking";

  useEffect(() => {
    if (!asking) return;
    embedCatalog()
      .then((c) => setSize(c[0]?.size_label.replace(/^~/, "") ?? null))
      .catch(() => {});
    // The backend names the one the install takes: the first whose file is there.
    embedEngineStatus()
      .then((status) => setOnDisk(status.on_disk))
      .catch(() => {});
  }, [asking]);

  useEffect(() => {
    if (offer?.stage !== "installed") return;
    const t = setTimeout(() => {
      useAppStore.setState((s) => (s.embedOffer?.stage === "installed" ? { embedOffer: null } : {}));
    }, DWELL_MS);
    return () => clearTimeout(t);
  }, [offer?.stage]);

  if (!offer) return null;

  if (offer.stage === "installed") {
    return (
      <div className="memory-toast embedding-offer" role="status">
        <div className="memory-toast-line">
          <span className="memory-toast-mark" aria-hidden="true">
            ◆
          </span>
          <span className="memory-toast-text">I can search by meaning now.</span>
        </div>
      </div>
    );
  }

  if (offer.stage === "installing") {
    const pct = offer.progress?.total
      ? Math.round((offer.progress.received / offer.progress.total) * 100)
      : null;
    return (
      <div className="memory-toast embedding-offer" role="status">
        <div className="memory-toast-line">
          <span className="memory-toast-mark" aria-hidden="true">
            ◆
          </span>
          <span className="memory-toast-text">
            Fetching the embedding model{pct !== null ? `… ${pct}%` : "…"}
          </span>
        </div>
      </div>
    );
  }

  return (
    <div className="memory-toast embedding-offer" role="status">
      <div className="memory-toast-line">
        <span className="memory-toast-mark" aria-hidden="true">
          ◆
        </span>
        <span className="memory-toast-text">
          I can search your notes and folders by meaning. That needs an embedding model.
        </span>
      </div>
      <div className="memory-toast-actions">
        <button className="btn-primary" onClick={() => accept()}>
          {onDisk ? `Use ${onDisk}` : size ? `Download (${size})` : "Download"}
        </button>
        <button
          className="memory-toast-undo"
          onClick={() => {
            useAppStore.setState({ embedOffer: null });
            openModelsTab("embed");
          }}
        >
          Choose in Models
        </button>
        <button className="memory-toast-undo" onClick={() => decline()}>
          Not now
        </button>
      </div>
    </div>
  );
}
