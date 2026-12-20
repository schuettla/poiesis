//! How big each part of a model request is: what the context dialog and the composer's ring
//! read. Measured from the request itself, with the same four-characters-a-token estimate as the
//! rest of the app. The provider's own count is kept beside it when it sends one.

use std::collections::{HashMap, HashSet};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::context::{estimate_tokens, turn_tokens};
use crate::runtime::proxy::Usage;

/// The headers `compose_system_prompt` and `with_summary` write. A section under any other
/// header, or under none, counts as instructions.
const ABOUT_YOU: &str = "## About you, as I understand it";
const NOTES: &str = "## Your notes about the user";
const REMEMBERING: &str = "## Remembering";
const SKILLS: &str = "Skills available (read one with";
const SUMMARY: &str = "## Conversation so far";

/// What a PDF's text starts with in the model's copy of a message (`turn::user_text`).
const PDF: &str = "\n\n[Attached PDF: ";

/// One answer's last request, by part, in tokens.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct ContextSizes {
    pub instructions: u64,
    pub memory: u64,
    pub skills: u64,
    /// The specs of the app's own tools.
    pub tools: u64,
    /// The specs of connected apps and connectors.
    pub apps: u64,
    pub summary: u64,
    pub messages: u64,
    /// Attached files and pictures, and what the file tools read.
    pub files: u64,
    /// Tool calls and their other results.
    pub results: u64,
    /// The window the turn was budgeted against.
    pub window: u64,
    /// The provider's count of the last request. `None` when it sent none.
    pub prompt_tokens: Option<u64>,
    pub output_tokens: Option<u64>,
    /// Over every request of the answer, for the cache hit rate. Both or neither.
    pub cache_read: Option<u64>,
    pub cache_prompt: Option<u64>,
}

/// One thing inside a part: a tool, a skill, a note, a message.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Item {
    pub part: &'static str,
    pub label: String,
    pub tokens: u64,
}

/// Add to the item of the same part and label, or start it.
fn note(items: &mut Vec<Item>, part: &'static str, label: &str, tokens: u64) {
    if tokens == 0 {
        return;
    }
    match items.iter_mut().rev().find(|i| i.part == part && i.label == label) {
        Some(item) => item.tokens += tokens,
        None => items.push(Item { part, label: label.to_string(), tokens }),
    }
}

/// The first line of `text`, short enough for a row.
fn first_line(text: &str) -> String {
    let line = text.trim().lines().next().unwrap_or_default();
    match line.char_indices().nth(70) {
        Some((at, _)) => format!("{}\u{2026}", &line[..at]),
        None => line.to_string(),
    }
}

#[derive(Clone, Copy)]
enum Part {
    Instructions,
    Memory,
    Skills,
    Summary,
}

impl ContextSizes {
    /// Measure one request. `app_tools` names the tools that belong to a connected app.
    pub fn measure(messages: &[Value], tools: &[Value], app_tools: &HashSet<&str>) -> Self {
        Self::itemize(messages, tools, app_tools, &mut Vec::new())
    }

    /// The same, and each thing that was counted is listed in `items`.
    pub fn itemize(messages: &[Value], tools: &[Value], app_tools: &HashSet<&str>, items: &mut Vec<Item>) -> Self {
        let mut s = ContextSizes::default();
        for spec in tools {
            let name = spec.pointer("/function/name").and_then(Value::as_str).unwrap_or_default();
            let cost = estimate_tokens(&spec.to_string()) as u64;
            if app_tools.contains(name) {
                s.apps += cost;
                note(items, "apps", name, cost);
            } else {
                s.tools += cost;
                note(items, "tools", name, cost);
            }
        }
        // Which tool each result answers.
        let mut called: HashMap<&str, &str> = HashMap::new();
        for (i, m) in messages.iter().enumerate() {
            match m["role"].as_str().unwrap_or_default() {
                "system" if i == 0 => s.system(m["content"].as_str().unwrap_or_default(), items),
                "system" => {
                    let cost = turn_tokens(m) as u64;
                    s.instructions += cost;
                    let head = first_line(m["content"].as_str().unwrap_or_default());
                    note(items, "instructions", head.trim_start_matches("## "), cost);
                }
                "tool" => {
                    let cost = turn_tokens(m) as u64;
                    match m["tool_call_id"].as_str().and_then(|id| called.get(id)).copied() {
                        Some(name @ ("read_file" | "read_artifact")) => {
                            s.files += cost;
                            note(items, "files", name, cost);
                        }
                        Some("skill") => {
                            s.skills += cost;
                            note(items, "skills", "Skills read in this answer", cost);
                        }
                        name => {
                            s.results += cost;
                            note(items, "results", name.unwrap_or("Tool result"), cost);
                        }
                    }
                }
                role => {
                    for call in m["tool_calls"].as_array().into_iter().flatten() {
                        let name = call.pointer("/function/name").and_then(Value::as_str).unwrap_or_default();
                        if let Some(id) = call["id"].as_str() {
                            called.insert(id, name);
                        }
                        let cost = estimate_tokens(&call.to_string()) as u64;
                        s.results += cost;
                        note(items, "results", name, cost);
                    }
                    // A picture a tool took goes in as a user message of its own.
                    let looked = super::views::is_view(m);
                    s.message(m, role == "user", looked, items);
                }
            }
        }
        s
    }

