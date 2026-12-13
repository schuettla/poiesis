//! Two memory questions for the decision model.
//!
//! - `MemRelation`: how does a note about to be saved stand to one already
//!   believed? The same, more detail, a changed answer, or two separate facts.
//!   Word overlap (`memory::belief`) is the fallback; it cannot see that "Moved to
//!   Berlin" answers "Lives in Hamburg".
//! - `MemRelevant`: would knowing a note make the answer to a message better? One
//!   question a note, all of them in one request, so the model reads the
//!   candidates the way it reads a list.
//!
//! Each answer has its own rule for true and for false, written out, the way the
//! decision model is meant to be asked.

use super::sites::SiteAsk;
use super::{Answer, Ask, Question, Verdict};
use crate::memory::belief::Relation;
use crate::memory::Fact;

// ---- MemRelation ----

pub const RELATION_ID: &str = "relation";

/// The options, in the order a seed row's label is looked up in.
pub const RELATION_OPTIONS: [(&str, &str); 4] = [
    (
        "same",
        "The new note says what the old one already says, perhaps in other words or another language. Saving it would add nothing a reader needs.",
    ),
    (
        "refines",
        "Same subject, and the new note keeps everything the old one says and adds detail to it. Putting the new note in place of the old one loses nothing.",
    ),
    (
        "contradicts",
        "Same subject, and the two cannot both be true now: the answer changed or was corrected. The new note gives a different place, job, name, date, choice or yes-or-no than the old one.",
    ),
    (
        "unrelated",
        "Both can be true at the same time: a different subject, or a separate fact about the same person or thing that leaves what the old note says standing.",
    ),
];

fn note_text(f: &Fact) -> String {
    format!("name: {}\ndescription: {}\ntext: {}", f.name, f.description, f.body.trim())
}

/// The question for one pair: `old` is believed, `new` is about to be saved.
pub fn relation_ask(old: &Fact, new: &Fact) -> SiteAsk {
    SiteAsk {
        state: format!(
            "A personal memory already holds this note about the user:\nOLD\n{}\n\nA new note is about to be saved:\nNEW\n{}",
            note_text(old),
            note_text(new)
        ),
        id: RELATION_ID,
        question: Question::Choice {
            instructions: "How does the NEW note stand to the OLD one?".into(),
            options: RELATION_OPTIONS.iter().map(|(id, c)| ((*id).to_string(), (*c).to_string())).collect(),
        },
    }
}

pub fn relation_of(id: &str) -> Option<Relation> {
    Some(match id {
        "same" => Relation::Same,
        "refines" => Relation::Refines,
        "contradicts" => Relation::Contradicts,
        "unrelated" => Relation::Unrelated,
        _ => return None,
    })
}

/// The relation, when the model is sure enough by the row's bar.
pub fn relation_from(v: &Verdict) -> Option<Relation> {
    let answer = v.get(RELATION_ID)?;
    let Answer::Choice { choice, .. } = answer else { return None };
    if !super::Purpose::MemRelation.policy().act_at.reaches(answer, v.calibrated) {
        return None;
    }
    relation_of(choice)
}

// ---- MemRelevant ----

const RELEVANT_INSTRUCTIONS: &str = "Would the assistant answer this message better if it knew note";
const RELEVANT_TRUE: &str = "The answer would change or be better with it: the note is about the person, place, thing or kind of task the message is about, or it rules out an answer the assistant might otherwise give.";
const RELEVANT_FALSE: &str = "The answer would be the same without it: the note is about something else, or only shares a word or a general area with the message.";

fn relevant_question(name: &str) -> Question {
    Question::Noul {
        instructions: format!("{RELEVANT_INSTRUCTIONS} [{name}]?"),
        when_true: RELEVANT_TRUE.into(),
        when_false: RELEVANT_FALSE.into(),
    }
}

fn relevant_state(message: &str, notes: &[(String, String)]) -> String {
    let list: String = notes.iter().map(|(name, description)| format!("- [{name}] {description}\n")).collect();
    format!("The user sent this message:\n\"{message}\"\n\nNotes the assistant keeps about the user:\n{list}")
}

/// One message and the candidate notes, `(name, description)`, asked in one
/// request: one question a note, keyed `note_<i>`.
pub struct RelevantAsk {
    state: String,
    ids: Vec<String>,
    names: Vec<String>,
}

impl RelevantAsk {
    pub fn new(message: &str, notes: &[(String, String)]) -> RelevantAsk {
        RelevantAsk {
            state: relevant_state(message, notes),
            ids: (0..notes.len()).map(|i| format!("note_{i}")).collect(),
            names: notes.iter().map(|(n, _)| n.clone()).collect(),
        }
    }

