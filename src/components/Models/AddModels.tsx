import { useEffect, useState, type ReactNode } from "react";
import { detectHardware, inTauri, runtimeOverview, type HardwareProfile } from "../../lib/api";
import { useAppStore } from "../../lib/store";
import { ChevronIcon, DownloadIcon, PlusIcon, SectionIcon } from "../Icons/Icons";

export type Door = "recommended" | "link" | "account";

function formatVram(mb: number): string {
  return mb >= 1024 ? `${(mb / 1024).toFixed(mb % 1024 === 0 ? 0 : 1)} GB` : `${mb} MB`;
}

/** One line of hardware for the Recommended door (`RTM-6`: the full panel
 * lives on Runtime). */
function hardwareLine(hw: HardwareProfile): string {
  const gpu = hw.gpus.find((g) => g.vram_mb) ?? hw.gpus[0];
  const parts = [gpu ? `${gpu.name}${gpu.vram_mb ? ` · ${formatVram(gpu.vram_mb)}` : ""}` : hw.cpu.brand];
  parts.push(`${Math.round(hw.ram_mb / 1024)} GB RAM`);
  return parts.join(" · ");
}

/** Each tab mounts its own doors; the survey is taken once, so the line under
 * "Recommended" doesn't change after every tab switch. */
let surveyed: HardwareProfile | null = null;

/** `MOD-7`: the ways a model gets into Poiesis, last on every tab of Models. */
export default function AddModels({
  door,
  onDoor,
  recommended,
  link,
  accounts,
  children,
}: {
  door: Door | null;
  onDoor: (door: Door | null) => void;
  /** What the Recommended door opens. */
  recommended: ReactNode;
  /** Left out where a model can't come from a link. */
  link?: { title: string; body: string; content: ReactNode };
  /** Provider ids that offer this kind of model; all of them when not said. */
  accounts?: string[];
  children?: ReactNode;
}) {
  const allProviders = useAppStore((s) => s.providers);
  const openProviders = useAppStore((s) => s.openProviders);
  const [hw, setHw] = useState<HardwareProfile | null>(surveyed);
  const [runtimeInstalled, setRuntimeInstalled] = useState<boolean | null>(null);
  const providers = allProviders.filter((p) => !accounts || accounts.includes(p.id));
  const unconnected = providers.filter((p) => !p.key_set);
  const toggle = (id: Door) => onDoor(door === id ? null : id);

  useEffect(() => {
    if (!inTauri() || surveyed) return;
    detectHardware()
      .then((h) => {
        surveyed = h;
        setHw(h);
      })
      .catch(() => {});
  }, []);

  // Only an open download door says whether the runtime is still to come.
  const downloads = door === "recommended" || door === "link";
  useEffect(() => {
    if (!inTauri() || !downloads) return;
    runtimeOverview()
      .then((ov) => setRuntimeInstalled(ov.installed))
      .catch(() => setRuntimeInstalled(null));
  }, [downloads]);

  return (
    <section className="model-section">
      <h2 className="section-title">Add models</h2>
      <div className="add-doors">
        <DoorCard
          icon={<DownloadIcon size={16} />}
          title="Recommended for this PC"
          body={hw ? hardwareLine(hw) : "Picks matched to your hardware"}
          action="Browse"
          open={door === "recommended"}
          onClick={() => toggle("recommended")}
        />
        {link && (
          <DoorCard
            icon={<PlusIcon size={16} />}
            title={link.title}
            body={link.body}
            action="Add"
            open={door === "link"}
            onClick={() => toggle("link")}
          />
        )}
        <DoorCard
          icon={<SectionIcon view="providers" size={16} />}
          title="Connect an account"
          body={providers.length ? providers.map((p) => p.name).join(", ") : "OpenAI, Anthropic, OpenRouter…"}
          action="Choose"
          open={door === "account"}
          onClick={() => toggle("account")}
        />
      </div>
      {runtimeInstalled === false && downloads && (
        <p className="add-help">Your first download also sets up the local runtime (≈60 MB).</p>
      )}

      {door === "recommended" && recommended}
      {door === "link" && link?.content}
      {door === "account" && (
        <div className="add-door-body account-door">
          {unconnected.length === 0 ? (
            <p className="add-help">
              Every account is connected.{" "}
              <button className="link-button inline" onClick={() => openProviders()}>
                Manage them in Providers →
              </button>
            </p>
          ) : (
            <>
              {unconnected.map((p) => (
                <button key={p.id} className="btn-secondary" onClick={() => openProviders(p.id)}>
                  {p.name}
                </button>
              ))}
              <button className="link-button" onClick={() => openProviders()}>
                Open Providers →
              </button>
            </>
          )}
        </div>
      )}
      {children}
    </section>
  );
}

function DoorCard({
  icon,
  title,
  body,
  action,
  open,
  onClick,
}: {
  icon: ReactNode;
  title: string;
  body: string;
  action: string;
  open: boolean;
  onClick: () => void;
}) {
  return (
    <button className={`add-door ${open ? "open" : ""}`} aria-expanded={open} onClick={onClick}>
      <span className="add-door-icon" aria-hidden="true">
        {icon}
      </span>
      <span className="add-door-title">{title}</span>
      <span className="add-door-body-text">{body}</span>
      <span className="add-door-action">
        {open ? "Close" : action}
        <ChevronIcon dir={open ? "up" : "right"} size={11} strokeWidth={1.8} />
      </span>
    </button>
  );
}
