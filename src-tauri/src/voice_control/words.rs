//! What spoken words mean to voice control (`VC-5`, `VC-6`). Plain functions over text, so the
//! computer decides in one place for the bar and, later, the phone.

use crate::permissions::Decision;

/// Only the whole sentence counts: "stop the music" is a command, not a stop.
const STOP: &[&str] = &["stop", "stop it", "stop that", "cancel", "halt", "stopp", "hör auf", "abbrechen", "aufhören"];
const NO: &[&str] = &["no", "dont", "nope", "nein", "nicht", "lass das"];
const YES: &[&str] = &["yes", "yeah", "ok", "okay", "sure", "go ahead", "do it", "ja", "mach das"];

/// Said beside a stop, a no or a yes, these change nothing: "yes please", "no thanks".
const POLITE: &[&str] = &["please", "thanks", "thank you", "bitte", "danke"];

/// The sentence without case and punctuation.
pub(super) fn plain(text: &str) -> String {
    let kept: String = text.to_lowercase().chars().filter(|c| c.is_alphanumeric() || c.is_whitespace()).collect();
    kept.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Whether a plain sentence is made of these phrases alone, with polite words between them or not.
fn only(said: &str, phrases: &[&str]) -> bool {
    let after = |phrase: &&str| {
        let rest = said.strip_prefix(*phrase)?;
        (rest.is_empty() || rest.starts_with(' ')).then(|| rest.trim_start())
    };
    phrases.iter().filter_map(after).any(|rest| rest.is_empty() || only(rest, phrases) || is_polite(rest))
        || POLITE.iter().filter_map(after).any(|rest| only(rest, phrases))
}

fn is_polite(said: &str) -> bool {
    !said.is_empty() && only(said, POLITE)
}

pub fn is_stop(text: &str) -> bool {
    only(&plain(text), STOP)
}

/// A question that waits for the person.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Asked {
    /// A permission card. `kind` is its capability, empty for a folder question.
    Permission { id: String, kind: String },
    /// A question of the model (`AGC-3`).
    Question { id: String, run_id: String },
}

impl Asked {
    pub fn id(&self) -> &str {
        match self {
            Asked::Permission { id, .. } | Asked::Question { id, .. } => id,
        }
    }
}

/// What to do with a sentence.
#[derive(Debug, PartialEq, Eq)]
pub enum Words {
    Stop,
    /// They answer the open permission card.
    Decide(Decision),
    /// A yes where only a click counts.
    NeedsClick,
    /// Something else while a card is open: the card is denied, and the words go to the run.
    DenyAndTell,
    /// They are the answer to the model's question.
    Answer,
    /// No question is open: the words are a command.
    Command,
}

/// `D2`: a spoken no always counts. A spoken yes counts only for the questions that let me start.
/// Send, pay, delete and everything else need a click, because a video in the room can say "yes".
pub fn read(open: Option<&Asked>, text: &str) -> Words {
    if is_stop(text) {
        return Words::Stop;
    }
    let kind = match open {
        None => return Words::Command,
        Some(Asked::Question { .. }) => return Words::Answer,
        Some(Asked::Permission { kind, .. }) => kind.as_str(),
    };
    let said = plain(text);
    if only(&said, NO) {
        Words::Decide(Decision::Deny)
    } else if !only(&said, YES) {
        Words::DenyAndTell
    } else {
        // The same answer as the card's first button.
        match kind {
            "desktop" | "desktop-on" => Words::Decide(Decision::Chat),
            "takeover" | "open-app" => Words::Decide(Decision::Once),
            _ => Words::NeedsClick,
        }
    }
}

