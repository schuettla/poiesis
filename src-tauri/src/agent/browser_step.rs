//! `VLT-2`: decide in code whether a click or an Enter in the browser may go at
//! once, needs the person's yes, or looks like a payment. No model is asked: the
//! page is described by `browser::TARGET_JS` and this is a pure function of that
//! description, so it holds on any model and with the fast-slow experiment off.
//! The word lists are in English and German.

use serde::Deserialize;

/// What the page says about the element an action would land on. Filled by
/// `TARGET_JS`; every field has a default so a short answer still reads.
#[derive(Debug, Clone, Default, Deserialize, PartialEq)]
#[serde(default)]
pub struct Target {
    pub found: bool,
    pub tag: String,
    #[serde(rename = "type")]
    pub kind: String,
    pub role: String,
    /// What the control is called: its label, its text, its value or its title.
    pub name: String,
    /// An input, a textarea, a select or a contenteditable.
    pub field: bool,
    pub link_origin: String,
    /// Pressing it sends the form it sits in.
    pub submits: bool,
    pub in_form: bool,
    /// `GET` when the form names no method.
    pub form_method: String,
    pub form_origin: String,
    /// A visible password field is on the page.
    pub password_field: bool,
    /// A visible card number, expiry or security code field is on the page.
    pub card_on_page: bool,
}

/// What the model asked the browser to do.
#[derive(Debug, Clone, PartialEq)]
pub enum Action {
    Click,
    Key(String),
}

#[derive(Debug, Clone, PartialEq)]
pub enum Step {
    Free,
    Ask(String),
    Payment(String),
}

/// Words that mean a control sends, saves, removes or commits something.
const COMMIT: &[&str] = &[
    "send", "submit", "post", "publish", "delete", "remove", "confirm", "sign up", "register",
    "subscribe", "buy", "order", "pay", "purchase", "checkout", "book", "reserve", "transfer",
    "save", "apply", "accept", "agree", "unsubscribe", "cancel order", "cancel subscription",
    "cancel account", "senden", "absenden", "abschicken", "veröffentlichen", "löschen",
    "entfernen", "bestätigen", "registrieren", "abonnieren", "kaufen", "bestellen", "bezahlen",
    "buchen", "reservieren", "überweisen", "speichern", "übernehmen", "akzeptieren", "zustimmen",
    "kündigen", "abmelden",
];

/// The [`COMMIT`] words that only keep something on this computer when a desktop app says them.
const KEEPS: &[&str] = &["save", "apply", "speichern", "übernehmen"];

/// `CU-7`: does a desktop control with this name send, buy, remove or confirm something?
/// Saving a file there is part of working in the app, which the person already allowed.
pub fn commits(name: &str) -> bool {
    let words: Vec<&str> = COMMIT.iter().copied().filter(|w| !KEEPS.contains(w)).collect();
    has_word(name, &words)
}

/// Words that mean money changes hands.
const PAYMENT: &[&str] = &[
    "pay", "payment", "purchase", "buy now", "place order", "complete order", "confirm order",
    "subscribe", "bezahlen", "zahlungspflichtig", "kaufen", "jetzt kaufen", "bestellen",
    "bestellung abschließen", "abonnieren",
];

fn tokens(s: &str) -> Vec<String> {
    s.to_lowercase()
        .split(|c: char| !c.is_alphanumeric())
        .filter(|w| !w.is_empty())
        .map(str::to_string)
        .collect()
}

/// Whether `name` holds any phrase of `list` as whole words, in order.
fn has_word(name: &str, list: &[&str]) -> bool {
    let have = tokens(name);
    list.iter().any(|phrase| {
        let want = tokens(phrase);
        !want.is_empty() && have.windows(want.len()).any(|w| w == want.as_slice())
    })
}

pub fn is_enter(key: &str) -> bool {
    matches!(
        key.trim().to_lowercase().replace(' ', "").as_str(),
        "enter" | "return" | "ctrl+enter" | "control+enter" | "cmd+enter" | "meta+enter"
    )
}

fn is_button(t: &Target) -> bool {
    t.tag == "button"
        || t.role == "button"
        || (t.tag == "input" && matches!(t.kind.as_str(), "submit" | "button" | "image" | "reset"))
}

fn is_link(t: &Target) -> bool {
    t.tag == "a" || t.role == "link"
}

/// The words in quotes in a question: what the control says, kept short.
pub fn shown_name(t: &Target) -> String {
    let n = t.name.trim();
    if n.is_empty() {
        "this control".to_string()
    } else {
        n.to_string()
    }
}