    pub fn as_ask(&self) -> Ask<'_> {
        Ask {
            state: &self.state,
            images: Vec::new(),
            questions: self.ids.iter().zip(&self.names).map(|(id, name)| (id.as_str(), relevant_question(name))).collect(),
        }
    }

    /// `(name, p)` for every note the model answered, in the order given.
    pub fn read(&self, answers: &std::collections::BTreeMap<String, Answer>) -> Vec<(String, f32)> {
        self.ids
            .iter()
            .zip(&self.names)
            .filter_map(|(id, name)| match answers.get(id) {
                Some(Answer::Noul { p_true }) => Some((name.clone(), *p_true)),
                _ => None,
            })
            .collect()
    }
}

/// A seed row: one message, the one note it is about, and the others beside it
/// in the list, the way a live request shows them.
pub fn relevant_seed_ask(message: &str, note: &(String, String), others: &[(String, String)]) -> SiteAsk {
    let mut notes = vec![note.clone()];
    notes.extend(others.iter().cloned());
    SiteAsk { state: relevant_state(message, &notes), id: "relevant", question: relevant_question(&note.0) }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fact(name: &str, description: &str, body: &str) -> Fact {
        Fact { name: name.into(), description: description.into(), body: body.into(), ..Default::default() }
    }

    #[test]
    fn the_relation_question_shows_both_notes_and_four_options() {
        let ask = relation_ask(&fact("lives-in-hamburg", "Lives in Hamburg", "User lives in Hamburg."), &fact("moved", "Moved to Berlin", "Moved."));
        assert!(ask.state.find("OLD").unwrap() < ask.state.find("NEW").unwrap());
        assert!(ask.state.contains("Lives in Hamburg") && ask.state.contains("Moved to Berlin"));
        let Question::Choice { options, .. } = &ask.question else { panic!() };
        assert_eq!(options.iter().map(|(id, _)| id.as_str()).collect::<Vec<_>>(), ["same", "refines", "contradicts", "unrelated"]);
        assert!(super::super::local::check_ask(&ask.as_ask()).is_ok());
        for (id, _) in RELATION_OPTIONS {
            assert!(relation_of(id).is_some());
        }
    }

    /// Measures both questions on a real decision model on OpenRouter, with the key the
    /// app keeps. Costs credits, so it runs only when named:
    /// `cargo test --lib memcheck::tests::measure_on_openrouter -- --ignored --nocapture`
    /// with `POIESIS_DECIDE_MODEL` naming the model (Clef Flash when unset).
    #[tokio::test]
    #[ignore]
    async fn measure_on_openrouter() {
        use crate::db::Db;
        use serde_json::Value;
        use std::time::{Duration, Instant};

        let key = crate::cloud::get_key(crate::cloud::Provider::OpenRouter).expect("no OpenRouter key in the app");
        let db = Db::open_in_memory().unwrap();
        db.set_setting("decide.cloud.test_key", &key).unwrap();
        let model = std::env::var("POIESIS_DECIDE_MODEL").unwrap_or_else(|_| super::super::cloud::DEFAULT_MODEL.into());
        db.set_setting(super::super::cloud::MODEL_KEY, &model).unwrap();
        let client = reqwest::Client::new();
        let mut cost = 0.0;
        println!("model {model}");

        // 1. How a new note stands to an old one, against the word rule on the same rows.
        let (mut model_right, mut rule_right, mut sure, mut sure_right, mut asked) = (0, 0, 0, 0, 0);
        for line in include_str!("../../../tests/eval/decide/mem-relation.jsonl").lines().filter(|l| !l.trim().is_empty()) {
            let v: Value = serde_json::from_str(line).unwrap();
            let side = |s: &str| Fact {
                name: v[format!("{s}_name")].as_str().unwrap().into(),
                description: v[format!("{s}_description")].as_str().unwrap().into(),
                body: v[format!("{s}_body")].as_str().unwrap().into(),
                ..Default::default()
            };
            let (old, new) = (side("old"), side("new"));
            let accept: Vec<&str> = v["accept"].as_array().unwrap().iter().map(|a| a.as_str().unwrap()).collect();
            let rule = match crate::memory::belief::relation(&new, &old) {
                Relation::Same => "same",
                Relation::Refines => "refines",
                Relation::Contradicts => "contradicts",
                Relation::Unrelated => "unrelated",
            };
            rule_right += accept.contains(&rule) as u32;
            let site = relation_ask(&old, &new);
            let t = Instant::now();
            let got = super::super::cloud::measure_row(&client, &db, &site.as_ask(), 2_000, Duration::from_secs(30)).await;
            let ms = t.elapsed().as_millis();
            match got {
                Ok(parsed) => {
                    cost += parsed.cost_usd.unwrap_or(0.0);
                    asked += 1;
                    let Some(Answer::Choice { choice, probs, .. }) = parsed.answers.get(RELATION_ID) else { continue };
                    let top = probs.iter().map(|(_, p)| *p).fold(0.0, f32::max);
                    let ok = accept.contains(&choice.as_str());
                    model_right += ok as u32;
                    if top >= 0.7 {
                        sure += 1;
                        sure_right += ok as u32;
                    }
                    println!(
                        "{} {} {:24} -> {:11} {:.2} (rule {:11}) want {:?} {ms} ms",
                        if ok { "ok  " } else { "FAIL" },
                        v["id"].as_str().unwrap(),
                        new.name,
                        choice,
                        top,
                        rule,
                        accept
                    );
                }
                Err(f) => println!("ERR  {} {}", v["id"], super::super::cloud::fault_words(&f)),
            }
        }
        println!("relation: model {model_right}/{asked}, word rule {rule_right}/44; sure (>=0.7) {sure}, of those right {sure_right}");

        // 2. Which notes help with a message: every note of the set asked about at once.
        let matrix: Value = serde_json::from_str(super::super::seed::RECALL_MATRIX).unwrap();
        let notes: Vec<(String, String)> = matrix["notes"]
            .as_array()
            .unwrap()
            .iter()
            .map(|n| (n["name"].as_str().unwrap().to_string(), n["description"].as_str().unwrap().to_string()))
            .collect();
        let (mut found, mut relevant, mut let_in, mut irrelevant) = (0, 0, 0, 0);
        let mut times = Vec::new();
        for m in matrix["messages"].as_array().unwrap() {
            let text = m["text"].as_str().unwrap();
            let want: Vec<&str> = m["relevant"].as_array().unwrap().iter().map(|r| r.as_str().unwrap()).collect();
            let r = RelevantAsk::new(text, &notes);
            let t = Instant::now();
            let got = super::super::cloud::measure_row(&client, &db, &r.as_ask(), 4_000, Duration::from_secs(30)).await;
            times.push(t.elapsed().as_millis());
            let parsed = match got {
                Ok(p) => p,
                Err(f) => {
                    println!("ERR  {text} {}", super::super::cloud::fault_words(&f));
                    continue;
                }
            };
            cost += parsed.cost_usd.unwrap_or(0.0);
            let mut kept = Vec::new();
            let mut wrong = Vec::new();
            let mut missed = Vec::new();
            for (name, p) in r.read(&parsed.answers) {
                let is = want.contains(&name.as_str());
                relevant += is as u32;
                irrelevant += !is as u32;
                match (p >= 0.5, is) {
                    (true, true) => {
                        found += 1;
                        kept.push(format!("{name} {p:.2}"));
                    }
                    (true, false) => {
                        let_in += 1;
                        wrong.push(format!("{name} {p:.2}"));
                    }
                    (false, true) => missed.push(format!("{name} {p:.2}")),
                    _ => {}
                }
            }
            println!("{text:52} | kept {kept:?} wrong {wrong:?} missed {missed:?}");
        }
        times.sort_unstable();
        let median = times.get(times.len() / 2).copied().unwrap_or(0);
        println!(
            "relevance: found {found}/{relevant}, let in {let_in}/{irrelevant} wrong; one request of 17 notes takes {median} ms (median), slowest {} ms",
            times.last().copied().unwrap_or(0)
        );
        println!("cost ${cost:.4}");
    }

    #[test]
    fn a_relevance_request_asks_one_question_a_note_and_reads_them_back_by_name() {
        let notes = vec![("vegetarian".to_string(), "Is vegetarian".to_string()), ("dog-rex".to_string(), "Dog is Rex".to_string())];
        let r = RelevantAsk::new("What should I cook?", &notes);
        let ask = r.as_ask();
        assert_eq!(ask.questions.len(), 2);
        assert!(ask.state.contains("[vegetarian] Is vegetarian") && ask.state.contains("What should I cook?"));
        let mut answers = std::collections::BTreeMap::new();
        answers.insert("note_0".to_string(), Answer::Noul { p_true: 0.9 });
        answers.insert("note_1".to_string(), Answer::Noul { p_true: 0.1 });
        assert_eq!(r.read(&answers), vec![("vegetarian".to_string(), 0.9), ("dog-rex".to_string(), 0.1)]);
    }
}
