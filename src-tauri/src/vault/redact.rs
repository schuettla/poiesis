//! Vault values never reach the model (`VLT-9`).
//!
//! A `Redactor` knows every saved password, and every password the person typed
//! during a hand-over. Text that passes through it comes out without them:
//!
//! 1. Every spelling of a value (plain, URL-encoded, base64, hex) is replaced by
//!    `[Vault: Billing portal]`.
//! 2. What is left is folded (lower case, separators and whitespace gone) and
//!    searched for any 8-character piece of a folded value, forwards or backwards.
//!    A hit withholds the whole text. That catches a password a page printed
//!    reversed, or split over lines.
//!
//! A value shorter than 6 characters is not tracked: it would hide ordinary words.
//! Authenticator codes are not tracked either. They are short, they expire in
//! seconds, and they would hide ordinary numbers.

use std::collections::{HashMap, HashSet};
use std::sync::{Mutex, OnceLock};

use base64::Engine as _;

const MIN_LEN: usize = 6;
const PIECE: usize = 8;

#[derive(Debug, Default)]
pub struct Redactor {
    /// item id (or a made-up id for a typed password) -> what it is called and what it is.
    items: HashMap<String, Tracked>,
}

#[derive(Debug)]
struct Tracked {
    label: String,
    /// Every spelling, longest first.
    spellings: Vec<String>,
    /// The folded value and its reverse, cut into pieces of 8.
    pieces: HashSet<Vec<char>>,
}

/// What came out.
#[derive(Debug, Clone, PartialEq)]
pub enum Scrubbed {
    /// The text, with spellings replaced.
    Clean(String),
    /// The text held part of a value, so none of it is passed on.
    Withheld(String),
}

impl Scrubbed {
    /// The text to hand on either way: the cleaned text, or the notice.
    pub fn into_text(self) -> String {
        match self {
            Scrubbed::Clean(t) => t,
            Scrubbed::Withheld(label) => format!("[Output withheld: it contained part of the Vault login “{label}”.]"),
        }
    }
}

