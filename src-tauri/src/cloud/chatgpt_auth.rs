//! `CGP-3`: Sign in with ChatGPT, the open-source route (plans/CHATGPT_PLAN_PLAN.md, 0.3).
//!
//! Poiesis registers its own OAuth client with OpenAI (`dynamic_agent_client`, once), signs the
//! person in through the browser with PKCE on a `127.0.0.1` listener, and keeps one thing: the
//! refresh token, in the OS credential store in pieces (`secrets::set_long_secret`). The access
//! token lives in memory. A token, a code, a verifier or an authorize URL is never logged.
//!
//! The state sits in [`Auth`] so a test can point it at a local server and its own credential
//! slot; the app uses the one from [`auth`].

use std::sync::{Mutex as StdMutex, OnceLock};
use std::time::{Duration, Instant};

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use rand::RngCore;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

use crate::db::Db;
use crate::runtime::proxy::ProxyError;
use crate::secrets::{self, SERVICE_CLOUD};

const ISSUER: &str = "https://auth.openai.com";
const AUTHORIZE_URL: &str = "https://auth.openai.com/api/accounts/authorize";
const TOKEN_URL: &str = "https://auth.openai.com/api/accounts/oauth/token";
const JWKS_URL: &str = "https://auth.openai.com/.well-known/jwks.json";
const REVOKE_URL: &str = "https://auth.openai.com/api/accounts/oauth/revoke";
pub(crate) const RESOURCE: &str = "https://api.openai.com/v1";
const SCOPE: &str = "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct";
const PLAN_SCOPE: &str = "chatgpt.tokens.use.direct";
const AGENT_NAME: &str = "Poiesis";
const DYNAMIC_CLIENT: &str = "dynamic_agent_client";
const CALLBACK_PATH: &str = "/auth/callback";
const SIGN_IN_WAIT: Duration = Duration::from_secs(5 * 60);
const REFRESH_MARGIN: Duration = Duration::from_secs(5 * 60);
/// How long one call to OpenAI's sign-in servers may take.
const CALL_LIMIT: Duration = Duration::from_secs(30);

/// What a person reads. The same sentences are on the card (`CGP-1`) and in the chat (`CGP-6`).
pub(crate) const SIGNED_OUT_LINE: &str = "ChatGPT signed you out. Continue with ChatGPT to sign in again.";
pub(crate) const NOT_ELIGIBLE_LINE: &str =
    "Your ChatGPT plan can't be used in other apps. Go, Plus, Pro and Business can.";
pub(crate) const NO_ROOM_LINE: &str = "Your ChatGPT plan has no room left for Poiesis right now.";

const SETTING_HOST: &str = "chatgpt.host_id";
const SETTING_ACCOUNT: &str = "chatgpt.account";

/// Where the calls go. Apart so a test can aim them at a local server.
#[derive(Debug, Clone)]
pub(crate) struct Urls {
    pub authorize: String,
    pub token: String,
    pub jwks: String,
    pub revoke: String,
    pub issuer: String,
}

impl Urls {
    fn live() -> Urls {
        Urls {
            authorize: AUTHORIZE_URL.into(),
            token: TOKEN_URL.into(),
            jwks: JWKS_URL.into(),
            revoke: REVOKE_URL.into(),
            issuer: ISSUER.into(),
        }
    }
}

/// Who is signed in. Nothing here is a secret: a public client id, an id and an email.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Account {
    pub client_id: String,
    pub sub: String,
    pub email: String,
    pub scope: String,
    pub saved_at: i64,
}

struct Session {
    token: String,
    expires_at: Instant,
}

pub(crate) struct Auth {
    urls: Urls,
    /// Where the refresh token is kept.
    service: String,
    slot: String,
    /// Behind one lock, which is also what serializes refreshes: two turns at once make one request.
    session: tokio::sync::Mutex<Option<Session>>,
    /// A copy of the saved `chatgpt.account`, so a turn needs no database to refresh.
    account: StdMutex<Option<Account>>,
    /// The sign-in being waited for, if one is: its number and the sender that cancels it.
    waiting: StdMutex<Option<(u64, tokio::sync::oneshot::Sender<()>)>>,
    /// The number the next sign-in gets.
    next_wait: std::sync::atomic::AtomicU64,
}

/// The sign-in the app uses.
pub(crate) fn auth() -> &'static Auth {
    static AUTH: OnceLock<Auth> = OnceLock::new();
    AUTH.get_or_init(|| Auth::new(Urls::live(), SERVICE_CLOUD.into(), "chatgpt".into()))
}

/// Read the saved account once at start, so a refresh after a restart knows its client id.
pub fn load_account(db: &Db) {
    auth().load(db);
}

/// The email of the account, while it is signed in.
pub fn account_email() -> Option<String> {
    let a = auth();
    a.is_signed_in().then(|| a.account()).flatten().map(|a| a.email).filter(|e| !e.is_empty())
}

/// Continue with ChatGPT: the browser opens, the person agrees, the plan is kept.
pub async fn sign_in(
    client: &reqwest::Client,
    db: &Db,
    open: impl FnOnce(&str) -> Result<(), String>,
) -> Result<Account, String> {
    auth().sign_in(client, db, open).await
}

/// Stop waiting for a sign-in that was started (the Cancel button).
pub fn cancel_sign_in() {
    auth().cancel();
}

/// A token for one request. Refreshes first when the one held has under five minutes left.
pub async fn access_token(client: &reqwest::Client) -> Result<String, ProxyError> {
    auth().token(client, false).await
}

/// As [`access_token`], but the one held is not trusted: ChatGPT said 401 to it.
pub async fn fresh_access_token(client: &reqwest::Client) -> Result<String, ProxyError> {
    auth().token(client, true).await
}

/// ChatGPT said 401 to a fresh token: forget the sign-in (see [`Auth::refused`]).
pub async fn sign_in_refused() {
    auth().refused().await;
}

pub async fn sign_out(client: &reqwest::Client, db: &Db) -> Result<(), String> {
    auth().sign_out(client, db).await
}

fn random_text(bytes: usize) -> String {
    let mut buf = vec![0u8; bytes];
    rand::thread_rng().fill_bytes(&mut buf);
    URL_SAFE_NO_PAD.encode(buf)
}

fn challenge_of(verifier: &str) -> String {
    URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()))
}

/// The answers of the token endpoint that mean this refresh token will never work again.
fn is_terminal(code: &str) -> bool {
    matches!(
        code,
        "invalid_grant"
            | "invalid_refresh_token"
            | "token_expired"
            | "refresh_token_expired"
            | "refresh_token_invalidated"
            | "refresh_token_reused"
    )
}

#[derive(Deserialize)]
struct TokenReply {
    access_token: String,
    #[serde(default)]
    refresh_token: Option<String>,
    #[serde(default)]
    id_token: Option<String>,
    #[serde(default)]
    expires_in: Option<u64>,
    #[serde(default)]
    scope: Option<String>,
}

#[derive(Debug)]
enum TokenError {
    Network(reqwest::Error),
    Api { status: u16, code: String },
}

/// The error code in an OAuth error body: `error` as text, or `error.code`.
fn error_code(body: &str) -> String {
    let v: serde_json::Value = serde_json::from_str(body).unwrap_or_default();
    for path in ["/error", "/error/code", "/code"] {
        if let Some(s) = v.pointer(path).and_then(|c| c.as_str()) {
            return s.to_string();
        }
    }
    String::new()
}