/// First match wins. See `BROWSER_VAULT_PLAN.md` VLT-2.
pub fn classify(t: &Target, action: &Action) -> Step {
    // 1. A key that cannot send anything.
    if let Action::Key(k) = action {
        if !is_enter(k) {
            return Step::Free;
        }
    }
    // 2. Nothing to judge.
    if !t.found {
        return Step::Ask("nothing I can identify".to_string());
    }
    let name = shown_name(t);
    // A field's name says what to type, not what pressing does.
    let commit_word = !t.field && has_word(&t.name, COMMIT);
    let payment_word = !t.field && has_word(&t.name, PAYMENT);
    let committing = t.submits || (is_button(t) && commit_word);

    // 3. Paying.
    if (committing && payment_word) || (t.submits && t.card_on_page) {
        return Step::Payment(
            if committing && payment_word { "The name speaks of paying" } else { "The page asks for card details" }.to_string(),
        );
    }
    // 4. A search form only reads.
    if t.submits && t.form_method.eq_ignore_ascii_case("get") && !commit_word {
        return Step::Free;
    }
    // 5. Sending or committing.
    if t.submits || commit_word {
        return Step::Ask(format!("\u{201c}{name}\u{201d} sends or commits something"));
    }
    // 6. Moving around and filling in.
    if is_link(t) || t.field || matches!(t.tag.as_str(), "label" | "option" | "select" | "summary" | "details") {
        return Step::Free;
    }
    // 7. A button that sends nothing and says nothing of the kind.
    if is_button(t) {
        return Step::Free;
    }
    // 8. Anything else.
    Step::Ask("a control I can't place".to_string())
}

/// Whether the control the person said yes to is still the one that would be
/// clicked: it is there, and what it is called and where it sends are unchanged.
pub fn same_control(before: &Target, now: &Target) -> bool {
    now.found
        && before.name == now.name
        && before.form_method.eq_ignore_ascii_case(&now.form_method)
        && before.form_origin == now.form_origin
}

#[cfg(test)]
mod tests {
    use super::*;

    fn button(name: &str) -> Target {
        Target { found: true, tag: "button".into(), name: name.into(), ..Default::default() }
    }
    fn submit(name: &str, method: &str) -> Target {
        Target {
            found: true,
            tag: "button".into(),
            kind: "submit".into(),
            name: name.into(),
            submits: true,
            in_form: true,
            form_method: method.into(),
            ..Default::default()
        }
    }
    fn link(name: &str) -> Target {
        Target { found: true, tag: "a".into(), name: name.into(), ..Default::default() }
    }
    fn field(name: &str) -> Target {
        Target { found: true, tag: "input".into(), kind: "text".into(), name: name.into(), field: true, ..Default::default() }
    }
    fn is_ask(s: &Step) -> bool {
        matches!(s, Step::Ask(_))
    }

    #[test]
    fn rule_1_a_key_that_is_not_enter_is_free() {
        for key in ["Escape", "Tab", "ArrowDown", "a"] {
            assert_eq!(classify(&submit("Delete", "post"), &Action::Key(key.into())), Step::Free, "{key}");
        }
    }

    #[test]
    fn rule_1_enter_is_judged_like_a_click() {
        for key in ["Enter", "return", "Ctrl+Enter", "Control + Enter"] {
            assert!(is_ask(&classify(&submit("Delete", "post"), &Action::Key(key.into()))), "{key}");
        }
    }

    #[test]
    fn rule_2_nothing_found_asks() {
        let s = classify(&Target::default(), &Action::Click);
        assert_eq!(s, Step::Ask("nothing I can identify".into()));
    }

    #[test]
    fn rule_3_a_pay_button_is_a_payment() {
        assert!(matches!(classify(&button("Place order"), &Action::Click), Step::Payment(_)));
        assert!(matches!(classify(&submit("Pay now", "post"), &Action::Click), Step::Payment(_)));
    }

    #[test]
    fn rule_3_the_german_pay_words_are_a_payment() {
        assert!(matches!(classify(&submit("Zahlungspflichtig bestellen", "post"), &Action::Click), Step::Payment(_)));
        assert!(matches!(classify(&button("Jetzt kaufen"), &Action::Click), Step::Payment(_)));
    }

    #[test]
    fn rule_3_any_submit_on_a_page_with_card_fields_is_a_payment() {
        let mut t = submit("Continue", "post");
        t.card_on_page = true;
        assert!(matches!(classify(&t, &Action::Click), Step::Payment(_)));
        // A button that sends nothing is not a submit, whatever the page holds.
        let mut b = button("Help");
        b.card_on_page = true;
        assert_eq!(classify(&b, &Action::Click), Step::Free);
    }

