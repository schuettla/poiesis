//! `browser_sign_in` (`VLT-10`): sign in on the open page with a login saved in the
//! Vault. The model names the login; this file types it. The password and the
//! authenticator code go from the Vault to the page's own fields and nowhere else:
//! the scripts here never see a value, and nothing below returns one.

use super::*;
use crate::vault::{self, origin, Health, Login};

/// Mark the sign-in fields: the first visible password field, and the username field
/// next to it. A username is, in this order: a field with `autocomplete` username or
/// email, an email field, else the last visible text field before the password field
/// in its form. A page with no password field yet (the first step of a two-step
/// sign-in) gets the first username-looking field. Returns what was found; never a value.
const PICK_JS: &str = r#"
  const seen = (el) => {
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return false;
    const st = getComputedStyle(el);
    return st.visibility !== "hidden" && st.display !== "none";
  };
  const kind = (i) => (i.getAttribute("type") || "text").toLowerCase();
  const ac = (i) => (i.getAttribute("autocomplete") || "").toLowerCase();
  const inputs = Array.from(document.querySelectorAll("input")).filter(seen);
  const pw = inputs.find((i) => kind(i) === "password") || null;
  const textual = (i) => ["text", "email", "tel"].includes(kind(i)) && !ac(i).startsWith("one-time");
  let user = inputs.find((i) => textual(i) && /^(username|email)$/.test(ac(i)))
    || inputs.find((i) => kind(i) === "email");
  if (!user && pw) {
    const before = inputs.filter((i) => textual(i) && (!pw.form || i.form === pw.form)
      && (i.compareDocumentPosition(pw) & Node.DOCUMENT_POSITION_FOLLOWING));
    user = before[before.length - 1] || null;
  }
  if (!user && !pw) {
    user = inputs.find((i) => textual(i) && /user|login|e-?mail|account|name/i.test((i.name || "") + " " + (i.id || ""))) || null;
  }
"#;

/// Mark the sign-in fields (`PICK_JS` picks them) and say which were found. Never a value.
const FILL_TAIL: &str = r#"
  const MARK = "data-poiesis-fill";
  document.querySelectorAll("[" + MARK + "]").forEach((e) => e.removeAttribute(MARK));
  if (user) user.setAttribute(MARK, "user");
  if (pw) pw.setAttribute(MARK, "password");
  return JSON.stringify({ password: !!pw, username: !!user });
"#;

/// What the person has typed into the sign-in fields of the window they were handed
/// (`VLT-11`). Read only while a person holds the window, and kept in memory only.
const TYPED_TAIL: &str = r#"
  return JSON.stringify({
    password: pw ? pw.value : "",
    username: user ? user.value : "",
    origin: location.origin,
  });
"#;

fn script(tail: &str) -> String {
    ["(() => {", PICK_JS, tail, "})()"].concat()
}

/// Mark a one-time-code field, if one is visible: `autocomplete="one-time-code"`, or a
/// name or id that says otp, totp, 2fa, mfa or code, on a field of 8 characters or fewer.
const OTP_JS: &str = r#"
(() => {
  const MARK = "data-poiesis-fill";
  document.querySelectorAll("[" + MARK + "=otp]").forEach((e) => e.removeAttribute(MARK));
  const seen = (el) => {
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return false;
    const st = getComputedStyle(el);
    return st.visibility !== "hidden" && st.display !== "none";
  };
  const field = Array.from(document.querySelectorAll("input")).filter(seen).find((i) => {
    const t = (i.getAttribute("type") || "text").toLowerCase();
    if (!["text", "tel", "number", "password"].includes(t)) return false;
    if ((i.getAttribute("autocomplete") || "").toLowerCase() === "one-time-code") return true;
    const max = parseInt(i.getAttribute("maxlength") || "0", 10);
    return max > 0 && max <= 8 && /otp|totp|2fa|mfa|code/i.test((i.name || "") + " " + (i.id || ""));
  });
  if (!field) return false;
  field.setAttribute(MARK, "otp");
  return true;
})()
"#;

const FIELD_WAIT: Duration = Duration::from_secs(6);
const SUBMIT_WAIT: Duration = Duration::from_secs(10);
const CODE_WAIT: Duration = Duration::from_secs(3);
const POLL: Duration = Duration::from_millis(300);

#[derive(serde::Deserialize)]
struct Marked {
    password: bool,
    username: bool,
}

async fn mark_fields(page: &Page) -> Result<Marked, String> {
    let raw: String = page.evaluate(script(FILL_TAIL)).await.map_err(|e| e.to_string())?.into_value().map_err(|e| e.to_string())?;
    serde_json::from_str(&raw).map_err(|e| e.to_string())
}

