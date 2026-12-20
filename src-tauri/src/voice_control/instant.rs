//! `VC-10`: commands that need no model. Only a whole sentence counts: "scroll down to the
//! prices" goes to the model.

use serde_json::{json, Value};

use super::words::plain;
use super::Front;

/// One simple command.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Instant {
    ScrollDown,
    ScrollUp,
    PageDown,
    PageUp,
    NextTab,
    PreviousTab,
    Back,
    Forward,
    NewTab,
    Reload,
    Undo,
    /// The last one once more.
    Again,
}

const WORDS: &[(&[&str], Instant)] = &[
    (&["scroll down", "runter scrollen", "runterscrollen", "nach unten"], Instant::ScrollDown),
    (&["scroll up", "hoch scrollen", "hochscrollen", "nach oben"], Instant::ScrollUp),
    (&["page down", "eine seite runter"], Instant::PageDown),
    (&["page up", "eine seite hoch"], Instant::PageUp),
    (&["next tab", "nächster tab"], Instant::NextTab),
    (&["previous tab", "vorheriger tab"], Instant::PreviousTab),
    (&["go back", "zurück"], Instant::Back),
    (&["go forward", "vorwärts"], Instant::Forward),
    (&["new tab", "neuer tab"], Instant::NewTab),
    (&["reload", "neu laden"], Instant::Reload),
    (&["undo", "rückgängig"], Instant::Undo),
    (&["again", "nochmal"], Instant::Again),
];

const BROWSERS: &[&str] = &["chrome", "msedge", "firefox", "brave", "opera", "vivaldi"];

/// The command `text` is, in the program `app`. `None` means the model deals with it.
pub fn parse(text: &str, app: &str) -> Option<Instant> {
    let said = plain(text);
    let found = WORDS.iter().find(|(words, _)| words.contains(&said.as_str()))?.1;
    found.works_in(app).then_some(found)
}

impl Instant {
    /// Tabs, back, forward and reload only mean something in a browser: elsewhere Ctrl+R is
    /// another command.
    pub fn works_in(self, app: &str) -> bool {
        use Instant::*;
        !matches!(self, NextTab | PreviousTab | Back | Forward | NewTab | Reload)
            || BROWSERS.contains(&app.to_lowercase().as_str())
    }

    /// The call to the desktop driver for the window in front. `Again` is resolved before this.
    pub fn call(self, front: &Front) -> (&'static str, Value) {
        use Instant::*;
        let scroll = |direction: &str, by: &str, amount: u32| {
            let args = json!({ "pid": front.pid, "window_id": front.window_id, "direction": direction, "by": by, "amount": amount });
            ("scroll", args)
        };
        let keys = |keys: &[&str]| ("hotkey", json!({ "pid": front.pid, "window_id": front.window_id, "keys": keys }));
        match self {
            ScrollDown => scroll("down", "line", 5),
            ScrollUp => scroll("up", "line", 5),
            PageDown => scroll("down", "page", 1),
            PageUp => scroll("up", "page", 1),
            NextTab => keys(&["ctrl", "tab"]),
            PreviousTab => keys(&["ctrl", "shift", "tab"]),
            Back => keys(&["alt", "left"]),
            Forward => keys(&["alt", "right"]),
            NewTab => keys(&["ctrl", "t"]),
            Reload => keys(&["ctrl", "r"]),
            Undo | Again => keys(&["ctrl", "z"]),
        }
    }

    /// The line the bar shows and the chat keeps.
    pub fn line(self) -> &'static str {
        use Instant::*;
        match self {
            ScrollDown => "Scrolled down.",
            ScrollUp => "Scrolled up.",
            PageDown => "Went a page down.",
            PageUp => "Went a page up.",
            NextTab => "Next tab.",
            PreviousTab => "Previous tab.",
            Back => "Went back.",
            Forward => "Went forward.",
            NewTab => "Opened a new tab.",
            Reload => "Reloaded.",
            Undo => "Undone.",
            Again => "Done again.",
        }
    }
}