#[derive(Deserialize)]
struct IdClaims {
    sub: String,
    #[serde(default)]
    email: Option<String>,
    #[serde(default)]
    nonce: Option<String>,
}

#[derive(Deserialize)]
struct Jwks {
    keys: Vec<Jwk>,
}

#[derive(Deserialize)]
struct Jwk {
    #[serde(default)]
    kid: Option<String>,
    #[serde(default)]
    kty: String,
    #[serde(default)]
    n: Option<String>,
    #[serde(default)]
    e: Option<String>,
}

/// What the browser sent back to the listener.
struct Callback {
    code: Option<String>,
    state: Option<String>,
    error: Option<String>,
    client_id: Option<String>,
}

impl Auth {
    pub(crate) fn new(urls: Urls, service: String, slot: String) -> Auth {
        Auth {
            urls,
            service,
            slot,
            session: tokio::sync::Mutex::new(None),
            account: StdMutex::new(None),
            waiting: StdMutex::new(None),
            next_wait: std::sync::atomic::AtomicU64::new(0),
        }
    }

    fn account(&self) -> Option<Account> {
        self.account.lock().ok()?.clone()
    }

    fn set_account(&self, account: Option<Account>) {
        if let Ok(mut a) = self.account.lock() {
            *a = account;
        }
    }

    pub(crate) fn load(&self, db: &Db) {
        let saved = db
            .get_setting(SETTING_ACCOUNT)
            .ok()
            .flatten()
            .and_then(|json| serde_json::from_str::<Account>(&json).ok());
        self.set_account(saved);
    }

    fn read_refresh(&self) -> Option<String> {
        secrets::get_long_secret(&self.service, &self.slot).ok().flatten()
    }

    pub(crate) fn is_signed_in(&self) -> bool {
        secrets::has_secret(&self.service, &self.slot)
    }

    /// Put the refresh token away and forget the session. The account is kept: its client id is
    /// reused at the next sign-in.
    fn forget_tokens(&self, session: &mut Option<Session>) {
        *session = None;
        let _ = secrets::delete_long_secret(&self.service, &self.slot);
    }

    /// Keep a client id OpenAI issued, before any token is kept with it.
    fn keep_client(&self, db: &Db, client_id: &str) {
        let account = Account {
            client_id: client_id.to_string(),
            sub: String::new(),
            email: String::new(),
            scope: String::new(),
            saved_at: crate::db::now_ms(),
        };
        if let Ok(json) = serde_json::to_string(&account) {
            let _ = db.set_setting(SETTING_ACCOUNT, &json);
        }
        self.set_account(Some(account));
    }

    fn forget_client(&self, db: &Db) {
        self.set_account(None);
        let _ = db.delete_setting(SETTING_ACCOUNT);
    }

    /// ChatGPT refused a token it had just given: this sign-in is over. The tokens go, so the card
    /// offers Continue with ChatGPT again; the client id stays for that.
    pub(crate) async fn refused(&self) {
        let mut session = self.session.lock().await;
        self.forget_tokens(&mut session);
    }

    pub(crate) fn cancel(&self) {
        if let Some((_, tx)) = self.waiting.lock().ok().and_then(|mut w| w.take()) {
            let _ = tx.send(());
        }
    }

    // ---- sign in ----

    pub(crate) async fn sign_in(
        &self,
        client: &reqwest::Client,
        db: &Db,
        open: impl FnOnce(&str) -> Result<(), String>,
    ) -> Result<Account, String> {
        let (cancel_tx, mut cancel_rx) = tokio::sync::oneshot::channel();
        let me = self.next_wait.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        {
            let mut waiting = self.waiting.lock().map_err(|_| "Sign-in is busy. Try again.".to_string())?;
            // A sign-in still waiting gives way: its page may be gone (the person left Providers),
            // and pressing Continue again must work.
            if let Some((_, earlier)) = waiting.replace((me, cancel_tx)) {
                let _ = earlier.send(());
            }
        }
        let out = self.sign_in_waiting(client, db, open, &mut cancel_rx).await;
        // Whatever ended it, it waits no more. A later sign-in that took over keeps its place.
        if let Ok(mut waiting) = self.waiting.lock() {
            if waiting.as_ref().is_some_and(|(n, _)| *n == me) {
                *waiting = None;
            }
        }
        out
    }

    async fn sign_in_waiting(
        &self,
        client: &reqwest::Client,
        db: &Db,
        open: impl FnOnce(&str) -> Result<(), String>,
        cancel: &mut tokio::sync::oneshot::Receiver<()>,
    ) -> Result<Account, String> {
        // Listening comes first: the browser may be back before this function is.
        let listener = TcpListener::bind(("127.0.0.1", 0))
            .await
            .map_err(|_| "Poiesis couldn't listen for ChatGPT on this computer. Try again.".to_string())?;
        let port = listener.local_addr().map_err(|e| e.to_string())?.port();
        let redirect_uri = format!("http://127.0.0.1:{port}{CALLBACK_PATH}");

        let state = random_text(32);
        let nonce = random_text(32);
        let verifier = random_text(64);
        let challenge = challenge_of(&verifier);
        let saved = self.account();
        let host_id = host_id(db)?;
        let client_id = saved.as_ref().map_or(DYNAMIC_CLIENT, |a| a.client_id.as_str()).to_string();

        let mut params: Vec<(&str, &str)> = vec![
            ("response_type", "code"),
            ("client_id", &client_id),
            ("ext_agent_host_id", &host_id),
            ("redirect_uri", &redirect_uri),
            ("scope", SCOPE),
            ("resource", RESOURCE),
            ("state", &state),
            ("nonce", &nonce),
            ("code_challenge", &challenge),
            ("code_challenge_method", "S256"),
        ];
        match &saved {
            None => params.push(("agent_name_hint", AGENT_NAME)),
            Some(a) if !a.email.is_empty() => params.push(("login_hint", &a.email)),
            Some(_) => {}
        }
        let url = url::Url::parse_with_params(&self.urls.authorize, &params).map_err(|e| e.to_string())?;
        open(url.as_str())
            .map_err(|_| "Poiesis couldn't open your browser. Open it yourself and try again.".to_string())?;

        let (callback, mut socket) = tokio::select! {
            got = wait_for_callback(&listener) => got?,
            _ = tokio::time::sleep(SIGN_IN_WAIT) => {
                return Err("ChatGPT didn't answer in time. Try again.".into());
            }
            _ = &mut *cancel => return Err("Sign-in cancelled.".into()),
        };
        // From here the listener is of no more use.
        drop(listener);

        // The browser hears how it ended, not an early "done": the exchange and the checks come first.
        let out = self.finish_sign_in(client, db, &callback, &state, saved.as_ref(), &verifier, &redirect_uri, &nonce).await;
        let said = match &out {
            Ok(_) => "You can close this tab and go back to Poiesis.",
            Err(e) => e.as_str(),
        };
        reply_page(&mut socket, said).await;
        out
    }