/// A login the person typed in the window they were handed.
pub(super) struct Typed {
    pub origin: String,
    pub username: String,
    pub password: String,
}

/// Read the sign-in fields of a page a person is using. `None` when no password is typed.
pub(super) async fn read_typed(page: &Page) -> Option<Typed> {
    #[derive(serde::Deserialize)]
    struct Raw {
        password: String,
        username: String,
        origin: String,
    }
    let raw: String = page.evaluate(script(TYPED_TAIL)).await.ok()?.into_value().ok()?;
    let raw: Raw = serde_json::from_str(&raw).ok()?;
    (!raw.password.is_empty()).then_some(Typed { origin: raw.origin, username: raw.username, password: raw.password })
}

async fn mark_code_field(page: &Page) -> bool {
    match page.evaluate(OTP_JS).await {
        Ok(v) => v.into_value::<bool>().unwrap_or(false),
        Err(_) => false,
    }
}

/// Type `text` into the marked field `which`, replacing what is in it.
async fn fill(page: &Page, which: &str, text: &str) -> Result<(), String> {
    let el = page
        .find_element(format!("[data-poiesis-fill={which}]"))
        .await
        .map_err(|_| "The sign-in form changed while I was filling it. Nothing more was entered.".to_string())?;
    el.call_js_fn(
        "function() { this.focus(); this.value = ''; this.dispatchEvent(new Event('input', { bubbles: true })); }",
        false,
    )
    .await
    .map_err(|e| e.to_string())?;
    el.focus().await.map_err(|e| e.to_string())?;
    el.type_str(text).await.map_err(|e| e.to_string())?;
    Ok(())
}

async fn enter_in(page: &Page, which: &str) -> Result<(), String> {
    let el = page
        .find_element(format!("[data-poiesis-fill={which}]"))
        .await
        .map_err(|_| "The sign-in form changed while I was filling it. Nothing more was entered.".to_string())?;
    el.press_key("Enter").await.map_err(|e| e.to_string())?;
    Ok(())
}

/// Wait until `done` says so or `limit` passes. A page that is navigating answers
/// the check with an error, which counts as "not yet".
async fn wait_for<F, Fut>(limit: Duration, mut done: F) -> bool
where
    F: FnMut() -> Fut,
    Fut: std::future::Future<Output = bool>,
{
    let start = Instant::now();
    loop {
        if done().await {
            return true;
        }
        if start.elapsed() >= limit {
            return false;
        }
        tokio::time::sleep(POLL).await;
    }
}

/// How a sign-in ended, for the login's log.
enum Ended {
    /// Signed in. What the model is told.
    Signed(String),
    /// The page asked for a code the Vault does not have, so it went to the person (or, with nobody
    /// here, the run was told to stop). Not a sign-in by Poiesis.
    Handed(String),
    /// The page is not, or no longer, one this login may be used on. Nothing more was typed.
    Refused(String),
}

/// Whether the open page is still one the login may be used on (`VLT-7`). The question can wait a
/// while and the page can move meanwhile, so this is asked again just before a value goes in.
async fn still_on(page: &Page, login: &Login) -> Result<(), String> {
    let now = page.url().await.ok().flatten().unwrap_or_default();
    if origin::matches(&login.origin, &now) {
        Ok(())
    } else {
        Err(wrong_page(login, &now))
    }
}

fn wrong_page(login: &Login, url: &str) -> String {
    format!(
        "\u{201c}{}\u{201d} is saved for {} and this page is {}. Nothing was filled.",
        login.name,
        login.origin,
        origin::normalise(url).unwrap_or_else(|_| url.to_string()),
    )
}