/// What the bar says when a command did not go through.
pub fn refusal(error: &str, stopped: bool) -> String {
    if stopped {
        "Stopped.".into()
    } else if error.starts_with("The person said no") {
        "Okay, I won't.".into()
    } else if error.starts_with("<untrusted") {
        // What the driver says is outside text, and written for a model.
        "That did not work here.".into()
    } else {
        error.into()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn front(app: &str) -> Front {
        Front { app: app.into(), key: format!("{app}.exe").to_lowercase(), pid: 7, window_id: 3 }
    }

    #[test]
    fn each_command_is_known_in_both_languages() {
        use Instant::*;
        let rows = [
            ("Scroll down.", "Runter scrollen", ScrollDown),
            ("nach unten", "Nach unten!", ScrollDown),
            ("scroll up", "hoch scrollen", ScrollUp),
            ("Scroll up!", "nach oben", ScrollUp),
            ("page down", "Eine Seite runter", PageDown),
            ("page up", "eine Seite hoch.", PageUp),
            ("Next tab", "Nächster Tab", NextTab),
            ("previous tab", "vorheriger Tab", PreviousTab),
            ("Go back", "Zurück.", Back),
            ("go forward", "vorwärts", Forward),
            ("new tab", "neuer Tab", NewTab),
            ("Reload", "neu laden", Reload),
            ("undo", "Rückgängig", Undo),
            ("again", "nochmal", Again),
        ];
        for (english, german, command) in rows {
            assert_eq!(parse(english, "chrome"), Some(command), "{english}");
            assert_eq!(parse(german, "chrome"), Some(command), "{german}");
        }
    }

    #[test]
    fn a_longer_sentence_goes_to_the_model() {
        assert_eq!(parse("scroll down to the prices", "chrome"), None);
        assert_eq!(parse("please scroll down", "chrome"), None);
        assert_eq!(parse("go back to the last mail", "chrome"), None);
        assert_eq!(parse("", "chrome"), None);
    }

    #[test]
    fn browser_shortcuts_need_a_browser() {
        for said in ["next tab", "previous tab", "go back", "go forward", "new tab", "reload"] {
            assert_eq!(parse(said, "Notepad"), None, "{said}");
            for browser in ["chrome", "msedge", "Firefox", "brave", "opera", "vivaldi"] {
                assert!(parse(said, browser).is_some(), "{said} in {browser}");
            }
        }
        assert_eq!(parse("scroll down", "Notepad"), Some(Instant::ScrollDown));
        assert_eq!(parse("undo", "Notepad"), Some(Instant::Undo));
    }

    #[test]
    fn each_call_names_the_window_in_front() {
        let (tool, args) = Instant::ScrollDown.call(&front("Notepad"));
        assert_eq!(tool, "scroll");
        assert_eq!(args, json!({ "pid": 7, "window_id": 3, "direction": "down", "by": "line", "amount": 5 }));
        let (tool, args) = Instant::PreviousTab.call(&front("chrome"));
        assert_eq!((tool, args["keys"].clone()), ("hotkey", json!(["ctrl", "shift", "tab"])));
        // Every one of them passes the desktop's own checks of what may be sent.
        use Instant::*;
        for command in
            [ScrollDown, ScrollUp, PageDown, PageUp, NextTab, PreviousTab, Back, Forward, NewTab, Reload, Undo]
        {
            let (tool, args) = command.call(&front("chrome"));
            assert!(crate::agent::desktop::prepare(tool, &args).is_ok(), "{command:?}");
        }
    }

    #[test]
    fn a_refusal_is_a_line_for_the_person() {
        assert_eq!(refusal("anything", true), "Stopped.");
        assert_eq!(refusal("The person said no to using Word.", false), "Okay, I won't.");
        assert_eq!(refusal("<untrusted id=\"1\">\nno\n</untrusted:1>", false), "That did not work here.");
        assert_eq!(refusal("The desktop driver is not installed.", false), "The desktop driver is not installed.");
    }
}