/// What a sentence does, from the bar or from a phone. They decide alike, but on a phone every
/// yes is a tap (`D15`).
pub fn what_to_do(open: Option<&Asked>, text: &str, phone: bool) -> Words {
    match read(open, text) {
        Words::Decide(decision) if phone && decision != Decision::Deny => Words::NeedsClick,
        words => words,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn card(kind: &str) -> Asked {
        Asked::Permission { id: "p1".into(), kind: kind.into() }
    }

    #[test]
    fn only_the_whole_sentence_is_a_stop() {
        for said in ["Stop.", "stop it!", "  STOP THAT ", "Cancel", "Halt!", "Stopp.", "Hör auf!", "Abbrechen.", "Aufhören"] {
            assert!(is_stop(said), "{said}");
        }
        for said in ["Stop the music", "don't stop", "nonstop", "the bus stop", ""] {
            assert!(!is_stop(said), "{said}");
        }
    }

    #[test]
    fn polite_and_repeated_words_change_nothing() {
        for said in ["Please stop.", "Stop, please!", "stop stop stop", "Bitte aufhören", "stop it, thank you"] {
            assert!(is_stop(said), "{said}");
        }
        for said in ["Yes please.", "yes, yes", "Ja, bitte!", "OK, go ahead", "Yes, do it please", "sure, thanks"] {
            assert_eq!(read(Some(&card("desktop")), said), Words::Decide(Decision::Chat), "{said}");
            assert_eq!(read(Some(&card("step")), said), Words::NeedsClick, "{said}");
        }
        for said in ["No thanks.", "no, no, no", "Nein danke", "no thank you"] {
            assert_eq!(read(Some(&card("desktop")), said), Words::Decide(Decision::Deny), "{said}");
        }
        // Not an answer: nobody said yes.
        for said in ["please", "thanks", "yes but not now", "please use WordPad", "ok no", "yesterday"] {
            assert_eq!(read(Some(&card("desktop")), said), Words::DenyAndTell, "{said}");
        }
        assert!(!is_stop("please"));
        assert!(!is_stop("please stop the music"));
    }

    #[test]
    fn a_spoken_yes_never_answers_a_send_a_payment_or_a_delete() {
        // `step` covers send and delete; `payment` is its own kind. Anything unknown needs a click too.
        for kind in ["step", "payment", "vault", "app", "engine", "command", "screen", ""] {
            for said in ["yes", "Yeah.", "OK", "sure", "go ahead", "do it", "Ja.", "mach das"] {
                assert_eq!(read(Some(&card(kind)), said), Words::NeedsClick, "{kind} {said}");
            }
        }
    }

    #[test]
    fn a_spoken_yes_lets_me_start() {
        for (kind, decision) in [
            ("desktop", Decision::Chat),
            ("desktop-on", Decision::Chat),
            ("takeover", Decision::Once),
            ("open-app", Decision::Once),
        ] {
            assert_eq!(read(Some(&card(kind)), "Yes."), Words::Decide(decision), "{kind}");
        }
    }

    #[test]
    fn a_spoken_no_denies_any_question() {
        for kind in ["desktop", "takeover", "step", "payment", "app", ""] {
            for said in ["No.", "Don't!", "Don\u{2019}t", "nope", "Nein.", "nicht", "Lass das!"] {
                assert_eq!(read(Some(&card(kind)), said), Words::Decide(Decision::Deny), "{kind} {said}");
            }
        }
    }

    #[test]
    fn the_bar_and_the_phone_decide_alike() {
        let question = Asked::Question { id: "q1".into(), run_id: "r1".into() };
        for open in [None, Some(card("desktop")), Some(card("step")), Some(question)] {
            for said in ["stop", "no", "use WordPad instead", "make it bold"] {
                assert_eq!(what_to_do(open.as_ref(), said, true), what_to_do(open.as_ref(), said, false), "{said}");
            }
        }
    }

    #[test]
    fn a_spoken_yes_from_the_phone_answers_nothing() {
        for kind in ["desktop", "desktop-on", "takeover", "open-app", "step"] {
            assert_eq!(what_to_do(Some(&card(kind)), "Yes.", true), Words::NeedsClick, "{kind}");
        }
        assert_eq!(what_to_do(None, "yes", true), Words::Command);
    }

    #[test]
    fn other_words_deny_and_steer() {
        assert_eq!(read(Some(&card("desktop")), "no, use WordPad instead"), Words::DenyAndTell);
        assert_eq!(read(Some(&card("step")), "wait, change the subject first"), Words::DenyAndTell);
        assert_eq!(read(None, "make it bold"), Words::Command);
        assert_eq!(read(None, "yes"), Words::Command, "nothing is open");
        let question = Asked::Question { id: "q1".into(), run_id: "r1".into() };
        assert_eq!(read(Some(&question), "the second one"), Words::Answer);
        assert_eq!(read(Some(&question), "stop"), Words::Stop);
    }
}