/// The question, unless a grant or an earlier yes in this chat already answers it.
async fn permit(ctx: &ToolContext<'_>, pool: &BrowserPool, login: &Login, host: &str) -> Result<(), String> {
    // A turn from a phone or a chat was asked before this tool began (`REM-4`).
    if ctx.remote
        || pool.vault_ok(ctx.conversation_id, &login.id).await
        || ctx.db.has_capability_grant("vault-login", &login.id).unwrap_or(false)
    {
        return Ok(());
    }
    // `VLT-15`: nobody is here to say yes, so only a login the person let sign in without asking.
    if ctx.headless {
        return Err(super::refuse(
            ctx,
            format!("Signing in to {host} with \u{201c}{}\u{201d} needs your yes, and nobody is here. Nothing was filled. Turn on \u{201c}Signs in without asking\u{201d} for it in Settings, under Vault.", login.name),
        ));
    }
    let who = match vault::masked_username(&login.username) {
        m if m.is_empty() => format!("with \u{201c}{}\u{201d}", login.name),
        m => format!("as {m}"),
    };
    let id = format!("perm_{}", uuid::Uuid::new_v4());
    let rx = ctx.perms.open_request(&id);
    let mut request = PermissionRequest::capability(id, "vault", format!("I'd like to sign in to {host} {who}."), host.to_string());
    request.reason = Some(format!("Uses the saved login \u{201c}{}\u{201d}. I never see the password.", login.name));
    request.tool = Some("browser_sign_in".to_string());
    ctx.sink.send_permission(request);
    let answer = match ctx.cancel {
        Some(cancel) => until_cancelled(cancel, rx).await.map(|d| d.unwrap_or(Decision::Deny)),
        None => Some(rx.await.unwrap_or(Decision::Deny)),
    };
    match answer {
        None => Err("You stopped the run before answering. Nothing was filled.".to_string()),
        Some(Decision::Deny) => Err(format!("You said no to signing in to {host}. Nothing was filled.")),
        Some(Decision::Once) => Ok(()),
        Some(Decision::Chat) => {
            pool.allow_login(ctx.conversation_id, &login.id).await;
            Ok(())
        }
        Some(Decision::Forever) => {
            let _ = ctx.db.add_capability_grant("vault-login", &login.id);
            vault::system().log_use(ctx.db, &login.id, "grant", "done", Some(ctx.conversation_id), Some(host));
            Ok(())
        }
    }
}

pub(super) async fn sign_in(ctx: &ToolContext<'_>, pool: &BrowserPool, args: &serde_json::Value) -> Result<String, String> {
    let name = args
        .get("login")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .ok_or("missing 'login' argument")?;
    let vault = vault::system();
    match vault.health(ctx.db) {
        Health::Open => {}
        Health::Empty => {
            return Err("The Vault has no saved logins yet. The person can add one in Settings, under Vault, or sign in in the browser window.".to_string())
        }
        Health::Closed { reason } => return Err(format!("{reason}, so saved logins can't be used.")),
    }
    let (page, url) = {
        let mut sessions = pool.sessions.lock().await;
        let session = sessions.get_mut(ctx.conversation_id).ok_or("open a page first with browse")?;
        session.last_used = Instant::now();
        (session.page.clone(), session.page.url().await.ok().flatten().unwrap_or_default())
    };
    let host = host_of(&url).ok_or("open a page first with browse")?;

    let named = vault.by_name(ctx.db, name)?;
    let login = match named.iter().find(|l| origin::matches(&l.origin, &url)).or(named.first()) {
        Some(l) => l.clone(),
        None => {
            let fitting = vault.matching(ctx.db, &url)?;
            return Err(if fitting.is_empty() {
                format!("No saved login is called \u{201c}{name}\u{201d}, and none is saved for {host}. Nothing was filled.")
            } else {
                let names: Vec<String> = fitting.iter().map(|l| format!("\u{201c}{}\u{201d}", l.name)).collect();
                format!("No saved login is called \u{201c}{name}\u{201d}. For {host} there is: {}. Nothing was filled.", names.join(", "))
            });
        }
    };
    if !origin::matches(&login.origin, &url) {
        vault.log_use(ctx.db, &login.id, "sign-in", "refused", Some(ctx.conversation_id), Some(&host));
        return Err(wrong_page(&login, &url));
    }
    permit(ctx, pool, &login, &host).await?;

    let log = |outcome: &str| vault.log_use(ctx.db, &login.id, "sign-in", outcome, Some(ctx.conversation_id), Some(&host));
    match run(ctx, pool, &page, &login, &url, &host).await {
        Ok(Ended::Signed(told)) => {
            log("done");
            // `VLT-9`: an activity line a browser tool writes goes through the redactor too.
            let _ = ctx.db.log_activity(
                Some(ctx.conversation_id),
                "vault",
                &vault::redact::clean(&format!("signed in to {host} with \u{201c}{}\u{201d}", login.name)),
            );
            Ok(told)
        }
        Ok(Ended::Handed(told)) => {
            log("handed");
            Ok(told)
        }
        Ok(Ended::Refused(told)) => {
            log("refused");
            Err(told)
        }
        Err(e) => {
            log("failed");
            Err(e)
        }
    }
}