    /// The callback is in: check it, exchange the code, check who signed in, keep the plan.
    #[allow(clippy::too_many_arguments)]
    async fn finish_sign_in(
        &self,
        client: &reqwest::Client,
        db: &Db,
        callback: &Callback,
        state: &str,
        saved: Option<&Account>,
        verifier: &str,
        redirect_uri: &str,
        nonce: &str,
    ) -> Result<Account, String> {
        let (code, client_id) = check_callback(callback, state, saved.map(|a| a.client_id.as_str()))?;
        // The id OpenAI just issued is kept at once, so a sign-in that fails from here on does not
        // register Poiesis again at the next try. It is not a sign-in: no token, no email.
        if saved.is_none() {
            self.keep_client(db, &client_id);
        }

        let reply = self
            .request_token(
                client,
                &[
                    ("grant_type", "authorization_code"),
                    ("client_id", &client_id),
                    ("code", &code),
                    ("code_verifier", verifier),
                    ("redirect_uri", redirect_uri),
                    ("resource", RESOURCE),
                ],
            )
            .await
            .map_err(|e| match e {
                TokenError::Api { code, .. } if code == "invalid_grant" => {
                    "The sign-in took too long. Try again.".to_string()
                }
                // The kept client id is no longer known: the next try registers Poiesis afresh.
                TokenError::Api { code, .. } if code == "invalid_client" => {
                    self.forget_client(db);
                    "ChatGPT no longer knew Poiesis. Try again.".to_string()
                }
                TokenError::Api { .. } => "ChatGPT didn't accept the sign-in. Try again.".to_string(),
                TokenError::Network(_) => "Couldn't reach ChatGPT. Are you online?".to_string(),
            })?;

        let granted = reply.scope.as_deref().unwrap_or_default();
        if !granted.split_whitespace().any(|s| s == PLAN_SCOPE) {
            // D3: a sign-in that does not give plan use is of no use here, so no token is kept.
            if let Some(refresh) = &reply.refresh_token {
                let _ = self.revoke(client, &client_id, refresh).await;
            }
            return Err("Signed in, but this ChatGPT plan can't be used in other apps. Go, Plus, Pro and Business can.".into());
        }
        let Some(id_token) = reply.id_token.as_deref() else {
            return Err("ChatGPT didn't say who signed in. Try again.".into());
        };
        let claims = self
            .check_id_token(client, id_token, &client_id, nonce)
            .await
            .map_err(|e| {
                eprintln!("chatgpt sign-in: the ID token was refused ({e})");
                "ChatGPT's answer could not be trusted. Try again.".to_string()
            })?;
        let Some(refresh) = reply.refresh_token.as_deref() else {
            return Err("ChatGPT didn't allow Poiesis to stay signed in. Try again.".into());
        };

        let account = Account {
            client_id,
            sub: claims.sub,
            email: claims.email.unwrap_or_default(),
            scope: granted.to_string(),
            saved_at: crate::db::now_ms(),
        };
        let json = serde_json::to_string(&account).map_err(|e| e.to_string())?;
        db.set_setting(SETTING_ACCOUNT, &json).map_err(|e| e.to_string())?;
        secrets::set_long_secret(&self.service, &self.slot, refresh)
            .map_err(|_| "Poiesis couldn't save the sign-in in your computer's credential store.".to_string())?;
        self.set_account(Some(account.clone()));
        *self.session.lock().await = Some(Session {
            token: reply.access_token,
            expires_at: Instant::now() + Duration::from_secs(reply.expires_in.unwrap_or(3600)),
        });
        super::record_outcome("chatgpt", None);
        Ok(account)
    }

    /// The ID token's signature against OpenAI's keys, then who it is for and which attempt.
    async fn check_id_token(
        &self,
        client: &reqwest::Client,
        id_token: &str,
        client_id: &str,
        nonce: &str,
    ) -> Result<IdClaims, String> {
        use jsonwebtoken::{decode, decode_header, Algorithm, DecodingKey, Validation};

        let header = decode_header(id_token).map_err(|e| e.to_string())?;
        if header.alg != Algorithm::RS256 {
            return Err("not RS256".into());
        }
        // Fetched at each sign-in, so an unknown key id is already the fresh set.
        let set: Jwks = client
            .get(&self.urls.jwks)
            .timeout(CALL_LIMIT)
            .send()
            .await
            .and_then(|r| r.error_for_status())
            .map_err(|e| e.to_string())?
            .json()
            .await
            .map_err(|e| e.to_string())?;
        let mut rsa = set.keys.iter().filter(|k| k.kty == "RSA");
        let key = match &header.kid {
            Some(kid) => rsa.find(|k| k.kid.as_deref() == Some(kid)),
            None => rsa.next(),
        }
        .ok_or("no key for this token")?;
        let (Some(n), Some(e)) = (&key.n, &key.e) else { return Err("the key has no numbers".into()) };
        let decoding = DecodingKey::from_rsa_components(n, e).map_err(|e| e.to_string())?;

        let mut validation = Validation::new(Algorithm::RS256);
        validation.set_issuer(&[self.urls.issuer.as_str()]);
        validation.set_audience(&[client_id]);
        let claims = decode::<IdClaims>(id_token, &decoding, &validation).map_err(|e| e.to_string())?.claims;
        if claims.nonce.as_deref() != Some(nonce) {
            return Err("wrong nonce".into());
        }
        Ok(claims)
    }

    async fn request_token(&self, client: &reqwest::Client, form: &[(&str, &str)]) -> Result<TokenReply, TokenError> {
        let resp = client
            .post(&self.urls.token)
            .timeout(CALL_LIMIT)
            .form(form)
            .send()
            .await
            .map_err(TokenError::Network)?;
        let status = resp.status();
        let body = resp.text().await.map_err(TokenError::Network)?;
        if !status.is_success() {
            return Err(TokenError::Api { status: status.as_u16(), code: error_code(&body) });
        }
        serde_json::from_str(&body).map_err(|_| TokenError::Api { status: 502, code: "bad_reply".into() })
    }

    // ---- a token for a request ----

    pub(crate) async fn token(&self, client: &reqwest::Client, force: bool) -> Result<String, ProxyError> {
        let mut session = self.session.lock().await;
        if force {
            *session = None;
        }
        if let Some(s) = session.as_ref() {
            if s.expires_at > Instant::now() + REFRESH_MARGIN {
                return Ok(s.token.clone());
            }
        }
        let signed_out = || ProxyError::Api { status: 401, message: SIGNED_OUT_LINE.to_string() };
        // A store that can't be read is not a person who signed out: say which it is.
        let refresh = secrets::get_long_secret(&self.service, &self.slot).map_err(|_| ProxyError::Api {
            status: 500,
            message: "Poiesis couldn't read the ChatGPT sign-in from your computer's credential store. Try again.".into(),
        })?;
        let (Some(account), Some(refresh)) = (self.account(), refresh) else {
            return Err(signed_out());
        };
        let reply = self
            .request_token(
                client,
                &[
                    ("grant_type", "refresh_token"),
                    ("client_id", &account.client_id),
                    ("refresh_token", &refresh),
                    ("resource", RESOURCE),
                ],
            )
            .await;
        let reply = match reply {
            Ok(r) => r,
            Err(TokenError::Network(e)) => return Err(ProxyError::Http(e)),
            Err(TokenError::Api { code, .. }) if is_terminal(&code) => {
                self.forget_tokens(&mut session);
                super::record_outcome("chatgpt", Some(SIGNED_OUT_LINE.to_string()));
                return Err(signed_out());
            }
            Err(TokenError::Api { status, .. }) => {
                return Err(ProxyError::Api {
                    status,
                    message: "ChatGPT's sign-in service didn't answer well. Try again in a minute.".into(),
                });
            }
        };
        // The new refresh token is saved before the new access token is used: the old one is
        // spent, and a crash between the two would sign the person out.
        if let Some(next) = &reply.refresh_token {
            if secrets::set_long_secret(&self.service, &self.slot, next).is_err() {
                *session = None;
                return Err(ProxyError::Api {
                    status: 500,
                    message: "Poiesis couldn't save the ChatGPT sign-in in your computer's credential store.".into(),
                });
            }
        }
        let token = reply.access_token.clone();
        *session = Some(Session {
            token: reply.access_token,
            expires_at: Instant::now() + Duration::from_secs(reply.expires_in.unwrap_or(3600)),
        });
        Ok(token)
    }

