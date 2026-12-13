import { useEffect, useMemo } from "react";
import { useAppStore } from "../lib/store";
import { shortTime } from "../lib/time";
import type { Conversation, Project } from "../lib/types";
import Composer from "../components/Composer/Composer";
import Orb from "../components/Orb/Orb";
import { orbForPresence } from "../components/Orb/orbState";
import { waitingLine } from "../components/Waiting/WaitingDialog";
import { ArtifactCard } from "./Library";
import "./Library.css";
import "./ProjectsOverview.css";
import "./Start.css";

const ROWS = 3;

/** `START-1`: what shows while no chat is open, so what I open on. A box to start a chat
 * with, and under it what waits, what finished, where to go on. A part with nothing in it is
 * not drawn. No chat exists until something is sent. */
export default function Start() {
  const bootstrapped = useAppStore((s) => s.bootstrapped);
  const sendMessage = useAppStore((s) => s.sendMessage);
  const presence = useAppStore((s) => s.presence);
  const conversations = useAppStore((s) => s.conversations);
  const projects = useAppStore((s) => s.projects);
  const picked = useAppStore((s) => s.startProjectId);
  const setStartProject = useAppStore((s) => s.setStartProject);
  const waiting = useAppStore((s) => s.waiting);
  const unreadIds = useAppStore((s) => s.unreadIds);
  const artifacts = useAppStore((s) => s.allArtifacts);
  const refreshAllArtifacts = useAppStore((s) => s.refreshAllArtifacts);
  const setWaitingOpen = useAppStore((s) => s.setWaitingOpen);
  const openSession = useAppStore((s) => s.openSession);
  const viewArtifact = useAppStore((s) => s.viewArtifact);

  useEffect(() => {
    if (bootstrapped) void refreshAllArtifacts();
  }, [bootstrapped, refreshAllArtifacts]);

  const { unread, recent, cards, titles } = useMemo(() => {
    const hidden = new Set(projects.filter((p) => p.archived).map((p) => p.id));
    const chats = conversations
      .filter((c) => !c.parentConversationId && !(c.projectId && hidden.has(c.projectId)))
      .sort((a, b) => b.updatedAt - a.updatedAt);
    const isUnread = (c: Conversation) => unreadIds.includes(c.id);
    const used = (p: Project) =>
      Math.max(p.updatedAt, ...chats.filter((c) => c.projectId === p.id).map((c) => c.updatedAt));
    return {
      unread: chats.filter(isUnread).slice(0, ROWS),
      recent: chats.filter((c) => !isUnread(c) && c.title !== "New chat").slice(0, ROWS),
      cards: projects
        .filter((p) => !p.archived)
        .map((p) => ({ project: p, used: used(p), chats: chats.filter((c) => c.projectId === p.id).length }))
        .sort((a, b) => b.used - a.used)
        .slice(0, ROWS),
      titles: new Map(conversations.map((c) => [c.id, c.title])),
    };
  }, [conversations, projects, unreadIds]);

  const hour = new Date().getHours();
  const time = hour >= 5 && hour < 12 ? "morning" : hour >= 12 && hour < 18 ? "afternoon" : "evening";
  const inProject = projects.find((p) => p.id === picked)?.name;

  const chatRows = (label: string, chats: Conversation[]) =>
    chats.length > 0 && (
      <section className="start-section">
        <h2 className="start-label">{label}</h2>
        {chats.map((c) => (
          <button key={c.id} className="start-row" onClick={() => void openSession(c.id)}>
            <span className="start-row-text">{c.title}</span>
            <span className="start-row-time">{shortTime(c.updatedAt)}</span>
          </button>
        ))}
      </section>
    );

  return (
    <div className="start-page">
      <div className="start-hero">
        <Orb state={orbForPresence(presence)} size={64} />
        <h1 className="start-greeting">
          Good {time}. {inProject ? `The next chat is in ${inProject}.` : "What should we work on?"}
        </h1>
      </div>
      {/* Not before the start has finished: what is sent then would have no model yet. */}
      {bootstrapped && <Composer onSend={sendMessage} />}
      <div className="start-board">
        {(waiting.length > 0 || unread.length > 0 || recent.length > 0) && (
          <div className="start-lists">
            {(waiting.length > 0 || unread.length > 0) && (
              <div>
                {waiting.length > 0 && (
                  <section className="start-section">
                    <h2 className="start-label">Waiting for you</h2>
                    {waiting.slice(0, ROWS).map((p) => (
                      <button key={p.id} className="start-row" onClick={() => setWaitingOpen(true)}>
                        <span className="start-row-text">{waitingLine(p)}</span>
                      </button>
                    ))}
                    {waiting.length > ROWS && (
                      <button className="start-row start-more" onClick={() => setWaitingOpen(true)}>
                        {waiting.length - ROWS} more
                      </button>
                    )}
                  </section>
                )}
                {chatRows("Done while you were away", unread)}
              </div>
            )}
            {recent.length > 0 && <div>{chatRows("Continue", recent)}</div>}
          </div>
        )}

        {cards.length > 0 && (
          <section className="start-section">
            <h2 className="start-label">Projects</h2>
            <div className="start-cards">
              {cards.map(({ project, used, chats }) => (
                <button
                  key={project.id}
                  className="project-card start-project"
                  aria-pressed={picked === project.id}
                  title={picked === project.id ? "Do not start in this project" : "Start the next chat in this project"}
                  onClick={() => setStartProject(picked === project.id ? null : project.id)}
                >
                  <span className="project-card-head">
                    <span className={`project-dot ${project.rootPath ? "has-folder" : ""}`} aria-hidden="true" />
                    <span className="project-card-title">{project.name}</span>
                  </span>
                  <span className="project-card-path">{project.rootPath ?? "No working folder"}</span>
                  <span className="project-card-meta">
                    <span>
                      {chats} chat{chats === 1 ? "" : "s"}
                    </span>
                    <span>{shortTime(used)}</span>
                  </span>
                </button>
              ))}
            </div>
          </section>
        )}

        {artifacts.length > 0 && (
          <section className="start-section">
            <h2 className="start-label">Recently made</h2>
            <div className="start-cards start-made">
              {artifacts.slice(0, 4).map((a) => (
                <ArtifactCard
                  key={a.id}
                  artifact={a}
                  conversationTitle={a.conversation_id ? titles.get(a.conversation_id) : undefined}
                  onClick={() => void viewArtifact(a)}
                />
              ))}
            </div>
          </section>
        )}
      </div>
    </div>
  );
}