    /// The system prompt, section by section.
    fn system(&mut self, text: &str, items: &mut Vec<Item>) {
        let mut part = Part::Instructions;
        let mut label = "Your instructions".to_string();
        for (i, section) in text.split("\n\n").enumerate() {
            // The first block is the persona's or the person's own prompt, whatever it says.
            if i > 0 {
                if section.starts_with(ABOUT_YOU) || section.starts_with(NOTES) || section.starts_with(REMEMBERING) {
                    part = Part::Memory;
                } else if section.starts_with(SKILLS) {
                    part = Part::Skills;
                } else if section.starts_with(SUMMARY) {
                    part = Part::Summary;
                } else if section.starts_with("## ") || section.starts_with("Today is ") {
                    part = Part::Instructions;
                }
                if let Some(head) = section.strip_prefix("## ") {
                    let head = head.lines().next().unwrap_or_default();
                    label = head.split(" (").next().unwrap_or_default().to_string();
                } else if section.starts_with("Today is ") {
                    label = "Date".to_string();
                }
            }
            let cost = estimate_tokens(section) as u64;
            match part {
                Part::Instructions => self.instructions += cost,
                Part::Memory => self.memory += cost,
                Part::Skills => self.skills += cost,
                Part::Summary => self.summary += cost,
            }
            // Skills and notes are listed one by one; the rest by the section it is.
            let listed = match part {
                Part::Skills => Some("skills"),
                Part::Memory if section.lines().any(|l| l.starts_with("- [")) => Some("memory"),
                _ => None,
            };
            match listed {
                Some(key) => {
                    for line in section.lines().filter_map(|l| l.strip_prefix("- ")) {
                        let name = if key == "skills" { line.split(':').next().unwrap_or(line) } else { line };
                        note(items, key, &first_line(name), estimate_tokens(line) as u64);
                    }
                }
                None => {
                    let key = match part {
                        Part::Instructions => "instructions",
                        Part::Memory => "memory",
                        Part::Skills => "skills",
                        Part::Summary => "summary",
                    };
                    note(items, key, &label, cost);
                }
            }
        }
    }

    fn message(&mut self, m: &Value, from_user: bool, looked: bool, items: &mut Vec<Item>) {
        let total = turn_tokens(m) as u64;
        let text_of = |text: &str| -> u64 {
            // Everything from the first attached PDF on is file text.
            match from_user.then(|| text.find(PDF)).flatten() {
                Some(at) => estimate_tokens(&text[..at]) as u64,
                None => estimate_tokens(text) as u64,
            }
        };
        let words = match &m["content"] {
            _ if looked => 0,
            Value::String(s) => text_of(s),
            Value::Array(parts) => parts
                .iter()
                .filter(|p| p["type"].as_str() == Some("text"))
                .map(|p| text_of(p["text"].as_str().unwrap_or_default()))
                .sum(),
            _ => 0,
        };
        let words = words.min(total);
        self.messages += words;
        self.files += total - words;
        let text = match &m["content"] {
            Value::String(s) => s.as_str(),
            Value::Array(parts) => parts.iter().find_map(|p| p["text"].as_str()).unwrap_or_default(),
            _ => "",
        };
        let who = if from_user { "You" } else { "Answer" };
        if !looked {
            note(items, "messages", &format!("{who}: {}", first_line(text)), words);
        }
        let mut pdfs = text.split(PDF).skip(1);
        let name = pdfs.next().and_then(|p| p.split(']').next()).unwrap_or("Pictures");
        note(items, "files", name, total - words);
    }

    /// Add what the provider said of the request these sizes are of.
    pub fn counted(&mut self, usage: Usage) {
        self.prompt_tokens = Some(usage.prompt_tokens);
        self.output_tokens = Some(usage.output_tokens);
        if let Some(read) = usage.cached_tokens {
            *self.cache_read.get_or_insert(0) += read;
            *self.cache_prompt.get_or_insert(0) += usage.prompt_tokens;
        }
    }