/// The fill, the submit and the code.
async fn run(
    ctx: &ToolContext<'_>,
    pool: &BrowserPool,
    page: &Page,
    login: &Login,
    url: &str,
    host: &str,
) -> Result<Ended, String> {
    let vault = vault::system();
    let password = vault.password(ctx.db, &login.id)?;

    // The question may have waited, and the page may have moved on in the meantime.
    if let Err(told) = still_on(page, login).await {
        return Ok(Ended::Refused(told));
    }
    let marked = mark_fields(page).await?;
    if !marked.password && !marked.username {
        return Err("I don't see a sign-in form on this page. Nothing was entered.".to_string());
    }
    if marked.password {
        if marked.username && !login.username.is_empty() {
            fill(page, "user", &login.username).await?;
        }
    } else {
        // Two steps: the username first, then the page asks for the password.
        if login.username.is_empty() {
            return Err("This page asks for a username first, and this login has none saved. Nothing was entered.".to_string());
        }
        fill(page, "user", &login.username).await?;
        enter_in(page, "user").await?;
        let asked = wait_for(FIELD_WAIT, || async move { password_field_shown(page).await }).await;
        if !asked {
            return Err("The page did not ask for a password after the username. Nothing more was entered.".to_string());
        }
        if !mark_fields(page).await?.password {
            return Err("The page changed while I was filling it. Nothing more was entered.".to_string());
        }
    }
    // The password goes only where the login is allowed, checked right before it goes in.
    if let Err(told) = still_on(page, login).await {
        return Ok(Ended::Refused(told));
    }
    fill(page, "password", &password).await?;
    enter_in(page, "password").await?;
    drop(password);

    // The page takes the sign-in, or it does not.
    if !wait_for(SUBMIT_WAIT, || async move { !password_field_shown(page).await }).await {
        return Err("The site didn't take the login. Nothing more was entered.".to_string());
    }
    let mut code_field = false;
    let started = Instant::now();
    while started.elapsed() < CODE_WAIT {
        code_field = mark_code_field(page).await;
        if code_field {
            break;
        }
        tokio::time::sleep(POLL).await;
    }
    if code_field {
        if let Err(told) = still_on(page, login).await {
            return Ok(Ended::Refused(told));
        }
        let now = page.url().await.ok().flatten().unwrap_or_default();
        match vault.code(ctx.db, &login.id)? {
            Some(code) => {
                fill(page, "otp", &code).await?;
                enter_in(page, "otp").await?;
                vault.log_use(ctx.db, &login.id, "code", "done", Some(ctx.conversation_id), Some(host));
                wait_for(SUBMIT_WAIT, || async move { !mark_code_field(page).await }).await;
            }
            None => {
                // A code sent by email or text is the person's to type.
                let shot = shot_of(pool, ctx.conversation_id).await;
                let body = "The page asks for a code that I do not have: it is sent to the person, not kept in the Vault.".to_string();
                let told = hand_over(ctx, pool, &now, shot.as_deref(), host, Wall::Login, 1.0, "", body).await?;
                return Ok(Ended::Handed(told));
            }
        }
    }
    if password_field_shown(page).await {
        return Err("The site didn't take the login. Nothing more was entered.".to_string());
    }

    enforce_domain_after(ctx, pool, url).await?;
    {
        let sessions = pool.sessions.lock().await;
        if let Some(session) = sessions.get(ctx.conversation_id) {
            save_jar(vault, ctx.db, session).await;
        }
    }
    set_step_note(ctx, format!("signed in to {host}"));
    let note = format!("signed in with \u{201c}{}\u{201d}", login.name);
    let landed = land(ctx, pool, note, true, false, false).await?;
    Ok(Ended::Signed(format!("Signed in to {host} with \u{201c}{}\u{201d}.\n\n{}", login.name, landed.body)))
}

