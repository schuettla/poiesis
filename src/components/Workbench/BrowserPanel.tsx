import { useEffect, useState } from "react";
import { dismissLoginOffer, saveOfferedLogin } from "../../lib/api";
import { useAppStore } from "../../lib/store";
import ImageByPath from "../Conversation/ImageByPath";

/**
 * `BRW-UI-1`: the browser as a felt presence, not a background process — a
 * live page, a screenshot, and a plain-past-tense action trail, shown while a
 * session is open for this conversation and for as long as it takes to read
 * that it closed.
 */
export default function BrowserPanel({ conversationId }: { conversationId: string }) {
  const session = useAppStore((s) => s.browserSessions[conversationId]);
  const stopBrowsing = useAppStore((s) => s.stopBrowsing);
  const dismiss = useAppStore((s) => s.dismissBrowserPanel);
  const setView = useAppStore((s) => s.setView);
  const [expanded, setExpanded] = useState(false);
  // `VLT-UI-3`: the offer to keep a login the person typed. Answered once per website.
  const [answered, setAnswered] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const [offerError, setOfferError] = useState<string | null>(null);
  useEffect(() => {
    if (saved === null) return;
    const t = setTimeout(() => setSaved(null), 6000);
    return () => clearTimeout(t);
  }, [saved]);

  // The fetch lives in `Workbench`, not here: this component only mounts once
  // the Browser tab exists, and the tab only exists once the fetch has come
  // back — asking from inside it could never have populated an empty store.
  if (!session) return null;
  const closed = session.closed;
  const offer = session.login_offer && session.login_offer !== answered ? session.login_offer : null;
  const saveOffer = async () => {
    try {
      const login = await saveOfferedLogin(conversationId);
      setAnswered(session.login_offer ?? null);
      setSaved(login.name);
      setOfferError(null);
    } catch (e) {
      setOfferError(String(e).replace(/^Error: /, ""));
    }
  };
  const turnDown = () => {
    setAnswered(session.login_offer ?? null);
    setOfferError(null);
    void dismissLoginOffer(conversationId);
  };

  return (
    <section className="wb-section-block wb-browser">
      <div className="wb-section wb-browser-head">
        <span className="wb-browser-glyph" aria-hidden="true">
          ◇
        </span>
        <span className="wb-browser-title">
          {closed
            ? "I closed the page."
            : session.domain
              ? // `EYE-UI-2`: a model that cannot see reads the page, and says so.
                `I'm ${session.reading ? "reading" : "looking at"} ${session.domain}.`
              : "Opening a page…"}
        </span>
        <button
          className="wb-browser-stop"
          onClick={() => (closed ? dismiss(conversationId) : stopBrowsing(conversationId))}
        >
          {closed ? "Dismiss" : "Stop browsing"}
        </button>
      </div>
      {!closed && session.title && <p className="wb-browser-page-title">{session.title}</p>}
      {!closed && session.screenshot && (
        <button
          className={`wb-browser-shot ${expanded ? "expanded" : ""}`}
          onClick={() => setExpanded((e) => !e)}
          aria-label={expanded ? "Shrink the screenshot" : "View the screenshot full size"}
        >
          <ImageByPath path={session.screenshot} alt="Browser screenshot" />
        </button>
      )}
      {!closed && session.screenshot && session.seen === session.screenshot && (
        <p className="wb-browser-seen">This is what I looked at.</p>
      )}
      {!closed && session.refused && (
        <p className="wb-browser-seen">This model turned pictures down; I read the page's text.</p>
      )}
      {offer && (
        <p className="wb-browser-offer">
          You signed in to {offer}. Save that login to the Vault?{" "}
          <button className="btn-text" onClick={() => void saveOffer()}>
            Save
          </button>
          <button className="btn-text" onClick={turnDown}>
            Not now
          </button>
          {offerError && <span className="wb-browser-offer-error"> {offerError}</span>}
        </p>
      )}
      {saved && !offer && (
        <p className="wb-browser-offer">
          Saved as “{saved}”.{" "}
          <button className="btn-text" onClick={() => setView("vault")}>
            Open the Vault
          </button>
        </p>
      )}
      {session.trail.length > 0 && (
        <p className="wb-browser-trail">{session.trail.join(" · ")}</p>
      )}
    </section>
  );
}
