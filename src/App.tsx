import { useEffect } from "react";
import { useAppStore, useLiveItems } from "./lib/store";
import { inTauri, voiceSettings } from "./lib/api";
import { useReportUse } from "./lib/useReportUse";
import { useFirstSteps } from "./lib/useFirstSteps";
import { hideVoiceSurface, openVoice } from "./lib/voice/controller";
import { getVoiceHotkey, matchesHotkey, setVoiceHotkey } from "./lib/voice/hotkey";
import { useVoiceStore } from "./lib/voice/voiceStore";
import TopBar from "./components/TopBar/TopBar";
import Rail from "./components/Rail/Rail";
import Workbench from "./components/Workbench/Workbench";
import ItemView from "./components/Workbench/ItemView";
import Chat from "./routes/Chat";
import Start from "./routes/Start";
import SettingsHub, { isHubView } from "./routes/SettingsHub";
import ControlCenter from "./routes/ControlCenter";
import Library from "./routes/Library";
import ProjectView from "./routes/ProjectView";
import ProjectsOverview from "./routes/ProjectsOverview";
import PermissionPanel from "./components/SidePanel/PermissionPanel";
import ContextPanel from "./components/Context/ContextPanel";
import ContextUsageDialog from "./components/Context/ContextUsageDialog";
import MediaConsentDialog from "./components/Confirm/MediaConsentDialog";
import PresetDialog from "./components/Self/PresetDialog";
import ImageLightbox from "./components/Conversation/ImageLightbox";
import CommandPalette from "./components/CommandPalette/CommandPalette";
import SessionDetails from "./components/SessionDetails/SessionDetails";
import UnsavedClose from "./components/Workbench/UnsavedClose";
import "./App.css";

