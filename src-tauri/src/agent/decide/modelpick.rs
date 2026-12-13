//! `PICK-1`: Auto. The decision model is asked one thing about the first message of a
//! chat: how hard is it? Code maps the answer to the person's quick, everyday or deep
//! model. It never sees a model's name, so a new model needs nothing from here.

use serde::Serialize;

use super::policy::Purpose;
use super::sites::SiteAsk;
use super::{Answer, Question, Verdict};

pub const ID: &str = "hardness";

/// Lowest first. Each text starts with the word the seed set and [`Level`] use.
const LEVELS: [&str; 3] = [
    "quick: a greeting, a short fact, a small rewrite, a translation or a change of format. A small fast model does it well.",
    "everyday: an ordinary question, an explanation, a summary, an email or a small piece of code.",
    "deep: long reasoning, planning, hard debugging, a larger piece of code, careful analysis or many steps.",
];

/// Deep from this probability of the top level. A wrong downgrade costs more than a wrong
/// upgrade, so this bar is the low one.
const DEEP_AT: f32 = 0.5;
/// Quick only from this probability of the bottom level.
const QUICK_AT: f32 = 0.8;
/// Everyday counts as judged, and is kept for the chat, when it is at least this likely.
const SURE_EVERYDAY: f32 = 0.5;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Level {
    Quick,
    Everyday,
    Deep,
}

/// What is known about a message beside its words.
#[derive(Debug, Clone, Copy, Default)]
pub struct Facts {
    pub files: usize,
    pub pictures: bool,
    pub folder: bool,
    /// A later message in a chat under way, asked to see whether the chat got harder (`PICK-7`).
    pub later: bool,
}

/// The level's own text, for the seed set, which names a level in one word.
pub fn level_text(word: &str) -> Option<&'static str> {
    LEVELS.iter().find(|l| l.split(':').next() == Some(word)).copied()
}

pub fn ask_for(message: &str, facts: Facts) -> SiteAsk {
    let yes = |b: bool| if b { "yes" } else { "no" };
    SiteAsk {
        state: format!(
            "A person sent {} to an AI assistant:\n\"{message}\"\n\n\
             Attached files: {}. Pictures attached: {}. Works in a project folder: {}. Length: {} characters.",
            if facts.later { "a message in a chat already under way" } else { "the first message of a chat" },
            facts.files,
            yes(facts.pictures),
            yes(facts.folder),
            message.chars().count()
        ),
        id: ID,
        question: Question::Score {
            instructions: "How hard is it to answer this well?".into(),
            levels: LEVELS.iter().map(|l| (*l).to_string()).collect(),
        },
    }
}

/// The level, and whether the model was sure enough to keep it for the chat.
pub fn level_from(v: &Verdict) -> Option<(Level, bool)> {
    let Answer::Score { probs, .. } = v.get(ID)? else { return None };
    let [quick, everyday, deep] = probs[..] else { return None };
    // The deep bar is the policy row's own, so a fit moves both together.
    let deep_bar = Purpose::ModelPick.policy().act_at.at(v.calibrated).min(DEEP_AT);
    Some(if deep >= deep_bar {
        (Level::Deep, true)
    } else if quick >= QUICK_AT {
        (Level::Quick, true)
    } else {
        (Level::Everyday, everyday >= SURE_EVERYDAY)
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent::decide::{BackendId, Verdict};
    use std::collections::BTreeMap;

    fn says(quick: f32, everyday: f32, deep: f32) -> Verdict {
        Verdict {
            id: "v".into(),
            answers: BTreeMap::from([(
                ID.to_string(),
                Answer::Score { score: 0.0, probs: vec![quick, everyday, deep], confidence: 0.0 },
            )]),
            backend: BackendId::Local { model: "t".into() },
            calibrated: false,
            ms: 1,
        }
    }

    #[test]
    fn deep_is_easy_to_reach_and_quick_is_hard() {
        assert_eq!(level_from(&says(0.1, 0.4, 0.5)), Some((Level::Deep, true)));
        assert_eq!(level_from(&says(0.8, 0.15, 0.05)), Some((Level::Quick, true)));
        // Likely quick is not enough: it goes up, and is not kept.
        assert_eq!(level_from(&says(0.7, 0.2, 0.1)), Some((Level::Everyday, false)));
        assert_eq!(level_from(&says(0.2, 0.6, 0.2)), Some((Level::Everyday, true)));
        assert_eq!(level_from(&says(0.34, 0.33, 0.33)), Some((Level::Everyday, false)));
    }

    #[test]
    fn an_answer_of_another_shape_is_no_pick() {
        let mut v = says(1.0, 0.0, 0.0);
        v.answers.insert(ID.to_string(), Answer::Noul { p_true: 1.0 });
        assert_eq!(level_from(&v), None);
    }

    #[test]
    fn every_level_is_named_by_its_first_word() {
        for word in ["quick", "everyday", "deep"] {
            assert!(level_text(word).is_some_and(|l| l.starts_with(word)), "{word}");
        }
        assert_eq!(level_text("hard"), None);
    }

    #[test]
    fn the_state_holds_the_message_and_plain_facts() {
        let ask = ask_for("Plan a database move", Facts { files: 2, pictures: true, folder: false, later: false });
        assert!(ask.state.contains("\"Plan a database move\""));
        assert!(ask.state.contains("Attached files: 2. Pictures attached: yes. Works in a project folder: no."));
        assert!(crate::agent::decide::local::check_ask(&ask.as_ask()).is_ok());
    }
}
