import { useEffect, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import {
  imageSetupStatus,
  installImageEngine,
  setSetting,
  type ImageSetupStatus,
  type DownloadProgress,
} from "../../lib/api";
import { useAppStore } from "../../lib/store";
import { Progress, Row, Rows, Section, State } from "../RuntimeParts/RuntimeParts";

/** The "Images" tab of the Runtime view: install / status of the local
 * stable-diffusion.cpp engine — the image-gen twin of the llama.cpp engine
 * management next to it. */
export default function ImageRuntime() {
  const [status, setStatus] = useState<ImageSetupStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [prog, setProg] = useState<DownloadProgress | null>(null);
  const [error, setError] = useState<string | null>(null);
  const refreshMediaModels = useAppStore((s) => s.refreshMediaModels);
  const openModelsTab = useAppStore((s) => s.openModelsTab);

  // The local image backend only counts as usable with *both* an engine
  // binary and a checkpoint on disk, so installing (or repointing) the engine
  // changes what the model chooser should be offering.
  async function refresh() {
    try {
      setStatus(await imageSetupStatus());
    } catch (e) {
      setError(String(e));
    }
    await refreshMediaModels();
  }

  useEffect(() => {
    refresh();
  }, []);

  async function install() {
    setBusy(true);
    setError(null);
    try {
      setStatus(await installImageEngine((p) => setProg(p)));
      await refreshMediaModels();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
      setProg(null);
    }
  }

  async function pickBinary() {
    const selected = await open({ directory: false, multiple: false });
    if (typeof selected !== "string") return;
    await setSetting("imagegen.binary_path", selected);
    await refresh();
  }

  return (
    <>
      {error && <p className="hw-note error">{error}</p>}

      <Section
        title="Image runtime"
        aside={
          <State tone={status?.engine_installed ? "running" : "idle"}>
            {status?.engine_installed ? "Installed" : "Not installed"}
          </State>
        }
        help={
          <>
            The local <strong>stable-diffusion.cpp</strong> runtime, matched to your GPU and
            downloaded automatically. Installed once, reused for every image.
          </>
        }
      >
        <Rows>
          <Row
            label="Models"
            action={
              <button className="link-button" onClick={() => openModelsTab("media")}>
                Choose in Models →
              </button>
            }
          >
            Diffusion models are downloaded there.
          </Row>
          {status?.engine_path && (
            <div className="rt-row">
              <span className="rt-label">Location</span>
              <span className="rt-value path">{status.engine_path}</span>
            </div>
          )}
          <Row
            label="Own binary"
            action={
              <button className="btn-secondary" onClick={pickBinary}>
                Choose…
              </button>
            }
          >
            Point at a build you already have.
          </Row>
        </Rows>

        {busy && prog ? (
          <Progress prog={prog} />
        ) : (
          <div className="rt-actions">
            <button className={status?.engine_installed ? "btn-secondary" : "btn-primary"} onClick={install}>
              {status?.engine_installed ? "Reinstall runtime" : "Install image runtime"}
            </button>
          </div>
        )}
      </Section>
    </>
  );
}