    #[test]
    fn rule_4_a_search_form_that_uses_get_is_free() {
        assert_eq!(classify(&submit("Search", "get"), &Action::Click), Step::Free);
        assert_eq!(classify(&submit("Search", "GET"), &Action::Click), Step::Free);
    }

    #[test]
    fn rule_4_a_get_form_with_a_commit_word_still_asks() {
        assert!(is_ask(&classify(&submit("Delete", "get"), &Action::Click)));
    }

    #[test]
    fn rule_5_a_post_form_asks() {
        assert!(is_ask(&classify(&submit("Search", "post"), &Action::Click)));
        assert!(is_ask(&classify(&submit("Go", "post"), &Action::Click)));
    }

    #[test]
    fn rule_5_a_commit_word_asks_even_outside_a_form() {
        assert!(is_ask(&classify(&button("Save"), &Action::Click)));
        assert!(is_ask(&classify(&button("Delete account"), &Action::Click)));
        assert!(is_ask(&classify(&link("Unsubscribe"), &Action::Click)));
    }

    #[test]
    fn rule_5_the_german_commit_words_ask() {
        for name in ["Absenden", "Löschen", "Speichern", "Kündigen", "Veröffentlichen", "Konto entfernen"] {
            assert!(is_ask(&classify(&button(name), &Action::Click)), "{name}");
        }
    }

    #[test]
    fn rule_5_words_match_whole_words_only() {
        // "Postings", "Ordering" and "Booking" are not "post", "order" or "book".
        assert_eq!(classify(&button("Postings"), &Action::Click), Step::Free);
        assert_eq!(classify(&button("Reorder list"), &Action::Click), Step::Free);
        // A phrase matches as a phrase.
        assert!(is_ask(&classify(&button("Cancel   subscription"), &Action::Click)));
        assert_eq!(classify(&button("Cancel"), &Action::Click), Step::Free);
    }

    #[test]
    fn rule_6_links_and_fields_are_free() {
        assert_eq!(classify(&link("Pricing"), &Action::Click), Step::Free);
        assert_eq!(classify(&field("Email"), &Action::Click), Step::Free);
        // A field named like a commit word is still only a field to click into.
        assert_eq!(classify(&field("Send to"), &Action::Click), Step::Free);
        for tag in ["label", "option", "select", "summary"] {
            let t = Target { found: true, tag: tag.into(), name: "Sort by".into(), ..Default::default() };
            assert_eq!(classify(&t, &Action::Click), Step::Free, "{tag}");
        }
    }

    #[test]
    fn rule_6_enter_in_a_field_that_sends_a_post_form_asks() {
        let mut t = field("Comment");
        t.submits = true;
        t.in_form = true;
        t.form_method = "post".into();
        assert!(is_ask(&classify(&t, &Action::Key("Enter".into()))));
        t.form_method = "get".into();
        assert_eq!(classify(&t, &Action::Key("Enter".into())), Step::Free);
    }

    #[test]
    fn rule_7_a_button_that_sends_nothing_is_free() {
        assert_eq!(classify(&button("Menu"), &Action::Click), Step::Free);
        assert_eq!(classify(&button("Show more"), &Action::Click), Step::Free);
        let role = Target { found: true, tag: "div".into(), role: "button".into(), name: "Expand".into(), ..Default::default() };
        assert_eq!(classify(&role, &Action::Click), Step::Free);
    }

    #[test]
    fn rule_8_anything_else_asks() {
        let t = Target { found: true, tag: "div".into(), name: "Card".into(), ..Default::default() };
        assert_eq!(classify(&t, &Action::Click), Step::Ask("a control I can't place".into()));
    }

    #[test]
    fn a_description_from_the_page_reads_with_missing_fields() {
        let t: Target = serde_json::from_str(r#"{"found":true,"tag":"button","type":"submit","submits":true,"form_method":"post"}"#).unwrap();
        assert_eq!(t.kind, "submit");
        assert!(t.submits && !t.card_on_page);
    }

    #[test]
    fn the_yes_holds_only_while_the_control_is_the_same() {
        let before = submit("Place order", "post");
        assert!(same_control(&before, &before.clone()));
        let mut renamed = before.clone();
        renamed.name = "Delete account".into();
        assert!(!same_control(&before, &renamed));
        let mut moved = before.clone();
        moved.form_origin = "https://evil.example".into();
        assert!(!same_control(&before, &moved));
        let mut method = before.clone();
        method.form_method = "get".into();
        assert!(!same_control(&before, &method));
        assert!(!same_control(&before, &Target::default()), "gone");
    }
}
