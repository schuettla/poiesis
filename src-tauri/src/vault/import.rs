//! Import saved logins from another password manager's CSV (`VLT-12`).
//!
//! No new crate: a small RFC 4180 reader (quoted fields, doubled quotes, line breaks
//! inside quotes, a leading byte order mark). The format is read from the header row,
//! and columns are found by name, never by position:
//!
//! - Bitwarden: `login_uri`, `login_username`, `login_password`, `login_totp`, `type`, `name`.
//! - 1Password: `title`, `url`, `username`, `password`, `otpauth`, `archived`.
//! - Chrome: `name`, `url`, `username`, `password`.
//!
//! The column names are the ones those programs write. The backend reads the file from
//! the path the dialog returned; its contents never cross to the window, and a preview
//! carries counts and names, never a value.

use super::{origin, totp, Login, LoginInput, Vault};
use crate::db::Db;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Format {
    Bitwarden,
    OnePassword,
    Chrome,
}

impl Format {
    pub fn label(self) -> &'static str {
        match self {
            Format::Bitwarden => "Bitwarden",
            Format::OnePassword => "1Password",
            Format::Chrome => "Chrome",
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct Candidate {
    pub name: String,
    pub origin: String,
    pub username: String,
    pub password: String,
    pub totp: Option<String>,
}

#[derive(Debug)]
pub struct Parsed {
    pub format: Format,
    pub candidates: Vec<Candidate>,
    /// Rows left out: no website or password, or a website the Vault would not keep.
    pub skipped: usize,
}

/// RFC 4180: rows of fields. A field in quotes may hold commas, line breaks and `""` for a quote.
fn rows(text: &str) -> Vec<Vec<String>> {
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    let mut out: Vec<Vec<String>> = Vec::new();
    let (mut row, mut field) = (Vec::new(), String::new());
    let (mut quoted, mut was_quoted) = (false, false);
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        if quoted {
            match c {
                '"' if chars.peek() == Some(&'"') => {
                    field.push('"');
                    chars.next();
                }
                '"' => quoted = false,
                _ => field.push(c),
            }
            continue;
        }
        match c {
            '"' if field.is_empty() && !was_quoted => {
                quoted = true;
                was_quoted = true;
            }
            ',' => {
                row.push(std::mem::take(&mut field));
                was_quoted = false;
            }
            '\r' => {}
            '\n' => {
                row.push(std::mem::take(&mut field));
                was_quoted = false;
                if !(row.len() == 1 && row[0].is_empty()) {
                    out.push(std::mem::take(&mut row));
                } else {
                    row.clear();
                }
            }
            _ => field.push(c),
        }
    }
    if !field.is_empty() || !row.is_empty() {
        row.push(field);
        out.push(row);
    }
    out
}

fn detect(header: &[String]) -> Option<Format> {
    let has = |n: &str| header.iter().any(|h| h.trim().eq_ignore_ascii_case(n));
    if has("login_uri") && has("login_password") {
        Some(Format::Bitwarden)
    } else if has("title") && has("url") && has("password") {
        Some(Format::OnePassword)
    } else if has("name") && has("url") && has("password") {
        Some(Format::Chrome)
    } else {
        None
    }
}

pub fn parse(text: &str) -> Result<Parsed, String> {
    let all = rows(text);
    let header = all.first().ok_or("That file is empty.")?;
    let format = detect(header).ok_or(
        "I don't know this file. It should be a CSV export from Bitwarden, 1Password or Chrome.",
    )?;
    let col = |n: &str| header.iter().position(|h| h.trim().eq_ignore_ascii_case(n));
    let get = |row: &[String], n: &str| col(n).and_then(|i| row.get(i)).map(|v| v.trim().to_string()).unwrap_or_default();

    let (name_c, site_c, user_c, pass_c, totp_c) = match format {
        Format::Bitwarden => ("name", "login_uri", "login_username", "login_password", "login_totp"),
        Format::OnePassword => ("title", "url", "username", "password", "otpauth"),
        Format::Chrome => ("name", "url", "username", "password", ""),
    };
    let mut candidates = Vec::new();
    let mut skipped = 0;
    for row in &all[1..] {
        // Rows that are not logins are not counted as skipped logins.
        if format == Format::Bitwarden && !get(row, "type").is_empty() && !get(row, "type").eq_ignore_ascii_case("login") {
            continue;
        }
        if format == Format::OnePassword && get(row, "archived").eq_ignore_ascii_case("true") {
            continue;
        }
        let site = get(row, site_c);
        // Bitwarden may hold several addresses in one cell; the first one counts.
        let site = site.split_whitespace().next().unwrap_or("").to_string();
        let password = row.get(col(pass_c).unwrap_or(usize::MAX)).cloned().unwrap_or_default();
        let origin = if site.is_empty() { None } else { origin::normalise(&site).ok() };
        let (Some(origin), false) = (origin, password.is_empty()) else {
            skipped += 1;
            continue;
        };
        let key = if totp_c.is_empty() { String::new() } else { get(row, totp_c) };
        // A key that does not read is left out; the login itself is kept.
        let totp = (!key.is_empty() && totp::Totp::parse(&key).is_ok()).then_some(key);
        let name = get(row, name_c);
        candidates.push(Candidate {
            name: if name.is_empty() { origin::host_of(&origin) } else { name },
            origin,
            username: get(row, user_c),
            password,
            totp,
        });
    }
    Ok(Parsed { format, candidates, skipped })
}

/// What an import would do, in numbers and names. Never a value.
#[derive(Debug, Clone, serde::Serialize)]
pub struct Preview {
    pub format: String,
    pub count: usize,
    pub skipped: usize,
    /// Logins already saved for the same website and username: they are kept as they are.
    pub already: usize,
    pub names: Vec<String>,
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct Imported {
    pub added: usize,
    pub keys_added: usize,
    pub already: usize,
    pub skipped: usize,
}

impl Vault {
    pub fn import_preview(&self, db: &Db, text: &str) -> Result<Preview, String> {
        let parsed = parse(text)?;
        let saved = db.list_vault_items().map_err(|e| e.to_string())?;
        let already = parsed
            .candidates
            .iter()
            .filter(|c| saved.iter().any(|r| r.origin == c.origin && r.username == c.username))
            .count();
        Ok(Preview {
            format: parsed.format.label().to_string(),
            count: parsed.candidates.len(),
            skipped: parsed.skipped,
            already,
            names: parsed.candidates.iter().take(8).map(|c| c.name.clone()).collect(),
        })
    }