async fn shot_of(pool: &BrowserPool, conversation_id: &str) -> Option<PathBuf> {
    pool.sessions.lock().await.get(conversation_id).and_then(|s| s.screenshot.clone())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::sync::{Arc, Mutex};

    /// A page with a one-step form, one with only a username, one with a code field, and
    /// one with a field that merely says "code". A post is answered and written down, so the
    /// test can see what the form really received.
    fn server() -> (u16, Arc<Mutex<Vec<String>>>) {
        const ONE: &str = r#"<title>sign in</title>
<form method="post" action="/login"><input name="user" type="email" placeholder="Email"><input name="pw" type="password"><button type="submit">Log in</button></form>"#;
        const TWO: &str = r#"<title>step one</title>
<form method="post" action="/next"><input name="login" placeholder="Username"><button type="submit">Next</button></form>"#;
        const CODE: &str = r#"<title>code</title>
<form method="post" action="/code"><input name="otp" maxlength="6"><button type="submit">Verify</button></form>"#;
        const COUPON: &str = r#"<title>cart</title>
<form><input name="coupon_code" maxlength="20"><input name="zip" maxlength="5"></form>"#;
        let seen = Arc::new(Mutex::new(Vec::new()));
        let log = seen.clone();
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(mut s) = stream else { break };
                let mut buf = [0u8; 4096];
                let n = s.read(&mut buf).unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]).to_string();
                let path = req.split_whitespace().nth(1).unwrap_or("/").to_string();
                if req.starts_with("POST") {
                    let body = req.split("\r\n\r\n").nth(1).unwrap_or("").to_string();
                    log.lock().unwrap().push(format!("{path} {body}"));
                }
                let page = match path.as_str() {
                    "/two" => TWO,
                    "/code" if !req.starts_with("POST") => CODE,
                    "/coupon" => COUPON,
                    "/login" if req.starts_with("POST") => "<title>welcome</title>Welcome back",
                    _ => ONE,
                };
                let reply = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{page}",
                    page.len()
                );
                let _ = s.write_all(reply.as_bytes());
            }
        });
        (port, seen)
    }

    /// `VLT-10` against a real page: the fields are found and marked, the values reach the form
    /// and nothing else, and a filled field is painted over in the picture. Needs Chrome or Edge,
    /// run by hand: `cargo test --lib the_signin_fills_the_fields -- --ignored`.
    #[tokio::test]
    #[ignore = "starts a real browser"]
    async fn the_signin_fills_the_fields_and_paints_them_over() {
        let (port, seen) = server();
        let dir = tempfile::tempdir().unwrap();
        let session = launch("signin-smoke", dir.path(), false).await.expect("a browser starts");
        let page = &session.page;
        let at = |path: &str| format!("http://127.0.0.1:{port}{path}");

        // One step: the email field and the password field are found.
        page.goto(at("/")).await.unwrap();
        let m = mark_fields(page).await.unwrap();
        assert!(m.password && m.username);
        fill(page, "user", "demo@example.com").await.unwrap();
        fill(page, "password", "hunter2!Pass").await.unwrap();

        // The picture has the two fields painted over, and the rest of the page is left alone.
        let shot = shoot(page, dir.path(), false).await.unwrap();
        let img = image::open(&shot).unwrap().to_rgba8();
        let (x, y) = {
            let b = page.find_element("[data-poiesis-fill=password]").await.unwrap().bounding_box().await.unwrap();
            ((b.x + b.width / 2.0) as u32, (b.y + b.height / 2.0) as u32)
        };
        assert_eq!(img.get_pixel(x, y).0, [40, 40, 40, 255], "the password field is covered");
        assert_ne!(img.get_pixel(img.width() - 5, img.height() - 5).0, [40, 40, 40, 255], "the rest is not");

        // `EYE-7`: on a long page with a filled field, "the whole page" is what is on screen,
        // where the painting-over is known to land.
        page.evaluate("document.body.style.height = '4000px'").await.unwrap();
        let long = shoot(page, dir.path(), true).await.unwrap();
        let long = image::open(&long).unwrap().to_rgba8();
        assert_eq!(long.dimensions(), img.dimensions());
        assert_eq!(long.get_pixel(x, y).0, [40, 40, 40, 255], "the password field is still covered");

        enter_in(page, "password").await.unwrap();
        wait_for(Duration::from_secs(5), || async move { !password_field_shown(page).await }).await;
        let got = seen.lock().unwrap().clone();
        assert_eq!(got.len(), 1, "one post: {got:?}");
        assert!(got[0].starts_with("/login "), "{got:?}");
        assert!(got[0].contains("user=demo%40example.com") && got[0].contains("pw=hunter2%21Pass"), "{got:?}");

        // A second fill replaces, never appends.
        page.goto(at("/")).await.unwrap();
        mark_fields(page).await.unwrap();
        fill(page, "password", "one").await.unwrap();
        fill(page, "password", "two").await.unwrap();
        let value: String = page.evaluate("document.querySelector('[name=pw]').value").await.unwrap().into_value().unwrap();
        assert_eq!(value, "two");

        // Two steps: only a username field, no password yet.
        page.goto(at("/two")).await.unwrap();
        let m = mark_fields(page).await.unwrap();
        assert!(!m.password && m.username);

        // A code field is a code field; a coupon box is not.
        page.goto(at("/code")).await.unwrap();
        assert!(mark_code_field(page).await);
        page.goto(at("/coupon")).await.unwrap();
        // `coupon_code` says "code" and allows 20 characters: the length rule keeps it out.
        assert!(!mark_code_field(page).await);
        close_session(session).await;
    }
}