    // ---- sign out ----

    pub(crate) async fn revoke(&self, client: &reqwest::Client, client_id: &str, refresh: &str) -> bool {
        let sent = client
            .post(&self.urls.revoke)
            .timeout(CALL_LIMIT)
            .form(&[("token", refresh), ("token_type_hint", "refresh_token"), ("client_id", client_id)])
            .send()
            .await;
        matches!(sent, Ok(r) if r.status().is_success())
    }

    pub(crate) async fn sign_out(&self, client: &reqwest::Client, db: &Db) -> Result<(), String> {
        // Requests stop first: nothing may use the token while it is being revoked.
        let mut session = self.session.lock().await;
        *session = None;
        let confirmed = match (self.account(), self.read_refresh()) {
            (Some(account), Some(refresh)) => self.revoke(client, &account.client_id, &refresh).await,
            _ => true,
        };
        self.forget_tokens(&mut session);
        self.set_account(None);
        let _ = db.delete_setting(SETTING_ACCOUNT);
        super::record_outcome("chatgpt", None);
        if confirmed {
            Ok(())
        } else {
            Err("Signed out here. ChatGPT didn't confirm it, so check your connected apps at chatgpt.com.".into())
        }
    }
}

/// One id for this install, made the first time and never changed. Not a secret.
fn host_id(db: &Db) -> Result<String, String> {
    if let Some(id) = db.get_setting(SETTING_HOST).map_err(|e| e.to_string())?.filter(|s| !s.is_empty()) {
        return Ok(id);
    }
    let id = format!("urn:uuid:{}", uuid::Uuid::new_v4());
    db.set_setting(SETTING_HOST, &id).map_err(|e| e.to_string())?;
    Ok(id)
}

/// What a callback must be before the code in it is used. `saved` is the client id of an earlier
/// sign-in. Gives the code and the client id to exchange it with.
fn check_callback(cb: &Callback, state: &str, saved: Option<&str>) -> Result<(String, String), String> {
    if cb.state.as_deref() != Some(state) {
        return Err("That answer did not come from the sign-in Poiesis started. Try again.".into());
    }
    if let Some(error) = &cb.error {
        return Err(if error == "access_denied" {
            "You said no in ChatGPT. Nothing was saved.".to_string()
        } else {
            format!("ChatGPT said no ({error}). Nothing was saved.")
        });
    }
    let code = cb.code.clone().filter(|c| !c.is_empty()).ok_or("ChatGPT sent no code. Try again.")?;
    let client_id = match (saved, cb.client_id.as_deref()) {
        (Some(saved), Some(got)) if got != saved => {
            return Err("ChatGPT answered for another app. Try again.".into());
        }
        (Some(saved), _) => saved.to_string(),
        (None, Some(issued)) if !issued.is_empty() => issued.to_string(),
        (None, _) => return Err("ChatGPT didn't register Poiesis. Try again.".into()),
    };
    Ok((code, client_id))
}

/// Wait for one `GET /auth/callback`. Anything else is told 404 and waited past. Each connection is
/// read on its own: browsers open spare ones that send nothing, and those must not hold up the answer.
async fn wait_for_callback(listener: &TcpListener) -> Result<(Callback, TcpStream), String> {
    let (found_tx, mut found) = tokio::sync::mpsc::channel(4);
    loop {
        tokio::select! {
            accepted = listener.accept() => {
                let (socket, _) = accepted.map_err(|e| e.to_string())?;
                let found_tx = found_tx.clone();
                tokio::spawn(async move {
                    if let Some(got) = read_callback(socket).await {
                        let _ = found_tx.send(got).await;
                    }
                });
            }
            Some(got) = found.recv() => return Ok(got),
        }
    }
}

/// One connection: the callback it carries, or `None` (another path, or nothing sent).
async fn read_callback(mut socket: TcpStream) -> Option<(Callback, TcpStream)> {
    let target = read_target(&mut socket).await?;
    let url = url::Url::parse(&format!("http://127.0.0.1{target}")).ok()?;
    if url.path() != CALLBACK_PATH {
        let _ = socket
            .write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
            .await;
        return None;
    }
    let get = |name: &str| url.query_pairs().find(|(k, _)| k == name).map(|(_, v)| v.into_owned());
    let callback = Callback { code: get("code"), state: get("state"), error: get("error"), client_id: get("client_id") };
    Some((callback, socket))
}

/// The request target of a GET, read up to the end of the headers.
async fn read_target(socket: &mut TcpStream) -> Option<String> {
    let mut seen = Vec::new();
    let mut buf = [0u8; 2048];
    let read = tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            let n = socket.read(&mut buf).await.ok()?;
            if n == 0 {
                return None;
            }
            seen.extend_from_slice(&buf[..n]);
            if seen.windows(4).any(|w| w == b"\r\n\r\n") || seen.len() > 16 * 1024 {
                return Some(());
            }
        }
    })
    .await;
    read.ok()??;
    let text = String::from_utf8_lossy(&seen);
    let first = text.lines().next()?;
    let mut parts = first.split_whitespace();
    (parts.next()? == "GET").then(|| parts.next().map(str::to_string))?
}

async fn reply_page(socket: &mut TcpStream, said: &str) {
    let escaped = said.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;");
    let body = format!(
        "<!DOCTYPE html><html><head><meta charset=\"utf-8\"><title>Poiesis</title></head>\
         <body style=\"font-family:system-ui,sans-serif;margin:3rem;max-width:32rem\"><p>{escaped}</p></body></html>"
    );
    let head = format!(
        "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        body.len()
    );
    let _ = socket.write_all(head.as_bytes()).await;
    let _ = socket.write_all(body.as_bytes()).await;
    let _ = socket.shutdown().await;
}

#[cfg(test)]
mod tests {
    use super::super::mock_http::{serve, Req, Resp};
    use super::*;
    use jsonwebtoken::{encode, Algorithm, EncodingKey, Header};
    use serde_json::{json, Value};
    use std::collections::HashMap;
    use std::sync::{Arc, Mutex};