export default function App() {
  const view = useAppStore((s) => s.view);
  const bootstrap = useAppStore((s) => s.bootstrap);
  const railCollapsed = useAppStore((s) => s.railCollapsed);
  const dockOpen = useAppStore((s) => s.dockOpen);
  const toggleDock = useAppStore((s) => s.toggleDock);
  const dockWidth = useAppStore((s) => s.dockWidth);
  const dockDragging = useAppStore((s) => s.dockDragging);
  const railWidth = useAppStore((s) => s.railWidth);
  const railDragging = useAppStore((s) => s.railDragging);
  // `SHL-27`: the open item, in the conversation's own column.
  const { activeKey } = useLiveItems();

  useEffect(() => {
    bootstrap();
  }, [bootstrap]);

  // `SLP-1`: the daily tidy-up starts when the app has been quiet, and stops on a key.
  useReportUse();

  // Nothing to chat with yet: open the first-steps screen, once per launch.
  useFirstSteps();

  // `UPD-6`: the arrival receipt and the startup update check. Waits for
  // bootstrap, and the check itself waits a few seconds more, so neither
  // competes with the first paint.
  const bootstrapped = useAppStore((s) => s.bootstrapped);
  const initUpdates = useAppStore((s) => s.initUpdates);
  useEffect(() => {
    if (bootstrapped) void initUpdates();
  }, [bootstrapped, initUpdates]);

  // Ctrl+\ mirrors the header toggle, matching the rail's place in the shell.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key === "\\") {
        e.preventDefault();
        toggleDock();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [toggleDock]);

  // `VOC-UI-9`: the voice hotkey opens a voice conversation, or ends the one
  // that is open. The key is a setting (changed on the Voice page).
  useEffect(() => {
    if (!inTauri()) return;
    voiceSettings()
      .then((v) => setVoiceHotkey(v.hotkey))
      .catch(() => undefined);
    const onKey = (e: KeyboardEvent) => {
      if (!matchesHotkey(e, getVoiceHotkey())) return;
      e.preventDefault();
      // Switches between voice and chat; the conversation stays live, and the
      // top bar and composer say so while the mic is open. End is in the surface.
      if (useVoiceStore.getState().shown) hideVoiceSurface();
      else if (useAppStore.getState().view === "chat" && useAppStore.getState().activeConversationId) void openVoice();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // `Ctrl /` from anywhere: go to the chat, put a `/` in the composer and let
  // its menu open itself. Unlike `Ctrl+W` this fires while typing, because the
  // composer is exactly where it is meant to be used.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.shiftKey || e.altKey || e.key !== "/") return;
      e.preventDefault();
      const s = useAppStore.getState();
      if (s.view !== "chat") s.setView("chat");
      s.requestComposer("/");
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // `SHL-18`/`SHL-24`: what is left of the strip's keyboard bindings. Reads
  // live state via `getState()` on each keydown rather than subscribing, so
  // this effect never needs to re-run — and skips entirely while a text field
  // holds focus, the Composer included, so none of this fights with typing.
  //
  // Only `Ctrl+W`. Cycling chats with `Ctrl+Tab` and reaching the nth one with
  // `Ctrl+1`..`Ctrl+9` both addressed a list of open sessions, and there is no
  // such list any more: a chat is a destination, reached from the Rail.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey)) return;
      if (e.key !== "w" && e.key !== "W") return;
      const el = document.activeElement;
      const typing =
        el instanceof HTMLElement &&
        (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.isContentEditable);
      if (typing) return;
      const s = useAppStore.getState();
      // Closing is only ever about the sidebar's item tabs; nothing else in
      // the shell is a thing you hold open. With none, the binding does
      // nothing rather than closing the window out from under the user.
      if (s.activeItemId) {
        e.preventDefault();
        s.closeItem(s.activeItemId);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // `START-1`: with no chat open, the chat's place is the Start page.
  const onStart = useAppStore((s) => s.view === "chat" && !s.activeConversationId);
  // A route takes the whole window, so it takes the sidebar with it.
  const showDock = view === "chat" && !onStart;
  // Driving the width from here (rather than a CSS class) is what lets the
  // same property serve both the show/hide animation and the drag.
  const width = showDock && dockOpen ? dockWidth : 0;
  // An item belongs to a conversation, so a route takes it away too. `null`
  // here is the session tab being the selected one — tabs may still be open.
  const showItem = view === "chat" && activeKey !== null;

  return (
    <div
      className={[
        "app",
        railCollapsed ? "rail-collapsed" : "",
        showDock ? "" : "no-dock",
        showDock && !dockOpen ? "dock-collapsed" : "",
        dockDragging || railDragging ? "dock-dragging" : "",
        showItem ? "item-open" : "",
      ]
        .filter(Boolean)
        .join(" ")}
      // `--rail-open-w` is the rail's own width, which it keeps while it slides out;
      // `--rail-w` is the column it gets. Capped at 40vw so a narrow window is never
      // mostly rail.
      style={
        {
          "--dock-w": `${width}px`,
          "--rail-open-w": `min(${railWidth}px, 40vw)`,
          "--rail-w": railCollapsed ? "0px" : `min(${railWidth}px, 40vw)`,
        } as React.CSSProperties
      }
    >
      <TopBar />
      <Rail />
      {view === "chat" && (onStart ? <Start /> : <Chat />)}
      {showItem && <ItemView />}
      {/* Asked of the hub rather than restated here. The copy of this list that
          used to live in this file was missing "usage", so that tab rendered an
          empty window instead of the panel. */}
      {isHubView(view) && <SettingsHub />}
      {view === "library" && <Library />}
      {view === "control" && <ControlCenter />}
      {view === "projects" && <ProjectsOverview />}
      {view === "project" && <ProjectView />}
      {/* Stays mounted while collapsed so the column can animate shut — an
          unmount would blank it instantly and leave the grid sliding over
          nothing. */}
      {showDock && <Workbench />}
      <PermissionPanel />
      <ContextPanel />
      <ContextUsageDialog />
      <MediaConsentDialog />
      <PresetDialog />
      <ImageLightbox />
      <CommandPalette />
      <SessionDetails />
      <UnsavedClose />
    </div>
  );
}