    /// The sizes of a later request of the same answer, keeping what was added up so far.
    pub fn follow(previous: Option<Self>, mut next: Self) -> Self {
        if let Some(p) = previous {
            next.cache_read = p.cache_read;
            next.cache_prompt = p.cache_prompt;
        }
        next
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent::context::{compose_system_prompt, with_summary, PromptInputs, SkillEntry};
    use serde_json::json;

    /// What is counted is also listed, thing by thing.
    #[test]
    fn the_items_name_what_takes_the_room() {
        let spec = json!({ "type": "function", "function": { "name": "web_search", "parameters": {} } });
        let system = "You help.\n\nSkills available (read one with the `skill` tool before doing the work it covers):\n- report: Write a report\n- deck: Make slides";
        let msgs = vec![json!({ "role": "system", "content": system }), json!({ "role": "user", "content": "Hello there" })];
        let mut items = Vec::new();
        ContextSizes::itemize(&msgs, &[spec], &HashSet::new(), &mut items);
        let named: Vec<(&str, &str)> = items.iter().map(|i| (i.part, i.label.as_str())).collect();
        assert_eq!(
            named,
            vec![
                ("tools", "web_search"),
                ("instructions", "Your instructions"),
                ("skills", "report"),
                ("skills", "deck"),
                ("messages", "You: Hello there"),
            ]
        );
    }

    /// The headers this module sorts by are the ones the prompt is written with.
    #[test]
    fn a_composed_prompt_is_sorted_into_its_parts() {
        let inputs = PromptInputs {
            base: "You help.".into(),
            about_you: Some("Likes short answers.".into()),
            soul: Some("Never guess.".into()),
            memory_index: Some("- [tea] (fact) drinks tea".into()),
            tools_enabled: true,
            memory_enabled: true,
            skills: vec![SkillEntry {
                name: "report".into(),
                description: "Write a report".into(),
                when_to_use: None,
                model_invocable: true,
            }],
            today_line: Some("Today is Friday.".into()),
            ..Default::default()
        };
        let plain = compose_system_prompt(&PromptInputs { base: "You help.".into(), ..Default::default() });
        let full = with_summary(&compose_system_prompt(&inputs), "We spoke of tea.");
        let s = ContextSizes::measure(&[json!({ "role": "system", "content": full })], &[], &HashSet::new());
        assert!(s.memory > 0 && s.skills > 0 && s.summary > 0, "{s:?}");
        assert!(s.instructions > estimate_tokens(&plain) as u64 / 2, "{s:?}");
        let bare = compose_system_prompt(&PromptInputs { base: "You help.".into(), ..Default::default() });
        let s = ContextSizes::measure(&[json!({ "role": "system", "content": bare })], &[], &HashSet::new());
        assert_eq!((s.memory, s.skills, s.summary), (0, 0, 0), "{s:?}");
    }

    #[test]
    fn tools_calls_results_and_files_are_told_apart() {
        let spec = |name: &str| json!({ "type": "function", "function": { "name": name, "parameters": {} } });
        let call = |id: &str, name: &str| json!({ "id": id, "type": "function", "function": { "name": name, "arguments": "{}" } });
        let long = "x".repeat(400);
        let msgs = vec![
            json!({ "role": "system", "content": "Sys" }),
            json!({ "role": "user", "content": format!("read this\n\n[Attached PDF: a.pdf]\n{long}") }),
            json!({ "role": "assistant", "content": null, "tool_calls": [call("1", "read_file"), call("2", "web_search")] }),
            json!({ "role": "tool", "tool_call_id": "1", "content": long }),
            json!({ "role": "tool", "tool_call_id": "2", "content": "three hits" }),
        ];
        let apps = HashSet::from(["gmail_send"]);
        let s = ContextSizes::measure(&msgs, &[spec("read_file"), spec("gmail_send")], &apps);
        assert!(s.tools > 0 && s.apps > 0);
        assert!(s.files >= 200, "the PDF and what read_file read: {s:?}");
        assert!(s.messages < 10, "only the words typed: {s:?}");
        assert!(s.results > 0 && s.results < 100, "{s:?}");
    }

    #[test]
    fn the_cache_is_added_up_over_an_answer_and_only_when_said() {
        let said = |cached| Usage { prompt_tokens: 100, output_tokens: 5, cached_tokens: cached };
        let mut first = ContextSizes::default();
        first.counted(said(Some(40)));
        let mut second = ContextSizes::follow(Some(first), ContextSizes::default());
        second.counted(said(Some(80)));
        assert_eq!((second.cache_read, second.cache_prompt), (Some(120), Some(200)));
        assert_eq!(second.prompt_tokens, Some(100), "the last request's own");
        let mut quiet = ContextSizes::default();
        quiet.counted(said(None));
        assert_eq!((quiet.cache_read, quiet.cache_prompt), (None, None));
    }
}