    /// A throwaway RSA key made for these tests. It signs the test ID tokens; its public half is the
    /// test JWKS. It protects nothing.
    const TEST_KEY_DER: &str = "MIIEowIBAAKCAQEAnqoUnFQCJPg4LmYlQeoY/ydVUNiU42xhxOwtMyJ3GfbKJjOWIxBTdfUDV5NEfAwVAmKGoHtOjOWCyFDA6s49a8u+F+Lm2OVcfTNbqjAeWCcBSRhodFtYXhbsHSxy9lVJkbZPfF4Va8p82Ubm+zpkGV6PDasPQkkHgHL5fekgCRNV9gU4ILqNQxe3iD22yhqSruv4W54bCgdT2VlC/6XQ/CkdY8pzNSCO8Q2mmBEkLUgZrD0pqElBqdtG6gr+Gm83fKFTzQ6vgW7bUZh2px9CQQRIxGjwv/pCDIrN9H8mU/qZbDjDmlNsI+ffiHHpVtfmhX9Pt9tC+pY10g+jAPmdiQIDAQABAoIBAA/SEDeNReB3UqzHuR/TLpZkjuR+kAwEPtRyo0glv9/6JGp+OtJ4uoW4vlJRaCMBVmf0OI3QdcLlUK7WJIJVObkhqez6Tj/i0N/YCuQTo7bw/rcR5LpzcEKDgRwglj77Pph1qAPT4slqeZv1rqruxdPkwplfjOg0XXfgnwF/yRa2a2Qimz782qjL4zOV+xrGCs3DGuAiCSwa60d3jQYuBOyvj2Cj2QCo18io6oj0pU6kvssLnW94ihXGlvQi+AgfWGHBFo9q+chMft2VzI8I0naAcp1bO61U7YnTaD6hWgd6jirc54zRz7aIy/R/uF1oAzeapAiBnvJBHur/c03EwC0CgYEA0QV1wcRvQGCgkYtsHcllxysqSlgWF6e8rnQsXFMzw3yKj6Z3t4w1Y87a4gvfmFrqz3L/K/U0/hJL1jScSDXxVRPdrwWirHMZv1hoxwJeIYR01lSKfT3rmRv7Lxhm+UZY2QWCx/iHG8Q4Lz6kHTglbO3Rl9YGtfoENiNL5QlIEE0CgYEAwlM2oKL7WQrpdi4iFd0Zm/k1ExsWvu36FjvmtZP9HFkAxe2yGXRpDOPm5bvpYA0+HmeSBcQpF963Fht1G+u0bQbWVmYmBwWB1MJxOveBwJkILiwQC7D3Jm1smt9Ij5XhOq4QzeBdxSa3JGHUvJd/pm8HtUVv2lRBcqW65/HpwC0CgYEAt32PjnafI2iwDJTUaKGwU1O1YGZLnqCFprAdcT8pJedizBBa8CqJhADHbcD2nIzTrSFKmJA94Py2zmiI+WtBXGqAJXFRCQpSBAPclzeg4tOgrbaxjJibBmHl88X8P8BdpsaLtHicQufSWscm0u/DCwkLAbvFUGMW51+89Gddd9ECgYBrYPwQq77kJyl2imt/VVuvWne/hPp+qpXE73i+4XW90lihBoWhlzftTYnrbHi7ANZQir6fvRNQA1t8NdPyh759eIe72lotCxgA7ykOgnIKcQWaLfL34uPPMiwPME6yOQnqGQFkIhTuukP9MKoTREvfNf82ZZY3ONOpfHbZcE3QSQKBgG7KOGVT64ysjg9I2CWySBVIRv+c1JNBHen3LRLIP4lpMVrRKfnepsg2+eZxiLlRpSUAqDFnRZpyFFvK8qwp3yQjgqLpD42s6yZzaOMlcBB5mMqc2OGyxM0wLipgc6YdjxzwgCuEV7kCvbuwUUtXU3Lg5Ql1iHFB24qr3syWol9u";
    const TEST_KEY_N: &str = "nqoUnFQCJPg4LmYlQeoY_ydVUNiU42xhxOwtMyJ3GfbKJjOWIxBTdfUDV5NEfAwVAmKGoHtOjOWCyFDA6s49a8u-F-Lm2OVcfTNbqjAeWCcBSRhodFtYXhbsHSxy9lVJkbZPfF4Va8p82Ubm-zpkGV6PDasPQkkHgHL5fekgCRNV9gU4ILqNQxe3iD22yhqSruv4W54bCgdT2VlC_6XQ_CkdY8pzNSCO8Q2mmBEkLUgZrD0pqElBqdtG6gr-Gm83fKFTzQ6vgW7bUZh2px9CQQRIxGjwv_pCDIrN9H8mU_qZbDjDmlNsI-ffiHHpVtfmhX9Pt9tC-pY10g-jAPmdiQ";
    const ISSUER_FOR_TESTS: &str = "https://issuer.test";

    /// A credential slot of the test's own, so the real sign-in is never touched. Emptied at the end.
    struct Slot(String);
    impl Slot {
        fn new() -> Slot {
            Slot(format!("chatgpt-test-{}", uuid::Uuid::new_v4().simple()))
        }
    }
    impl Drop for Slot {
        fn drop(&mut self) {
            let _ = secrets::delete_long_secret("poiesis-chatgpt-test", &self.0);
        }
    }

    /// What the mock auth server is told to say, and what it was asked.
    #[derive(Clone)]
    struct Knobs {
        scope: String,
        iss: String,
        aud: Option<String>,
        nonce: Option<String>,
        tamper: bool,
        expires_in: u64,
        revoke_status: u16,
        /// Answers to refresh requests, first first. When empty, a good new pair is given.
        refresh_script: Vec<(u16, String)>,
        refresh_delay_ms: u64,
        /// An answer to the code exchange in place of a good one.
        exchange: Option<(u16, String)>,
    }

    impl Default for Knobs {
        fn default() -> Knobs {
            Knobs {
                scope: SCOPE.into(),
                iss: ISSUER_FOR_TESTS.into(),
                aud: None,
                nonce: None,
                tamper: false,
                expires_in: 3600,
                revoke_status: 200,
                refresh_script: vec![],
                refresh_delay_ms: 0,
                exchange: None,
            }
        }
    }

    #[derive(Default)]
    struct Cap {
        authorize: HashMap<String, String>,
        forms: Vec<HashMap<String, String>>,
        revokes: Vec<HashMap<String, String>>,
        refreshes: usize,
        /// What the browser was shown at the end.
        pages: Vec<String>,
    }

    fn now_secs() -> u64 {
        std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_secs()
    }

    fn id_token(claims: Value, tamper: bool) -> String {
        use base64::engine::general_purpose::STANDARD;
        let der = STANDARD.decode(TEST_KEY_DER).unwrap();
        let mut header = Header::new(Algorithm::RS256);
        header.kid = Some("k1".into());
        let token = encode(&header, &claims, &EncodingKey::from_rsa_der(&der)).unwrap();
        if !tamper {
            return token;
        }
        // The signature is the last part: flip one character of it.
        let mut parts: Vec<String> = token.split('.').map(str::to_string).collect();
        let sig = parts[2].clone();
        let flipped = if sig.starts_with('A') { "B" } else { "A" };
        parts[2] = format!("{flipped}{}", &sig[1..]);
        parts.join(".")
    }