fn percent(value: &str, keep: &str, space: &str) -> String {
    let mut out = String::new();
    for b in value.bytes() {
        if b.is_ascii_alphanumeric() || b"-._~".contains(&b) || keep.as_bytes().contains(&b) {
            out.push(b as char);
        } else if b == b' ' && !space.is_empty() {
            out.push_str(space);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

fn hex(value: &str) -> String {
    value.bytes().map(|b| format!("{b:02x}")).collect()
}

/// The folded form: lower case, letters and digits only.
fn fold(text: &str) -> Vec<char> {
    text.chars().filter(|c| c.is_alphanumeric()).flat_map(|c| c.to_lowercase()).collect()
}

fn spellings_of(value: &str) -> Vec<String> {
    use base64::engine::general_purpose::{STANDARD, STANDARD_NO_PAD, URL_SAFE, URL_SAFE_NO_PAD};
    let mut all = vec![
        value.to_string(),
        percent(value, "", ""),
        percent(value, "!'()*", ""),
        percent(value, "", "+"),
        percent(value, "!'()*", "+"),
        STANDARD.encode(value),
        STANDARD_NO_PAD.encode(value),
        URL_SAFE.encode(value),
        URL_SAFE_NO_PAD.encode(value),
        hex(value),
        hex(value).to_uppercase(),
    ];
    all.sort_by_key(|s| std::cmp::Reverse(s.len()));
    all.dedup();
    all.retain(|s| !s.is_empty());
    all
}

fn pieces_of(value: &str) -> HashSet<Vec<char>> {
    let folded = fold(value);
    let mut out = HashSet::new();
    if folded.len() < PIECE {
        return out;
    }
    // A piece of letters only would match ordinary words. It counts only for a long
    // value made of letters alone (a passphrase), where a piece is unlikely to be a word.
    let long_letters = folded.len() >= 16 && folded.iter().all(|c| c.is_alphabetic());
    let reversed: Vec<char> = folded.iter().rev().copied().collect();
    for source in [&folded, &reversed] {
        for w in source.windows(PIECE) {
            if w.iter().all(|c| c.is_alphabetic()) && !long_letters {
                continue;
            }
            out.insert(w.to_vec());
        }
    }
    out
}

impl Redactor {
    /// Know a value. A value of fewer than 6 characters is not tracked.
    pub fn set(&mut self, id: &str, label: &str, value: &str) {
        if value.chars().count() < MIN_LEN {
            self.items.remove(id);
            return;
        }
        self.items.insert(
            id.to_string(),
            Tracked { label: label.to_string(), spellings: spellings_of(value), pieces: pieces_of(value) },
        );
    }

    pub fn remove(&mut self, id: &str) {
        self.items.remove(id);
    }

    pub fn is_empty(&self) -> bool {
        self.items.is_empty()
    }

    pub fn scrub(&self, text: &str) -> Scrubbed {
        if self.items.is_empty() || text.is_empty() {
            return Scrubbed::Clean(text.to_string());
        }
        let mut out = text.to_string();
        let mut ordered: Vec<&Tracked> = self.items.values().collect();
        // Longest spellings first, over all values, so a short password inside a long one
        // does not leave the long one half replaced.
        ordered.sort_by_key(|t| std::cmp::Reverse(t.spellings.first().map_or(0, String::len)));
        for t in &ordered {
            let mark = format!("[Vault: {}]", t.label);
            for s in &t.spellings {
                if out.contains(s.as_str()) {
                    out = out.replace(s.as_str(), &mark);
                }
            }
        }
        let folded = fold(&out);
        if folded.len() >= PIECE {
            for t in &ordered {
                if t.pieces.is_empty() {
                    continue;
                }
                if folded.windows(PIECE).any(|w| t.pieces.contains(w)) {
                    return Scrubbed::Withheld(t.label.clone());
                }
            }
        }
        Scrubbed::Clean(out)
    }
}

static GLOBAL: OnceLock<Mutex<Redactor>> = OnceLock::new();

fn global() -> &'static Mutex<Redactor> {
    GLOBAL.get_or_init(|| Mutex::new(Redactor::default()))
}

/// Know a value for as long as the app runs, or until `forget`.
pub fn know(id: &str, label: &str, value: &str) {
    global().lock().unwrap().set(id, label, value);
}

pub fn forget(id: &str) {
    global().lock().unwrap().remove(id);
}

/// Text on its way to the model, a log, the trail or the activity list.
pub fn clean(text: &str) -> String {
    global().lock().unwrap().scrub(text).into_text()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn one(label: &str, value: &str) -> Redactor {
        let mut r = Redactor::default();
        r.set("a", label, value);
        r
    }

    fn text(r: &Redactor, t: &str) -> String {
        r.scrub(t).into_text()
    }

    #[test]
    fn every_spelling_is_replaced() {
        use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
        let pw = "hunter2!Pass word";
        let r = one("Billing portal", pw);
        let mark = "[Vault: Billing portal]";
        for spelled in [
            pw.to_string(),
            "hunter2%21Pass%20word".to_string(),
            "hunter2!Pass+word".to_string(),
            STANDARD.encode(pw),
            URL_SAFE_NO_PAD.encode(pw),
            hex(pw),
            hex(pw).to_uppercase(),
        ] {
            let got = text(&r, &format!("token={spelled}; ok"));
            assert_eq!(got, format!("token={mark}; ok"), "spelling {spelled}");
        }
    }

    #[test]
    fn text_without_a_value_passes_unchanged() {
        let r = one("Billing portal", "hunter2!Pass");
        let t = "The order total is 42.50 EUR and the page says welcome back.";
        assert_eq!(r.scrub(t), Scrubbed::Clean(t.to_string()));
    }

    #[test]
    fn a_short_value_is_not_tracked() {
        let r = one("Short", "abc12");
        assert!(r.is_empty());
        assert_eq!(text(&r, "abc12"), "abc12");
    }

    #[test]
    fn a_reversed_password_withholds_the_whole_output() {
        let r = one("Billing portal", "hunter2!Pass");
        let reversed: String = "hunter2!Pass".chars().rev().collect();
        let got = text(&r, &format!("debug dump: {reversed}"));
        assert_eq!(got, "[Output withheld: it contained part of the Vault login “Billing portal”.]");
    }

    #[test]
    fn a_password_split_over_lines_withholds_the_output() {
        let r = one("Billing portal", "hunter2!Pass-9x");
        let got = text(&r, "p: hunter2\n!Pass\n-9x");
        assert!(got.starts_with("[Output withheld"), "{got}");
    }

    #[test]
    fn a_piece_of_plain_letters_is_not_enough_for_a_short_password() {
        // "elephant" is a word. A password that merely contains it must not hide the word.
        let r = one("Zoo", "elephant77!");
        assert_eq!(text(&r, "An elephant walked by."), "An elephant walked by.");
    }

    #[test]
    fn a_long_passphrase_of_letters_is_protected_piece_by_piece() {
        let r = one("Phrase", "correcthorsebatterystaple");
        let got = text(&r, "the page showed: horsebat and then stopped");
        assert!(got.starts_with("[Output withheld"), "{got}");
    }

    #[test]
    fn two_values_both_replaced_and_the_label_names_each() {
        let mut r = Redactor::default();
        r.set("a", "Billing", "hunter2!Pass");
        r.set("b", "Mail", "other-Secret-77");
        let got = text(&r, "a=hunter2!Pass b=other-Secret-77");
        assert_eq!(got, "a=[Vault: Billing] b=[Vault: Mail]");
    }

    #[test]
    fn a_removed_value_is_known_no_more() {
        let mut r = one("Billing", "hunter2!Pass");
        r.remove("a");
        assert_eq!(text(&r, "hunter2!Pass"), "hunter2!Pass");
    }

    #[test]
    fn the_global_one_cleans_and_forgets() {
        know("test-global", "Global login", "Zq9-unique-pass-77");
        assert_eq!(clean("x Zq9-unique-pass-77 y"), "x [Vault: Global login] y");
        forget("test-global");
        assert_eq!(clean("x Zq9-unique-pass-77 y"), "x Zq9-unique-pass-77 y");
    }
}
