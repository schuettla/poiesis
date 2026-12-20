import { useEffect, useRef, useState } from "react";
import {
  getSetting,
  inTauri,
  setSetting,
  voiceCatalog,
  voiceControlLiveCheck,
  voiceControlOpen,
  voiceControlShortcut,
  voiceControlState,
  voiceDelete,
  voiceDownload,
  voicePreview,
  voiceSettings,
  voiceStatus,
  type DownloadProgress,
  type VoiceCatalog,
  type VoiceControlState,
  type VoiceSettings,
  type VoiceStatus,
} from "../lib/api";
import { VoiceAudio } from "../lib/voice/audio";
import { experimentOn } from "../lib/experiments";
import { isChatModel } from "../lib/modelPrefs";
import { useAppStore } from "../lib/store";
import ConfirmDialog from "../components/Confirm/ConfirmDialog";
import Select, { type SelectOption } from "../components/Select/Select";
import { Row, Rows, Section, State } from "../components/RuntimeParts/RuntimeParts";
import { DEFAULT_VOICE_HOTKEY, hotkeyFromEvent, setVoiceHotkey } from "../lib/voice/hotkey";
import "./Surface.css";
import "./Voice.css";

const MODEL_KEY = "voice_control.model";
const SPEAK_KEY = "voice_control.speak";
const LISTENER_KEY = "voice_control.listener";
const LISTENERS: SelectOption[] = [
  { value: "local", label: "This computer" },
  { value: "live", label: "Live, with Gemini" },
];
/** The same as the backend's `DEFAULT_HOTKEY`. */
const DEFAULT_BAR_HOTKEY = "Ctrl+Alt+Space";

/** What a voice says when asked to "Hear it", in its own language. */
const SAMPLE: Record<string, string> = {
  en: "Hello, I'm Poiesis. This is how I sound.",
  de: "Hallo, ich bin Poiesis. So klinge ich.",
  fr: "Bonjour, je suis Poiesis. Voici ma voix.",
  es: "Hola, soy Poiesis. Así es como sueno.",
  it: "Ciao, sono Poiesis. Ecco come suono.",
  nl: "Hallo, ik ben Poiesis. Zo klink ik.",
  pt: "Olá, eu sou o Poiesis. É assim que eu soo.",
  pl: "Cześć, jestem Poiesis. Tak brzmię.",
  ru: "Привет, я Poiesis. Вот как я звучу.",
  sv: "Hej, jag är Poiesis. Så här låter jag.",
  da: "Hej, jeg er Poiesis. Sådan lyder jeg.",
  no: "Hei, jeg er Poiesis. Slik høres jeg ut.",
  fi: "Hei, olen Poiesis. Tältä kuulostan.",
  cs: "Ahoj, jsem Poiesis. Takhle zním.",
  el: "Γεια σου, είμαι το Poiesis. Έτσι ακούγομαι.",
  hu: "Szia, én vagyok a Poiesis. Így hangzom.",
  ro: "Salut, eu sunt Poiesis. Așa sun.",
  vi: "Xin chào, tôi là Poiesis. Đây là giọng của tôi.",
};

const names = new Intl.DisplayNames(["en"], { type: "language" });
const regionNames = new Intl.DisplayNames(["en"], { type: "region" });

/** English name of a language code ("de" gives "German"). */
function languageName(code: string): string {
  try {
    return names.of(code) ?? code;
  } catch {
    return code;
  }
}

/** The name in English, and in the language itself when that differs, so a
 * person can find their own language in either ("French · Français"). */
function languageLabel(code: string): string {
  try {
    const raw = new Intl.DisplayNames([code], { type: "language" }).of(code);
    // Some languages write their own name in lower case ("français").
    const own = raw && raw.charAt(0).toLocaleUpperCase(code) + raw.slice(1);
    const english = languageName(code);
    return own && own.toLowerCase() !== english.toLowerCase() ? `${english} · ${own}` : english;
  } catch {
    return languageName(code);
  }
}

/** The country a voice is from, only for a language that has voices from more
 * than one (English from the UK and the US). */
function regionTag(locale: string, byLanguage: Map<string, Set<string>>): string | null {
  const [language, region] = locale.split("_");
  if (!region || (byLanguage.get(language)?.size ?? 0) < 2) return null;
  try {
    return regionNames.of(region) ?? region;
  } catch {
    return region;
  }
}

