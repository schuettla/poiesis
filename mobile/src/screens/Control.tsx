import { useEffect } from "react";
import ApprovalCard from "../components/ApprovalCard";
import DesktopView from "../components/DesktopView";
import { Answer } from "../components/Message";
import TopBar from "../components/TopBar";
import VoiceBar from "../components/VoiceBar";
import { shownAnswer, useControl } from "../control";
import { dropQuestion, useStore } from "../store";
import { statusLine } from "../types";
import { controlSession } from "../voice/controller";

/**
 * Voice control (VC-UI-10, VC-UI-11): what you say happens in the apps on your computer. The picture shows the
 * window, the middle the last command, and the voice bar at the bottom is the one of a chat.
 */
export default function Control() {
  const c = useControl();
  const { link, desktop, approvals, questions, answer } = useStore();
  const computer = desktop ?? "your computer";
  const card = approvals.find((a) => a.conversationId === c.chat);
  const question = questions.find((q) => q.conversationId === c.chat);
  const live = c.status === "ready";

  useEffect(() => {
    void useControl.getState().open();
    // In the background there is no mic, as in voice mode. Back in front it listens again.
    const onVisible = () => void (document.hidden ? useControl.getState().pause() : useControl.getState().resume());
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      document.removeEventListener("visibilitychange", onVisible);
      // The mic is on only while this screen is.
      void useControl.getState().pause();
    };
  }, []);

  // Go on in the same session once the computer is there again, and not in a tight loop.
  useEffect(() => {
    if (link !== "connected" || c.status !== "lost") return;
    const again = setTimeout(() => void useControl.getState().resume(), 3000);
    return () => clearTimeout(again);
  }, [link, c.status]);

  const out = link !== "connected";
  const line =
    out || c.status === "lost" ? statusLine(link, desktop) : c.app ? `${c.app} on ${computer}` : computer;
  const reply = shownAnswer(c.answer);

  return (
    <section className="screen control">
      <TopBar title="Voice control" line={line} link={link} working={c.working} onBack={c.leave} />
      {c.status === "refused" || c.status === "ended" ? (
        <div className="empty-art">
          <h2>{c.refusal?.title}</h2>
          <p>{c.refusal?.text}</p>
          <div className="control-retry">
            <button className="btn btn-primary" onClick={() => void c.open()}>
              Try again
            </button>
            <button
              className="btn btn-secondary"
              onClick={() => {
                void c.close(false);
                useStore.getState().newChat();
              }}
            >
              New chat
            </button>
          </div>
        </div>
      ) : (
        <>
          <div className="control-body">
            {c.view && <DesktopView view={c.view} card={card} rings={c.rings} onLook={() => void c.look(true)} />}
            <div className="scroll control-last">
              {!c.said && !c.view && c.status === "ready" && (
                <div className="control-start">
                  <h2>What should I do on {computer}?</h2>
                  <p>"Open Notepad and write a short poem"</p>
                  <p>"Make the heading bold"</p>
                  <p>"Scroll down"</p>
                </div>
              )}
              {c.status === "lost" && <p className="chat-note">I lost your computer. I am looking for it.</p>}
              {c.said && (
                <article className="message message-user">
                  <p className="message-text">{c.said}</p>
                </article>
              )}
              {c.steps.map((s) => (
                <p key={s.id} className="control-step">
                  <span className={s.done || !c.working ? undefined : "live-words"}>{s.text}</span>
                </p>
              ))}
              {reply && <Answer text={reply} />}
              {c.note && <p className="chat-note">{c.note}</p>}
              {c.error && <p className="chat-note chat-error">{c.error}</p>}
            </div>
          </div>
          {(card || question) && (
            <div className="control-asks">
              {card ? (
                <ApprovalCard card={card} voice onAnswer={(allow) => void answer(card.id, allow)} />
              ) : (
                question && (
                  <section className="card approval" role="alertdialog" aria-label="Poiesis is asking">
                    <p className="approval-question">{question.question}</p>
                    <div className="card-actions">
                      {question.options.slice(0, 3).map((o) => (
                        <button
                          key={o}
                          className="btn btn-secondary"
                          onClick={() => {
                            dropQuestion(question.id);
                            void c.say(o);
                          }}
                        >
                          {o}
                        </button>
                      ))}
                    </div>
                  </section>
                )
              )}
            </div>
          )}
          {live || c.status === "lost" ? (
            <VoiceBar
              control={{
                working: c.working,
                stop: () => void c.stop(),
                mute: (muted) => controlSession()?.setMuted(muted),
                end: c.leave,
                retry: () => void c.open(),
              }}
            />
          ) : null}
        </>
      )}
      {c.asking && (
        <div className="sheet-backdrop" onClick={c.keepOpen}>
          <div className="sheet" role="dialog" aria-label="Stop what I am doing?" onClick={(e) => e.stopPropagation()}>
            <span className="sheet-grip" aria-hidden />
            <h2>Stop what I am doing?</h2>
            <p>Or let me finish on your computer while you are away from this screen.</p>
            <div className="sheet-actions">
              <button className="btn btn-danger" onClick={() => void c.close(true)}>
                Stop and close
              </button>
              <button className="btn btn-secondary" onClick={() => void c.close(false)}>
                Let it finish
              </button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