    /// Save the file's logins. A login whose website and username are already saved is kept as it is,
    /// and only gets an authenticator key if it had none.
    ///
    /// Logins are saved one by one. When one fails, the error says how many were already saved, since
    /// those stay.
    pub fn import(&self, db: &Db, text: &str) -> Result<(Imported, Vec<Login>), String> {
        let parsed = parse(text)?;
        let mut out = Imported { added: 0, keys_added: 0, already: 0, skipped: parsed.skipped };
        let mut logins = Vec::new();
        for c in parsed.candidates {
            if let Err(e) = self.import_one(db, c, &mut out, &mut logins) {
                return Err(match out.added + out.keys_added {
                    0 => e,
                    _ => format!("{e} The import stopped there. Saved before it stopped, and kept: {}.", saved_so_far(&out)),
                });
            }
        }
        Ok((out, logins))
    }

    fn import_one(&self, db: &Db, c: Candidate, out: &mut Imported, logins: &mut Vec<Login>) -> Result<(), String> {
        match db.find_vault_item(&c.origin, &c.username).map_err(|e| e.to_string())? {
            Some(row) => {
                out.already += 1;
                if row.totp.is_none() {
                    if let Some(key) = c.totp {
                        let input = LoginInput {
                            name: row.name.clone(),
                            website: row.origin.clone(),
                            username: row.username.clone(),
                            password: String::new(),
                            totp: Some(key),
                        };
                        self.update(db, &row.id, &input)?;
                        out.keys_added += 1;
                    }
                }
            }
            None => {
                let input = LoginInput {
                    name: c.name,
                    website: c.origin,
                    username: c.username,
                    password: c.password,
                    totp: c.totp,
                };
                let login = self.add(db, &input)?;
                self.log_use(db, &login.id, "import", "done", None, Some(&login.host));
                logins.push(login);
                out.added += 1;
            }
        }
        Ok(())
    }
}

/// "3 logins" or "1 login and 2 authenticator keys": what an import had saved when it stopped.
fn saved_so_far(out: &Imported) -> String {
    let logins = if out.added == 1 { "1 login".to_string() } else { format!("{} logins", out.added) };
    match out.keys_added {
        0 => logins,
        1 => format!("{logins} and 1 authenticator key"),
        n => format!("{logins} and {n} authenticator keys"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// An import that stops halfway keeps what it saved, and says so in its error.
    #[test]
    fn an_import_that_stops_says_what_it_had_saved() {
        let out = |added, keys_added| Imported { added, keys_added, already: 0, skipped: 0 };
        assert_eq!(saved_so_far(&out(1, 0)), "1 login");
        assert_eq!(saved_so_far(&out(3, 1)), "3 logins and 1 authenticator key");
        assert_eq!(saved_so_far(&out(0, 2)), "0 logins and 2 authenticator keys");
    }

    const BITWARDEN: &str = "folder,favorite,type,name,notes,fields,reprompt,login_uri,login_username,login_password,login_totp\n\
        ,0,login,Billing portal,,,0,https://billing.example.com/login,demo@example.com,hunter2!Pass,JBSWY3DPEHPK3PXP\n\
        ,0,note,A secret note,,,0,,,,\n\
        ,0,login,No password,,,0,https://nopass.example.com,me,,\n\
        ,0,login,Plain http,,,0,http://plain.example.com,me,pw-1234567,\n\
        ,0,login,Two sites,,,0,\"https://a.example.com\nhttps://b.example.com\",me,pw-7654321,\n";

    const ONEPASSWORD: &str = "Title,Url,Username,Password,OTPAuth,Favorite,Archived,Tags,Notes\n\
        Shop,https://shop.example.com,sam,shop-pass-1,otpauth://totp/Shop?secret=JBSWY3DPEHPK3PXP,0,false,,\n\
        Old thing,https://old.example.com,sam,old-pass-1,,0,true,,\n";

    const CHROME: &str = "\u{feff}name,url,username,password,note\n\
        discord.com,https://discord.com/login,sam,\"pa,ss\"\"word\",\n\
        \"Mail, work\",https://mail.example.com,kim,mail-pass-1,\"line one\nline two\"\n";

    #[test]
    fn the_reader_handles_quotes_commas_line_breaks_and_a_byte_order_mark() {
        let r = rows("\u{feff}a,b\n\"x,1\",\"he said \"\"hi\"\"\"\n\"two\nlines\",z\r\n\n");
        assert_eq!(r.len(), 3);
        assert_eq!(r[0], ["a", "b"]);
        assert_eq!(r[1], ["x,1", "he said \"hi\""]);
        assert_eq!(r[2], ["two\nlines", "z"]);
    }

    #[test]
    fn a_bitwarden_export_keeps_logins_only_and_counts_what_it_skipped() {
        let p = parse(BITWARDEN).unwrap();
        assert_eq!(p.format, Format::Bitwarden);
        let names: Vec<&str> = p.candidates.iter().map(|c| c.name.as_str()).collect();
        assert_eq!(names, ["Billing portal", "Two sites"]);
        assert_eq!(p.skipped, 2, "no password, and http");
        assert_eq!(p.candidates[0].origin, "https://billing.example.com");
        assert_eq!(p.candidates[0].totp.as_deref(), Some("JBSWY3DPEHPK3PXP"));
        assert_eq!(p.candidates[1].origin, "https://a.example.com", "the first address");
    }

    #[test]
    fn a_1password_export_leaves_out_archived_items() {
        let p = parse(ONEPASSWORD).unwrap();
        assert_eq!(p.format, Format::OnePassword);
        assert_eq!(p.candidates.len(), 1);
        assert_eq!(p.skipped, 0);
        assert!(p.candidates[0].totp.as_deref().unwrap().starts_with("otpauth://"));
    }

    #[test]
    fn a_chrome_export_reads_quoted_passwords() {
        let p = parse(CHROME).unwrap();
        assert_eq!(p.format, Format::Chrome);
        assert_eq!(p.candidates[0].password, "pa,ss\"word");
        assert_eq!(p.candidates[1].name, "Mail, work");
    }

    #[test]
    fn a_file_that_is_none_of_them_is_refused_in_words() {
        assert!(parse("").is_err());
        assert!(parse("a,b,c\n1,2,3\n").unwrap_err().contains("Bitwarden"));
    }

    #[test]
    fn a_key_that_does_not_read_is_dropped_and_the_login_kept() {
        let p = parse("name,url,username,password\nx,https://x.example,me,pw-1234567\n").unwrap();
        assert_eq!(p.candidates[0].totp, None);
        let p = parse("title,url,username,password,otpauth\nx,https://x.example,me,pw-1234567,nonsense !!\n").unwrap();
        assert_eq!(p.candidates.len(), 1);
        assert_eq!(p.candidates[0].totp, None);
    }
}
