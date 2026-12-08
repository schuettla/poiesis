import { Fragment, useEffect, useRef } from "react";
import { useActiveConversation, useAppStore } from "../lib/store";
import UserTurn from "../components/Conversation/UserTurn";
import AgentRun from "../components/Conversation/AgentRun";
import CompactDivider from "../components/Conversation/CompactDivider";
import CommandNote from "../components/Conversation/CommandNote";
import SpeakerLine, { speakerChanges } from "../components/Conversation/SpeakerLine";
import RewindDialog from "../components/Conversation/RewindDialog";
import Introduction from "../components/Conversation/Introduction";
import FolderInvite from "../components/Conversation/FolderInvite";
import Orb from "../components/Orb/Orb";
import { orbForPresence } from "../components/Orb/orbState";
import Composer from "../components/Composer/Composer";
import VoiceMode from "../components/Voice/VoiceMode";
import { useVoiceStore } from "../lib/voice/voiceStore";
import { hideVoiceSurface } from "../lib/voice/controller";
import WorkspaceOffer from "../components/Workspace/WorkspaceOffer";
import WorkspaceOffBanner from "../components/Workspace/WorkspaceOffBanner";
import MemoryToast from "../components/Memory/MemoryToast";
import EmbeddingOffer from "../components/Embedding/EmbeddingOffer";
import SessionStrip from "../components/Blocks/SessionStrip";
import { AskedLine, LatestButton, useStreamNav } from "../components/Conversation/StreamNav";
import Workspace from "./Workspace";
import "../components/Conversation/Conversation.css";
import "./Chat.css";
import type { CommandNoteView, Message } from "../lib/types";
import { busyIn } from "../lib/runs";

/** One user turn plus every turn that follows it up to (not including) the
 * next user turn — a leading run of non-user messages before the first user
 * turn (rare, but possible) forms its own group. This is the unit `.turn-group`
 * wraps in the JSX below: it's what a sticky `.turn-user` needs to stay
 * pinned within so it holds for the whole exchange, not just its own height. */
function groupTurns(messages: Message[]): Message[][] {
  const groups: Message[][] = [];
  for (const m of messages) {
    if (m.role === "user" || groups.length === 0) groups.push([m]);
    else groups[groups.length - 1].push(m);
  }
  return groups;
}

/** Where each traced command sits: just before the first message made after it,
 * or at the end. A skill command (`messageId` set) is the chip on its own bubble
 * and has no line of its own. */
function placeNotes(notes: CommandNoteView[], messages: Message[]) {
  const before = new Map<string, CommandNoteView[]>();
  const end: CommandNoteView[] = [];
  for (const n of notes) {
    if (n.messageId) continue;
    const next = messages.find((m) => m.createdAt !== undefined && m.createdAt > n.at);
    if (!next) end.push(n);
    else before.set(next.id, [...(before.get(next.id) ?? []), n]);
  }
  return { before, end };
}

