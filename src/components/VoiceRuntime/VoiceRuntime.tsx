import { useEffect, useState } from "react";
import {
  setSetting,
  voiceCatalog,
  voiceDelete,
  voiceDownload,
  voiceSettings,
  voiceStatus,
  type DownloadProgress,
  type VoiceCatalog,
  type VoiceSettings,
  type VoiceStatus,
} from "../../lib/api";
import { useAppStore } from "../../lib/store";
import { Progress, Section, State } from "../RuntimeParts/RuntimeParts";

/** The "Hearing" tab of the Runtime view: the speech models that run on this
 * computer. Everything else about voice is in Settings -> Voice. */
export default function VoiceRuntime() {
  const setView = useAppStore((s) => s.setView);
  const [catalog, setCatalog] = useState<VoiceCatalog | null>(null);
  const [status, setStatus] = useState<VoiceStatus | null>(null);
  const [settings, setSettings] = useState<VoiceSettings | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [prog, setProg] = useState<DownloadProgress | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function refresh() {
    try {
      const [c, s, v] = await Promise.all([voiceCatalog(), voiceStatus(), voiceSettings()]);
      setCatalog(c);
      setStatus(s);
      setSettings(v);
    } catch (e) {
      setError(String(e));
    }
  }

  useEffect(() => {
    void refresh();
  }, []);

  /** Runs one download or removal and re-reads the real state afterwards. */
  async function work(label: string, job: () => Promise<unknown>) {
    setBusy(label);
    setError(null);
    try {
      await job();
    } catch (e) {
      setError(typeof e === "string" ? e : "That did not work. Try again.");
    } finally {
      await refresh();
      setBusy(null);
      setProg(null);
    }
  }

  async function save(key: string, value: string) {
    setError(null);
    try {
      await setSetting(key, value);
      setSettings(await voiceSettings());
    } catch (e) {
      setError(String(e));
    }
  }

  const installedHearings = status?.hearings ?? [];

  return (
    <>
      {error && <p className="hw-note error">{error}</p>}

      {catalog?.hearing.map((hearing) => {
        const installed = installedHearings.includes(hearing.id);
        // With more than one installed, the person picks which one is used.
        const chosen = (settings?.hearing_model ?? "") === hearing.id;
        return (
          <Section
            key={hearing.id}
            title={hearing.name}
            aside={<State tone={installed ? "running" : "idle"}>{installed ? "Installed" : "Not installed"}</State>}
            help={
              <>
                This is how I understand what you say. It runs on your computer and never sends your
                voice anywhere. {hearing.note}
              </>
            }
          >
            {busy === hearing.id && prog ? (
              <Progress prog={prog} />
            ) : (
              <div className="rt-actions">
                {installed ? (
                  <>
                    {installedHearings.length > 1 && (
                      <button
                        className="btn-secondary"
                        aria-pressed={chosen}
                        disabled={chosen}
                        onClick={() => void save("voice.hearing_model", hearing.id)}
                      >
                        {chosen ? "In use" : "Use this one"}
                      </button>
                    )}
                    <button
                      className="btn-secondary"
                      disabled={!!busy}
                      onClick={() => void work(hearing.id, () => voiceDelete("hearing", hearing.id))}
                    >
                      Remove
                    </button>
                  </>
                ) : (
                  <button
                    className="btn-primary"
                    disabled={!!busy}
                    onClick={() =>
                      void work(hearing.id, async () => {
                        await voiceDownload("hearing", hearing.id, setProg);
                        // The first hearing is used at once. A second one waits until the
                        // person picks it: the light one knows English only.
                        if (installedHearings.length === 0) await setSetting("voice.hearing_model", hearing.id);
                      })
                    }
                  >
                    Download ({hearing.size_label.toLowerCase()})
                  </button>
                )}
              </div>
            )}
          </Section>
        );
      })}

      <p className="rt-note">
        Voices, speed, shortcuts and the microphone test are in{" "}
        <button className="link-button inline" onClick={() => setView("voice")}>
          Voice settings →
        </button>
      </p>
    </>
  );
}