/** Settings -> Voice (`VOC-UI-6`): the voice Poiesis speaks with, how it talks,
 * voice control, and a check that the microphone works. The hearing itself is
 * downloaded in Runtime. Copy follows VXP-6: voice, hearing, listening. */
export default function Voice() {
  const openRuntime = useAppStore((s) => s.openRuntime);
  const [catalog, setCatalog] = useState<VoiceCatalog | null>(null);
  const [status, setStatus] = useState<VoiceStatus | null>(null);
  const [settings, setSettings] = useState<VoiceSettings | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [prog, setProg] = useState<DownloadProgress | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [playing, setPlaying] = useState<string | null>(null);
  const [filter, setFilter] = useState<string | null>(null);
  const player = useRef<HTMLAudioElement | null>(null);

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
    return () => player.current?.pause();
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

  async function play(voiceId: string, language: string) {
    player.current?.pause();
    setPlaying(voiceId);
    setError(null);
    try {
      const wav = await voicePreview(voiceId, SAMPLE[language] ?? SAMPLE.en);
      const url = URL.createObjectURL(new Blob([wav], { type: "audio/wav" }));
      const audio = new Audio(url);
      player.current = audio;
      audio.onended = () => {
        URL.revokeObjectURL(url);
        setPlaying(null);
      };
      await audio.play();
    } catch (e) {
      setPlaying(null);
      setError(typeof e === "string" ? e : "That voice could not be played.");
    }
  }

  const pct = prog?.total ? Math.round((prog.received / prog.total) * 100) : null;
  // The one the person picked, if it is still here, else whichever is.
  const inUseId = status?.hearings.includes(settings?.hearing_model ?? "") ? settings?.hearing_model : status?.hearing;
  const inUse = catalog?.hearing.find((h) => h.id === inUseId);
  const installedVoices = status?.voices ?? [];
  const installedVoiceCount = (catalog?.voices ?? [])
    .filter((m) => installedVoices.includes(m.id))
    .reduce((n, m) => n + m.voices.length, 0);

  const allVoices = (catalog?.voices ?? []).flatMap((model) =>
    model.voices.map((voice) => ({ model, voice, installed: installedVoices.includes(model.id) })),
  );
  const languages = [...new Set(allVoices.map((r) => r.voice.language))].sort((a, b) =>
    languageName(a).localeCompare(languageName(b)),
  );
  const regionsByLanguage = new Map<string, Set<string>>();
  for (const { voice } of allVoices) {
    if (!regionsByLanguage.has(voice.language)) regionsByLanguage.set(voice.language, new Set());
    regionsByLanguage.get(voice.language)!.add(voice.locale);
  }
  // Start on the language of the voice in use, so the person sees their own first.
  const activeLanguage = allVoices.find((r) => r.voice.id === settings?.voice_id)?.voice.language;
  const shownFilter = filter ?? activeLanguage ?? "all";
  const rows = allVoices.filter((r) =>
    shownFilter === "all" ? true : shownFilter === "installed" ? r.installed : r.voice.language === shownFilter,
  );
  const filterOptions: SelectOption[] = [
    { value: "installed", label: "Installed voices", hint: String(installedVoiceCount) },
    { value: "all", label: "All languages", hint: String(allVoices.length) },
    ...languages.map((l) => ({
      value: l,
      label: languageLabel(l),
      hint: String(allVoices.filter((r) => r.voice.language === l).length),
    })),
  ];
  const languageOptions: SelectOption[] = [
    { value: "auto", label: "Follow my language" },
    ...languages.map((l) => ({ value: l, label: languageLabel(l) })),
  ];

  if (!inTauri()) {
    return (
      <div className="surface">
        <div className="surface-inner">
          <h1>Voice</h1>
          <p className="lede">Voice is part of the desktop app.</p>
        </div>
      </div>
    );
  }

  return (
    <div className="surface">
      <div className="surface-inner">
      <h1>Voice</h1>
      <p className="lede">How I hear you, how I sound, and how you talk to me.</p>

      {error && <p className="hw-note error">{error}</p>}

      <Section
        title="Hearing"
        aside={status && <State tone={inUse ? "running" : "idle"}>{inUse ? "Installed" : "Not installed"}</State>}
        help="How I understand what you say. It runs on your computer. You download and switch it in Runtime."
      >
        <Rows>
          <Row
            label="In use"
            action={
              <button className="link-button" onClick={() => openRuntime("voice")}>
                Manage in Runtime →
              </button>
            }
          >
            {inUse?.name ?? "—"}
          </Row>
        </Rows>
      </Section>

      <MicTest />

      <Section
        title="Voices"
        aside={<State tone={installedVoiceCount > 0 ? "running" : "idle"}>{installedVoiceCount} installed</State>}
        help="Pick the voice I speak with. A voice downloads once and then works without a connection. Voices come in many languages; get the ones you need."
      >
        <div className="voice-rt-filter">
          <Select
            label="Which voices to show"
            value={shownFilter}
            options={filterOptions}
            onChange={setFilter}
          />
        </div>
        <div className="rt-rows">
          {rows.map(({ model, voice, installed }) => {
            const active = settings?.voice_id === voice.id;
            const working = busy === model.id;
            const set = model.voices.length > 1;
            return (
              <div key={voice.id} className={`rt-row rt-choice voice-rt-row${active ? " active" : ""}`}>
                <button
                  className="voice-rt-pick"
                  aria-pressed={active}
                  disabled={!installed}
                  title={installed ? undefined : "Download it first"}
                  onClick={() => void save("voice.voice_id", voice.id)}
                >
                  <span className="rt-radio" aria-hidden="true" />
                  <span className="voice-rt-who">
                    <span className="rt-name">{voice.name}</span>
                    <span className="voice-rt-meta">
                      {[
                        regionTag(voice.locale, regionsByLanguage),
                        model.license,
                        installed ? null : model.size_label.replace("About ", ""),
                        set ? `set of ${model.voices.length}` : null,
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                    </span>
                  </span>
                </button>
                {working && prog ? (
                  <div className="dl-progress voice-rt-dl">
                    <div className="dl-bar" style={{ width: pct !== null ? `${pct}%` : "40%" }} />
                    <span className="dl-pct">{prog.label}</span>
                  </div>
                ) : installed ? (
                  <>
                    <button
                      className="btn-secondary voice-rt-play"
                      disabled={playing === voice.id}
                      onClick={() => void play(voice.id, voice.language)}
                      aria-label={`Hear ${voice.name}`}
                    >
                      {playing === voice.id ? "Playing…" : "Hear it"}
                    </button>
                    <button
                      className="voice-rt-remove"
                      disabled={!!busy}
                      title={set ? "Removes every voice in this set" : "Remove this voice"}
                      aria-label={`${set ? "Remove the set with" : "Remove"} ${voice.name}`}
                      onClick={() =>
                        void work(model.id, async () => {
                          const left = await voiceDelete("voice", model.id);
                          // The voice in use went with it: carry on with one that is still here.
                          // Same language first.
                          const gone = model.voices.find((v) => v.id === settings?.voice_id);
                          const still = (catalog?.voices ?? []).filter((m) => left.voices.includes(m.id)).flatMap((m) => m.voices);
                          const next = still.find((v) => v.language === gone?.language) ?? still[0];
                          if (gone && next) await setSetting("voice.voice_id", next.id);
                        })
                      }
                    >
                      {set ? "Remove set" : "Remove"}
                    </button>
                  </>
                ) : (
                  <button
                    className="btn-secondary voice-rt-get"
                    disabled={!!busy}
                    aria-label={`Download ${voice.name}`}
                    onClick={() => void work(model.id, () => voiceDownload("voice", model.id, setProg))}
                  >
                    Download
                  </button>
                )}
              </div>
            );
          })}
          {rows.length === 0 && <p className="rt-note">No voices are installed yet. Pick a language above.</p>}
        </div>
      </Section>

      {settings && (
        <Section title="How I talk with you">
          <Rows>
          <div className="rt-row voice-rt-field">
            <label htmlFor="voice-rt-speed">Speaking speed</label>
            <input
              id="voice-rt-speed"
              className="voice-rt-slider"
              type="range"
              min={0.8}
              max={1.3}
              step={0.05}
              value={settings.speed}
              style={{ "--fill": `${((settings.speed - 0.8) / 0.5) * 100}%` } as React.CSSProperties}
              onChange={(e) => setSettings({ ...settings, speed: Number(e.target.value) })}
              onPointerUp={() => void save("voice.speed", String(settings.speed))}
              onKeyUp={() => void save("voice.speed", String(settings.speed))}
            />
            <span className="voice-rt-value">{settings.speed.toFixed(2)}×</span>
          </div>
          <div className="rt-row voice-rt-field">
            <label htmlFor="voice-rt-language">Language</label>
            <Select
              id="voice-rt-language"
              label="Language"
              value={settings.language}
              options={languageOptions}
              onChange={(v) => void save("voice.language", v)}
            />
          </div>
          <HotkeyField
            value={settings.hotkey}
            fallback={DEFAULT_VOICE_HOTKEY}
            label="Shortcut"
            onPick={(spec) => {
              setVoiceHotkey(spec);
              void save("voice.hotkey", spec);
            }}
          />
          <label className="rt-row voice-rt-check">
            <input
              type="checkbox"
              checked={settings.cut_in}
              onChange={(e) => void save("voice.cut_in", e.target.checked ? "on" : "off")}
            />
            <span>
              Let me cut in. Speak while I am talking and I stop. Turn this off if I stop by mistake, for example
              on speakers; the Stop button and Escape always work.
            </span>
          </label>
          </Rows>
        </Section>
      )}

      <VoiceControlSettings hasVoice={installedVoiceCount > 0} />
      </div>
    </div>
  );
}

/** `VC-UI-5`, `VC-11`: the voice control bar's settings, while that experiment is on. */
function VoiceControlSettings({ hasVoice }: { hasVoice: boolean }) {
  const on = useAppStore((s) => experimentOn(s, "voice-control"));
  const models = useAppStore((s) => s.models);
  const [picked, setPicked] = useState<string | null>(null);
  const [bar, setBar] = useState<VoiceControlState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [listener, setListener] = useState("local");
  /** `VC-UI-13`: the question before the live model is switched on, with its price. */
  const [asking, setAsking] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);

  useEffect(() => {
    if (!on) return;
    getSetting(LISTENER_KEY)
      .then((v) => setListener(v === "live" ? "live" : "local"))
      .catch(() => undefined);
    getSetting(MODEL_KEY)
      .then((v) => setPicked(v ?? ""))
      .catch(() => setPicked(""));
    voiceControlState()
      .then(setBar)
      .catch((e) => setError(String(e)));
  }, [on]);

  async function pickShortcut(spec: string) {
    setError(null);
    try {
      await voiceControlShortcut(spec);
    } catch (e) {
      // The backend keeps why it could not have it, and the state below says so.
      setError(String(e));
    }
    try {
      const next = await voiceControlState();
      setBar(next);
      if (next.shortcut_error) setError(null);
    } catch (e) {
      setError(String(e));
    }
  }

  function keep(who: string) {
    setListener(who);
    void setSetting(LISTENER_KEY, who);
  }

  /** The live model is asked about first, and only when the key may use it. */
  async function pickListener(who: string) {
    setError(null);
    if (who !== "live") {
      keep(who);
      return;
    }
    setChecking(true);
    try {
      setAsking(await voiceControlLiveCheck());
    } catch (e) {
      setError(typeof e === "string" ? e : "That did not work. Try again.");
    } finally {
      setChecking(false);
    }
  }

  if (!on || picked === null) return null;
  const options: SelectOption[] = [
    { value: "", label: "Same as my default" },
    ...models.filter(isChatModel).map((m) => ({ value: m.id, label: m.name })),
  ];
  // A model that was picked and is gone must not look like the default.
  if (!options.some((o) => o.value === picked)) options.push({ value: picked, label: "A model that is not here now" });

  return (
    <Section
      title="Voice control"
      help="A small bar on top of your apps: say what you want, and I do it there. For its model, a fast one that can see works best."
    >
      <Rows>
        {bar?.live_key && (
          <div className="rt-row voice-rt-field">
            <label htmlFor="voice-rt-listener">Who listens</label>
            <Select
              id="voice-rt-listener"
              label="Who listens"
              value={listener}
              options={LISTENERS}
              onChange={(v) => void pickListener(v)}
            />
            {checking && <span className="voice-rt-value">Asking OpenRouter…</span>}
          </div>
        )}
        {bar && (
          <HotkeyField
            value={bar.shortcut}
            fallback={DEFAULT_BAR_HOTKEY}
            label="Shortcut"
            onPick={(spec) => void pickShortcut(spec)}
          />
        )}
        {(error ?? bar?.shortcut_error) && (
          <p className="hw-note error" role="alert">
            {error ?? bar?.shortcut_error}
          </p>
        )}
        <div className="rt-row voice-rt-field">
          <label htmlFor="voice-rt-control-model">Model</label>
          <Select
            id="voice-rt-control-model"
            label="Model for voice control"
            value={picked}
            options={options}
            onChange={(v) => {
              setPicked(v);
              void setSetting(MODEL_KEY, v);
            }}
          />
        </div>
        {bar && (
          <label className="rt-row voice-rt-check">
            <input
              type="checkbox"
              checked={bar.speak}
              onChange={(e) => {
                const speak = e.target.checked;
                setBar({ ...bar, speak });
                void setSetting(SPEAK_KEY, speak ? "on" : "off");
              }}
            />
            <span>Say my answers out loud{bar.speak && !hasVoice && ". For that, download a voice above."}</span>
          </label>
        )}
      </Rows>
      <div className="rt-actions">
        <button className="btn-secondary" onClick={() => void voiceControlOpen().catch((e) => setError(String(e)))}>
          Open the bar
        </button>
      </div>
      {asking !== null && (
        <ConfirmDialog
          tone="primary"
          title="Let Gemini listen and look?"
          body={`While the bar is open, your voice goes to Google through OpenRouter, with about one picture a second of the window in front, if I may use that app. ${asking} Close or mute the bar and it stops.`}
          confirmLabel="Let Gemini listen"
          onConfirm={() => {
            setAsking(null);
            keep("live");
          }}
          onCancel={() => setAsking(null)}
        />
      )}
    </Section>
  );
}

/** A shortcut and its "Change": press it, then the new combination. Escape gives
 * up. `fallback` is what "Reset" goes back to. */
function HotkeyField({
  value,
  fallback,
  label,
  onPick,
}: {
  value: string;
  fallback: string;
  label: string;
  onPick: (spec: string) => void;
}) {
  const [picking, setPicking] = useState(false);

  useEffect(() => {
    if (!picking) return;
    const onKey = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();
      if (e.key === "Escape") {
        setPicking(false);
        return;
      }
      const spec = hotkeyFromEvent(e);
      if (!spec) return;
      setPicking(false);
      onPick(spec);
    };
    // Capture phase: the app's own shortcuts must not see this key press.
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [picking, onPick]);

  return (
    <div className="rt-row voice-rt-field">
      <span className="voice-rt-label">{label}</span>
      <kbd className="voice-rt-key">{picking ? "Press the keys…" : value}</kbd>
      <button className="btn-secondary" onClick={() => setPicking(!picking)}>
        {picking ? "Cancel" : "Change"}
      </button>
      {!picking && value !== fallback && (
        <button className="btn-secondary" onClick={() => onPick(fallback)}>
          Reset
        </button>
      )}
    </div>
  );
}

/** Opens the mic for a moment and shows how loud it hears you. It closes when
 * stopped or when the page is left (`VXP-3`). */
function MicTest() {
  const [on, setOn] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [level, setLevel] = useState(0);
  const audio = useRef<VoiceAudio | null>(null);

  function stop() {
    audio.current?.stop();
    audio.current = null;
    setOn(false);
    setLevel(0);
  }
  useEffect(() => stop, []);

  async function start() {
    setNote(null);
    const a = new VoiceAudio({ onLevel: (input) => setLevel(Math.min(1, input * 6)) });
    try {
      await a.start({ playback: false });
      audio.current = a;
      setOn(true);
    } catch (e) {
      setNote(e instanceof Error ? e.message : "The microphone could not be started.");
    }
  }

  return (
    <Section
      title="Microphone"
      aside={on && <State tone="running">Listening</State>}
      help="Say something. The bar moves when I can hear you."
    >
      {note && <p className="hw-note error">{note}</p>}
      <div className="voice-rt-meter" aria-hidden="true">
        <div className="voice-rt-meter-fill" style={{ width: `${Math.round(level * 100)}%` }} />
      </div>
      <div className="rt-actions">
        <button className="btn-secondary" onClick={on ? stop : () => void start()}>
          {on ? "Stop listening" : "Test the microphone"}
        </button>
      </div>
    </Section>
  );
}