export default function Chat() {
  // The mode is the chat's own flag; whether its canvas is up is only the view.
  const canvasShown = useAppStore((s) => s.workspaceMode && s.workspaceShown);
  const conversation = useActiveConversation();
  const sendMessage = useAppStore((s) => s.sendMessage);
  const stopGenerating = useAppStore((s) => s.stopGenerating);
  // `PAR-6`: this chat's work only. Picture jobs register no run, so they still count.
  const busy = useAppStore((s) => busyIn(s, s.activeConversationId));
  const presence = useAppStore((s) => s.presence);
  const checkingMyself = useAppStore((s) => s.checkupRunning);
  const voiceShown = useVoiceStore((s) => s.shown);
  // `/focus`: the messages and nothing around them.
  const focus = useAppStore((s) => s.focusMode);
  const scrollRef = useRef<HTMLDivElement>(null);

  const msgs = conversation?.messages ?? [];
  const lastMessage = msgs.length ? msgs[msgs.length - 1] : undefined;
  const messageIndex = new Map(msgs.map((m, i) => [m.id, i]));

  // `UI-5`: the stream follows what is written only while the person is at the bottom; a
  // question they just sent always brings them there. Scrolled up, the Latest button is the way back.
  const nav = useStreamNav(scrollRef, msgs, conversation?.id);
  useEffect(() => {
    if (!nav.follow.current && lastMessage?.role !== "user") return;
    nav.follow.current = true;
    scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight, behavior: "smooth" });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [conversation?.messages.length, lastMessage?.text]);

  // `UI-3`: "Open the chat it came from" brings the turn that started a helper into view.
  const revealId = useAppStore((s) => s.revealMessageId);
  const clearReveal = useAppStore((s) => s.clearReveal);
  useEffect(() => {
    if (!revealId) return;
    const el = scrollRef.current?.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(revealId)}"]`);
    if (!el) return;
    nav.follow.current = false;
    el.scrollIntoView?.({ block: "start" });
    clearReveal();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [revealId, conversation?.id, conversation?.messages.length]);

  // Coming back from the canvas remounts the stream at the top. Land on the
  // latest message instead, which is what "Open in chat" is asking to read.
  useEffect(() => {
    if (canvasShown) return;
    scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight });
  }, [canvasShown]);

  const isEmpty = !conversation || conversation.messages.length === 0;
  const allNotes = useAppStore((s) => (conversation ? s.commandNotes[conversation.id] : undefined));
  const notes = placeNotes(allNotes ?? [], msgs);
  const speakers = speakerChanges(msgs);

  // A voice conversation lives over the stream. If one is up while the canvas
  // is, the canvas steps aside the way the stream does for it; the mic stays on
  // and the top bar says so.
  useEffect(() => {
    if (canvasShown && voiceShown) hideVoiceSurface();
  }, [canvasShown, voiceShown]);

  // Workspace mode with its canvas up: same session, inverted layout. The
  // composed interface is the interaction point; the stream is one switch away.
  // The composer is the same box in the same place in both views.
  if (canvasShown) {
    return (
      <>
        <Workspace />
        <Composer onSend={sendMessage} busy={busy} onStop={() => stopGenerating()} />
        <MemoryToast />
        <EmbeddingOffer />
      </>
    );
  }

  return (
    <>
      <div className="chat-body">
        <div className="main" ref={scrollRef} {...nav.handlers}>
          <div className="conversation">
            {!isEmpty && <AskedLine nav={nav} />}
            {!isEmpty && !focus && <SessionStrip />}
            {isEmpty ? (
              <div className="empty-state">
                {/* The same presence the mark in the top bar carries, at
                    avatar size: breathing at rest, and the kind of work when
                    reflection or recovery is running in the background. */}
                <Orb state={orbForPresence(presence)} size={64} />
                <p className="empty-line">No messages yet — say hello to get started.</p>
                <Introduction />
                <FolderInvite />
              </div>
            ) : (
              <div className="message-stream" data-selectable="true">
                {groupTurns(conversation!.messages).map((group) => (
                  // `.turn-user` (the first, direct child here for any group
                  // that opens with one) is `position: sticky` — this wrapper
                  // is what it stays pinned *within*, so it holds for the
                  // whole exchange rather than unsticking the instant its own
                  // small box scrolls past.
                  <div className="turn-group" key={group[0].id}>
                    {group.map((m) => {
                      const i = messageIndex.get(m.id)!;
                      const turn =
                        m.role === "user" ? (
                          <UserTurn key={m.id} message={m} focus={focus} />
                        ) : (
                          <AgentRun
                            key={m.id}
                            message={m}
                            last={i === conversation!.messages.length - 1}
                            focus={focus}
                          />
                        );
                      if (focus) return turn;
                      // The boundary sits *after* the last summarized turn, so
                      // the divider goes before the message that follows it.
                      const isFirstUnsummarized =
                        i > 0 &&
                        conversation!.messages[i - 1].id === conversation!.summaryUptoMessageId;
                      const lines = (notes.before.get(m.id) ?? []).map((n) => (
                        <CommandNote key={n.id} note={n} />
                      ));
                      // `TEAM-3`: a name where the speaker changes, after any handover line.
                      if (speakers.has(m.id)) lines.push(<SpeakerLine key={`who-${m.id}`} author={m.author!} />);
                      // `TEAM-17`: a message the person spoke to a member of the team.
                      if (m.role === "user" && m.addressed) lines.push(<p key={`to-${m.id}`} className="addressed-line">To {m.addressed}</p>);
                      if (!isFirstUnsummarized || !conversation!.summary) {
                        // A fragment, not a wrapper: a user turn is sticky within
                        // its group, and a div around it would become the box it
                        // sticks within.
                        return lines.length ? (
                          <Fragment key={`notes-${m.id}`}>
                            {lines}
                            {turn}
                          </Fragment>
                        ) : (
                          turn
                        );
                      }
                      return (
                        <div key={`div-${m.id}`}>
                          {lines}
                          <CompactDivider
                            summary={conversation!.summary}
                            conversationId={conversation!.id}
                          />
                          {turn}
                        </div>
                      );
                    })}
                  </div>
                ))}
                {!focus && notes.end.map((n) => (
                  <CommandNote key={n.id} note={n} />
                ))}
                {/* `CHK-UI-2`: said up front, because the last check is a real
                    model call and would otherwise look like nothing happened. */}
                {checkingMyself && !focus && (
                  <div className="command-note" role="status">
                    <span aria-hidden="true">◆ </span>I'm checking myself. The last check asks my model something, so
                    it takes a moment.
                  </div>
                )}
              </div>
            )}
            {!isEmpty && <LatestButton nav={nav} />}
          </div>
        </div>
        {/* Interface changes the user has not seen, offered while out of the canvas. */}
        {!voiceShown && <WorkspaceOffer />}
        {!voiceShown && <WorkspaceOffBanner />}
        {voiceShown && <VoiceMode />}
      </div>
      {/* The voice surface has its own bar, so the box is not shown under it. */}
      {!voiceShown && <Composer onSend={sendMessage} busy={busy} onStop={() => stopGenerating()} inStream />}
      <RewindDialog />
      <MemoryToast />
      <EmbeddingOffer />
    </>
  );
}