    fn handler(knobs: Arc<Mutex<Knobs>>, cap: Arc<Mutex<Cap>>) -> impl Fn(&Req) -> Resp + Send + Sync + 'static {
        move |req| {
            let form: HashMap<String, String> = req.form().into_iter().collect();
            let k = knobs.lock().unwrap().clone();
            match req.path.as_str() {
                "/jwks" => Resp::json(
                    200,
                    &json!({ "keys": [{ "kty": "RSA", "kid": "k1", "alg": "RS256", "use": "sig", "n": TEST_KEY_N, "e": "AQAB" }] }).to_string(),
                ),
                "/token" => {
                    let mut cap = cap.lock().unwrap();
                    cap.forms.push(form.clone());
                    if form.get("grant_type").map(String::as_str) == Some("refresh_token") {
                        cap.refreshes += 1;
                        let n = cap.refreshes;
                        let mut resp = if k.refresh_script.is_empty() {
                            Resp::json(
                                200,
                                &json!({ "access_token": format!("access-r{n}"), "refresh_token": format!("refresh-r{n}"), "token_type": "Bearer", "expires_in": k.expires_in }).to_string(),
                            )
                        } else {
                            let (status, body) = k.refresh_script[(n - 1).min(k.refresh_script.len() - 1)].clone();
                            Resp::json(status, &body)
                        };
                        resp.chunks[0].0 = k.refresh_delay_ms;
                        return resp;
                    }
                    if let Some((status, body)) = &k.exchange {
                        return Resp::json(*status, body);
                    }
                    let client_id = form.get("client_id").cloned().unwrap_or_default();
                    let claims = json!({
                        "iss": k.iss,
                        "aud": k.aud.clone().unwrap_or(client_id),
                        "sub": "user-123",
                        "email": "erich@example.test",
                        "nonce": k.nonce.clone().unwrap_or_else(|| cap.authorize.get("nonce").cloned().unwrap_or_default()),
                        "exp": now_secs() + 3600,
                    });
                    Resp::json(
                        200,
                        &json!({
                            "access_token": "access-1", "refresh_token": "refresh-1", "token_type": "Bearer",
                            "id_token": id_token(claims, k.tamper), "expires_in": k.expires_in, "scope": k.scope,
                        })
                        .to_string(),
                    )
                }
                "/revoke" => {
                    cap.lock().unwrap().revokes.push(form);
                    Resp::json(k.revoke_status, "")
                }
                _ => Resp::json(404, "{}"),
            }
        }
    }

    struct Rig {
        _serial: std::sync::MutexGuard<'static, ()>,
        auth: Auth,
        knobs: Arc<Mutex<Knobs>>,
        cap: Arc<Mutex<Cap>>,
        client: reqwest::Client,
        db: Db,
        _mock: super::super::mock_http::Mock,
        _slot: Slot,
    }

    async fn rig() -> Rig {
        let serial = secrets::serial_keyring();
        let knobs = Arc::new(Mutex::new(Knobs::default()));
        let cap = Arc::new(Mutex::new(Cap::default()));
        let mock = serve(handler(knobs.clone(), cap.clone())).await;
        let urls = Urls {
            authorize: format!("{}/authorize", mock.base),
            token: format!("{}/token", mock.base),
            jwks: format!("{}/jwks", mock.base),
            revoke: format!("{}/revoke", mock.base),
            issuer: ISSUER_FOR_TESTS.into(),
        };
        let slot = Slot::new();
        Rig {
            _serial: serial,
            auth: Auth::new(urls, "poiesis-chatgpt-test".into(), slot.0.clone()),
            knobs,
            cap,
            client: reqwest::Client::new(),
            db: Db::open_in_memory().unwrap(),
            _mock: mock,
            _slot: slot,
        }
    }

    /// What the browser does after the person agrees (or not): knock on another path, then come back
    /// to the redirect address with `query`, built from what the authorize URL said.
    fn browser(
        cap: Arc<Mutex<Cap>>,
        query: impl FnOnce(&HashMap<String, String>) -> Vec<(String, String)> + Send + 'static,
    ) -> impl FnOnce(&str) -> Result<(), String> {
        move |url: &str| {
            let params: HashMap<String, String> =
                url::Url::parse(url).unwrap().query_pairs().into_owned().collect();
            cap.lock().unwrap().authorize = params.clone();
            let cap = cap.clone();
            let redirect = params["redirect_uri"].clone();
            let query = query(&params);
            tokio::spawn(async move {
                let client = reqwest::Client::new();
                let stray = client.get(redirect.replace(CALLBACK_PATH, "/favicon.ico")).send().await.unwrap();
                assert_eq!(stray.status().as_u16(), 404, "another path is not the answer");
                let page = client.get(&redirect).query(&query).send().await.unwrap().text().await.unwrap();
                assert!(page.contains("<p>"), "the browser is told something");
                cap.lock().unwrap().pages.push(page);
            });
            Ok(())
        }
    }

    fn agree(cap: Arc<Mutex<Cap>>) -> impl FnOnce(&str) -> Result<(), String> {
        browser(cap, |p| vec![("code".into(), "code-1".into()), ("state".into(), p["state"].clone()), ("client_id".into(), "oaiapp_test1".into())])
    }

    fn saved_account(rig: &Rig) -> Account {
        let account = Account {
            client_id: "oaiapp_test1".into(),
            sub: "user-123".into(),
            email: "erich@example.test".into(),
            scope: SCOPE.into(),
            saved_at: 1,
        };
        rig.auth.set_account(Some(account.clone()));
        account
    }

    fn nothing_kept(rig: &Rig) {
        assert!(rig.auth.read_refresh().is_none(), "no refresh token kept");
        assert!(rig.db.get_setting(SETTING_ACCOUNT).unwrap().is_none(), "no account kept");
        assert!(rig.auth.account().is_none());
    }

    /// A first sign-in that failed after OpenAI issued a client id: no token and no person are
    /// kept, only the id, so the next try does not register Poiesis again.
    fn only_the_client_kept(rig: &Rig) {
        assert!(rig.auth.read_refresh().is_none(), "no refresh token kept");
        assert!(!rig.auth.is_signed_in());
        let saved: Account = serde_json::from_str(&rig.db.get_setting(SETTING_ACCOUNT).unwrap().unwrap()).unwrap();
        assert_eq!((saved.client_id.as_str(), saved.email.as_str(), saved.sub.as_str()), ("oaiapp_test1", "", ""));
        assert_eq!(rig.auth.account().unwrap().client_id, "oaiapp_test1");
    }

    /// The last page the browser was shown. The browser reads it on a task of its own.
    async fn last_page(rig: &Rig) -> String {
        for _ in 0..200 {
            if let Some(page) = rig.cap.lock().unwrap().pages.last() {
                return page.clone();
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("the browser was shown nothing");
    }

    #[tokio::test]
    async fn the_first_sign_in_registers_and_keeps_the_issued_client() {
        let r = rig().await;
        let account = r.auth.sign_in(&r.client, &r.db, agree(r.cap.clone())).await.unwrap();
        assert_eq!((account.email.as_str(), account.sub.as_str(), account.client_id.as_str()), ("erich@example.test", "user-123", "oaiapp_test1"));

        let cap = r.cap.lock().unwrap();
        let a = &cap.authorize;
        assert_eq!(a["client_id"], "dynamic_agent_client");
        assert_eq!(a["agent_name_hint"], "Poiesis");
        assert!(a["ext_agent_host_id"].starts_with("urn:uuid:"));
        assert!(a["redirect_uri"].starts_with("http://127.0.0.1:") && a["redirect_uri"].ends_with("/auth/callback"));
        assert_eq!(a["scope"], SCOPE);
        assert_eq!(a["resource"], RESOURCE);
        assert_eq!(a["code_challenge_method"], "S256");
        assert_eq!(a["response_type"], "code");
        assert!(!a.contains_key("login_hint"));

        // The exchange: the issued id, never the dynamic one; the verifier is the challenge's.
        let form = &cap.forms[0];
        assert_eq!(form["grant_type"], "authorization_code");
        assert_eq!(form["client_id"], "oaiapp_test1");
        assert_eq!(form["code"], "code-1");
        assert_eq!(form["redirect_uri"], a["redirect_uri"]);
        assert_eq!(form["resource"], RESOURCE);
        assert_eq!(challenge_of(&form["code_verifier"]), a["code_challenge"]);
        assert!(form["code_verifier"].len() >= 43 && form["code_verifier"].len() <= 128);
        drop(cap);

        assert_eq!(r.auth.read_refresh().as_deref(), Some("refresh-1"));
        let saved: Account = serde_json::from_str(&r.db.get_setting(SETTING_ACCOUNT).unwrap().unwrap()).unwrap();
        assert_eq!(saved.client_id, "oaiapp_test1");
        // The access token from the sign-in is used as it is: no second request to the token endpoint.
        assert_eq!(r.auth.token(&r.client, false).await.unwrap(), "access-1");
        assert_eq!(r.cap.lock().unwrap().forms.len(), 1);
    }

    #[tokio::test]
    async fn a_second_sign_in_uses_the_saved_client_and_the_same_install_id() {
        let r = rig().await;
        r.auth.sign_in(&r.client, &r.db, agree(r.cap.clone())).await.unwrap();
        let first_host = r.cap.lock().unwrap().authorize["ext_agent_host_id"].clone();

        r.auth.sign_in(&r.client, &r.db, browser(r.cap.clone(), |p| vec![("code".into(), "code-2".into()), ("state".into(), p["state"].clone())])).await.unwrap();
        let a = r.cap.lock().unwrap().authorize.clone();
        assert_eq!(a["client_id"], "oaiapp_test1");
        assert!(!a.contains_key("agent_name_hint"));
        assert_eq!(a["login_hint"], "erich@example.test");
        assert_eq!(a["ext_agent_host_id"], first_host);
    }

    #[tokio::test]
    async fn an_answer_with_the_wrong_state_is_not_used() {
        let r = rig().await;
        let go = browser(r.cap.clone(), |_| vec![("code".into(), "code-1".into()), ("state".into(), "forged".into())]);
        let e = r.auth.sign_in(&r.client, &r.db, go).await.unwrap_err();
        assert!(e.contains("did not come from the sign-in Poiesis started"), "{e}");
        assert!(r.cap.lock().unwrap().forms.is_empty(), "nothing was exchanged");
        nothing_kept(&r);
    }

    #[tokio::test]
    async fn saying_no_in_chatgpt_saves_nothing() {
        let r = rig().await;
        let go = browser(r.cap.clone(), |p| vec![("error".into(), "access_denied".into()), ("state".into(), p["state"].clone())]);
        let e = r.auth.sign_in(&r.client, &r.db, go).await.unwrap_err();
        assert_eq!(e, "You said no in ChatGPT. Nothing was saved.");
        assert!(r.cap.lock().unwrap().forms.is_empty());
        nothing_kept(&r);
    }

    #[tokio::test]
    async fn another_client_id_on_a_later_sign_in_is_refused() {
        let r = rig().await;
        saved_account(&r);
        let go = browser(r.cap.clone(), |p| vec![("code".into(), "c".into()), ("state".into(), p["state"].clone()), ("client_id".into(), "oaiapp_other".into())]);
        let e = r.auth.sign_in(&r.client, &r.db, go).await.unwrap_err();
        assert_eq!(e, "ChatGPT answered for another app. Try again.");
        assert!(r.cap.lock().unwrap().forms.is_empty());
    }

    /// Each way the ID token can be wrong ends the sign-in with nothing kept.
    #[tokio::test]
    async fn an_id_token_that_does_not_check_out_is_refused() {
        let cases: [(&str, Box<dyn Fn(&mut Knobs)>); 4] = [
            ("aud", Box::new(|k| k.aud = Some("oaiapp_someone_else".into()))),
            ("iss", Box::new(|k| k.iss = "https://evil.test".into())),
            ("nonce", Box::new(|k| k.nonce = Some("not-ours".into()))),
            ("signature", Box::new(|k| k.tamper = true)),
        ];
        for (what, change) in cases {
            let r = rig().await;
            change(&mut r.knobs.lock().unwrap());
            let e = r.auth.sign_in(&r.client, &r.db, agree(r.cap.clone())).await.unwrap_err();
            assert_eq!(e, "ChatGPT's answer could not be trusted. Try again.", "{what}");
            only_the_client_kept(&r);
        }
    }

    #[tokio::test]
    async fn a_plan_that_cannot_be_shared_is_not_kept_and_its_token_is_revoked() {
        let r = rig().await;
        r.knobs.lock().unwrap().scope = "openid profile email offline_access".into();
        let e = r.auth.sign_in(&r.client, &r.db, agree(r.cap.clone())).await.unwrap_err();
        assert!(e.contains("can't be used in other apps"), "{e}");
        only_the_client_kept(&r);
        let cap = r.cap.lock().unwrap();
        assert_eq!(cap.revokes.len(), 1);
        assert_eq!(cap.revokes[0]["token"], "refresh-1");
    }

    #[tokio::test]
    async fn a_token_near_its_end_is_refreshed_and_the_new_refresh_token_kept() {
        let r = rig().await;
        let account = saved_account(&r);
        secrets::set_long_secret(&r.auth.service, &r.auth.slot, "refresh-old").unwrap();
        *r.auth.session.lock().await = Some(Session { token: "old".into(), expires_at: Instant::now() + Duration::from_secs(60) });
        assert_eq!(r.auth.token(&r.client, false).await.unwrap(), "access-r1");
        let cap = r.cap.lock().unwrap();
        let form = &cap.forms[0];
        assert_eq!(form["grant_type"], "refresh_token");
        assert_eq!(form["client_id"], account.client_id);
        assert_eq!(form["refresh_token"], "refresh-old");
        assert_eq!(form["resource"], RESOURCE);
        assert!(!form.contains_key("scope"), "a refresh asks for no scope");
        drop(cap);
        assert_eq!(r.auth.read_refresh().as_deref(), Some("refresh-r1"));
        // A token with time left is used as it is.
        assert_eq!(r.auth.token(&r.client, false).await.unwrap(), "access-r1");
        assert_eq!(r.cap.lock().unwrap().refreshes, 1);
    }

    #[tokio::test]
    async fn a_reused_refresh_token_signs_the_person_out_but_keeps_the_client() {
        let r = rig().await;
        saved_account(&r);
        secrets::set_long_secret(&r.auth.service, &r.auth.slot, "refresh-old").unwrap();
        r.knobs.lock().unwrap().refresh_script = vec![(400, r#"{"error":"refresh_token_reused"}"#.into())];
        let e = r.auth.token(&r.client, false).await.unwrap_err();
        assert_eq!((e.status(), e.to_string().as_str()), (Some(401), SIGNED_OUT_LINE));
        assert!(r.auth.read_refresh().is_none());
        assert!(!r.auth.is_signed_in());
        assert_eq!(r.auth.account().unwrap().client_id, "oaiapp_test1", "the client id is for the next sign-in");
        // Not asked again: there is nothing to ask with.
        assert_eq!(r.auth.token(&r.client, false).await.unwrap_err().status(), Some(401));
        assert_eq!(r.cap.lock().unwrap().refreshes, 1);
    }

    #[tokio::test]
    async fn a_server_error_on_refresh_keeps_the_sign_in() {
        let r = rig().await;
        saved_account(&r);
        secrets::set_long_secret(&r.auth.service, &r.auth.slot, "refresh-old").unwrap();
        r.knobs.lock().unwrap().refresh_script = vec![(503, "{}".into()), (200, json!({ "access_token": "a", "refresh_token": "refresh-new", "expires_in": 3600 }).to_string())];
        assert_eq!(r.auth.token(&r.client, false).await.unwrap_err().status(), Some(503));
        assert_eq!(r.auth.read_refresh().as_deref(), Some("refresh-old"));
        assert_eq!(r.auth.token(&r.client, false).await.unwrap(), "a");
    }

    #[tokio::test]
    async fn two_turns_at_once_make_one_refresh() {
        let r = rig().await;
        saved_account(&r);
        secrets::set_long_secret(&r.auth.service, &r.auth.slot, "refresh-old").unwrap();
        r.knobs.lock().unwrap().refresh_delay_ms = 150;
        let (a, b) = tokio::join!(r.auth.token(&r.client, false), r.auth.token(&r.client, false));
        assert_eq!((a.unwrap(), b.unwrap()), ("access-r1".to_string(), "access-r1".to_string()));
        assert_eq!(r.cap.lock().unwrap().refreshes, 1);
    }

    #[tokio::test]
    async fn signing_out_revokes_and_forgets() {
        let r = rig().await;
        r.auth.sign_in(&r.client, &r.db, agree(r.cap.clone())).await.unwrap();
        r.auth.sign_out(&r.client, &r.db).await.unwrap();
        let cap = r.cap.lock().unwrap();
        assert_eq!(cap.revokes.len(), 1);
        let rev = &cap.revokes[0];
        assert_eq!((rev["token"].as_str(), rev["token_type_hint"].as_str(), rev["client_id"].as_str()), ("refresh-1", "refresh_token", "oaiapp_test1"));
        drop(cap);
        nothing_kept(&r);
        assert_eq!(r.auth.token(&r.client, false).await.unwrap_err().status(), Some(401), "the access token went too");
    }

    #[tokio::test]
    async fn a_revoke_that_fails_still_signs_out_here_and_says_so() {
        let r = rig().await;
        r.auth.sign_in(&r.client, &r.db, agree(r.cap.clone())).await.unwrap();
        r.knobs.lock().unwrap().revoke_status = 500;
        let e = r.auth.sign_out(&r.client, &r.db).await.unwrap_err();
        assert!(e.starts_with("Signed out here.") && e.contains("chatgpt.com"), "{e}");
        nothing_kept(&r);
    }

    #[tokio::test]
    async fn cancel_ends_the_wait_and_a_new_sign_in_can_start() {
        let r = rig().await;
        let waiting = r.auth.sign_in(&r.client, &r.db, |_| Ok(()));
        let pressing_cancel = async {
            tokio::time::sleep(Duration::from_millis(150)).await;
            r.auth.cancel();
        };
        let (ended, ()) = tokio::join!(waiting, pressing_cancel);
        assert_eq!(ended.unwrap_err(), "Sign-in cancelled.");
        r.auth.sign_in(&r.client, &r.db, agree(r.cap.clone())).await.unwrap();
    }

    /// The person left Providers while a sign-in waited, came back and pressed Continue again: the
    /// new sign-in takes over, the old one ends, and the new one finishes.
    #[tokio::test]
    async fn a_new_sign_in_takes_over_one_left_waiting() {
        let r = rig().await;
        let left = r.auth.sign_in(&r.client, &r.db, |_| Ok(()));
        let again = async {
            tokio::time::sleep(Duration::from_millis(150)).await;
            r.auth.sign_in(&r.client, &r.db, agree(r.cap.clone())).await
        };
        let (left, again) = tokio::join!(left, again);
        assert_eq!(left.unwrap_err(), "Sign-in cancelled.");
        assert_eq!(again.unwrap().email, "erich@example.test");
        assert!(r.auth.waiting.lock().unwrap().is_none(), "nothing waits any more");
    }

    /// A browser opens spare connections that send nothing. The real answer must not wait behind one.
    #[tokio::test]
    async fn a_silent_connection_does_not_hold_up_the_answer() {
        let r = rig().await;
        let agreeing = agree(r.cap.clone());
        let open = move |url: &str| {
            let redirect = url::Url::parse(url).unwrap().query_pairs().find(|(k, _)| k == "redirect_uri").unwrap().1.into_owned();
            let port = url::Url::parse(&redirect).unwrap().port().unwrap();
            // Spawned first, so it connects before the browser's own requests.
            tokio::spawn(async move {
                let _silent = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
                tokio::time::sleep(Duration::from_secs(30)).await;
            });
            agreeing(url)
        };
        let signed = tokio::time::timeout(Duration::from_secs(5), r.auth.sign_in(&r.client, &r.db, open)).await;
        assert!(signed.expect("the answer came while the silent connection was still open").is_ok());
    }

    /// The browser says "close this tab" only once the sign-in is really done, and the reason when not.
    #[tokio::test]
    async fn the_browser_hears_how_it_really_ended() {
        {
            let r = rig().await;
            r.knobs.lock().unwrap().tamper = true;
            r.auth.sign_in(&r.client, &r.db, agree(r.cap.clone())).await.unwrap_err();
            let page = last_page(&r).await;
            assert!(page.contains("could not be trusted") && !page.contains("close this tab"), "{page}");
        }
        // One rig at a time: each holds the credential store lock.
        let r = rig().await;
        r.auth.sign_in(&r.client, &r.db, agree(r.cap.clone())).await.unwrap();
        assert!(last_page(&r).await.contains("You can close this tab and go back to Poiesis."));
    }

    /// A first sign-in whose exchange failed keeps the issued id; the next one uses it.
    #[tokio::test]
    async fn a_failed_first_sign_in_keeps_the_issued_client_for_the_next() {
        let r = rig().await;
        r.knobs.lock().unwrap().exchange = Some((500, "{}".into()));
        let e = r.auth.sign_in(&r.client, &r.db, agree(r.cap.clone())).await.unwrap_err();
        assert_eq!(e, "ChatGPT didn't accept the sign-in. Try again.");
        only_the_client_kept(&r);

        r.knobs.lock().unwrap().exchange = None;
        let again = browser(r.cap.clone(), |p| vec![("code".into(), "code-2".into()), ("state".into(), p["state"].clone())]);
        r.auth.sign_in(&r.client, &r.db, again).await.unwrap();
        let a = r.cap.lock().unwrap().authorize.clone();
        assert_eq!(a["client_id"], "oaiapp_test1", "not registered again");
        assert!(!a.contains_key("agent_name_hint") && !a.contains_key("login_hint"));
    }

    /// A kept client id that OpenAI no longer knows is let go, so the next try registers afresh.
    #[tokio::test]
    async fn a_client_openai_no_longer_knows_is_let_go() {
        let r = rig().await;
        saved_account(&r);
        r.knobs.lock().unwrap().exchange = Some((401, r#"{"error":"invalid_client"}"#.into()));
        let go = browser(r.cap.clone(), |p| vec![("code".into(), "c".into()), ("state".into(), p["state"].clone())]);
        let e = r.auth.sign_in(&r.client, &r.db, go).await.unwrap_err();
        assert_eq!(e, "ChatGPT no longer knew Poiesis. Try again.");
        nothing_kept(&r);
    }

    /// `CGP-6`: a 401 to a fresh token ends the sign-in here; the client id stays for the next one.
    #[tokio::test]
    async fn a_refused_sign_in_forgets_the_tokens_and_keeps_the_client() {
        let r = rig().await;
        r.auth.sign_in(&r.client, &r.db, agree(r.cap.clone())).await.unwrap();
        r.auth.refused().await;
        assert!(r.auth.read_refresh().is_none() && !r.auth.is_signed_in());
        assert_eq!(r.auth.token(&r.client, false).await.unwrap_err().status(), Some(401), "the access token went too");
        assert_eq!(r.auth.account().unwrap().client_id, "oaiapp_test1");
    }

    #[test]
    fn the_challenge_is_the_rfc_example() {
        // RFC 7636, appendix B.
        assert_eq!(challenge_of("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"), "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
    }
}
