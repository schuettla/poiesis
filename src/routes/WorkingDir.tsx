import { useEffect, useState } from "react";
import { dataDirOverview, formatDiskSize, inTauri, openPath, revealPath, type DataDirOverview } from "../lib/api";
import { useKept } from "../lib/useKept";
import { FileIcon, FolderIcon } from "../components/Icons/Icons";
import { Row, Rows, Section } from "../components/RuntimeParts/RuntimeParts";
import "./Surface.css";
import "./WorkingDir.css";

/** What's inside Poiesis's own app-data folder (models, memory, skills, the
 * database, generated media, …) and how much room it takes — split out of
 * General so the folder is easy to find without digging through Explorer. */
export default function WorkingDir() {
  // Kept in the store: measuring the folder takes a moment, so the page opens on
  // what it found last and measures again behind it.
  const [overview, setOverview] = useKept<DataDirOverview | null>("workingdir.overview", null);
  const [loading, setLoading] = useState(false);

  function refresh() {
    if (!inTauri()) return;
    setLoading(true);
    dataDirOverview()
      .then(setOverview)
      .finally(() => setLoading(false));
  }

  useEffect(refresh, [setOverview]);

  // The path as this system writes it: a backslash on Windows, a slash elsewhere.
  const sep = overview?.path.includes("\\") ? "\\" : "/";

  return (
    <div className="surface">
      <div className="surface-inner">
        <h1>Working dir</h1>
        <p className="lede">
          Where I keep everything on your computer: models, memory, skills and my database.
        </p>

        {!inTauri() && <p className="placeholder-note">The folder is part of the desktop app.</p>}
        {!overview && loading && <p className="placeholder-note">Reading the folder…</p>}

        {overview && (
          <>
            <Section
              title="Folder"
              aside={
                <button className="link-button" onClick={refresh} disabled={loading}>
                  {loading ? "Reading…" : "Refresh"}
                </button>
              }
            >
              <Rows>
                <Row
                  label="Location"
                  action={
                    <button className="link-button" onClick={() => revealPath(overview.path)}>
                      Show in Explorer
                    </button>
                  }
                >
                  <code className="wd-path">{overview.path}</code>
                </Row>
                <Row label="Total size">{formatDiskSize(overview.total_bytes)}</Row>
              </Rows>
            </Section>

            <Section title="Contents" help="Largest first. A folder's size counts everything inside it.">
              <Rows>
                {overview.entries.map((e) => (
                  <div className="rt-row" key={e.name}>
                    <span className="wd-glyph" aria-hidden="true">
                      {e.is_dir ? <FolderIcon size={16} /> : <FileIcon size={16} />}
                    </span>
                    <span className="rt-value wd-name">{e.name}</span>
                    <span className="wd-size">{formatDiskSize(e.size_bytes)}</span>
                    <button className="link-button" onClick={() => openPath(`${overview.path}${sep}${e.name}`)}>
                      Open
                    </button>
                  </div>
                ))}
              </Rows>
              {overview.entries.length === 0 && <p className="rt-note">Nothing here yet.</p>}
            </Section>
          </>
        )}
      </div>
    </div>
  );
}
