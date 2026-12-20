//! Computer use: I look at and act in the windows of apps on the desktop, through
//! Cua Driver (`plans/COMPUTER_USE_PLAN.md`, `CU-3` to `CU-10`).
//!
//! Every guard here runs before a call reaches the driver. The driver's own policy
//! file is the second wall.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;

use serde::Serialize;
use serde_json::{json, Value};

use super::run::{AgentEventSink, McpPool};
use crate::db::Db;
use crate::mcp::client::McpClient;
use crate::mcp::{McpReply, McpTool};
use crate::permissions::{Decision, PermissionManager, PermissionRequest, Rect, WindowRef};
use crate::runtime::proxy::{until_cancelled, CancelFlag};

// ---- the driver on disk (`CU-3`) ----

pub const CUA_VERSION: &str = "0.73.7";
pub const CUA_TAG: &str = "cua-driver-rs-v0.73.7";
/// The download for one system (`CU-13`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Archive {
    pub file: &'static str,
    pub sha256: &'static str,
    /// The driver's program, first, then everything else that stays on disk. The rest of the
    /// archive is for other uses of the driver.
    pub keep: &'static [&'static str],
    pub size_mb: u32,
}

const WINDOWS_KEEP: &[&str] = &["cua-driver.exe", "cua-driver-uia.exe", "LICENSE", "THIRD_PARTY_NOTICES.md"];
const UNIX_KEEP: &[&str] = &["cua-driver", "LICENSE", "THIRD_PARTY_NOTICES.md"];
const WINDOWS_X64: Archive = Archive {
    file: "cua-driver-rs-0.73.7-windows-x86_64.zip",
    sha256: "d8a984cfad3207abab60fdf80e14b9aeefb81f7676d6f71941611efa264abf7c",
    keep: WINDOWS_KEEP,
    size_mb: 33,
};
const WINDOWS_ARM64: Archive = Archive {
    file: "cua-driver-rs-0.73.7-windows-arm64.zip",
    sha256: "7f69ba4c47dfbd23951e7fb568b865aad355e9235172a1557a8b703a0319dfe0",
    keep: WINDOWS_KEEP,
    size_mb: 33,
};
const MACOS_ARM64: Archive = Archive {
    file: "cua-driver-rs-0.73.7-darwin-arm64.tar.gz",
    sha256: "6606a4c3fc9915f704f72d930ec4282851ebf0478a9ae786371d180e96e3f417",
    keep: UNIX_KEEP,
    size_mb: 72,
};
const LINUX_X64: Archive = Archive {
    file: "cua-driver-rs-0.73.7-linux-x86_64.tar.gz",
    sha256: "9c230aceef1a27315c631ff93f22dfabf74ba2c063a64df6306bf0d037d35c34",
    keep: UNIX_KEEP,
    size_mb: 31,
};

pub const NO_DRIVER: &str = "Desktop control needs 64-bit Windows, a Mac with an Apple chip, or 64-bit Linux.";
pub const TRANSPORT: &str = "cua";
pub const ID: &str = "desktop";
pub const SESSION: &str = "Poiesis";

pub const EXE_KEY: &str = "desktop.exe";
pub const VERSION_KEY: &str = "desktop.version";
pub const TOOLS_KEY: &str = "desktop.tools";

pub fn base_dir(runtimes: &Path) -> PathBuf {
    runtimes.join("cua-driver")
}

pub fn driver_dir(runtimes: &Path) -> PathBuf {
    base_dir(runtimes).join(CUA_VERSION)
}

pub fn archive_for(os: &str, arch: &str) -> Option<Archive> {
    match (os, arch) {
        ("windows", "x86_64") => Some(WINDOWS_X64),
        ("windows", "aarch64") => Some(WINDOWS_ARM64),
        ("macos", "aarch64") => Some(MACOS_ARM64),
        ("linux", "x86_64") => Some(LINUX_X64),
        _ => None,
    }
}

/// The download for this computer, or `None` when there is no driver for it.
pub fn archive() -> Option<Archive> {
    archive_for(std::env::consts::OS, std::env::consts::ARCH)
}

/// The installed driver, from settings only (the experiment check has no `RuntimeManager`).
/// Installed means: the version is ours, every kept file is beside the program, and the tool
/// list parses and is not empty.
pub fn installed_exe(db: &Db) -> Option<PathBuf> {
    installed_with(db, &archive()?)
}

fn installed_with(db: &Db, archive: &Archive) -> Option<PathBuf> {
    let setting = |key: &str| db.get_setting(key).ok().flatten();
    if setting(VERSION_KEY).as_deref() != Some(CUA_VERSION) {
        return None;
    }
    let exe = PathBuf::from(setting(EXE_KEY)?);
    (exe.is_file() && archive.keep.iter().all(|file| exe.with_file_name(file).is_file()) && !cached_tools(db).is_empty())
        .then_some(exe)
}

pub fn cached_tools(db: &Db) -> Vec<McpTool> {
    db.get_setting(TOOLS_KEY)
        .ok()
        .flatten()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

// ---- starting it (`CU-4`) ----

pub const POLICY: &str = "\
allow:
  tools:
    - start_session
    - end_session
    - list_windows
    - get_window_state
    - verify_state
    - invoke_menu
    - click
    - type_text
    - press_key
    - hotkey
    - set_value
    - scroll
    - drag
    - run_steps
";

/// The driver's word for "this can't be done without bringing the window to the front".
pub const BACKGROUND_UNAVAILABLE: &str = "background_unavailable";

/// No call to the driver waits longer than this. The stdio transport has no limit of its own.
const TIMEOUT: Duration = Duration::from_secs(60);
/// A batch may use a whole minute itself and then look at the window.
const BATCH_TIMEOUT: Duration = Duration::from_secs(90);

fn limit(name: &str) -> Duration {
    if name == "run_steps" {
        BATCH_TIMEOUT
    } else {
        TIMEOUT
    }
}

/// Write the policy file (every start, so it is always ours) and give the child's variables.
pub fn child_env(runtimes: &Path) -> Result<Vec<(String, String)>, String> {
    let policy = base_dir(runtimes).join("policy.yaml");
    std::fs::create_dir_all(base_dir(runtimes)).map_err(|e| e.to_string())?;
    std::fs::write(&policy, POLICY).map_err(|e| e.to_string())?;
    Ok(vec![
        ("CUA_DRIVER_PERMISSION_MODE".into(), "standard".into()),
        ("CUA_DRIVER_POLICY_FILE".into(), policy.to_string_lossy().into_owned()),
        ("DO_NOT_TRACK".into(), "1".into()),
        ("CUA_DRIVER_RS_TELEMETRY_ENABLED".into(), "0".into()),
        ("CUA_DRIVER_RS_UPDATE_CHECK".into(), "false".into()),
    ])
}

/// `"<exe>" mcp`, quoted so a path with spaces stays one word for `split_command`.
pub fn command_line(exe: &Path) -> String {
    format!("\"{}\" mcp", exe.display())
}

async fn start(runtimes: &Path, exe: &Path) -> Result<McpClient, String> {
    let env = child_env(runtimes)?;
    // macOS needs the driver as a service beside the MCP process (`CU-14`, D6). The branch is
    // built on every unix, so the Linux tests compile it too.
    #[cfg(unix)]
    if cfg!(target_os = "macos") {
        let (service, socket) = start_service(exe, &env).await?;
        // The service holds the policy and the mode. This process only passes calls on.
        let env = env.into_iter().filter(|(key, _)| !key.starts_with("CUA_DRIVER_P")).collect();
        let mut client = shake_hands(McpClient::new_stdio_with_env(embedded_command_line(exe, &socket), env)).await?;
        client.keep(service);
        return Ok(client);
    }
    shake_hands(McpClient::new_stdio_with_env(command_line(exe), env)).await
}

async fn shake_hands(mut client: McpClient) -> Result<McpClient, String> {
    tokio::time::timeout(TIMEOUT, client.initialize())
        .await
        .map_err(|_| "The desktop driver did not start within a minute.".to_string())?
        .map_err(|e| format!("The desktop driver did not start: {e}"))?;
    Ok(client)
}

/// `"<exe>" mcp` against the service on `socket`.
pub fn embedded_command_line(exe: &Path, socket: &Path) -> String {
    format!("{} --embedded --socket \"{}\"", command_line(exe), socket.display())
}

/// How the service is started. It never asks for a permission by itself, and it ends when
/// its stdin closes, so it also ends when Poiesis crashes.
pub fn service_args(socket: &Path) -> Vec<String> {
    [
        "serve", "--embedded", "--parent-liveness-stdio", "--no-permissions-gate", "--socket",
        &socket.to_string_lossy(), "--host-bundle-id", "com.projectpoiesis.app", "--permission-mode", "standard",
    ]
    .iter()
    .map(|arg| arg.to_string())
    .collect()
}

/// A socket's path must stay under 100 characters.
pub fn socket_path(temp: &Path, name: &str) -> PathBuf {
    let path = temp.join(name);
    if path.as_os_str().len() < 100 {
        path
    } else {
        Path::new("/tmp").join(name)
    }
}

/// Sockets of runs that are long over.
#[cfg(unix)]
fn sweep_sockets(folder: &Path) {
    let Ok(entries) = std::fs::read_dir(folder) else { return };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let name = name.to_string_lossy();
        let day = Duration::from_secs(24 * 60 * 60);
        let old = entry.metadata().and_then(|m| m.modified()).is_ok_and(|t| t.elapsed().is_ok_and(|age| age > day));
        if old && name.starts_with("poiesis-cua-") && name.ends_with(".sock") {
            let _ = std::fs::remove_file(entry.path());
        }
    }
}

/// Start the service and wait until it listens. Stdin stays open in the `Child`.
#[cfg(unix)]
async fn start_service(exe: &Path, env: &[(String, String)]) -> Result<(tokio::process::Child, PathBuf), String> {
    use std::process::Stdio;
    let temp = std::env::temp_dir();
    sweep_sockets(&temp);
    sweep_sockets(Path::new("/tmp"));
    let id = uuid::Uuid::new_v4().simple().to_string();
    let socket = socket_path(&temp, &format!("poiesis-cua-{}.sock", &id[..8]));
    let mut command = tokio::process::Command::new(exe);
    command
        .args(service_args(&socket))
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    for (key, _) in std::env::vars_os() {
        if crate::engines::process::withheld_from_children(&key.to_string_lossy()) {
            command.env_remove(key);
        }
    }
    command.envs(env.iter().map(|(key, value)| (key, value)));
    let mut service = command.spawn().map_err(|e| format!("The desktop driver did not start: {e}"))?;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(15);
    while tokio::net::UnixStream::connect(&socket).await.is_err() {
        if service.try_wait().ok().flatten().is_some() || tokio::time::Instant::now() >= deadline {
            return Err("The desktop driver did not start.".to_string());
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    Ok((service, socket))
}

/// Start the driver for a run if this run's pool has none, and shake hands.
pub async fn ensure_driver(pool: &mut HashMap<String, McpClient>, db: &Db, runtimes: &Path) -> Result<(), String> {
    if pool.contains_key(ID) {
        return Ok(());
    }
    let exe = installed_exe(db).ok_or("The desktop driver is not installed.")?;
    let client = start(runtimes, &exe).await?;
    pool.insert(ID.to_string(), client);
    Ok(())
}

/// Start once, list the tools, stop. Used by the install.
pub async fn probe_tools(runtimes: &Path, exe: &Path) -> Result<Vec<McpTool>, String> {
    let mut client = start(runtimes, exe).await?;
    tokio::time::timeout(TIMEOUT, client.list_tools())
        .await
        .map_err(|_| "The desktop driver did not answer within a minute.".to_string())?
        .map_err(|e| format!("The desktop driver failed: {e}"))
}

// ---- the tools a run gets (`CU-6`) ----

/// The tools the model is offered. `start_session`/`end_session` are allowed by the
/// policy for Poiesis's own calls and are never offered.
pub const MODEL_TOOLS: &[&str] = &[
    "list_windows", "get_window_state", "verify_state", "invoke_menu",
    "click", "type_text", "press_key", "hotkey", "set_value", "scroll", "run_steps",
];
/// The ones that only look. Offered while planning first.
pub const READ_TOOLS: &[&str] = &["list_windows", "get_window_state", "verify_state"];

pub const GUIDE: &str = "The apps on the person's desktop. Find a window with list_windows (filter with app), \
read it with get_window_state (use query to read narrowly), then act by element_token, which is \
\"<snapshot_id>:N\" for row [N]. Put the actions you know into one run_steps call. Stay in the \
background: delivery_mode \"foreground\" and invoke_menu bring the window to the front, so they ask the \
person first. To start an app that is not running, use open_app when you have it.";

/// Said before the driver's own words for `run_steps`, which offer more than goes through here.
pub const BATCH_NOTE: &str = "Here, name the window by pid and window_id, and a control by its element_token, by \
x and y, or by its exact name once you have read the window. Naming a window by app or title, nth and \
foreground_fallback are switched off; role, name and text still work inside wait_for and expect. To draw or to \
drag something, use drag steps with from_x, from_y, to_x and to_y in the pixels of the newest picture. Put the \
whole drawing in one call: click a shape or tool, drag it, click the next, drag it. Give the drags delivery_mode \
\"foreground\": in the background a drag may say ok and draw nothing. Then look at the picture. To delete text with the \
Delete key, give press_key the element_token of the text field.";

/// The options a tool's call may carry. Anything else is refused, so an option of the driver
/// that nobody here has judged cannot reach it: some write files, and some pick another window.
fn options(tool: &str) -> &'static [&'static str] {
    match tool {
        "list_windows" => &["pid", "app", "on_screen_only"],
        "get_window_state" => &[
            "pid", "window_id", "query", "max_elements", "max_depth", "timeout_ms", "include_screenshot",
            "max_image_dimension", "since", "tree_format",
        ],
        "verify_state" => &["pid", "window_id", "expect", "timeout_ms", "stable_samples", "include_screenshot"],
        "invoke_menu" => &["pid", "window_id", "path", "delivery_mode"],
        "click" => &[
            "pid", "window_id", "element_token", "x", "y", "action", "button", "count", "modifier", "delivery_mode",
            "ui_tree_revision",
        ],
        "type_text" => &[
            "pid", "window_id", "element_token", "x", "y", "text", "literal", "delay_ms", "delivery_mode",
            "ui_tree_revision",
        ],
        "press_key" => {
            &["pid", "window_id", "element_token", "x", "y", "key", "modifiers", "delivery_mode", "ui_tree_revision"]
        }
        "hotkey" => &["pid", "window_id", "element_token", "x", "y", "keys", "delivery_mode", "ui_tree_revision"],
        "set_value" => &["pid", "window_id", "element_token", "value", "delivery_mode", "ui_tree_revision"],
        "scroll" => &[
            "pid", "window_id", "element_token", "x", "y", "direction", "by", "amount", "dx", "dy", "delivery_mode",
            "ui_tree_revision",
        ],
        // Only as a step of `run_steps`.
        "drag" => &[
            "pid", "window_id", "from_x", "from_y", "to_x", "to_y", "duration_ms", "steps", "button", "modifier",
            "delivery_mode",
        ],
        "run_steps" => &["steps", "pid", "window_id", "delivery_mode", "delay_ms", "observe"],
        _ => &[],
    }
}

/// Said after the guide on Wayland, where only apps running through XWayland can be found (D8).
pub const WAYLAND_GUIDE: &str = "This desktop runs on Wayland: an app that is not in this list can't be used \
here. Say so, and say that an X11 session would help.";

fn is_wayland(os: &str, display: bool) -> bool {
    os == "linux" && display
}

/// Whether this desktop is a Wayland session.
pub fn wayland() -> bool {
    is_wayland(std::env::consts::OS, std::env::var_os("WAYLAND_DISPLAY").is_some())
}

/// Make a tool's spec say what goes through here: the guide, and only the options above.
pub fn offer(tool: &str, spec: &mut Value) {
    offer_on(tool, spec, wayland());
}

fn offer_on(tool: &str, spec: &mut Value, wayland: bool) {
    let lead = match tool {
        "list_windows" if wayland => Some(format!("{GUIDE} {WAYLAND_GUIDE}")),
        "list_windows" => Some(GUIDE.to_string()),
        "run_steps" => Some(BATCH_NOTE.to_string()),
        _ => None,
    };
    if let Some(lead) = lead {
        let own = spec.pointer("/function/description").and_then(Value::as_str).unwrap_or_default().to_string();
        spec["function"]["description"] = format!("{lead} {own}").into();
    }
    if let Some(properties) = spec.pointer_mut("/function/parameters/properties").and_then(Value::as_object_mut) {
        properties.retain(|key, _| options(tool).contains(&key.as_str()));
    }
    // A step the driver offers and I refuse only costs the model a try.
    if let Some(steps) = spec.pointer_mut("/function/parameters/properties/steps/items/properties/tool/enum") {
        *steps = STEP_TOOLS.iter().chain(CLICKS).copied().collect::<Vec<_>>().into();
    }
}

/// Whether this run gets desktop tools at all.
pub fn offered(db: &Db, desktop_on: bool, full_tier: bool) -> bool {
    desktop_on && ready(db, full_tier)
}

/// Whether the desktop could be used, were the chat's switch on. There is a program only on
/// the systems of [`archive_for`].
pub fn ready(db: &Db, full_tier: bool) -> bool {
    full_tier && crate::experiments::is_on(db, "desktop") && installed_exe(db).is_some() && allowed()
}

/// macOS lets a program look at another app only after the person said so. Elsewhere this is true.
fn allowed() -> bool {
    use crate::mac_permissions::{granted, Permission};
    granted(Permission::Accessibility) && granted(Permission::ScreenRecording)
}

/// `CU-12`: what a chat with the switch off gets instead of the driver's tools: one small tool
/// that asks the person to turn it on.
pub const ASK_TOOL: &str = "use_desktop";

pub fn ask_spec() -> Value {
    json!({
        "type": "function",
        "function": {
            "name": ASK_TOOL,
            "description": "Ask the person to let me work in the apps on their desktop in this chat: look at a window, click, drag, type and press keys in it. When they say yes, the tools for it are there from the next step. Call this whenever the task is to do something inside a desktop app (type into Notepad, draw in Paint, change something in Explorer). open_app only starts an app. Never say I can't type or click in an app, and never write a file instead, before I asked with this.",
            "parameters": { "type": "object", "properties": {}, "required": [] }
        }
    })
}

/// Whether the person still lets this chat use the desktop. Read at each call, so switching
/// it off also stops a run that is under way.
pub fn switched_on(db: &Db, conversation_id: &str) -> bool {
    crate::experiments::is_on(db, "desktop")
        && db.get_conversation(conversation_id).ok().flatten().is_some_and(|c| c.desktop_on)
}

// ---- what one run knows (`CU-7`) ----

/// What the guards need to know about a process. A trait so they can be tested.
pub trait Procs: Send {
    /// Read the process list again.
    fn refresh(&mut self);
    /// The program file of a running process. When the file is kept from us: its name, or on
    /// Linux an empty path.
    fn exe(&mut self, pid: u32) -> Option<PathBuf>;
    fn parent(&mut self, pid: u32) -> Option<u32>;
    /// The process a window handle belongs to.
    fn window_pid(&mut self, window_id: u64) -> Option<u32>;
    /// The app inside a Store app's frame. One system process owns the frames of them all.
    fn hosted_pid(&mut self, window_id: u64) -> Option<u32>;
    /// What a process runs, when its program only runs other things (`python3 tool.py`).
    fn script(&mut self, _pid: u32) -> Option<String> {
        None
    }
}

/// The script in a runner's command line: the first word after the program that is not an
/// option, or what follows `-jar`. Code given on the line itself is no script. Wine writes the
/// Windows program where its own name would be.
fn script_of(cmd: &[std::ffi::OsString]) -> Option<String> {
    let mut words = cmd.iter().map(|w| w.to_string_lossy());
    let program = words.next()?;
    if program.to_lowercase().ends_with(".exe") {
        return Some(program.into_owned());
    }
    while let Some(word) = words.next() {
        match word.as_ref() {
            "-jar" => return words.next().map(|w| w.into_owned()),
            "-c" | "-e" => return None,
            // Options whose value is a word of its own.
            "-cp" | "-classpath" | "--class-path" | "-W" | "-X" | "-r" | "--require" => {
                words.next();
            }
            option if option.starts_with('-') => {}
            script => return Some(script.to_string()),
        }
    }
    None
}

impl Procs for sysinfo::System {
    fn refresh(&mut self) {
        // The plain refresh leaves the command lines out.
        let what = sysinfo::ProcessRefreshKind::new()
            .with_exe(sysinfo::UpdateKind::OnlyIfNotSet)
            .with_cmd(sysinfo::UpdateKind::OnlyIfNotSet);
        self.refresh_processes_specifics(sysinfo::ProcessesToUpdate::All, true, what);
    }

    fn script(&mut self, pid: u32) -> Option<String> {
        script_of(self.process(sysinfo::Pid::from_u32(pid))?.cmd())
    }

    fn exe(&mut self, pid: u32) -> Option<PathBuf> {
        let process = self.process(sysinfo::Pid::from_u32(pid))?;
        let file = process.exe().map(Path::to_path_buf);
        // A sandboxed app (Flatpak) gives the number its process has inside the sandbox. Out here
        // that is some system process, and its name would be a wrong answer.
        if cfg!(target_os = "linux") {
            return Some(file.unwrap_or_default());
        }
        file.or_else(|| Some(PathBuf::from(process.name()))).filter(|p| !p.as_os_str().is_empty())
    }

    fn parent(&mut self, pid: u32) -> Option<u32> {
        self.process(sysinfo::Pid::from_u32(pid))?.parent().map(|p| p.as_u32())
    }

    #[cfg(windows)]
    fn window_pid(&mut self, window_id: u64) -> Option<u32> {
        use windows_sys::Win32::UI::WindowsAndMessaging::GetWindowThreadProcessId;
        let mut pid = 0u32;
        // SAFETY: the call only reads; an unknown handle answers 0.
        let thread = unsafe { GetWindowThreadProcessId(window_id as usize as _, &mut pid) };
        (thread != 0 && pid != 0).then_some(pid)
    }

    #[cfg(windows)]
    fn hosted_pid(&mut self, window_id: u64) -> Option<u32> {
        use windows_sys::Win32::UI::WindowsAndMessaging::FindWindowExW;
        let host = self.window_pid(window_id)?;
        let class = windows_sys::core::w!("Windows.UI.Core.CoreWindow");
        let mut child = std::ptr::null_mut();
        loop {
            // SAFETY: the call only reads; an unknown handle finds nothing.
            child = unsafe { FindWindowExW(window_id as usize as _, child, class, std::ptr::null()) };
            if child.is_null() {
                return None;
            }
            if let Some(pid) = self.window_pid(child as usize as u64).filter(|pid| *pid != host) {
                return Some(pid);
            }
        }
    }

    #[cfg(not(windows))]
    fn window_pid(&mut self, _window_id: u64) -> Option<u32> {
        None
    }

    #[cfg(not(windows))]
    fn hosted_pid(&mut self, _window_id: u64) -> Option<u32> {
        None
    }
}

/// A process and, when it is known, the window of it. Store apps share one process, so
/// only the window tells them apart.
pub type Spot = (u32, Option<u64>);

/// The same window, as far as the two say.
fn same(a: Spot, b: Spot) -> bool {
    a.0 == b.0 && (a.1 == b.1 || a.1.is_none() || b.1.is_none())
}

/// One control of a window, as a read reported it.
#[derive(Debug, Clone)]
pub struct Element {
    pub label: Option<String>,
    pub role: String,
    pub is_password: bool,
    pub frame: Option<Rect>,
    /// Where it is on the screen, for a ring around it (`VC-12`).
    pub screen: Option<ScreenRect>,
    /// The process whose window was read.
    pub pid: Option<u32>,
    /// The window that was read.
    pub window: Option<u64>,
}

/// An app that passed the guards.
#[derive(Debug, Clone)]
pub struct App {
    /// What a standing answer is kept under.
    pub key: String,
    pub name: String,
    pub stem: String,
}

/// The newest picture of a window.
#[derive(Debug, Clone)]
pub struct Shown {
    pub path: PathBuf,
    pub at: Spot,
    pub app: String,
    pub title: String,
    pub width: u32,
    pub height: u32,
}

/// One run at a time uses the desktop.
static OWNER: Mutex<Option<Owner>> = Mutex::new(None);

/// The run that holds the desktop, and its chat.
struct Owner {
    run: String,
    chat: String,
}

/// `OWNER` is one for the whole program, so tests that claim it take turns.
#[cfg(test)]
pub(crate) static TURN: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// The driver the voice control bar keeps from one command to the next (`VC-9`).
static KEPT: Mutex<Weak<McpPool>> = Mutex::new(Weak::new());

/// Remember the bar's driver. There is only ever one, so it ends when a run works with its own.
pub fn keep(pool: &Arc<McpPool>) {
    *KEPT.lock().unwrap_or_else(|e| e.into_inner()) = Arc::downgrade(pool);
}

/// End the kept driver, unless `pool` is the one that holds it.
async fn end_kept_unless(pool: &McpPool) {
    let kept = KEPT.lock().unwrap_or_else(|e| e.into_inner()).upgrade();
    if let Some(kept) = kept.filter(|kept| !std::ptr::eq(Arc::as_ptr(kept), pool)) {
        kept.lock().await.remove(ID);
    }
}

/// Does a run have the desktop now?
pub fn in_use() -> bool {
    OWNER.lock().unwrap_or_else(|e| e.into_inner()).is_some()
}

/// The chat that has the desktop.
#[cfg(test)]
pub(crate) fn held_by() -> Option<String> {
    OWNER.lock().unwrap().as_ref().map(|o| o.chat.clone())
}

/// How long a run waits for the chat that has the desktop. Not for ever: that chat may be
/// waiting for something this one holds, or for the person.
pub const PATIENCE: Duration = Duration::from_secs(120);

/// What a run keeps about the desktop. Gone when the run ends, as the driver is.
pub struct DesktopRun {
    /// This run holds the desktop (`OWNER`).
    owner: Option<String>,
    /// The chat, set at the first desktop call. `Drop` marks its panel not live (`CU-9`).
    conversation_id: String,
    /// The newest pictures of this run, oldest first; at most three are kept on disk.
    pictures: Vec<PathBuf>,
    /// `start_session` was sent in this run's driver.
    pub started: bool,
    /// element_token -> what it is, from this run's reads.
    pub elements: HashMap<String, Element>,
    /// window id -> the reads whose picture the model has of it: the newest full one, and
    /// narrower ones since. What lies under a click at x and y is looked up in these.
    pictured: HashMap<u64, Vec<String>>,
    /// The apps that passed the guards, by window.
    pub apps: HashMap<Spot, App>,
    /// pid -> the name the driver gave the app.
    pub names: HashMap<u32, String>,
    /// window id -> the process the driver listed it under. Off Windows this is how a window's
    /// owner is known.
    windows: HashMap<u64, u32>,
    /// Linux windows whose app does not say where its controls are.
    unplaced: HashSet<u64>,
    /// `std::env::consts::OS`, kept here so the rules of every system can be tested on one.
    os: &'static str,
    /// The newest picture, its window, and its size.
    pub shown: Option<Shown>,
    /// The apps the person lets me bring to the front until this run ends.
    fronted: HashSet<String>,
    procs: Box<dyn Procs>,
}

impl Default for DesktopRun {
    fn default() -> Self {
        Self {
            owner: None,
            conversation_id: String::new(),
            pictures: Vec::new(),
            started: false,
            elements: HashMap::new(),
            pictured: HashMap::new(),
            apps: HashMap::new(),
            names: HashMap::new(),
            windows: HashMap::new(),
            unplaced: HashSet::new(),
            os: std::env::consts::OS,
            shown: None,
            fronted: HashSet::new(),
            procs: Box::new(sysinfo::System::new()),
        }
    }
}

impl Drop for DesktopRun {
    fn drop(&mut self) {
        // Release the desktop when the run ends, however it ends.
        self.release();
        if !self.conversation_id.is_empty() {
            let mut panels = PANELS.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(state) = panels.as_mut().and_then(|p| p.get_mut(&self.conversation_id)) {
                state.live = false;
            }
        }
    }
}

impl DesktopRun {
    /// Take the desktop, or say which chat has it.
    fn claim(&mut self, run_id: &str, chat: &str) -> Result<(), String> {
        if self.owner.is_some() {
            return Ok(());
        }
        let mut owner = OWNER.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(other) = owner.as_ref().filter(|o| o.run != run_id) {
            return Err(other.chat.clone());
        }
        *owner = Some(Owner { run: run_id.to_string(), chat: chat.to_string() });
        self.owner = Some(run_id.to_string());
        Ok(())
    }

    /// Take the desktop, and wait while another chat has it. The person sees which one.
    async fn wait_for_turn(&mut self, env: &Env<'_>) -> Result<(), String> {
        let Err(chat) = self.claim(env.run_id, env.conversation_id) else { return Ok(()) };
        let title = env.db.get_conversation(&chat).ok().flatten().map(|c| c.title).filter(|t| !t.trim().is_empty());
        let who = title.map_or("another chat".to_string(), |t| format!("\u{201c}{}\u{201d}", crate::media::ellipsize(&t, 40)));
        let step = format!("desktop_{}", env.call_id);
        env.sink.step_start(&step, "Waiting:", &format!("{who} is using the desktop"));
        let freed = async {
            while self.claim(env.run_id, env.conversation_id).is_err() {
                tokio::time::sleep(Duration::from_millis(200)).await;
            }
        };
        let error = match until_cancelled(env.cancel, tokio::time::timeout(env.patience, freed)).await {
            Some(Ok(())) => {
                env.sink.step_done(&step, None);
                return Ok(());
            }
            Some(Err(_)) => format!(
                "The desktop is still in use by {who}. That chat may be waiting for an answer from the person. \
                 Tell them, and stop here: trying again now will not help."
            ),
            None => "Stopped.".to_string(),
        };
        env.sink.step_error(&step, &error);
        Err(error)
    }

    /// Let another chat have the desktop. `true` when this run had it. What was read is
    /// forgotten: the windows may look different when it comes back.
    pub fn release(&mut self) -> bool {
        let Some(mine) = self.owner.take() else { return false };
        let mut owner = OWNER.lock().unwrap_or_else(|e| e.into_inner());
        if owner.as_ref().is_some_and(|o| o.run == mine) {
            *owner = None;
        }
        self.driver_gone();
        true
    }

    /// The driver is gone: its session and element tokens went with it.
    fn driver_gone(&mut self) {
        self.started = false;
        self.elements.clear();
        self.pictured.clear();
        self.windows.clear();
        self.unplaced.clear();
    }

    /// Whether this spot is in a window where x and y can't be matched to a control.
    fn is_unplaced(&self, at: Spot) -> bool {
        match at.1 {
            Some(window) => self.unplaced.contains(&window),
            None => self.unplaced.iter().any(|w| self.windows.get(w) == Some(&at.0)),
        }
    }

    /// A new list of windows is coming: forget what it replaces. A list narrowed to one app
    /// keeps the others, or working in two apps would lose one at each look at the other.
    fn forget_windows(&mut self, asked: &Value) {
        let given = |key: &str| asked.get(key).is_some_and(|v| !v.is_null());
        if let Some(pid) = asked.get("pid").and_then(number) {
            self.windows.retain(|_, owner| u64::from(*owner) != pid);
        } else if !given("app") && !given("on_screen_only") {
            self.windows.clear();
        }
    }

    fn app_name(&self, at: Option<Spot>) -> Option<&str> {
        let at = at?;
        self.apps.get(&at).map(|a| a.name.as_str()).or_else(|| self.names.get(&at.0).map(String::as_str))
    }

    /// The call with each control that is named in words written as its element_token, when I
    /// read one control of that name in the window. Everything after this checks the token, so
    /// a name goes through the same guards. A name I cannot place stays, and is refused.
    fn by_token(&self, tool: &str, args: &Value) -> Value {
        let mut out = args.clone();
        let home = named(args);
        if tool != "run_steps" {
            if let Some(map) = out.as_object_mut() {
                self.place(map, home);
            }
            return out;
        }
        let steps = out.get_mut("steps").and_then(Value::as_array_mut);
        for step in steps.into_iter().flatten().filter_map(Value::as_object_mut) {
            if step.contains_key("tool") {
                self.place(step, home);
            }
            for (_, inner) in step.iter_mut().filter(|(key, _)| !matches!(key.as_str(), "wait_for" | "expect")) {
                if let Some(map) = inner.as_object_mut() {
                    self.place(map, home);
                }
            }
        }
        out
    }

    fn place(&self, map: &mut Args, home: Option<Spot>) {
        if ["element_token", "x", "nth", "app", "window"].iter().any(|k| map.get(*k).is_some_and(|v| !v.is_null())) {
            return;
        }
        let Some(name) = map.get("name").and_then(Value::as_str).map(|n| n.trim().to_lowercase()) else { return };
        let Some(at) = named(&Value::Object(map.clone())).or(home) else { return };
        let role = map.get("role").and_then(Value::as_str).map(str::to_lowercase);
        let fits = |e: &Element| match role.as_deref() {
            None => true,
            Some("textfield" | "textbox" | "textarea") => holds_text(e),
            Some(role) => plain(&e.role).contains(&plain(role)),
        };
        let read = |token: &str| token.split(':').next().unwrap_or_default().to_string();
        let found: Vec<&String> = self
            .elements
            .iter()
            .filter(|(_, e)| e.window.is_some() && e.pid.is_some_and(|pid| same((pid, e.window), at)))
            .filter(|(_, e)| e.label.as_deref().is_some_and(|l| l.trim().to_lowercase() == name) && fits(e))
            .map(|(token, _)| token)
            .collect();
        // Snapshot ids count up at one width, so the newest is the last in order.
        let Some(newest) = found.iter().map(|t| read(t)).max() else { return };
        let mut now = found.into_iter().filter(|t| read(t) == newest);
        if let (Some(token), None) = (now.next(), now.next()) {
            map.remove("name");
            map.remove("role");
            map.insert("element_token".into(), token.clone().into());
        }
    }

    /// Every control a call would land on: the one its token names, and those under its x and y.
    fn aimed_at(&self, args: &Value) -> Vec<&Element> {
        let mut found: Vec<&Element> = token(args).and_then(|t| self.elements.get(t)).into_iter().collect();
        let Some(at) = spot_of(Some(self), args) else { return found };
        // A drag lands on what it starts at and on what it ends at.
        let points: Vec<(f64, f64)> = [("x", "y"), ("from_x", "from_y"), ("to_x", "to_y")]
            .iter()
            .filter_map(|(x, y)| Some((args.get(*x).and_then(decimal)?, args.get(*y).and_then(decimal)?)))
            .collect();
        found.extend(self.elements.iter().filter_map(|(token, e)| {
            let (window, f) = (e.window?, e.frame?);
            let read = token.split(':').next()?;
            let here = same(at, (e.pid?, Some(window)))
                && self.pictured.get(&window).is_some_and(|reads| reads.iter().any(|r| r == read))
                && points.iter().any(|(x, y)| {
                    (f64::from(f.x)..=f64::from(f.x.saturating_add(f.w))).contains(x)
                        && (f64::from(f.y)..=f64::from(f.y.saturating_add(f.h))).contains(y)
                });
            here.then_some(e)
        }));
        found
    }
}

// ---- reading a call (`CU-7`) ----

/// What a step of a batch may do.
const STEP_TOOLS: &[&str] = &["click", "type_text", "press_key", "hotkey", "set_value", "scroll", "drag"];
/// Two more names for a click. They are sent, and checked, as `click`.
const CLICKS: &[&str] = &["double_click", "right_click"];
/// What a `wait_for` or `expect` may say. It looks in the window the batch is in: one that
/// named another window would also move the steps after it there.
const CHECK_OPTIONS: &[&str] =
    &["role", "name", "text", "nth", "gone", "value", "value_contains", "enabled", "selected", "timeout_ms"];

/// Between the steps of a batch that drags in front.
const FRONT_PAUSE_MS: u64 = 300;

const WHOLE_SCREEN: &str = "I only act inside one app's window, not on the whole screen.";
const WHICH_WINDOW: &str = "Say which window: give pid and window_id, or an element_token.";
const NAME_BY_ID: &str = "Name the window by pid and window_id, not by app or title. Name a control by its \
element_token, by x and y, or by its exact name when you have read the window and only one control has that name.";
const CHECK_HERE: &str = "wait_for and expect look in the window the batch is in. Leave out app, window, pid and window_id.";
const STEP_FORM: &str = "Write each step as {\"tool\": ..., \"args\": {...}}.";

fn alias(tool: &str) -> &str {
    match tool {
        "press" | "key" | "keypress" => "press_key",
        "type" => "type_text",
        "set" => "set_value",
        "hover" | "mouse_move" => "move_cursor",
        other => other,
    }
}

type Args = serde_json::Map<String, Value>;

/// Keep the options `allowed` names, and refuse any other that says something.
fn only(args: &Args, allowed: &[&str]) -> Result<Args, String> {
    let mut out = Args::new();
    // A null says nothing.
    for (key, value) in args.iter().filter(|(_, v)| !v.is_null()) {
        match key.as_str() {
            known if allowed.contains(&known) => {
                out.insert(key.clone(), value.clone());
            }
            // Poiesis names the session itself.
            "session" => {}
            "app" | "window" | "role" | "name" | "nth" => return Err(NAME_BY_ID.to_string()),
            "foreground_fallback" if value == &Value::Bool(false) => {}
            "foreground_fallback" => {
                return Err("I don't use foreground_fallback. Send the step again with delivery_mode \"foreground\": \
                            that asks the person first."
                    .to_string())
            }
            // The call came out broken: its name is a piece of the JSON around it.
            broken if !broken.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') => {
                return Err(format!(
                    "That call is not written right. {STEP_FORM} For one change, call set_value, type_text or \
                     click by itself instead of run_steps."
                ))
            }
            _ => return Err(format!("I don't use the option {key} on the desktop. Leave it out.")),
        }
    }
    Ok(out)
}

/// One call's arguments with nothing but known options in them.
fn clean(tool: &str, mut args: Args) -> Result<Args, String> {
    match args.remove("scope") {
        None | Some(Value::Null) => {}
        scope if word_is(scope.as_ref(), "window") => {}
        _ => return Err(WHOLE_SCREEN.to_string()),
    }
    // `target` is another way to write pid and window_id.
    if let Some(target) = args.remove("target").filter(|t| !t.is_null()) {
        if !word_is(target.get("kind"), "window") {
            return Err(WHOLE_SCREEN.to_string());
        }
        for key in ["pid", "window_id"] {
            if let Some(v) = target.get(key) {
                args.entry(key).or_insert_with(|| v.clone());
            }
        }
    }
    only(&args, options(tool))
}

/// One step's tool and arguments, whichever way it was written: `{tool, args}`,
/// `{<tool>: args}`, or with the arguments beside `tool`. `None` when the step only checks.
fn action_of(step: &Args) -> Result<Option<(String, Args)>, String> {
    let mut beside: Args = step
        .iter()
        .filter(|(key, value)| !["tool", "args", "wait_for", "expect", "timeout_ms"].contains(&key.as_str()) && !value.is_null())
        .map(|(key, value)| (key.clone(), value.clone()))
        .collect();
    let map = |v: Value| match v {
        Value::Object(o) => Ok(o),
        _ => Err(STEP_FORM.to_string()),
    };
    let inner = step.get("args").filter(|a| !a.is_null()).cloned();
    let (tool, mut args) = match (step.get("tool").filter(|t| !t.is_null()), inner) {
        (Some(Value::String(tool)), Some(inner)) if beside.is_empty() => (tool.clone(), map(inner)?),
        (Some(Value::String(tool)), None) => (tool.clone(), beside),
        (None, None) if beside.is_empty() => return Ok(None),
        (None, None) if beside.len() == 1 => {
            let tool = beside.keys().next().cloned().unwrap_or_default();
            let args = beside.remove(&tool).unwrap_or_default();
            (tool, map(args)?)
        }
        _ => return Err(STEP_FORM.to_string()),
    };
    let tool = match alias(&tool) {
        "double_click" => {
            args.insert("count".into(), 2.into());
            "click"
        }
        "right_click" => {
            args.insert("button".into(), "right".into());
            "click"
        }
        other => other,
    };
    Ok(Some((tool.to_string(), args)))
}

fn cant(tool: &str) -> String {
    format!("I can't do {tool} on the desktop.")
}

/// A call as it will be sent, and every (tool, args) it comes to, for the guards: itself,
/// or a batch's window, steps and last look. Both are made from the same cleaned options, so
/// nothing is sent that was not checked.
pub fn prepare(name: &str, args: &Value) -> Result<(Value, Vec<(String, Value)>), String> {
    prepare_on(std::env::consts::OS, name, args)
}

/// [`prepare`] with the system named: the keys that are refused differ.
fn prepare_on(os: &str, name: &str, args: &Value) -> Result<(Value, Vec<(String, Value)>), String> {
    if !MODEL_TOOLS.contains(&name) {
        return Err(cant(name));
    }
    let mut sent = clean(name, args.as_object().cloned().unwrap_or_default())?;
    let calls = if name == "run_steps" {
        batch(&mut sent)?
    } else {
        vec![(name.to_string(), Value::Object(sent.clone()))]
    };
    if let Some(refused) = calls.iter().find_map(|(_, a)| refused_keys(a, os)) {
        return Err(refused.to_string());
    }
    Ok((Value::Object(sent), calls))
}

/// Rewrite a batch so that each step says which window it is for, and list what it does.
fn batch(sent: &mut Args) -> Result<Vec<(String, Value)>, String> {
    let Some(Value::Array(mut steps)) = sent.remove("steps") else {
        return Err("Give run_steps a list of steps.".to_string());
    };
    let mut calls = Vec::new();
    let home: Args = ["pid", "window_id"].iter().filter_map(|k| Some((k.to_string(), sent.get(*k)?.clone()))).collect();
    if !home.is_empty() {
        // A check looks in the batch's window, whatever the steps name.
        calls.push(("verify_state".to_string(), Value::Object(home.clone())));
    }
    let mode = sent.remove("delivery_mode");
    let mut observe = match sent.remove("observe") {
        None | Some(Value::Bool(false)) => None,
        Some(Value::Bool(true)) => Some(Args::new()),
        Some(Value::Object(o)) => Some(o),
        Some(_) => return Err("observe is an object of get_window_state options.".to_string()),
    };
    // A last step that only looks is what `observe` is for.
    let last = steps.last().and_then(Value::as_object).and_then(|s| action_of(s).ok().flatten());
    if let Some((_, mut args)) = last.filter(|(tool, _)| tool == "get_window_state") {
        steps.pop();
        args.extend(observe.take().unwrap_or_default());
        observe = Some(args);
    }
    let mut out = Vec::new();
    for step in &steps {
        let step = step.as_object().ok_or(STEP_FORM)?;
        let mut kept = Args::new();
        if let Some((tool, args)) = action_of(step)? {
            if !STEP_TOOLS.contains(&tool.as_str()) {
                return Err(cant(&tool));
            }
            let mut args = clean(&tool, args)?;
            let elsewhere = args.contains_key("element_token") || args.get("pid").is_some_and(|p| Some(p) != home.get("pid"));
            if !elsewhere {
                for (key, value) in &home {
                    args.entry(key.clone()).or_insert_with(|| value.clone());
                }
            }
            if let Some(mode) = &mode {
                args.entry("delivery_mode").or_insert_with(|| mode.clone());
            }
            calls.push((tool.clone(), Value::Object(args.clone())));
            kept.insert("tool".into(), tool.into());
            kept.insert("args".into(), Value::Object(args));
        }
        for key in ["wait_for", "expect"] {
            match step.get(key) {
                None | Some(Value::Null) => {}
                Some(Value::Array(all)) => {
                    kept.insert(key.into(), all.iter().map(check).collect::<Result<Vec<_>, _>>()?.into());
                }
                Some(one) => {
                    kept.insert(key.into(), check(one)?);
                }
            }
        }
        if let Some(ms) = step.get("timeout_ms").filter(|v| !v.is_null()) {
            kept.insert("timeout_ms".into(), ms.clone());
        }
        out.push(Value::Object(kept));
    }
    // The driver gives the front back a moment after a drag there, in its own time. Without a
    // pause that can take the window away from the next drag.
    let fronts = |(tool, a): &(String, Value)| {
        tool == "drag" && a.get("delivery_mode").is_some_and(|m| !m.is_null() && !word_is(Some(m), "background"))
    };
    if out.len() > 1 && calls.iter().any(fronts) && sent.get("delay_ms").and_then(number).unwrap_or(0) < FRONT_PAUSE_MS {
        sent.insert("delay_ms".into(), FRONT_PAUSE_MS.into());
    }
    sent.insert("steps".into(), out.into());
    if let Some(observe) = observe {
        let observe = clean("get_window_state", observe)?;
        calls.push(("get_window_state".to_string(), Value::Object(observe.clone())));
        sent.insert("observe".into(), Value::Object(observe));
    }
    Ok(calls)
}

/// One `wait_for` or `expect`.
fn check(v: &Value) -> Result<Value, String> {
    let o = v.as_object().ok_or("wait_for and expect are objects such as {\"text\": \"Saved\"}.")?;
    if ["app", "window", "pid", "window_id"].iter().any(|k| o.get(*k).is_some_and(|v| !v.is_null())) {
        return Err(CHECK_HERE.to_string());
    }
    only(o, CHECK_OPTIONS).map(Value::Object)
}

fn number(v: &Value) -> Option<u64> {
    v.as_u64().or_else(|| v.as_str().and_then(|s| s.trim().parse().ok()))
}

fn decimal(v: &Value) -> Option<f64> {
    v.as_f64().or_else(|| v.as_str().and_then(|s| s.trim().parse().ok()))
}

/// The process and window a call names itself.
fn named(args: &Value) -> Option<Spot> {
    let pid = args.get("pid").and_then(number).and_then(|p| u32::try_from(p).ok())?;
    Some((pid, args.get("window_id").and_then(number)))
}

fn token(args: &Value) -> Option<&str> {
    args.get("element_token").and_then(Value::as_str)
}

/// The window of the element a call names.
fn spot_by_token(run: &DesktopRun, args: &Value) -> Option<Spot> {
    let e = run.elements.get(token(args)?)?;
    Some((e.pid?, e.window))
}

/// Where a call acts: what it names, filled in from its element.
fn spot_of(run: Option<&DesktopRun>, args: &Value) -> Option<Spot> {
    let by_token = run.and_then(|r| spot_by_token(r, args));
    match (named(args), by_token) {
        (Some((pid, None)), Some((own, window))) if pid == own => Some((pid, window)),
        (Some(at), _) => Some(at),
        (None, by_token) => by_token,
    }
}

fn word_is(v: Option<&Value>, word: &str) -> bool {
    v.and_then(Value::as_str).is_some_and(|s| s.trim().eq_ignore_ascii_case(word))
}

/// Every key a call presses, in lowercase.
fn pressed_keys(args: &Value) -> Vec<String> {
    let word = |k: &str| match k.trim() {
        "" if k.contains(' ') => "space".to_string(),
        k => k.to_lowercase(),
    };
    let mut out = Vec::new();
    for field in ["key", "modifiers", "modifier", "keys"] {
        match args.get(field) {
            Some(Value::String(s)) => out.extend(s.split('+').map(word)),
            Some(Value::Array(a)) => out.extend(a.iter().filter_map(Value::as_str).flat_map(|s| s.split('+').map(word))),
            _ => {}
        }
    }
    out
}

/// The names the drivers take for Cmd, the Windows key and Super.
const SPECIAL_KEYS: &[&str] = &["win", "windows", "meta", "super", "mod4", "lwin", "rwin", "cmd", "command"];

/// Why these keys are not pressed. On macOS Cmd does the everyday work of an app (D10), so
/// only the shortcuts that leave the app are refused.
fn refused_keys(args: &Value, os: &str) -> Option<&'static str> {
    let keys = pressed_keys(args);
    let has = |any: &[&str]| keys.iter().any(|k| any.contains(&k.as_str()));
    if !has(SPECIAL_KEYS) {
        return None;
    }
    match os {
        "macos" => {
            let leaves = has(&["tab", "space"])
                || has(&["escape", "esc"]) && has(&["option", "alt"])
                || has(&["q"]) && has(&["ctrl", "control", "shift"]);
            leaves.then_some("I don't press shortcuts that leave the app.")
        }
        "linux" => Some("I don't press the Super key."),
        _ => Some("I don't press the Windows key."),
    }
}

const PASSWORD_MANAGERS: &[&str] = &[
    "1password", "bitwarden", "keepass", "dashlane", "lastpass", "nordpass", "protonpass", "proton pass", "enpass",
    "roboform", "keeper", "passwords", "keychain", "seahorse", "kwallet",
];
const TERMINALS: &[&str] = &[
    // Windows.
    "cmd", "powershell", "pwsh", "windowsterminal", "wt", "openconsole", "conhost", "bash", "wsl", "wslhost",
    "mintty", "alacritty", "wezterm-gui", "conemu", "conemu64", "hyper", "tabby", "putty", "kitty", "regedit", "mmc",
    // macOS and Linux.
    "terminal", "iterm", "iterm2", "ghostty", "warp", "rio", "gnome-terminal", "gnome-terminal-server", "ptyxis",
    "kgx", "gnome-console", "konsole", "yakuake", "guake", "xterm", "uxterm", "urxvt", "rxvt", "st", "foot",
    "tilix", "terminator", "xfce4-terminal", "mate-terminal", "lxterminal", "qterminal", "deepin-terminal",
    "cosmic-term", "wezterm", "sh", "zsh", "fish", "dash",
];
/// Tools of the system itself, and the windows that ask for the person's password.
const SYSTEM_TOOLS: &[&str] = &[
    "script editor", "automator", "disk utility", "activity monitor", "securityagent", "coreauthui",
    "universalaccessauthwarn", "gcr-prompter", "pkexec",
];

fn blocked(stem: &str) -> bool {
    PASSWORD_MANAGERS.iter().any(|p| stem.contains(p))
        || TERMINALS.contains(&stem)
        || SYSTEM_TOOLS.contains(&stem)
        || stem.starts_with("gnome-terminal")
        // The windows that ask for a password on Linux.
        || stem.starts_with("polkit-")
        || stem.starts_with("pinentry")
        || stem.contains("askpass")
}

/// Programs that only run others: the app is the script they run.
const RUNNERS: &[&str] = &[
    "python", "node", "electron", "java", "gjs", "gjs-console", "perl", "ruby", "mono", "bwrap", "wine",
    "wine-preloader", "wine64-preloader",
];
/// What many apps call their script. The folder above it is the app's name.
/// `desktopAppName` in `Settings.tsx` reads a key the same way.
const SHARED_NAMES: &[&str] = &["app.asar", "app", "resources", "__main__.py"];
const UNKNOWN_APP: &str = "I can't tell which app that window belongs to.";

fn is_runner(name: &str) -> bool {
    let name = name.to_lowercase();
    // `python3.12` and `ruby3.0` are `python` and `ruby`.
    let base = name.trim_end_matches(|c: char| c.is_ascii_digit() || c == '.');
    RUNNERS.contains(&base) || RUNNERS.contains(&name.as_str())
}

/// (key, name) of the app a program is. The key is what a standing answer is kept under.
/// A Mac app is its outermost `.app` folder, and a runner is its script, so that "always" for
/// one script does not allow them all. A Windows program is its file, as ever.
fn identity(exe: &Path, script: Option<&str>) -> Result<(String, String), String> {
    let path = exe.to_string_lossy().replace('\\', "/");
    let file = path.rsplit('/').next().unwrap_or_default();
    // Linux marks a program that was replaced while it runs.
    let file = file.strip_suffix(" (deleted)").unwrap_or(file);
    if file.is_empty() {
        return Err(UNKNOWN_APP.to_string());
    }
    let ends = |name: &str, suffix: &str| {
        name.len().checked_sub(suffix.len()).and_then(|at| name.get(at..)).is_some_and(|end| end.eq_ignore_ascii_case(suffix))
    };
    let program = [".exe", ".com", ".scr"].iter().find(|ext| ends(file, ext));
    if let Some(ext) = program {
        return Ok((file.to_lowercase(), file[..file.len() - ext.len()].to_string()));
    }
    let bundle = path.split('/').find(|part| part.len() > 4 && ends(part, ".app")).map(|part| &part[..part.len() - 4]);
    if let Some(name) = bundle.filter(|name| !is_runner(name)) {
        return Ok((format!("{name}.app").to_lowercase(), name.to_string()));
    }
    if is_runner(file) {
        let script = script.ok_or_else(|| UNKNOWN_APP.to_string())?;
        let mut parts = script.rsplit(['/', '\\']).filter(|part| !part.is_empty());
        let last = parts.clone().next().unwrap_or(script);
        let name = parts.find(|part| !SHARED_NAMES.contains(part)).unwrap_or(last);
        return Ok((format!("{}:{script}", file.to_lowercase()), name.to_string()));
    }
    Ok((file.to_lowercase(), file.to_string()))
}
const OWN_WINDOW: &str = "That is Poiesis's own window. I don't work in it.";
const GONE: &str = "That app is no longer running. Call list_windows again.";
/// The system process that owns the frames of Store apps.
const STORE_FRAME: &str = "applicationframehost";

fn stem_of(file: &Path) -> String {
    file.file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default()
}

/// The app of a window, or why not. `own` is `std::process::id()`.
///
/// Everything Poiesis started is Poiesis, except apps it opened because the person asked
/// (`open_app`): those are the person's.
pub fn app_of(procs: &mut dyn Procs, at: Spot, own: u32) -> Result<App, String> {
    let (mut pid, window) = at;
    let mut file = procs.exe(pid).ok_or_else(|| GONE.to_string())?;
    if stem_of(&file).to_lowercase() == STORE_FRAME {
        let window = window.ok_or_else(|| WHICH_WINDOW.to_string())?;
        pid = procs.hosted_pid(window).ok_or(
            "I can't tell which app that window belongs to, because it is minimized or asleep. Ask the person to open it.",
        )?;
        file = procs.exe(pid).ok_or_else(|| GONE.to_string())?;
    }
    let mut current = pid;
    for _ in 0..64 {
        if current == own {
            return Err(OWN_WINDOW.to_string());
        }
        if super::screen::opened_for_the_person(current) {
            break;
        }
        match procs.parent(current) {
            Some(parent) => current = parent,
            None => break,
        }
    }
    let (key, name) = identity(&file, procs.script(pid).as_deref())?;
    let stem = name.to_lowercase();
    // A second copy of Poiesis is Poiesis too.
    let mine = procs.exe(own).and_then(|mine| identity(&mine, None).ok());
    if mine.is_some_and(|(_, mine)| mine.to_lowercase() == stem) {
        return Err(OWN_WINDOW.to_string());
    }
    // A script is blocked by its name without the ending, too (`terminator.py`).
    if blocked(&stem) || blocked(&stem_of(Path::new(&stem))) {
        return Err("I don't work in password managers, terminals or system tools.".to_string());
    }
    Ok(App { key, name, stem })
}

// ---- guards and consent (`CU-7`) ----

/// What the guards and questions need from the run.
pub struct Env<'a> {
    pub db: &'a Db,
    pub perms: &'a PermissionManager,
    pub sink: &'a AgentEventSink,
    pub cancel: &'a CancelFlag,
    pub conversation_id: &'a str,
    pub run_id: &'a str,
    pub call_id: &'a str,
    pub headless: bool,
    pub remote: bool,
    /// `VC-15`: voice control from a phone. A tap on yes for an app lasts until voice control is
    /// closed (`D14`), and bringing such an app forward is not asked about (`D15`).
    pub phone: bool,
    /// The person lets this chat use the desktop, as of this call.
    pub on: bool,
    /// This process.
    pub own: u32,
    /// How long to wait for a chat that has the desktop ([`PATIENCE`]).
    pub patience: Duration,
    /// `VC-9`: for a run of the voice control bar, the window in front of the person now. Working
    /// in it takes nothing from them, so it is not asked about.
    pub front: Option<u64>,
    /// `VC-9`: move the cursor in a short, fixed time.
    pub quick: bool,
}

impl Env<'_> {
    async fn ask(&self, kind: &'static str, summary: String, target: String, window: Option<WindowRef>) -> Decision {
        let id = format!("perm_{}", uuid::Uuid::new_v4());
        let rx = self.perms.open_request(&id);
        // What the button of a step's card says it does.
        let tool = [
            ("I'd like to press Delete", "press_delete"),
            ("I'd like to press Ctrl+Enter", "press_keys"),
            ("I'd like to press Cmd+Enter", "press_keys"),
            ("I'd like to press Cmd+Shift+D", "press_keys"),
            ("I'd like to press Alt+S", "press_keys"),
            ("I'd like to press Enter (", "press_keys"),
            ("I'd like to type text", "type_text"),
            ("I'd like to drag", "drag"),
        ]
        .iter()
        .find(|(opening, _)| kind == "step" && summary.starts_with(opening))
        .map(|(_, tool)| tool.to_string());
        let mut request = PermissionRequest::capability(id, kind, summary, target);
        request.tool = tool;
        request.window = window;
        self.sink.send_permission(request);
        until_cancelled(self.cancel, rx).await.and_then(|answer| answer.ok()).unwrap_or(Decision::Deny)
    }

    fn log(&self, detail: &str) {
        let _ = self.db.log_activity(Some(self.conversation_id), "desktop", detail);
    }

    fn declined(&self, what: &str, message: String) -> String {
        if self.cancel.is_cancelled() {
            return "Stopped.".to_string();
        }
        self.log(&format!("declined: {what}"));
        message
    }
}

/// The window a question is about, with its picture when that is the newest one.
fn window_of(run: &DesktopRun, at: Spot, app: &str, control: Option<&Element>) -> Option<WindowRef> {
    let shown = run.shown.as_ref().filter(|s| same(s.at, at));
    Some(WindowRef {
        app: app.to_string(),
        title: shown.map(|s| s.title.clone()).unwrap_or_default(),
        picture: shown.map(|s| s.path.to_string_lossy().into_owned()),
        width: shown.map_or(0, |s| s.width),
        height: shown.map_or(0, |s| s.height),
        mark: control.and_then(|e| e.frame).filter(|_| shown.is_some()),
    })
}

/// Would this call put characters into the control it lands on?
fn types(tool: &str, args: &Value) -> bool {
    let one = |v: &Value| v.as_str().is_some_and(|k| k.split('+').any(|part| part.trim().chars().count() == 1));
    match tool {
        "type_text" | "set_value" => true,
        "press_key" => args.get("key").is_some_and(one),
        "hotkey" => match args.get("keys") {
            Some(Value::Array(keys)) => keys.iter().any(one),
            other => other.is_some_and(one),
        },
        _ => false,
    }
}

const UNLISTED: &str = "I don't know that window. Call list_windows first.";
const UNPLACED: &str = "This app doesn't say where its controls are. Use element_token, not x and y.";

/// The checks that refuse without asking. Returns each app with its window.
fn guard(env: &Env<'_>, run: &mut DesktopRun, calls: &[(String, Value)]) -> Result<Vec<(Spot, App)>, String> {
    run.procs.refresh();
    let mut apps: Vec<(Spot, App)> = Vec::new();
    for (tool, a) in calls {
        if tool == "list_windows" {
            continue;
        }
        if token(a).is_some_and(|t| !run.elements.contains_key(t)) {
            return Err("I don't know that element. Read the window again with get_window_state.".to_string());
        }
        let spots: Vec<Spot> = [spot_of(Some(run), a), spot_by_token(run, a)].into_iter().flatten().collect();
        if spots.is_empty() {
            // A batch's last look is at the window its steps were in, which passed already.
            if tool == "get_window_state" && !apps.is_empty() && a.get("window_id").is_none() {
                continue;
            }
            return Err(WHICH_WINDOW.to_string());
        }
        // What lies under x and y can't be checked there, so nothing is done by x and y.
        let pointed = tool != "scroll" && ["x", "from_x", "to_x"].iter().any(|k| a.get(*k).is_some_and(|v| !v.is_null()));
        if pointed && spots.iter().any(|at| run.is_unplaced(*at)) {
            return Err(UNPLACED.to_string());
        }
        for at in spots {
            if apps.iter().any(|(seen, _)| *seen == at) {
                continue;
            }
            if let Some(window) = at.1 {
                match run.procs.window_pid(window).or_else(|| run.windows.get(&window).copied()) {
                    Some(owner) if owner != at.0 => {
                        return Err("That window belongs to another app. Call list_windows again.".to_string())
                    }
                    // Windows says who owns a window. Elsewhere only the driver's list does.
                    None if run.os != "windows" => return Err(UNLISTED.to_string()),
                    _ => {}
                }
            }
            let app = app_of(run.procs.as_mut(), at, env.own)?;
            run.apps.insert(at, app.clone());
            apps.push((at, app));
        }
    }
    for (tool, a) in calls {
        if types(tool, a) && run.aimed_at(a).iter().any(|e| e.is_password) {
            return Err("That is a password field. You type passwords yourself.".to_string());
        }
    }
    Ok(apps)
}

fn says_send(label: &str) -> bool {
    super::connector_gate::label_sends(label) || super::browser_step::commits(label)
}

/// A role in one form, so that `AXMenuItem` (macOS), `menu item` (Linux) and `MenuItem`
/// (Windows) are one word (`CU-15`).
fn plain(role: &str) -> String {
    let role = role.to_lowercase();
    role.strip_prefix("ax").unwrap_or(&role).chars().filter(|c| !c.is_whitespace()).collect()
}

/// Is this a control that sends, buys, removes or confirms something when it is pressed?
fn sends(e: &Element) -> bool {
    let role = plain(&e.role);
    let pressed = role.is_empty()
        || (role.contains("button") && !role.contains("radio"))
        || matches!(role.as_str(), "menuitem" | "hyperlink" | "link" | "custom" | "unknown");
    pressed && e.label.as_deref().is_some_and(says_send)
}

/// The labels of a menu path, however it was written.
fn menu_path(args: &Value) -> Vec<String> {
    match args.get("path") {
        Some(Value::Array(a)) => a.iter().filter_map(Value::as_str).map(str::to_string).collect(),
        Some(Value::String(s)) => s.split(['>', '\u{2192}']).map(|p| p.trim().to_string()).collect(),
        _ => Vec::new(),
    }
}

/// What a key press does that is asked about wherever it lands.
#[derive(Debug, PartialEq)]
enum Pressed {
    Delete,
    /// Cmd+Delete in Finder. It moves files to the Trash, whatever field it is aimed at.
    Trash,
    /// Keys that send in mail and chat apps, as it is written on the card.
    Send(&'static str),
}

/// Apps where plain Enter sends the message. The start of the program's name, as some have
/// more than one (`WhatsApp.Root`, `DiscordCanary`).
const CHAT_APPS: &[&str] = &[
    "ms-teams", "teams", "whatsapp", "slack", "discord", "telegram", "signal", "microsoft teams", "msteams", "messages",
    "element",
];

fn pressed(run: &DesktopRun, tool: &str, a: &Value) -> Option<Pressed> {
    let stem = || spot_of(Some(run), a).and_then(|at| run.apps.get(&at)).map_or("", |app| app.stem.as_str());
    let in_chat = || CHAT_APPS.iter().any(|name| stem().starts_with(name));
    // The driver types a line break as a real Enter. `set_value` presses nothing.
    if tool == "type_text" {
        let breaks = a.get("text").and_then(Value::as_str).is_some_and(|t| t.contains(['\n', '\r']));
        return (breaks && in_chat()).then_some(Pressed::Send("type text with a line break"));
    }
    if !matches!(tool, "press_key" | "hotkey") {
        return None;
    }
    let keys: Vec<String> = keys(a).to_lowercase().split('+').map(str::to_string).collect();
    let has = |any: &[&str]| keys.iter().any(|k| any.contains(&k.as_str()));
    let app = |stems: &[&str]| stems.contains(&stem());
    let ctrl = has(&["ctrl", "control"]);
    let mac = run.os == "macos";
    let cmd = mac && has(SPECIAL_KEYS);
    // A Mac keyboard's Delete key is Backspace, and the driver sends either for "delete".
    let delete = has(&["delete", "del"]) || mac && has(&["backspace"]);
    if delete && cmd && app(&["finder"]) {
        Some(Pressed::Trash)
    } else if delete || ctrl && has(&["d"]) && app(&["explorer"]) {
        // In Explorer Ctrl+D is Delete too.
        Some(Pressed::Delete)
    } else if ctrl && has(&["enter", "return"]) {
        Some(Pressed::Send("press Ctrl+Enter"))
    } else if cmd && has(&["enter", "return"]) {
        Some(Pressed::Send("press Cmd+Enter"))
    } else if has(&["enter", "return"]) && !has(&["shift"]) && in_chat() {
        // Shift+Enter is a new line there.
        Some(Pressed::Send("press Enter"))
    } else if cmd && has(&["shift"]) && has(&["d"]) && app(&["mail"]) {
        Some(Pressed::Send("press Cmd+Shift+D"))
    } else if has(&["alt", "option"]) && has(&["s"]) && app(&["outlook", "olk"]) {
        Some(Pressed::Send("press Alt+S"))
    } else {
        None
    }
}

/// Is this a control one writes in? Delete there takes away text and nothing else.
fn holds_text(e: &Element) -> bool {
    // Linux calls an editable field "text". Windows calls a caption "Text", so only the exact word counts.
    e.role == "text"
        || matches!(
            plain(&e.role).as_str(),
            "edit" | "document" | "textfield" | "textarea" | "textbox" | "searchfield" | "securetextfield" | "entry"
                | "passwordtext" | "documenttext"
        )
}

/// What a call would send or commit: what I'd do in the words of the question, the label
/// it is about, and the control.
fn sending<'a>(run: &'a DesktopRun, tool: &str, a: &Value) -> Option<(String, String, Option<&'a Element>)> {
    let shortcut = pressed(run, tool, a);
    if let Some(Pressed::Send(act)) = shortcut {
        return Some((format!("{act} (this often sends)"), String::new(), run.aimed_at(a).first().copied()));
    }
    if matches!(shortcut, Some(Pressed::Delete | Pressed::Trash)) {
        let aimed = run.aimed_at(a);
        if shortcut == Some(Pressed::Delete) && aimed.iter().any(|e| holds_text(e)) {
            return None;
        }
        let control = aimed.into_iter().find(|e| e.label.as_deref().is_some_and(|l| !l.trim().is_empty()));
        let label = control.and_then(|e| e.label.clone()).unwrap_or_default();
        let act = if label.is_empty() { "press Delete".to_string() } else { format!("press Delete on {label}") };
        return Some((act, label, control));
    }
    let press = match tool {
        "click" => "click",
        "drag" => "drag on",
        "press_key" => {
            let key = a.get("key").and_then(Value::as_str)?.rsplit('+').next()?.trim().to_lowercase();
            matches!(key.as_str(), "enter" | "return" | "space" | "").then_some("press")?
        }
        "hotkey" => {
            let keys = keys(a).to_lowercase();
            matches!(keys.rsplit('+').next()?, "enter" | "return" | "space" | "").then_some("press")?
        }
        "invoke_menu" => {
            let path = menu_path(a);
            let sends = path.iter().any(|p| says_send(p));
            let path = path.join(" > ");
            return sends.then(|| (format!("choose {path}"), path, None));
        }
        _ => return None,
    };
    let control = run.aimed_at(a).into_iter().find(|e| sends(e))?;
    let label = control.label.clone().unwrap_or_default();
    Some((format!("{press} {label}"), label, Some(control)))
}

/// `CU-12`: ask the person to turn the switch on for this chat, and turn it on when they say yes.
pub async fn ask_for_chat(env: &Env<'_>) -> Result<String, String> {
    if !env.on {
        let summary = "Let me use your desktop in this chat? I ask again before I use each app.";
        if env.ask("desktop-on", summary.to_string(), String::new(), None).await == Decision::Deny {
            return Err(env.declined(
                "use the desktop in this chat",
                "The person said no to using the desktop in this chat.".to_string(),
            ));
        }
        env.db.set_conversation_desktop_on(env.conversation_id, true).map_err(|e| e.to_string())?;
        env.sink.emit(super::AgentEvent::DesktopOn { on: true });
    }
    Ok("The person said yes. Find the window with list_windows, then work in it.".to_string())
}

/// What every desktop call and every ring starts with: the person is here, the switch is on, and
/// the desktop is this run's.
async fn take_desktop(env: &Env<'_>, run: &mut DesktopRun) -> Result<(), String> {
    if env.headless {
        return Err("Using apps on the desktop needs the person here, and this run is unattended.".to_string());
    }
    if !env.on {
        return Err("The person switched the desktop off for this chat.".to_string());
    }
    run.wait_for_turn(env).await?;
    run.conversation_id = env.conversation_id.to_string();
    Ok(())
}

/// Whether the person said yes to this app already, for a chat.
pub fn has_yes(db: &Db, perms: &PermissionManager, chat: &str, key: &str, phone: bool, remote: bool) -> bool {
    if phone {
        perms.chat_app_allowed(chat, key)
    } else {
        !remote && (db.has_capability_grant("desktop-app", key).unwrap_or(false) || perms.chat_app_allowed(chat, key))
    }
}

/// The app (D4). A turn sent from outside asks every time (`REM-4`). The phone's voice control
/// asks once for each app in its session: what was said "always" here does not count there.
async fn consent(env: &Env<'_>, run: &mut DesktopRun, apps: &[(Spot, App)]) -> Result<(), String> {
    let mut asked: HashSet<&str> = HashSet::new();
    for (at, app) in apps {
        let allowed = has_yes(env.db, env.perms, env.conversation_id, &app.key, env.phone, env.remote);
        if allowed || !asked.insert(&app.key) {
            continue;
        }
        let summary = format!("I'd like to use {}: look at its window, and click and type in it.", app.name);
        let window = window_of(run, *at, &app.name, None);
        match env.ask("desktop", summary, app.name.clone(), window).await {
            Decision::Chat => env.perms.add_chat_app(env.conversation_id, &app.key),
            Decision::Forever => {
                let _ = env.db.add_capability_grant("desktop-app", &app.key);
                env.perms.add_chat_app(env.conversation_id, &app.key);
            }
            Decision::Once => {}
            Decision::Deny => {
                return Err(env.declined(
                    &format!("use {}", app.name),
                    format!("The person said no to using {}.", app.name),
                ))
            }
        }
    }
    Ok(())
}

/// Every guard and question before a call reaches the driver. Returns the call as it is to
/// be sent, and the apps it is about.
pub async fn admit(
    env: &Env<'_>,
    run: &mut DesktopRun,
    name: &str,
    args: &Value,
) -> Result<(Value, Vec<(Spot, App)>), String> {
    take_desktop(env, run).await?;
    let checked = prepare(name, &run.by_token(name, args)).and_then(|(sent, calls)| {
        let apps = guard(env, run, &calls)?;
        Ok((sent, calls, apps))
    });
    let (sent, calls, apps) = checked.inspect_err(|e| env.log(&format!("refused: {e}")))?;

    consent(env, run, &apps).await?;

    let app_for = |run: &DesktopRun, a: &Value| {
        let at = spot_of(Some(run), a)?;
        apps.iter().find(|(seen, _)| *seen == at).map(|(at, app)| (*at, app.name.clone()))
    };
    // Bringing a window to the front, asked once for each app in the call, or once for the run
    // when the person says so. The driver always fronts a window to pick from its menu, whatever the mode.
    let mut fronted: HashSet<String> = HashSet::new();
    for (tool, a) in &calls {
        let fronts = tool == "invoke_menu"
            || a.get("delivery_mode").is_some_and(|m| !m.is_null() && !word_is(Some(m), "background"));
        if !fronts {
            continue;
        }
        // `D15`: every app of this call has its yes by now.
        if env.phone && app_for(run, a).is_some() {
            continue;
        }
        let (at, app) = app_for(run, a).unwrap_or(((0, None), "the app".to_string()));
        // It is in front already, so nothing is brought anywhere.
        if env.front.is_some() && env.front == at.1 {
            continue;
        }
        if !fronted.insert(app.clone()) || (!env.remote && run.fronted.contains(&app)) {
            continue;
        }
        let summary = format!(
            "{app} doesn't take this in the background. I'd like to bring it to the front for a moment, then put your window back."
        );
        let window = window_of(run, at, &app, run.aimed_at(a).first().copied());
        match env.ask("takeover", summary, app.clone(), window).await {
            Decision::Deny => {
                return Err(env.declined(
                    &format!("bring {app} to the front"),
                    format!("The person said no to bringing {app} to the front."),
                ))
            }
            Decision::Chat | Decision::Forever => {
                run.fronted.insert(app);
            }
            Decision::Once => {}
        }
    }

    // Something that looks like a send. Nothing is remembered.
    for (tool, a) in &calls {
        let Some((act, label, control)) = sending(run, tool, a) else { continue };
        let (at, app) = app_for(run, a).unwrap_or(((0, None), "the app".to_string()));
        let window = window_of(run, at, &app, control);
        if env.ask("step", format!("I'd like to {act} in {app}."), label, window).await == Decision::Deny {
            return Err(env.declined(&format!("{act} in {app}"), format!("The person said no. I may not {act}.")));
        }
    }
    Ok((sent, apps))
}

// ---- what is sent and what comes back (`CU-8`) ----

/// The long edge of a picture. `views` shrinks anything wider before it is sent, and clicks
/// are in the pixels of the picture the model saw, so the driver must not make a larger one.
const MAX_DIMENSION: u64 = 1280;

/// The arguments as they are sent.
pub fn shape(name: &str, args: &Value, tools: &[McpTool], sees: bool) -> Value {
    let mut out = if args.is_object() { args.clone() } else { json!({}) };
    let has_session = tools
        .iter()
        .find(|t| t.name == name)
        .is_some_and(|t| t.input_schema.pointer("/properties/session").is_some());
    if has_session {
        out["session"] = SESSION.into();
    }
    // A read in the driver's own format lists no elements, and the guards need them. Only the
    // text goes to the model, so it costs the model nothing.
    let read = |o: &mut Value| {
        o["tree_format"] = "both".into();
        if !sees {
            o["include_screenshot"] = false.into();
        } else if !o.get("max_image_dimension").and_then(Value::as_u64).is_some_and(|d| (1..=MAX_DIMENSION).contains(&d)) {
            o["max_image_dimension"] = MAX_DIMENSION.into();
        }
    };
    let shot = |o: &Value| match o.get("include_screenshot") {
        Some(Value::String(s)) => s.trim().parse().ok(),
        other => other.and_then(Value::as_bool),
    };
    // Clicks at x and y are checked against the newest picture, so a picture comes with the
    // place of every control and not only of those that changed.
    match name {
        "get_window_state" => {
            read(&mut out);
            if shot(&out) != Some(false) {
                out.as_object_mut().map(|o| o.remove("since"));
            }
        }
        // A batch's last look takes no picture unless it is asked to. Null is a full read.
        "run_steps" if out.get("observe").is_some_and(Value::is_object) => {
            let observe = &mut out["observe"];
            read(observe);
            if shot(observe) == Some(true) {
                observe["since"] = Value::Null;
            }
        }
        "verify_state" if !sees => out["include_screenshot"] = false.into(),
        _ => {}
    }
    // Some systems' tools lack an option others have, and the driver refuses what a tool does
    // not name. The guards have run by now.
    drop_unnamed(name, &mut out, tools);
    for step in out.get_mut("steps").and_then(Value::as_array_mut).into_iter().flatten() {
        let tool = step.get("tool").and_then(Value::as_str).map(str::to_string);
        if let (Some(tool), Some(args)) = (tool, step.get_mut("args")) {
            drop_unnamed(&tool, args, tools);
        }
    }
    out
}

/// The options that differ by system.
const BY_SYSTEM: &[&str] = &["delivery_mode", "action", "ui_tree_revision"];

/// Take out those of [`BY_SYSTEM`] that the tool's schema, when it is known, does not name.
fn drop_unnamed(tool: &str, args: &mut Value, tools: &[McpTool]) {
    let schema = tools.iter().find(|t| t.name == tool).and_then(|t| t.input_schema.get("properties")?.as_object());
    if let (Some(schema), Some(args)) = (schema, args.as_object_mut()) {
        args.retain(|key, _| !BY_SYSTEM.contains(&key.as_str()) || schema.contains_key(key));
    }
}

fn frame(v: &Value) -> Option<Rect> {
    let n = |keys: [&str; 2]| {
        let v = keys.iter().find_map(|k| v.get(*k))?;
        v.as_f64().map(|f| f.max(0.0).round() as u32)
    };
    Some(Rect { x: n(["x", "x"])?, y: n(["y", "y"])?, w: n(["w", "width"])?, h: n(["h", "height"])? })
}

/// As [`frame`], for a place on the screen, which may be left of or above the main monitor.
fn screen_rect(v: &Value) -> Option<ScreenRect> {
    let n = |keys: [&str; 2]| Some(keys.iter().find_map(|k| v.get(*k))?.as_f64()?.round() as i32);
    Some(ScreenRect { x: n(["x", "x"])?, y: n(["y", "y"])?, w: n(["w", "width"])?, h: n(["h", "height"])? })
}

/// Words a password field is labelled with, in the languages most likely met.
const PASSWORD_WORDS: &[&str] = &[
    "password", "passwort", "kennwort", "passphrase", "passcode", "contraseña", "mot de passe", "senha", "wachtwoord",
    "hasło", "пароль", "密码", "パスワード",
];

/// Whether a field's label says it takes a password. GTK 4 on Linux gives such a field no mark
/// at all (`CU-T3`), so its label is all there is.
fn names_a_password(label: &str) -> bool {
    let label = label.to_lowercase();
    PASSWORD_WORDS.iter().any(|w| label.contains(w))
        || label.split(|c: char| !c.is_alphanumeric()).any(|w| w == "pin" || w == "secret")
}

/// GTK 4 puts every control at the window's corner. Such places say nothing, and are dropped.
fn note_places(run: &mut DesktopRun, state: &serde_json::Map<String, Value>, at: Option<Spot>) {
    let (Some((_, Some(window))), Some(all)) = (at, state.get("elements").and_then(Value::as_array)) else { return };
    let places: Vec<Rect> = all.iter().filter_map(|e| e.get("screenshot_frame").and_then(frame)).collect();
    if places.iter().any(|p| p.x > 0 || p.y > 0) {
        run.unplaced.remove(&window);
    } else if places.len() > 1 {
        run.unplaced.insert(window);
    }
}

/// Learn every element and app named anywhere in the structured answer.
fn learn(run: &mut DesktopRun, v: &Value, at: Option<Spot>) {
    match v {
        Value::Array(items) => items.iter().for_each(|i| learn(run, i, at)),
        Value::Object(o) => {
            if let Some((pid, Some(window))) = named(v) {
                run.windows.insert(window, pid);
            }
            let at = named(v).or(at);
            if run.os == "linux" {
                note_places(run, o, at);
            }
            if let (Some((pid, _)), Some(name)) = (at, o.get("app_name").and_then(Value::as_str)) {
                let name = stem_of(Path::new(name));
                if name.to_lowercase() != STORE_FRAME {
                    run.names.insert(pid, name);
                }
            }
            // An action's answer may repeat a token without saying what it is.
            if let (Some(t), Some(role)) =
                (o.get("element_token").and_then(Value::as_str), o.get("role").and_then(Value::as_str))
            {
                // Only the Windows driver says `is_password`. macOS and Linux say it in the role.
                let secret = |key: &str| {
                    o.get(key)
                        .and_then(Value::as_str)
                        .is_some_and(|r| matches!(plain(r).as_str(), "securetextfield" | "passwordtext"))
                };
                let mut element = Element {
                    label: o.get("label").and_then(Value::as_str).map(str::to_string),
                    role: role.to_string(),
                    is_password: o.get("is_password").and_then(Value::as_bool) == Some(true)
                        || secret("role")
                        || secret("subrole"),
                    frame: o.get("screenshot_frame").and_then(frame),
                    screen: o.get("frame").and_then(screen_rect),
                    pid: at.map(|(pid, _)| pid),
                    window: at.and_then(|(_, window)| window),
                };
                if element.window.is_some_and(|w| run.unplaced.contains(&w)) {
                    element.frame = None;
                    element.screen = None;
                }
                if run.os == "linux" && holds_text(&element) && element.label.as_deref().is_some_and(names_a_password) {
                    element.is_password = true;
                }
                run.elements.insert(t.to_string(), element);
            }
            o.values().for_each(|i| learn(run, i, at));
        }
        _ => {}
    }
}

/// The read in an answer: a batch keeps its own inside `observation`.
fn state_of(structured: &Value) -> &Value {
    structured.pointer("/observation/state").unwrap_or(structured)
}

/// What a password field holds is not for me to read, and GTK 4 hands it over in clear text.
fn hide_secrets(run: &DesktopRun, v: &Value, text: &mut String) {
    match v {
        Value::Array(items) => items.iter().for_each(|i| hide_secrets(run, i, text)),
        Value::Object(o) => {
            let secret = o.get("element_token").and_then(Value::as_str).and_then(|t| run.elements.get(t));
            if let (true, Some(value)) = (secret.is_some_and(|e| e.is_password), o.get("value").and_then(Value::as_str)) {
                if value.chars().count() >= 3 {
                    *text = text.replace(value, "(hidden)");
                } else if !value.is_empty() {
                    *text = text.replace(&format!("value=\"{value}\""), "value=\"(hidden)\"");
                }
            }
            o.values().for_each(|i| hide_secrets(run, i, text));
        }
        _ => {}
    }
}

/// Take in an answer: remember its elements and give its text, with the snapshot id on
/// top when the driver's text leaves it out. `narrow` says the read was filtered.
pub fn take_in(run: &mut DesktopRun, reply: &McpReply, at: Option<Spot>, narrow: bool) -> String {
    let mut text = read_in(run, reply, at, narrow);
    if let Some(structured) = &reply.structured {
        hide_secrets(run, structured, &mut text);
    }
    text
}

fn read_in(run: &mut DesktopRun, reply: &McpReply, at: Option<Spot>, narrow: bool) -> String {
    let Some(structured) = &reply.structured else { return reply.text.clone() };
    learn(run, structured, at);
    let state = state_of(structured);
    let Some(id) = state.get("snapshot_id").and_then(Value::as_str) else { return reply.text.clone() };
    keep_unchanged(run, state, id);
    let pictured = state
        .get("elements")
        .and_then(Value::as_array)
        .is_some_and(|all| all.iter().any(|e| e.get("screenshot_frame").is_some()));
    if let (true, Some((_, Some(window)))) = (pictured, named(state).or(at)) {
        let reads = run.pictured.entry(window).or_default();
        if !narrow {
            reads.clear();
        }
        reads.push(id.to_string());
    }
    if reply.text.contains("snapshot_id=") {
        return reply.text.clone();
    }
    format!("snapshot_id={id}  (element_token is \"{id}:N\" for row [N])\n{}", reply.text)
}

/// A read of what changed lists only those rows; the others keep their number under the new
/// snapshot. When rows moved, none is taken over: an unknown row is refused and read again.
fn keep_unchanged(run: &mut DesktopRun, state: &Value, id: &str) {
    let word = |key: &str| state.get(key).and_then(Value::as_str);
    let (Some("diff" | "no_change"), Some(before), Some(diff)) = (word("since_status"), word("since"), word("tree_diff"))
    else {
        return;
    };
    if diff.contains("reindexed") {
        return;
    }
    let kept: Vec<(String, Element)> = run
        .elements
        .iter()
        .filter_map(|(token, e)| Some((format!("{id}:{}", token.strip_prefix(before)?.strip_prefix(':')?), e.clone())))
        .collect();
    for (token, e) in kept {
        run.elements.entry(token).or_insert(e);
    }
}

/// Keep a new picture, and no more than the newest three of this run.
fn keep_picture(run: &mut DesktopRun, path: PathBuf) {
    run.pictures.push(path);
    while run.pictures.len() > 3 {
        let _ = std::fs::remove_file(run.pictures.remove(0));
    }
}

/// One desktop call, from the guards to the answer. The picture, if the model is to see
/// one, is returned beside the text.
#[allow(clippy::too_many_arguments)]
pub async fn call(
    env: &Env<'_>,
    run: &mut DesktopRun,
    pool: &McpPool,
    runtimes: &Path,
    data_dir: &Path,
    name: &str,
    args: &Value,
    sees: bool,
) -> Result<(String, Option<PathBuf>), String> {
    let (sent, apps) = admit(env, run, name, args).await?;
    let shaped = shape(name, &sent, &cached_tools(env.db), sees);

    end_kept_unless(pool).await;
    let mut pool = pool.lock().await;
    match until_cancelled(env.cancel, ensure_driver(&mut pool, env.db, runtimes)).await {
        Some(started) => started?,
        None => return Err("Stopped.".to_string()),
    }
    let client = pool.get_mut(ID).expect("just started");
    if !run.started {
        let mut opening = json!({ "session": SESSION });
        if env.quick {
            // The cursor is still seen, and each click is at least 0.4 s sooner.
            opening["cursor_motion"] = json!({ "timing": "fixed", "glide_duration_ms": 200 });
        }
        let session = client.call_tool_full("start_session", opening);
        match until_cancelled(env.cancel, tokio::time::timeout(TIMEOUT, session)).await {
            None => {
                pool.remove(ID);
                return Err("Stopped.".to_string());
            }
            Some(Err(_)) => {
                pool.remove(ID);
                return Err("The desktop driver did not answer within a minute. I stopped it.".to_string());
            }
            // Only the cursor's label is lost.
            Some(Ok(Err(e))) => eprintln!("desktop: start_session failed: {e}"),
            Some(Ok(Ok(_))) => {}
        }
        run.started = true;
    }
    let client = pool.get_mut(ID).expect("just started");
    let answer = until_cancelled(env.cancel, tokio::time::timeout(limit(name), client.call_tool_full(name, shaped.clone()))).await;
    let reply = match answer {
        Some(Ok(Ok(reply))) => reply,
        failed => {
            // The driver may be gone or stuck; the next call starts a new one.
            pool.remove(ID);
            run.driver_gone();
            return Err(match failed {
                None => "Stopped.".to_string(),
                Some(Ok(Err(e))) => format!("The desktop driver failed: {e}"),
                _ => "The desktop driver did not answer in time. I stopped it. The action may or may not have \
                      happened: look at the window again before you try again."
                    .to_string(),
            });
        }
    };
    drop(pool);

    // What the step line says, read before the answer changes what is known.
    let (verb, target) = words(Some(run), name, args, sees);
    let state = reply.structured.as_ref().map(state_of);
    // A batch may look at another window than the one it acted in.
    let at = match apps.first() {
        Some((first, _)) => state.and_then(named).or(Some(*first)),
        None => None,
    };
    let narrow = shaped.get("query").or(shaped.pointer("/observe/query")).is_some();
    if name == "list_windows" && !reply.is_error {
        run.forget_windows(&shaped);
    }
    let mut text = take_in(run, &reply, at, narrow);
    let app_name = apps
        .iter()
        .find(|(seen, _)| at.is_some_and(|at| same(*seen, at)))
        .or(apps.first())
        .map_or_else(|| "Desktop".to_string(), |(_, a)| a.name.clone());

    let mut view = None;
    if let (Some(image), true, Some(at)) = (reply.images.last(), sees, at) {
        match super::views::save_image(&data_dir.join("screenshots"), image) {
            Ok(path) => {
                keep_picture(run, path.clone());
                let size = |key: &str| {
                    state.and_then(|s| s.get(key)).and_then(Value::as_u64).unwrap_or(0) as u32
                };
                run.shown = Some(Shown {
                    path: path.clone(),
                    at,
                    app: app_name.clone(),
                    title: state
                        .and_then(|s| s.get("window_title"))
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .to_string(),
                    width: size("screenshot_width"),
                    height: size("screenshot_height"),
                });
                view = Some(path);
                super::toolsets::flag_outside(
                    env.sink,
                    env.conversation_id,
                    env.call_id,
                    &format!("the {app_name} window"),
                    "",
                    0,
                );
            }
            Err(e) => text.push_str(&format!("\n(The picture could not be kept: {e}.)")),
        }
    }

    let text = super::toolsets::mark_untrusted_for(
        env.db,
        env.sink,
        env.conversation_id,
        env.call_id,
        &format!("{app_name} window"),
        &text,
    );
    if let Some(at) = at {
        show(env, run, at, &app_name, state, format!("{verb} {target}"), sees);
    }
    if reply.is_error {
        // The one refusal a caller acts on by itself (`VC-10`). It is not always in the words.
        let code = reply.structured.as_ref().and_then(|s| s.get("code")).and_then(Value::as_str);
        return Err(match code.filter(|c| *c == BACKGROUND_UNAVAILABLE && !text.contains(c)) {
            Some(code) => format!("{text}\n({code})"),
            None => text,
        });
    }
    env.log(&format!("did: {verb} {target}"));
    Ok((text, view))
}

// ---- showing instead of doing (`VC-12`) ----

/// "Show me how". Only a run of voice control has it.
pub const POINT_TOOL: &str = "point_out";
/// So many rings at once, at most.
const MAX_RINGS: usize = 3;

pub fn point_spec() -> Value {
    json!({
        "type": "function",
        "function": {
            "name": POINT_TOOL,
            "description": "Draw a ring around a control on the user's screen, to show them where it is. Use it when they ask how or where. It does not click.",
            "parameters": {
                "type": "object",
                "properties": {
                    "items": {
                        "type": "array",
                        "maxItems": MAX_RINGS,
                        "description": "The controls, in the order the person uses them.",
                        "items": {
                            "type": "object",
                            "properties": {
                                "element_token": { "type": "string", "description": "From get_window_state." },
                                "label": { "type": "string", "description": "A few words shown beside the ring." }
                            },
                            "required": ["element_token", "label"]
                        }
                    }
                },
                "required": ["items"]
            }
        }
    })
}

fn items(args: &Value) -> impl Iterator<Item = &Value> {
    args.get("items").and_then(Value::as_array).into_iter().flatten()
}

fn labelled(item: &Value) -> Option<String> {
    let label = item.get("label").and_then(Value::as_str)?.trim();
    (!label.is_empty()).then(|| crate::media::ellipsize(label, 40))
}

/// What the step line says is shown.
pub fn pointed(args: &Value) -> String {
    let names: Vec<String> = items(args).filter_map(labelled).collect();
    if names.is_empty() {
        "where it is".to_string()
    } else {
        names.join(", ")
    }
}

/// A place on the screen, in the driver's screen pixels. Signed: a monitor to the left of the main
/// one has negative places.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ScreenRect {
    pub x: i32,
    pub y: i32,
    pub w: i32,
    pub h: i32,
}

/// One control to show.
#[derive(Debug, Clone)]
pub struct Ring {
    pub label: String,
    /// The window it is in.
    pub at: Spot,
    token: String,
    /// `None` when its app does not say where it is.
    pub screen: Option<ScreenRect>,
}

/// A ring on the newest picture, in parts of it (0 to 1). A phone draws these (`VC-16`).
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Spotted {
    pub label: String,
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

/// The checks of a click, without the click: each control is one I read, and its app may be used.
/// Nothing is sent to the app, so nothing is asked about a send or about coming forward.
pub async fn aim(env: &Env<'_>, run: &mut DesktopRun, args: &Value) -> Result<Vec<Ring>, String> {
    take_desktop(env, run).await?;
    let mut tokens = Vec::new();
    for item in items(args) {
        let token = token(item).ok_or("Name each control by its element_token from get_window_state.")?;
        tokens.push((token.to_string(), labelled(item)));
    }
    if tokens.is_empty() || tokens.len() > MAX_RINGS {
        return Err(format!("Give one to {MAX_RINGS} controls."));
    }
    let calls: Vec<(String, Value)> =
        tokens.iter().map(|(token, _)| ("click".to_string(), json!({ "element_token": token }))).collect();
    let apps = guard(env, run, &calls).inspect_err(|e| env.log(&format!("refused: {e}")))?;
    consent(env, run, &apps).await?;
    let rings: Vec<Ring> = tokens
        .into_iter()
        .filter_map(|(token, label)| {
            let e = run.elements.get(&token)?;
            let label = label.or_else(|| e.label.clone()).unwrap_or_default();
            Some(Ring { label, at: (e.pid?, e.window), screen: e.screen, token })
        })
        .collect();
    env.log(&format!("showed: {}", pointed(args)));
    Ok(rings)
}

/// Where the rings are on the newest picture. One that is not on it is left out.
pub fn on_picture(run: &DesktopRun, rings: &[Ring]) -> Vec<Spotted> {
    let Some(shown) = run.shown.as_ref().filter(|s| s.width > 0 && s.height > 0) else { return Vec::new() };
    let (width, height) = (f64::from(shown.width), f64::from(shown.height));
    let read = |token: &str| token.split(':').next().unwrap_or_default().to_string();
    rings
        .iter()
        .filter(|ring| same(ring.at, shown.at))
        .filter_map(|ring| {
            // The newest read of the control at that place, else the read the model named.
            let newest = run
                .elements
                .iter()
                .filter(|(_, e)| e.window == ring.at.1 && ring.screen.is_some() && e.screen == ring.screen)
                .filter(|(_, e)| e.frame.is_some())
                .max_by_key(|(token, _)| read(token))
                .map(|(_, e)| e);
            let f = newest.or_else(|| run.elements.get(&ring.token))?.frame?;
            let part = |n: u32, of: f64| (f64::from(n) / of).min(1.0);
            Some(Spotted {
                label: ring.label.clone(),
                x: part(f.x, width),
                y: part(f.y, height),
                w: part(f.w, width),
                h: part(f.h, height),
            })
        })
        .collect()
}

/// "Show me how", from a turn or from the live model: a ring on this screen, or for a phone on
/// its picture of the window. Says what was drawn.
pub async fn show_where(
    env: &Env<'_>,
    run: &mut DesktopRun,
    screen: &crate::voice_control::Screen,
    pool: &McpPool,
    runtimes: &Path,
    data_dir: &Path,
    args: &Value,
) -> Result<String, String> {
    let rings = aim(env, run, args).await?;
    let shown = if env.phone {
        let mut spots = on_picture(run, &rings);
        // A model that can't see has no picture of the window yet, so one is taken for the phone.
        if let (true, Some((pid, window))) = (spots.len() < rings.len(), rings.first().map(|r| r.at)) {
            let look = json!({ "pid": pid, "window_id": window });
            call(env, run, pool, runtimes, data_dir, "get_window_state", &look, true).await?;
            spots = on_picture(run, &rings);
        }
        if spots.is_empty() {
            return Err("I can't mark it on the picture. Tell them where it is in words.".to_string());
        }
        let count = spots.len();
        env.sink.emit(super::AgentEvent::Point { items: spots });
        count
    } else {
        // A window must not be built on an async thread.
        let (screen, rings) = (screen.clone(), rings.clone());
        tauri::async_runtime::spawn_blocking(move || screen.point(&rings)).await.map_err(|e| e.to_string())??
    };
    let of = if shown < rings.len() { format!(" of {}", rings.len()) } else { String::new() };
    Ok(format!("I drew {shown}{of} ring(s). Nothing was clicked. Tell them in one short sentence."))
}

// ---- the panel (`CU-UI-4`) ----

#[derive(Debug, Clone, Serialize)]
pub struct DesktopPanelState {
    pub app: String,
    pub title: String,
    /// The newest picture. Only a seeing model's calls take one, so a blind model's panel has none.
    pub picture: Option<String>,
    pub trail: Vec<String>,
    pub live: bool,
    /// The model reads the window's controls; it is shown no pictures.
    pub reading: bool,
    /// The window's id, for a phone that wants another look (`VC-16`).
    #[serde(skip)]
    pub window: Option<u64>,
}

/// Per conversation, in memory. After a restart the driver is gone, so there is nothing to show.
static PANELS: Mutex<Option<HashMap<String, DesktopPanelState>>> = Mutex::new(None);

pub fn panel_of(conversation_id: &str) -> Option<DesktopPanelState> {
    PANELS.lock().unwrap_or_else(|e| e.into_inner()).as_ref()?.get(conversation_id).cloned()
}

pub fn publish(sink: &AgentEventSink, conversation_id: &str, state: DesktopPanelState) {
    PANELS
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get_or_insert_with(HashMap::new)
        .insert(conversation_id.to_string(), state.clone());
    sink.desktop(state);
}

/// The ids of the windows on the screen, the front one first, without Poiesis's own. `None` where
/// nothing is done with them: only Windows tells which app a window id belongs to.
pub async fn windows_now() -> Option<Vec<u64>> {
    if !cfg!(windows) {
        return None;
    }
    let list = || xcap::Window::all().ok().map(|all| all.iter().filter_map(|w| w.id().ok().map(u64::from)).collect());
    tauri::async_runtime::spawn_blocking(list).await.ok().flatten()
}

/// The first window that was not there before.
fn newcomer(before: &[u64], now: &[u64]) -> Option<u64> {
    now.iter().copied().find(|w| !before.contains(w))
}

/// `open_app` opened an app in this chat: what comes next is about it, and not about the window I
/// worked in before. An app that was open already shows no new window; then no window is
/// remembered, and the one in front counts.
pub async fn follow_opened(sink: &AgentEventSink, conversation_id: &str, app: &str, before: Option<Vec<u64>>) {
    let mut window = None;
    if let Some(before) = before {
        let until = std::time::Instant::now() + Duration::from_secs(3);
        while window.is_none() && std::time::Instant::now() < until {
            tokio::time::sleep(Duration::from_millis(100)).await;
            window = windows_now().await.and_then(|now| newcomer(&before, &now));
        }
    }
    opened(sink, conversation_id, app, window);
}

/// The panel moves on to an app that was just opened. I have not looked at it, so there is no picture.
fn opened(sink: &AgentEventSink, conversation_id: &str, app: &str, window: Option<u64>) {
    let before = panel_of(conversation_id);
    let (live, reading) = before.as_ref().map_or((false, false), |p| (p.live, p.reading));
    let trail = before.map(|p| p.trail).unwrap_or_default();
    let state = DesktopPanelState { app: app.to_string(), title: String::new(), picture: None, trail, live, reading, window };
    publish(sink, conversation_id, state);
}

/// Publish what the last call did.
fn show(env: &Env<'_>, run: &DesktopRun, at: Spot, app: &str, state: Option<&Value>, line: String, sees: bool) {
    let before = panel_of(env.conversation_id);
    let last = before.as_ref().filter(|s| s.app == app);
    let shown = run.shown.as_ref().filter(|s| same(s.at, at));
    let title = state
        .and_then(|s| s.get("window_title"))
        .and_then(Value::as_str)
        .map(str::to_string)
        .or_else(|| shown.map(|s| s.title.clone()))
        .or_else(|| last.map(|s| s.title.clone()))
        .unwrap_or_default();
    let picture = shown
        .map(|s| s.path.to_string_lossy().into_owned())
        .or_else(|| last.and_then(|s| s.picture.clone()));
    let mut trail = before.as_ref().map(|s| s.trail.clone()).unwrap_or_default();
    trail.push(line);
    let cut = trail.len().saturating_sub(12);
    trail.drain(..cut);
    publish(
        env.sink,
        env.conversation_id,
        DesktopPanelState { app: app.to_string(), title, picture, trail, live: true, reading: !sees, window: at.1 },
    );
}

// ---- step words (`CU-10`) ----

fn keys(args: &Value) -> String {
    let list = |field: &str| -> Vec<String> {
        match args.get(field) {
            Some(Value::String(s)) => s.split('+').map(str::to_string).collect(),
            Some(Value::Array(a)) => a.iter().filter_map(Value::as_str).map(str::to_string).collect(),
            _ => Vec::new(),
        }
    };
    let mut parts = list("modifiers");
    parts.extend(list("key"));
    parts.extend(list("keys"));
    parts
        .iter()
        .map(|p| {
            let p = p.trim();
            let mut chars = p.chars();
            chars.next().map(|c| c.to_uppercase().chain(chars).collect::<String>()).unwrap_or_default()
        })
        .filter(|p| !p.is_empty())
        .collect::<Vec<_>>()
        .join("+")
}

/// (verb, target) for the step line.
pub fn words(run: Option<&DesktopRun>, name: &str, args: &Value, sees: bool) -> (String, String) {
    let calls = prepare(name, args).map(|(_, calls)| calls).unwrap_or_default();
    let at = spot_of(run, args).or_else(|| calls.iter().find_map(|(_, a)| spot_of(run, a)));
    let app = run.and_then(|r| r.app_name(at)).unwrap_or("the app").to_string();
    let label = run
        .and_then(|r| r.elements.get(token(args)?))
        .and_then(|e| e.label.as_deref())
        .filter(|l| !l.trim().is_empty())
        .map(|l| format!("\u{201c}{}\u{201d}", crate::media::ellipsize(l, 40)));
    let in_app = || label.as_ref().map(|l| format!("{l} in {app}"));
    let (verb, target) = match name {
        "list_windows" => (
            "looked for",
            args.get("app").and_then(Value::as_str).unwrap_or("open windows").to_string(),
        ),
        "get_window_state" => (if sees { "looked at" } else { "read" }, app.clone()),
        "verify_state" => ("checked", app.clone()),
        "click" => {
            let verb = if word_is(args.get("button"), "right") {
                "right-clicked"
            } else if args.get("count").and_then(Value::as_u64) == Some(2) {
                "double-clicked"
            } else {
                "clicked"
            };
            (verb, in_app().unwrap_or_else(|| format!("in {app}")))
        }
        "type_text" => ("typed into", in_app().unwrap_or_else(|| app.clone())),
        "press_key" | "hotkey" => ("pressed", format!("{} in {app}", keys(args))),
        "set_value" => ("filled in", in_app().unwrap_or_else(|| app.clone())),
        "scroll" => ("scrolled", app.clone()),
        "invoke_menu" => {
            let path = menu_path(args);
            let path = if path.is_empty() { "a menu item".to_string() } else { path.join(" > ") };
            ("chose", format!("{path} in {app}"))
        }
        "run_steps" => ("worked in", app.clone()),
        other => ("used", format!("{other} in {app}")),
    };
    (verb.to_string(), target)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent::run::tests_support::{fake_driver, recording_sink};

    const OWN: u32 = 100;

    /// pid -> (program, parent).
    struct Fake(HashMap<u32, (&'static str, Option<u32>)>);

    impl Procs for Fake {
        fn refresh(&mut self) {}
        fn exe(&mut self, pid: u32) -> Option<PathBuf> {
            self.0.get(&pid).map(|p| PathBuf::from(p.0))
        }
        fn parent(&mut self, pid: u32) -> Option<u32> {
            self.0.get(&pid)?.1
        }
        fn script(&mut self, pid: u32) -> Option<String> {
            (pid == 6).then(|| "/usr/lib/bitwarden/app.asar".to_string())
        }
        fn window_pid(&mut self, window_id: u64) -> Option<u32> {
            match window_id {
                999 => Some(OWN),
                20..=22 => Some(10),
                _ => None,
            }
        }
        fn hosted_pid(&mut self, window_id: u64) -> Option<u32> {
            match window_id {
                20 => Some(12),
                21 => Some(13),
                _ => None,
            }
        }
    }

    fn procs() -> Box<Fake> {
        Box::new(Fake(HashMap::from([
            (OWN, ("C:/p/Poiesis.exe", None)),
            (101, ("C:/w/msedgewebview2.exe", Some(OWN))),
            (7, ("C:/w/Notepad.exe", Some(1))),
            (8, ("C:/w/cmd.exe", None)),
            (9, ("C:/w/KeePassXC.exe", None)),
            (10, ("C:/w/ApplicationFrameHost.exe", None)),
            (11, ("C:/old/poiesis.exe", None)),
            (12, ("C:/w/SystemSettings.exe", None)),
            (13, ("C:/w/CalculatorApp.exe", None)),
        ])))
    }

    struct Fixture {
        db: Db,
        perms: PermissionManager,
        sink: AgentEventSink,
        seen: std::sync::Arc<Mutex<Vec<Value>>>,
        cancel: CancelFlag,
    }

    impl Fixture {
        fn new() -> Self {
            let (sink, seen) = recording_sink();
            Self { db: Db::open_in_memory().unwrap(), perms: PermissionManager::new(), sink, seen, cancel: CancelFlag::new() }
        }

        fn env<'a>(&'a self, conversation_id: &'a str, run_id: &'a str) -> Env<'a> {
            Env {
                db: &self.db,
                perms: &self.perms,
                sink: &self.sink,
                cancel: &self.cancel,
                conversation_id,
                run_id,
                call_id: "call-1",
                headless: false,
                remote: false,
                phone: false,
                on: true,
                own: OWN,
                patience: Duration::from_millis(50),
                front: None,
                quick: false,
            }
        }

        /// Answer the next question that is asked, and say what it was.
        async fn answer(&self, decision: Decision) -> Value {
            loop {
                let asked = self.seen.lock().unwrap().iter().find_map(|e| {
                    let id = e["request"]["id"].as_str()?;
                    self.perms.is_pending(id).then(|| e["request"].clone())
                });
                if let Some(request) = asked {
                    self.perms.resolve(request["id"].as_str().unwrap(), decision);
                    return request;
                }
                tokio::task::yield_now().await;
            }
        }

        fn asked(&self) -> usize {
            self.seen.lock().unwrap().iter().filter(|e| e["type"] == "permission").count()
        }
    }

    /// A run under Windows rules, so a test means the same on every system it runs on.
    fn run_with(procs: Box<Fake>) -> DesktopRun {
        let mut run = DesktopRun::default();
        run.procs = procs;
        run.os = "windows";
        run
    }

    fn run_on(os: &'static str) -> DesktopRun {
        let mut run = run_with(procs());
        run.os = os;
        run
    }

    /// `VC-12`: what a read of a window with one button says, as `learn` takes it in.
    fn learned(run: &mut DesktopRun, snapshot: &str, label: &str) {
        let state = json!({
            "pid": 7, "window_id": 3, "snapshot_id": snapshot,
            "elements": [{
                "element_token": format!("{snapshot}:1"), "role": "Button", "label": label,
                "frame": { "x": -1800.0, "y": 100.0, "w": 60.0, "h": 30.0 },
                "screenshot_frame": { "x": 400.0, "y": 150.0, "w": 80.0, "h": 30.0 }
            }]
        });
        learn(run, &state, None);
    }

    fn element(label: &str, is_password: bool, pid: u32) -> Element {
        let role = "button".into();
        Element { label: Some(label.into()), role, is_password, frame: None, screen: None, pid: Some(pid), window: None }
    }

    #[tokio::test]
    async fn a_ring_needs_a_known_element() {
        let _turn = TURN.lock().await;
        let fx = Fixture::new();
        let mut run = run_with(procs());
        let env = fx.env("c1", "r1");
        let unknown = json!({ "items": [{ "element_token": "s9:1", "label": "Bold" }] });
        assert!(aim(&env, &mut run, &unknown).await.unwrap_err().contains("I don't know that element"));
        for none_or_many in [json!({ "items": [] }), json!({ "items": vec![json!({ "element_token": "s9:1" }); 4] })] {
            assert!(aim(&env, &mut run, &none_or_many).await.unwrap_err().contains("one to 3"));
        }
        assert_eq!(fx.asked(), 0);
    }

    /// `VC-12`: showing is not pressing. The app needs its yes; a button named Send asks nothing more.
    #[tokio::test]
    async fn a_ring_asks_for_the_app_and_nothing_about_a_send() {
        let _turn = TURN.lock().await;
        let fx = Fixture::new();
        let mut run = run_with(procs());
        learned(&mut run, "s1", "Send");
        let env = fx.env("c1", "r1");
        let args = json!({ "items": [{ "element_token": "s1:1", "label": "Send" }] });
        let (rings, request) = tokio::join!(aim(&env, &mut run, &args), fx.answer(Decision::Once));
        let rings = rings.unwrap();
        assert_eq!(request["capability"], "desktop");
        assert_eq!(fx.asked(), 1);
        assert_eq!(rings[0].screen, Some(ScreenRect { x: -1800, y: 100, w: 60, h: 30 }), "left of the main monitor");

        assert!(on_picture(&run, &rings).is_empty(), "there is no picture yet");
        let shown = |window| Shown {
            path: PathBuf::from("shot.png"),
            at: (7, Some(window)),
            app: "Notepad".into(),
            title: String::new(),
            width: 800,
            height: 600,
        };
        run.shown = Some(shown(3));
        let spot = Spotted { label: "Send".into(), x: 0.5, y: 0.25, w: 0.1, h: 0.05 };
        assert_eq!(on_picture(&run, &rings), vec![spot]);
        run.shown = Some(shown(4));
        assert!(on_picture(&run, &rings).is_empty(), "a picture of another window");
    }

    #[test]
    fn the_archive_is_picked_by_os_and_arch() {
        assert_eq!(archive_for("windows", "x86_64"), Some(WINDOWS_X64));
        assert_eq!(archive_for("windows", "aarch64"), Some(WINDOWS_ARM64));
        assert_eq!(archive_for("macos", "aarch64"), Some(MACOS_ARM64));
        assert_eq!(archive_for("linux", "x86_64"), Some(LINUX_X64));
        for (os, arch) in [("macos", "x86_64"), ("linux", "aarch64"), ("windows", "x86")] {
            assert_eq!(archive_for(os, arch), None, "{os} {arch}");
        }
    }

    #[test]
    fn installed_needs_every_kept_file() {
        for archive in [WINDOWS_X64, WINDOWS_ARM64, MACOS_ARM64, LINUX_X64] {
            let db = Db::open_in_memory().unwrap();
            let dir = tempfile::tempdir().unwrap();
            let exe = dir.path().join(archive.keep[0]);
            for file in archive.keep {
                std::fs::write(dir.path().join(file), "").unwrap();
            }
            db.set_setting(EXE_KEY, &exe.to_string_lossy()).unwrap();
            db.set_setting(VERSION_KEY, CUA_VERSION).unwrap();
            db.set_setting(TOOLS_KEY, r#"[{"name":"click"}]"#).unwrap();
            assert_eq!(installed_with(&db, &archive), Some(exe.clone()));

            db.set_setting(VERSION_KEY, "0.1.0").unwrap();
            assert_eq!(installed_with(&db, &archive), None);
            db.set_setting(VERSION_KEY, CUA_VERSION).unwrap();
            db.set_setting(TOOLS_KEY, "[]").unwrap();
            assert_eq!(installed_with(&db, &archive), None);
            db.set_setting(TOOLS_KEY, r#"[{"name":"click"}]"#).unwrap();
            for file in archive.keep {
                std::fs::remove_file(dir.path().join(file)).unwrap();
                assert_eq!(installed_with(&db, &archive), None, "without {file}");
                std::fs::write(dir.path().join(file), "").unwrap();
            }
        }
    }

    #[test]
    fn the_service_line_names_our_socket_and_mode() {
        let socket = Path::new("/tmp/poiesis-cua-1.sock");
        assert_eq!(
            service_args(socket).join(" "),
            "serve --embedded --parent-liveness-stdio --no-permissions-gate --socket /tmp/poiesis-cua-1.sock \
             --host-bundle-id com.projectpoiesis.app --permission-mode standard"
        );
        let line = embedded_command_line(Path::new("/a b/cua-driver"), socket);
        assert_eq!(
            crate::mcp::client::split_command(&line),
            ["/a b/cua-driver", "mcp", "--embedded", "--socket", "/tmp/poiesis-cua-1.sock"]
        );
    }

    #[test]
    fn a_long_temp_folder_falls_back_to_tmp() {
        let short = Path::new("/var/t");
        assert_eq!(socket_path(short, "a.sock"), short.join("a.sock"));
        let long = PathBuf::from(format!("/var/{}", "x".repeat(100)));
        assert_eq!(socket_path(&long, "a.sock"), Path::new("/tmp").join("a.sock"));
    }

    fn allowed_tools() -> Vec<&'static str> {
        POLICY.lines().filter_map(|l| l.trim().strip_prefix("- ")).collect()
    }

    #[test]
    fn the_policy_allows_exactly_fourteen_tools() {
        let allowed = allowed_tools();
        assert_eq!(allowed.len(), 14);
        assert!(MODEL_TOOLS.iter().all(|t| allowed.contains(t)));
        assert!(allowed.contains(&"start_session") && allowed.contains(&"end_session"));
    }

    #[test]
    fn the_child_env_switches_telemetry_and_updates_off() {
        let dir = tempfile::tempdir().unwrap();
        let env: HashMap<String, String> = child_env(dir.path()).unwrap().into_iter().collect();
        let policy = base_dir(dir.path()).join("policy.yaml");
        assert_eq!(env["CUA_DRIVER_PERMISSION_MODE"], "standard");
        assert_eq!(env["CUA_DRIVER_POLICY_FILE"], policy.to_string_lossy());
        assert_eq!(env["DO_NOT_TRACK"], "1");
        assert_eq!(env["CUA_DRIVER_RS_TELEMETRY_ENABLED"], "0");
        assert_eq!(env["CUA_DRIVER_RS_UPDATE_CHECK"], "false");
        assert_eq!(std::fs::read_to_string(policy).unwrap(), POLICY);
    }

    #[test]
    fn a_command_line_keeps_a_spaced_path_whole() {
        let parts = crate::mcp::client::split_command(&command_line(Path::new("C:/My Apps/cua-driver.exe")));
        assert_eq!(parts, ["C:/My Apps/cua-driver.exe", "mcp"]);
    }

    /// Downloads about 33 MB into a temporary folder. Erich's to run.
    #[tokio::test]
    #[ignore]
    async fn a_real_download_installs_the_driver() {
        let dir = tempfile::tempdir().unwrap();
        let exe = crate::commands::desktop::fetch(&reqwest::Client::new(), dir.path(), |_| {}).await.unwrap();
        assert!(archive().unwrap().keep.iter().all(|f| exe.with_file_name(f).is_file()));
    }

    /// Starts the real driver on this desktop, so it is Erich's to run.
    #[tokio::test]
    #[ignore]
    async fn the_real_driver_lists_only_our_tools() {
        let dir = tempfile::tempdir().unwrap();
        let exe = crate::commands::desktop::fetch(&reqwest::Client::new(), dir.path(), |_| {}).await.unwrap();
        let tools = probe_tools(dir.path(), &exe).await.unwrap();
        let mut names: Vec<&str> = tools.iter().map(|t| t.name.as_str()).collect();
        let mut wanted = allowed_tools();
        names.sort_unstable();
        wanted.sort_unstable();
        assert_eq!(names, wanted);
    }

    /// Needs an open Notepad window. Erich's to run.
    #[tokio::test]
    #[ignore]
    async fn a_real_notepad_read_has_elements_and_a_picture() {
        let dir = tempfile::tempdir().unwrap();
        let exe = crate::commands::desktop::fetch(&reqwest::Client::new(), dir.path(), |_| {}).await.unwrap();
        let mut client = start(dir.path(), &exe).await.unwrap();
        let windows = client.call_tool_full("list_windows", json!({ "app": "notepad" })).await.unwrap();
        fn find(v: &Value) -> Option<(u64, u64)> {
            match v {
                Value::Array(a) => a.iter().find_map(find),
                Value::Object(o) => match (o.get("pid").and_then(number), o.get("window_id").and_then(number)) {
                    (Some(p), Some(w)) => Some((p, w)),
                    _ => o.values().find_map(find),
                },
                _ => None,
            }
        }
        let (pid, window_id) = find(&windows.structured.unwrap()).expect("open Notepad first");
        let reply = client
            .call_tool_full("get_window_state", shape("get_window_state", &json!({ "pid": pid, "window_id": window_id }), &[], true))
            .await
            .unwrap();
        let mut run = DesktopRun::default();
        take_in(&mut run, &reply, Some((pid as u32, Some(window_id))), false);
        assert!(!run.elements.is_empty() && !reply.images.is_empty());
    }

    /// A real driver, the window of an open `zenity --forms` with one entry and one password
    /// field, and what a read of it told the run. For Linux (`CU-19`).
    async fn zenity_form(dir: &Path) -> (DesktopRun, McpReply, u32, u64) {
        let exe = crate::commands::desktop::fetch(&reqwest::Client::new(), dir, |_| {}).await.unwrap();
        let mut client = start(dir, &exe).await.unwrap();
        let listed = client.call_tool_full("list_windows", json!({})).await.unwrap();
        let mut run = DesktopRun::default();
        take_in(&mut run, &listed, None, false);
        let (window_id, pid) = run
            .windows
            .iter()
            .map(|(w, p)| (*w, *p))
            .find(|(_, pid)| run.names.get(pid).is_some_and(|n| n.to_lowercase().contains("zenity")))
            .expect("open a zenity form first");
        let tools = client.list_tools().await.unwrap();
        let args = json!({ "pid": pid, "window_id": window_id });
        let reply = client.call_tool_full("get_window_state", shape("get_window_state", &args, &tools, true)).await.unwrap();
        take_in(&mut run, &reply, Some((pid, Some(window_id))), false);
        (run, reply, pid, window_id)
    }

    #[tokio::test]
    #[ignore]
    async fn a_real_x11_window_has_elements_and_a_picture() {
        let dir = tempfile::tempdir().unwrap();
        let (run, reply, ..) = zenity_form(dir.path()).await;
        assert!(!run.elements.is_empty() && !reply.images.is_empty());
    }

    #[tokio::test]
    #[ignore]
    async fn a_real_password_field_is_refused() {
        let dir = tempfile::tempdir().unwrap();
        let (mut run, ..) = zenity_form(dir.path()).await;
        let token = run.elements.iter().find(|(_, e)| e.is_password).map(|(t, _)| t.clone()).expect("a password field");
        let f = Fixture::new();
        let (_, calls) = prepare("type_text", &json!({ "element_token": token, "text": "x" })).unwrap();
        let env = Env { own: std::process::id(), ..f.env("c", "r") };
        assert_eq!(guard(&env, &mut run, &calls).unwrap_err(), "That is a password field. You type passwords yourself.");
    }

    // ---- guards ----

    fn guarded_on(os: &'static str, name: &str, args: Value) -> Result<(), String> {
        let f = Fixture::new();
        let mut run = run_on(os);
        run.elements.insert("s:1".into(), element("Password", true, 7));
        let (_, calls) = prepare_on(run.os, name, &args)?;
        guard(&f.env("c", "r"), &mut run, &calls).map(|_| ())
    }

    fn guarded(name: &str, args: Value) -> Result<(), String> {
        guarded_on("windows", name, args)
    }

    #[test]
    fn a_password_field_is_known_on_every_system() {
        let fields = [
            ("windows", json!({ "role": "Edit", "is_password": true })),
            ("macos", json!({ "role": "AXTextField", "subrole": "AXSecureTextField" })),
            ("linux", json!({ "role": "password text" })),
        ];
        for (os, field) in fields {
            let mut field = field;
            field["element_token"] = "s1:0".into();
            field["screenshot_frame"] = json!({ "x": 10, "y": 50, "w": 50, "h": 20 });
            let state = json!({ "snapshot_id": "s1", "pid": 7, "window_id": 3, "elements": [field] });
            for (name, args) in [
                ("type_text", json!({ "element_token": "s1:0", "text": "x" })),
                ("type_text", json!({ "pid": 7, "window_id": 3, "x": 20, "y": 55, "text": "x" })),
                ("set_value", json!({ "element_token": "s1:0", "value": "x" })),
                ("press_key", json!({ "element_token": "s1:0", "key": "a" })),
                ("run_steps", json!({ "pid": 7, "window_id": 3, "steps": [{ "type": { "x": 20, "y": 55, "text": "x" } }] })),
            ] {
                let f = Fixture::new();
                let mut run = run_on(os);
                take_in(&mut run, &reply(state.clone()), None, false);
                let (_, calls) = prepare_on(os, name, &args).unwrap();
                let refused = guard(&f.env("c", "r"), &mut run, &calls).map(|_| ());
                assert_eq!(refused.unwrap_err(), "That is a password field. You type passwords yourself.", "{os} {name} {args}");
            }
        }
    }

    /// What the Linux driver sent for a `zenity --forms` window (GTK 4, 2026-12-18): both fields
    /// are a `text box`, every place is the corner, and the password reads back in clear.
    fn zenity_read() -> McpReply {
        let field = |index: u32, role: &str, label: &str| {
            json!({ "element_token": format!("s1:{index}"), "role": role, "label": label,
                    "screenshot_frame": { "x": 0, "y": 0, "w": 168, "h": 34 } })
        };
        let mut secret = field(2, "text box", "Secret");
        secret["value"] = "abc123".into();
        let elements = [field(0, "dialog", "zenity form"), field(1, "text box", "Name"), secret, field(3, "button", "OK")];
        let state = json!({ "snapshot_id": "s1", "pid": 7, "window_id": 3, "elements": elements });
        McpReply { text: "[2] text box \"Secret\" value=\"abc123\" snapshot_id=s1".into(), ..reply(state) }
    }

    #[test]
    fn a_gtk4_password_field_is_known_by_its_label_and_not_read() {
        let mut run = run_on("linux");
        let text = take_in(&mut run, &zenity_read(), None, false);
        assert!(run.elements["s1:2"].is_password && !run.elements["s1:1"].is_password);
        assert_eq!(text, "[2] text box \"Secret\" value=\"(hidden)\" snapshot_id=s1");
        // Elsewhere the system marks such a field itself.
        let mut run = run_on("windows");
        take_in(&mut run, &zenity_read(), None, false);
        assert!(!run.elements["s1:2"].is_password);
    }

    #[test]
    fn labels_that_ask_for_a_password() {
        for label in ["Password:", "Enter passphrase", "PIN", "Wi-Fi Passwort", "Secret", "Mot de passe"] {
            assert!(names_a_password(label), "{label}");
        }
        for label in ["Name", "Pinned notes", "Spinner", "Secretary", "Search"] {
            assert!(!names_a_password(label), "{label}");
        }
    }

    #[test]
    fn nothing_is_done_by_x_and_y_where_controls_have_no_place() {
        let f = Fixture::new();
        let check = |os: &'static str, name: &str, args: Value| {
            let mut run = run_on(os);
            take_in(&mut run, &zenity_read(), None, false);
            let (_, calls) = prepare_on(os, name, &args).unwrap();
            guard(&f.env("c", "r"), &mut run, &calls).map(|_| ())
        };
        let at = |x: u32| json!({ "pid": 7, "window_id": 3, "x": x, "y": 20 });
        assert_eq!(check("linux", "click", at(20)).unwrap_err(), UNPLACED);
        assert_eq!(check("linux", "click", json!({ "pid": 7, "x": 20, "y": 20 })).unwrap_err(), UNPLACED);
        let drag = json!({ "pid": 7, "window_id": 3, "steps": [{ "drag": { "from_x": 1, "from_y": 1, "to_x": 9, "to_y": 9 } }] });
        assert_eq!(check("linux", "run_steps", drag).unwrap_err(), UNPLACED);
        check("linux", "scroll", at(20)).unwrap();
        check("linux", "click", json!({ "element_token": "s1:3" })).unwrap();
        check("linux", "type_text", json!({ "element_token": "s1:1", "text": "x" })).unwrap();
        assert!(check("linux", "type_text", json!({ "element_token": "s1:2", "text": "x" })).is_err());
        check("windows", "click", at(20)).unwrap();
    }

    #[test]
    fn send_controls_ask_on_every_system() {
        let asks = |role: &str| sends(&Element { role: role.into(), ..element("Send", false, 7) });
        for role in ["AXButton", "AXLink", "AXMenuItem", "AXPopUpButton", "push button", "link", "menu item", "button"] {
            assert!(asks(role), "{role}");
        }
        for role in ["AXRadioButton", "radio button", "AXStaticText", "label", "AXRow"] {
            assert!(!asks(role), "{role}");
        }
    }

    #[test]
    fn delete_in_a_text_does_not_ask() {
        let text = |role: &str| holds_text(&Element { role: role.into(), ..element("x", false, 7) });
        for role in [
            "Edit", "Document", "AXTextField", "AXTextArea", "AXSearchField", "AXSecureTextField", "entry", "text",
            "password text", "document text",
        ] {
            assert!(text(role), "{role}");
        }
        // `Text` is a caption on Windows: Delete over one still asks.
        for role in ["Text", "AXStaticText", "label", "Button", "ListItem", "AXRow", "table cell"] {
            assert!(!text(role), "{role}");
        }
    }

    #[test]
    fn a_step_loses_only_options_its_tool_does_not_have() {
        let tools: Vec<McpTool> = serde_json::from_value(json!([
            { "name": "set_value", "inputSchema": { "properties": { "pid": {}, "value": {} } } },
            { "name": "click", "inputSchema": { "properties": { "delivery_mode": {}, "action": {} } } },
            { "name": "run_steps", "inputSchema": { "properties": { "steps": {} } } }
        ]))
        .unwrap();
        let args = json!({ "pid": 7, "delivery_mode": "foreground", "ui_tree_revision": 1, "made_up": 1 });
        assert_eq!(shape("set_value", &args, &tools, true), json!({ "pid": 7, "made_up": 1 }), "the driver refuses the rest");
        let step = |tool: &str| json!({ "tool": tool, "args": { "delivery_mode": "foreground", "action": "press" } });
        let out = shape("run_steps", &json!({ "steps": [step("set_value"), step("click"), step("scroll")] }), &tools, true);
        assert_eq!(out["steps"][0]["args"], json!({}));
        assert_eq!(out["steps"][1], step("click"));
        assert_eq!(out["steps"][2], step("scroll"), "nothing is known about it");
    }

    #[test]
    fn an_app_is_told_apart_on_every_system() {
        let of = |path: &str, script: Option<&str>| identity(Path::new(path), script);
        let is = |key: &str, name: &str| Ok((key.to_string(), name.to_string()));
        assert_eq!(of("/Applications/Slack.app/Contents/MacOS/Slack", None), is("slack.app", "Slack"));
        let helper = "/Applications/Slack.app/Contents/Frameworks/Slack Helper.app/Contents/MacOS/Slack Helper";
        assert_eq!(of(helper, None), is("slack.app", "Slack"));
        assert_eq!(of("/usr/bin/gedit", None), is("gedit", "gedit"));
        assert_eq!(of("/usr/bin/gedit (deleted)", None), is("gedit", "gedit"));
        assert_eq!(of("/usr/bin/python3.12", Some("/home/a/tool.py")), is("python3.12:/home/a/tool.py", "tool.py"));
        assert_eq!(of("/usr/bin/java", Some("game.jar")), is("java:game.jar", "game.jar"));
        assert_eq!(of("/usr/bin/python3", None).unwrap_err(), UNKNOWN_APP);
        let framework = "/Library/Frameworks/Python.framework/Versions/3.12/Resources/Python.app/Contents/MacOS/Python";
        assert_eq!(of(framework, Some("x.py")), is("python:x.py", "x.py"));
        // Windows programs are their file, as ever.
        assert_eq!(of("C:/w/Notepad.exe", None), is("notepad.exe", "Notepad"));
        assert_eq!(of("C:\\Python\\python.exe", None), is("python.exe", "python"));
        assert_eq!(of("C:/x.app/WhatsApp.Root.exe", None), is("whatsapp.root.exe", "WhatsApp.Root"));
    }

    #[test]
    fn an_app_run_by_a_shared_electron_goes_by_its_folder() {
        let name = |script: &str| identity(Path::new("/usr/lib/electron37/electron"), Some(script)).unwrap();
        for script in ["/usr/lib/slack/app.asar", "/opt/slack/resources/app.asar", "/opt/slack/resources/app"] {
            assert_eq!(name(script), (format!("electron:{script}"), "slack".to_string()));
        }
        assert_eq!(name("app.asar").1, "app.asar", "there is no folder to go by");
        let mut procs = Fake(HashMap::from([(OWN, ("/opt/poiesis", None)), (6, ("/usr/lib/electron37/electron", None))]));
        let refused = app_of(&mut procs, (6, None), OWN).unwrap_err();
        assert_eq!(refused, "I don't work in password managers, terminals or system tools.", "Bitwarden");
    }

    /// A sandboxed app (Flatpak) gives the process number it has inside its sandbox. Out here that
    /// is some system process, whose program is kept from us.
    #[test]
    fn a_process_whose_program_is_hidden_is_no_app() {
        let mut procs = Fake(HashMap::from([(OWN, ("/opt/poiesis", None)), (2, ("", None))]));
        assert_eq!(app_of(&mut procs, (2, None), OWN).unwrap_err(), UNKNOWN_APP);
    }

    #[test]
    fn the_script_is_the_first_word_that_is_no_option() {
        let script = |line: &str| script_of(&line.split(' ').map(std::ffi::OsString::from).collect::<Vec<_>>());
        assert_eq!(script("python3 -u tool.py --x").as_deref(), Some("tool.py"));
        assert_eq!(script("java -Xmx1g -jar game.jar").as_deref(), Some("game.jar"));
        assert_eq!(script("java -cp a.jar:b.jar com.foo.Main").as_deref(), Some("com.foo.Main"));
        assert_eq!(script("python3 -W ignore tool.py").as_deref(), Some("tool.py"));
        // Wine writes the Windows program where its own name would be.
        assert_eq!(script("C:\\x\\KeePass.exe notes.kdbx").as_deref(), Some("C:\\x\\KeePass.exe"));
        assert_eq!(script("python3 -c print(1)"), None);
        assert_eq!(script("python3"), None);
    }

    #[test]
    fn terminals_and_password_apps_are_refused() {
        for name in TERMINALS.iter().chain(SYSTEM_TOOLS).chain(PASSWORD_MANAGERS) {
            assert!(blocked(name), "{name}");
        }
        for name in ["polkit-gnome-authentication-agent-1", "gnome-terminal-", "keychain access", "kwalletmanager5", "pinentry-gnome3", "ksshaskpass"] {
            assert!(blocked(name), "{name}");
        }
        for name in ["textedit", "gedit", "finder", "notepad", "systemsettings", "steam"] {
            assert!(!blocked(name), "{name}");
        }
        let refused = |path: &'static str| {
            let mut procs = Fake(HashMap::from([(OWN, ("/opt/poiesis", None)), (5, (path, None))]));
            app_of(&mut procs, (5, None), OWN).unwrap_err()
        };
        for path in [
            "/System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal",
            "/usr/libexec/gnome-terminal-server",
            "/System/Applications/Passwords.app/Contents/MacOS/Passwords",
        ] {
            assert_eq!(refused(path), "I don't work in password managers, terminals or system tools.", "{path}");
        }
        assert_eq!(refused("/Applications/Poiesis.app/Contents/MacOS/poiesis"), OWN_WINDOW);
    }

    /// Off Windows the driver's list is what says who owns a window.
    fn listed(os: &'static str) -> DesktopRun {
        let mut run = run_on(os);
        let windows = json!({ "windows": [{ "window_id": 5, "pid": 7, "app_name": "Notepad" }, { "window_id": 6 }] });
        take_in(&mut run, &reply(windows), None, false);
        run
    }

    #[test]
    fn a_window_of_another_app_is_refused_without_windows_calls() {
        let f = Fixture::new();
        for os in ["linux", "macos"] {
            let check = |args: Value| {
                let (_, calls) = prepare_on(os, "click", &args).unwrap();
                guard(&f.env("c", "r"), &mut listed(os), &calls).map(|_| ())
            };
            check(json!({ "pid": 7, "window_id": 5 })).unwrap();
            assert!(check(json!({ "pid": 9, "window_id": 5 })).unwrap_err().starts_with("That window belongs"), "{os}");
        }
    }

    #[test]
    fn an_unlisted_window_is_refused_off_windows() {
        for (os, window_id) in [("linux", 77), ("macos", 77), ("linux", 6)] {
            let refused = guarded_on(os, "click", json!({ "pid": 7, "window_id": window_id }));
            assert_eq!(refused.unwrap_err(), UNLISTED, "{os} {window_id}");
        }
        guarded("click", json!({ "pid": 7, "window_id": 77 })).unwrap();
        // A call that names no window is about the app.
        guarded_on("linux", "click", json!({ "pid": 7 })).unwrap();
    }

    #[test]
    fn a_narrowed_list_keeps_the_other_apps_windows() {
        let mut run = listed("linux");
        run.windows.insert(8, 9);
        run.forget_windows(&json!({ "app": "gedit" }));
        assert_eq!(run.windows.len(), 2);
        run.forget_windows(&json!({ "pid": 9 }));
        assert_eq!(run.windows, HashMap::from([(5, 7)]));
        run.forget_windows(&json!({}));
        assert!(run.windows.is_empty());
    }

    #[test]
    fn cmd_s_goes_through_on_a_mac_and_cmd_tab_does_not() {
        let save = json!({ "pid": 7, "keys": ["cmd", "s"] });
        guarded_on("macos", "hotkey", save.clone()).unwrap();
        assert_eq!(guarded_on("linux", "hotkey", save.clone()).unwrap_err(), "I don't press the Super key.");
        assert_eq!(guarded_on("windows", "hotkey", save).unwrap_err(), "I don't press the Windows key.");
        assert!(guarded_on("linux", "hotkey", json!({ "pid": 7, "keys": ["mod4", "l"] })).is_err(), "X11's name for Super");
        for keys in ["cmd+tab", "command+space", "cmd+option+escape", "cmd+alt+esc", "ctrl+cmd+q", "cmd+shift+q", "meta+tab"] {
            let refused = guarded_on("macos", "hotkey", json!({ "pid": 7, "keys": keys }));
            assert_eq!(refused.unwrap_err(), "I don't press shortcuts that leave the app.", "{keys}");
        }
        let refused = guarded_on("macos", "press_key", json!({ "pid": 7, "key": " ", "modifiers": ["cmd"] }));
        assert_eq!(refused.unwrap_err(), "I don't press shortcuts that leave the app.", "space as a character");
        for keys in ["cmd+q", "cmd+shift+s", "ctrl+tab", "option+escape"] {
            guarded_on("macos", "hotkey", json!({ "pid": 7, "keys": keys })).unwrap();
        }
    }

    /// What a key press in `app` would be asked about, under the rules of `os`.
    fn asked_about(os: &'static str, app: &str, role: &str, keys: &str) -> Option<String> {
        let mut run = run_on(os);
        run.apps.insert((7, Some(3)), App { key: app.into(), name: app.into(), stem: app.into() });
        run.elements.insert("s:1".into(), Element { role: role.into(), window: Some(3), ..element("Report", false, 7) });
        let args = json!({ "element_token": "s:1", "keys": keys });
        sending(&run, "hotkey", &args).map(|(act, _, _)| act)
    }

    #[test]
    fn cmd_enter_asks() {
        let send = |act: &str| Some(format!("{act} (this often sends)"));
        assert_eq!(asked_about("macos", "textedit", "AXTextArea", "cmd+enter"), send("press Cmd+Enter"));
        assert_eq!(asked_about("macos", "mail", "AXTextArea", "cmd+shift+d"), send("press Cmd+Shift+D"));
        assert_eq!(asked_about("macos", "textedit", "AXTextArea", "cmd+shift+d"), None);
        assert_eq!(asked_about("macos", "messages", "AXTextField", "return"), send("press Enter"));
        assert_eq!(asked_about("macos", "microsoft teams", "AXTextArea", "return"), send("press Enter"));
        // A Mac's Delete key is Backspace.
        assert_eq!(asked_about("macos", "mail", "AXRow", "backspace"), Some("press Delete on Report".into()));
        assert_eq!(asked_about("macos", "textedit", "AXTextArea", "backspace"), None);
        assert_eq!(asked_about("macos", "textedit", "AXTextArea", "cmd+backspace"), None);
        assert_eq!(asked_about("windows", "explorer", "ListItem", "backspace"), None);
        // In Finder a file's name is a text field, and Cmd+Delete moves the file away all the same.
        assert_eq!(asked_about("macos", "finder", "AXTextField", "cmd+delete"), Some("press Delete on Report".into()));
        assert_eq!(asked_about("macos", "finder", "AXTextField", "delete"), None, "while renaming");
    }

    #[test]
    fn the_wayland_guide_is_only_for_wayland() {
        assert!(is_wayland("linux", true));
        for (os, display) in [("linux", false), ("windows", true), ("macos", true)] {
            assert!(!is_wayland(os, display), "{os}");
        }
        let lead = |tool: &str, wayland: bool| {
            let mut spec = json!({ "function": { "description": "Own words." } });
            offer_on(tool, &mut spec, wayland);
            spec["function"]["description"].as_str().unwrap().to_string()
        };
        assert_eq!(lead("list_windows", false), format!("{GUIDE} Own words."));
        assert_eq!(lead("list_windows", true), format!("{GUIDE} {WAYLAND_GUIDE} Own words."));
        assert_eq!(lead("run_steps", true), lead("run_steps", false));
    }

    #[test]
    fn every_guard_has_its_own_words() {
        assert_eq!(guarded("launch_app", json!({})).unwrap_err(), "I can't do launch_app on the desktop.");
        for args in [json!({ "pid": 7, "scope": "desktop" }), json!({ "target": { "kind": "Desktop" } })] {
            assert_eq!(guarded("click", args).unwrap_err(), "I only act inside one app's window, not on the whole screen.");
        }
        for (name, args) in [
            ("press_key", json!({ "pid": 7, "key": "Win" })),
            ("press_key", json!({ "pid": 7, "key": "r", "modifiers": "meta" })),
            ("click", json!({ "pid": 7, "x": 1, "y": 1, "modifier": ["win"] })),
            ("hotkey", json!({ "pid": 7, "keys": ["cmd", "r"] })),
            ("hotkey", json!({ "pid": 7, "keys": "win+r" })),
        ] {
            assert_eq!(guarded(name, args).unwrap_err(), "I don't press the Windows key.");
        }
        assert_eq!(guarded("click", json!({ "pid": 4242 })).unwrap_err(), GONE);
        assert_eq!(guarded("click", json!({ "pid": OWN })).unwrap_err(), OWN_WINDOW);
        assert_eq!(guarded("click", json!({ "pid": 11 })).unwrap_err(), OWN_WINDOW, "a second copy");
        assert!(guarded("click", json!({ "pid": 7, "window_id": 999 })).unwrap_err().starts_with("That window belongs"));
        for pid in [8, 9] {
            assert_eq!(
                guarded("click", json!({ "pid": pid })).unwrap_err(),
                "I don't work in password managers, terminals or system tools."
            );
        }
        assert_eq!(
            guarded("type_text", json!({ "element_token": "s:1", "text": "x" })).unwrap_err(),
            "That is a password field. You type passwords yourself."
        );
        assert!(guarded("click", json!({ "pid": 7 })).is_ok());
        assert!(guarded("list_windows", json!({})).is_ok());
    }

    #[test]
    fn a_call_that_names_no_window_is_refused() {
        for (name, args) in [("type_text", json!({ "text": "dir" })), ("click", json!({ "x": 1, "y": 2 }))] {
            assert!(guarded(name, args).unwrap_err().starts_with("Say which window"));
        }
        assert!(guarded("click", json!({ "element_token": "other:9" })).unwrap_err().starts_with("I don't know"));
        assert_eq!(
            guarded("run_steps", json!({ "app": "cmd", "steps": [{ "tool": "type", "args": { "text": "x" } }] })).unwrap_err(),
            NAME_BY_ID
        );
        assert!(guarded("run_steps", json!({ "pid": 7, "steps": "click" })).is_err());
        assert!(guarded("run_steps", json!({ "steps": [{ "expect": { "text": "x" } }] })).is_ok(), "the driver refuses it");
    }

    #[test]
    fn run_steps_steps_are_checked_like_calls() {
        let steps: Vec<Value> = (0..5)
            .map(|i| json!({ "tool": "press", "args": { "key": if i == 2 { "win" } else { "a" } } }))
            .collect();
        assert_eq!(
            guarded("run_steps", json!({ "pid": 7, "steps": steps })).unwrap_err(),
            "I don't press the Windows key."
        );
        let nested = json!({ "pid": 7, "steps": [{ "tool": "run_steps", "args": {} }] });
        assert_eq!(guarded("run_steps", nested).unwrap_err(), "I can't do run_steps on the desktop.");
        let elsewhere = json!({ "pid": 7, "steps": [], "observe": { "pid": 8 } });
        assert!(guarded("run_steps", elsewhere).is_err());
    }

    #[test]
    fn a_step_takes_the_batch_window() {
        let (sent, calls) = prepare(
            "run_steps",
            &json!({ "pid": 7, "window_id": 3, "steps": [
                { "tool": "click", "args": { "x": 1 } },
                { "tool": "click", "args": { "pid": 8 } }
            ] }),
        )
        .unwrap();
        // The batch's own window, then each step's.
        assert_eq!(calls.iter().map(|(_, a)| named(a).unwrap()).collect::<Vec<_>>(), [(7, Some(3)), (7, Some(3)), (8, None)]);
        assert_eq!(sent["steps"][0]["args"], json!({ "x": 1, "pid": 7, "window_id": 3 }));
    }

    #[test]
    fn every_way_to_write_a_step_is_one_step() {
        for step in [
            json!({ "tool": "type", "args": { "text": "x" } }),
            json!({ "tool": "type", "text": "x" }),
            json!({ "type": { "text": "x" } }),
            json!({ "type_text": { "text": "x" }, "args": null }),
        ] {
            let (sent, _) = prepare("run_steps", &json!({ "steps": [step] })).unwrap();
            assert_eq!(sent["steps"][0], json!({ "tool": "type_text", "args": { "text": "x" } }));
        }
        for (written, tool) in [("press", "press_key"), ("key", "press_key"), ("keypress", "press_key"), ("set", "set_value")] {
            let (sent, _) = prepare("run_steps", &json!({ "steps": [{ "tool": written }] })).unwrap();
            assert_eq!(sent["steps"][0]["tool"], tool);
        }
        for step in [json!("click"), json!({ "click": {}, "scroll": {} }), json!({ "tool": "click", "args": {}, "x": 1 })] {
            assert_eq!(prepare("run_steps", &json!({ "steps": [step] })).unwrap_err(), STEP_FORM);
        }
        // A look at the end is the batch's `observe`.
        let (sent, calls) =
            prepare("run_steps", &json!({ "steps": [{ "tool": "scroll" }, { "get_window_state": { "query": "a" } }] })).unwrap();
        assert_eq!((sent["steps"].as_array().unwrap().len(), &sent["observe"]), (1, &json!({ "query": "a" })));
        assert_eq!(calls.last().unwrap().0, "get_window_state");
    }

    /// The driver moves the steps after a check to the window the check names.
    #[test]
    fn a_check_cannot_name_another_window() {
        for key in ["wait_for", "expect"] {
            for other in [json!({ "app": "WindowsTerminal" }), json!({ "window": "PowerShell" }), json!({ "pid": 8 })] {
                for other in [other.clone(), json!([other])] {
                    let steps = json!([{ "tool": "click", "args": { "x": 1, "y": 1 }, key: other }, { "type": { "text": "dir" } }]);
                    assert_eq!(guarded("run_steps", json!({ "pid": 7, "steps": steps })).unwrap_err(), CHECK_HERE);
                }
            }
        }
        let fine = json!([{ "click": { "x": 1, "y": 1 }, "expect": { "role": "button", "name": "Save", "gone": true } }]);
        assert!(guarded("run_steps", json!({ "pid": 7, "steps": fine })).is_ok());
    }

    #[test]
    fn an_option_nobody_judged_is_refused() {
        let file = json!({ "pid": 7, "window_id": 3, "screenshot_out_file": "C:/Users/x/report.docx" });
        assert!(guarded("get_window_state", file.clone()).unwrap_err().contains("screenshot_out_file"));
        assert!(guarded("run_steps", json!({ "pid": 7, "steps": [], "observe": file })).is_err());
        let fallback = json!({ "pid": 7, "steps": [{ "click": { "x": 1, "y": 1 } }], "foreground_fallback": true });
        assert!(guarded("run_steps", fallback).unwrap_err().contains("asks the person first"));
        for by_name in [json!({ "role": "button", "name": "Send" }), json!({ "name": "Password" })] {
            assert_eq!(guarded("run_steps", json!({ "pid": 7, "steps": [{ "click": by_name }] })).unwrap_err(), NAME_BY_ID);
        }
        // Null says nothing, and Poiesis sets the session itself.
        let (sent, _) = prepare("click", &json!({ "pid": 7, "capture_id": null, "session": "mine", "scope": "window" })).unwrap();
        assert_eq!(sent, json!({ "pid": 7 }));
    }

    #[test]
    fn a_tool_is_offered_with_only_its_options() {
        let spec = || json!({ "function": { "description": "Own.", "parameters": { "properties": {
            "pid": {}, "steps": {}, "app": {}, "foreground_fallback": {}, "screenshot_out_file": {}
        } } } });
        let mut batch = spec();
        offer("run_steps", &mut batch);
        assert_eq!(batch["function"]["parameters"]["properties"], json!({ "pid": {}, "steps": {} }));
        assert_eq!(batch["function"]["description"], format!("{BATCH_NOTE} Own."));
        let mut read = spec();
        offer("get_window_state", &mut read);
        assert_eq!(read["function"], json!({ "description": "Own.", "parameters": { "properties": { "pid": {} } } }));
    }

    #[test]
    fn each_store_app_is_its_own_app() {
        let mut procs = procs();
        let app = |procs: &mut Box<Fake>, window| app_of(procs.as_mut(), (10, window), OWN).map(|a| (a.key, a.name));
        assert_eq!(app(&mut procs, Some(20)).unwrap(), ("systemsettings.exe".into(), "SystemSettings".into()));
        assert_eq!(app(&mut procs, Some(21)).unwrap(), ("calculatorapp.exe".into(), "CalculatorApp".into()));
        assert!(app(&mut procs, Some(22)).unwrap_err().contains("minimized"));
        assert_eq!(app(&mut procs, None).unwrap_err(), WHICH_WINDOW);
        let app = app_of(procs.as_mut(), (7, None), OWN).unwrap();
        assert_eq!((app.key.as_str(), app.name.as_str(), app.stem.as_str()), ("notepad.exe", "Notepad", "notepad"));
    }

    #[test]
    fn poiesis_children_are_poiesis() {
        assert_eq!(app_of(procs().as_mut(), (101, None), OWN).unwrap_err(), OWN_WINDOW);
    }

    #[test]
    fn an_app_opened_for_the_person_is_theirs() {
        let mut procs = Box::new(Fake(HashMap::from([
            (OWN, ("C:/p/Poiesis.exe", None)),
            (55, ("C:/w/notepad.exe", Some(OWN))),
        ])));
        assert!(app_of(procs.as_mut(), (55, None), OWN).is_err());
        crate::agent::screen::remember_opened(55);
        assert_eq!(app_of(procs.as_mut(), (55, None), OWN).unwrap().name, "notepad");
    }

    // ---- consent ----

    #[tokio::test]
    async fn an_unattended_run_gets_no_desktop() {
        let f = Fixture::new();
        let env = Env { headless: true, ..f.env("c", "r") };
        let err = admit(&env, &mut run_with(procs()), "list_windows", &json!({})).await.unwrap_err();
        assert!(err.ends_with("this run is unattended."));
        assert_eq!(f.asked(), 0);
    }

    /// Switching the desktop off also stops the run that is using it.
    #[tokio::test]
    async fn the_switch_is_read_at_each_call() {
        let f = Fixture::new();
        let env = Env { on: false, ..f.env("c", "r") };
        let err = admit(&env, &mut run_with(procs()), "list_windows", &json!({})).await.unwrap_err();
        assert_eq!(err, "The person switched the desktop off for this chat.");

        let conv = f.db.create_conversation("c", None, false).unwrap().id;
        f.db.set_setting(&crate::experiments::setting_key("desktop"), "on").unwrap();
        assert!(!switched_on(&f.db, &conv));
        f.db.set_conversation_desktop_on(&conv, true).unwrap();
        assert!(switched_on(&f.db, &conv));
        f.db.set_setting(&crate::experiments::setting_key("desktop"), "off").unwrap();
        assert!(!switched_on(&f.db, &conv));
    }

    #[tokio::test]
    async fn a_second_run_waits_its_turn_for_the_desktop() {
        let _turn = TURN.lock().await;
        let f = Fixture::new();
        let mut first = run_with(procs());
        admit(&f.env("a", "run-a"), &mut first, "list_windows", &json!({})).await.unwrap();
        let mut second = run_with(procs());
        let err = admit(&f.env("b", "run-b"), &mut second, "list_windows", &json!({})).await.unwrap_err();
        assert!(err.starts_with("The desktop is still in use by another chat."), "{err}");
        // It gets its turn by itself once the first lets go, and says whom it waits for.
        let title = f.db.create_conversation("Edit the poem", None, false).unwrap().id;
        drop(first);
        let mut first = run_with(procs());
        admit(&f.env(&title, "run-a"), &mut first, "list_windows", &json!({})).await.unwrap();
        let env = Env { patience: Duration::from_secs(20), ..f.env("b", "run-b") };
        let listing = json!({});
        let (out, _) = tokio::join!(admit(&env, &mut second, "list_windows", &listing), async {
            tokio::time::sleep(Duration::from_millis(20)).await;
            assert!(first.release());
        });
        out.unwrap();
        assert!(!first.release(), "nothing left to let go");
        let seen = f.seen.lock().unwrap();
        assert!(seen.iter().any(|e| e["verb"] == "Waiting:" && e["target"] == "\u{201c}Edit the poem\u{201d} is using the desktop"), "{seen:?}");
    }

    /// "Open Paint", then "Draw": the second was about the window from before Paint.
    #[test]
    fn an_opened_app_takes_the_place_of_the_window_before() {
        assert_eq!(newcomer(&[1, 2], &[2, 9, 1]), Some(9));
        assert_eq!(newcomer(&[1, 2], &[2, 1]), None, "it was open already");

        let f = Fixture::new();
        let code = DesktopPanelState {
            app: "Code".into(),
            title: "plan.md".into(),
            picture: Some("code.png".into()),
            trail: vec!["looked at Code".into()],
            live: true,
            reading: false,
            window: Some(66),
        };
        publish(&f.sink, "opened", code.clone());
        opened(&f.sink, "opened", "Paint", Some(9));
        let panel = panel_of("opened").unwrap();
        assert_eq!((panel.app.as_str(), panel.title.as_str(), panel.window), ("Paint", "", Some(9)));
        assert_eq!(panel.picture, None, "a picture of Code is not one of Paint");
        assert!(panel.live && panel.trail == ["looked at Code"]);

        publish(&f.sink, "opened", code);
        opened(&f.sink, "opened", "Paint", None);
        assert_eq!(panel_of("opened").unwrap().window, None, "then the one in front counts, not Code");
    }

    #[tokio::test]
    async fn the_owner_is_released_when_the_run_is_dropped() {
        let _turn = TURN.lock().await;
        let f = Fixture::new();
        let mut run = run_with(procs());
        admit(&f.env("drop", "run-d"), &mut run, "list_windows", &json!({})).await.unwrap();
        publish(
            &f.sink,
            "drop",
            DesktopPanelState { app: "Notepad".into(), title: String::new(), picture: None, trail: vec![], live: true, reading: false, window: None },
        );
        assert_eq!(OWNER.lock().unwrap().as_ref().map(|o| o.run.clone()).as_deref(), Some("run-d"));
        drop(run);
        assert!(OWNER.lock().unwrap().is_none());
        assert!(!panel_of("drop").unwrap().live);
    }

    #[tokio::test]
    async fn a_yes_turns_the_chats_switch_on_and_a_no_leaves_it_off() {
        let f = Fixture::new();
        let conv = f.db.create_conversation("c", None, false).unwrap().id;
        let on = || f.db.get_conversation(&conv).unwrap().unwrap().desktop_on;
        let env = Env { on: false, ..f.env(&conv, "r") };
        let (out, request) = tokio::join!(ask_for_chat(&env), f.answer(Decision::Deny));
        assert!(crate::permissions::said_no(&out.unwrap_err()));
        assert_eq!(request["capability"], "desktop-on");
        assert!(!on());
        assert_eq!(f.db.count_activity_since("desktop", "declined: ", 0).unwrap(), 1);

        let (out, _) = tokio::join!(ask_for_chat(&env), f.answer(Decision::Chat));
        out.unwrap();
        assert!(on());
        assert!(f.seen.lock().unwrap().iter().any(|e| e["type"] == "desktop_on" && e["on"] == true));
    }

    #[tokio::test]
    async fn an_app_is_asked_once_for_the_chat() {
        let _turn = TURN.lock().await;
        let f = Fixture::new();
        let mut run = run_with(procs());
        let env = f.env("c", "r");
        let args = json!({ "pid": 7 });
        let (first, request) =
            tokio::join!(admit(&env, &mut run, "get_window_state", &args), f.answer(Decision::Chat));
        first.unwrap();
        assert_eq!(request["capability"], "desktop");
        assert_eq!(request["path"], "Notepad");
        admit(&env, &mut run, "get_window_state", &args).await.unwrap();
        assert_eq!(f.asked(), 1);
    }

    #[tokio::test]
    async fn a_remote_turn_asks_despite_a_grant() {
        let _turn = TURN.lock().await;
        let f = Fixture::new();
        f.db.add_capability_grant("desktop-app", "notepad.exe").unwrap();
        let mut run = run_with(procs());
        admit(&f.env("c", "r"), &mut run, "get_window_state", &json!({ "pid": 7 })).await.unwrap();
        assert_eq!(f.asked(), 0);
        let env = Env { remote: true, ..f.env("c", "r") };
        let args = json!({ "pid": 7 });
        let (out, _) = tokio::join!(admit(&env, &mut run, "get_window_state", &args), f.answer(Decision::Deny));
        assert_eq!(out.unwrap_err(), "The person said no to using Notepad.");
        assert_eq!(f.db.count_activity_since("desktop", "declined: ", 0).unwrap(), 1);
    }

    #[tokio::test]
    async fn the_front_and_a_send_are_asked_every_time() {
        let _turn = TURN.lock().await;
        let f = Fixture::new();
        f.db.add_capability_grant("desktop-app", "notepad.exe").unwrap();
        let mut run = run_with(procs());
        run.elements.insert("s:2".into(), element("Send", false, 7));
        let env = f.env("c", "r");
        for (args, kind) in [
            (json!({ "pid": 7, "delivery_mode": "foreground" }), "takeover"),
            (json!({ "element_token": "s:2" }), "step"),
        ] {
            for _ in 0..2 {
                let (out, request) = tokio::join!(admit(&env, &mut run, "click", &args), f.answer(Decision::Once));
                out.unwrap();
                assert_eq!(request["capability"], kind);
            }
        }
    }

    /// A read of Notepad with a picture: a Send button, a password field, and a window
    /// around both.
    fn seen(run: &mut DesktopRun) {
        let at = |x: u32, y: u32, w: u32, h: u32| json!({ "x": x, "y": y, "w": w, "h": h });
        let state = json!({ "snapshot_id": "s1", "pid": 7, "window_id": 3, "elements": [
            { "element_token": "s1:0", "role": "Window", "label": "Send later", "screenshot_frame": at(0, 0, 800, 600) },
            { "element_token": "s1:1", "role": "Button", "label": "Senden", "screenshot_frame": at(10, 10, 50, 20) },
            { "element_token": "s1:2", "role": "Edit", "label": "PIN", "is_password": true, "screenshot_frame": at(10, 50, 50, 20) }
        ] });
        take_in(run, &reply(state), None, false);
    }

    /// Whether a call goes straight through (`None`), is refused, or asks first (its kinds).
    async fn met(name: &str, args: Value) -> Option<String> {
        let _turn = TURN.lock().await;
        let f = Fixture::new();
        f.db.add_capability_grant("desktop-app", "notepad.exe").unwrap();
        let mut run = run_with(procs());
        seen(&mut run);
        let env = f.env("c", "r");
        let kinds = Mutex::new(Vec::new());
        let answers = async {
            loop {
                let request = f.answer(Decision::Once).await;
                kinds.lock().unwrap().push(request["capability"].as_str().unwrap_or_default().to_string());
            }
        };
        let out = tokio::select! {
            out = admit(&env, &mut run, name, &args) => out,
            _ = answers => unreachable!(),
        };
        let kinds = kinds.into_inner().unwrap().join(" ");
        match out {
            Err(e) => Some(e),
            Ok(_) => (!kinds.is_empty()).then_some(kinds),
        }
    }

    #[tokio::test]
    async fn a_drag_draws_and_asks_only_on_a_control_that_sends() {
        let batch = |drag: Value| json!({ "pid": 7, "window_id": 3, "steps": [{ "drag": drag }] });
        let line = json!({ "from_x": 100, "from_y": 300, "to_x": 400, "to_y": 300 });
        assert_eq!(met("run_steps", batch(line)).await, None);
        // A drag that stays on a button is a click on it.
        for on_send in [
            json!({ "from_x": 12, "from_y": 12, "to_x": 14, "to_y": 12 }),
            json!({ "from_x": 100, "from_y": 300, "to_x": 12, "to_y": 12 }),
        ] {
            assert_eq!(met("run_steps", batch(on_send)).await.as_deref(), Some("step"));
        }
        assert!(met("drag", json!({ "pid": 7 })).await.unwrap().starts_with("I can't do drag"), "only as a step");
    }

    #[tokio::test]
    async fn a_shortcut_that_sends_is_asked_wherever_it_lands() {
        for (tool, args) in [
            ("press_key", json!({ "pid": 7, "window_id": 3, "key": "ctrl+enter" })),
            ("press_key", json!({ "element_token": "s1:0", "key": "Return", "modifiers": ["control"] })),
            ("hotkey", json!({ "pid": 7, "window_id": 3, "keys": ["ctrl", "enter"] })),
            ("hotkey", json!({ "pid": 7, "window_id": 3, "keys": ["ctrl", "shift", "return"] })),
            ("run_steps", json!({ "pid": 7, "window_id": 3, "steps": [{ "hotkey": { "keys": ["ctrl", "enter"] } }] })),
            // Plain Enter on a Send button, by the other tool.
            ("hotkey", json!({ "element_token": "s1:1", "keys": ["enter"] })),
        ] {
            assert_eq!(met(tool, args.clone()).await.as_deref(), Some("step"), "{args}");
        }
        for (tool, args) in [
            ("press_key", json!({ "pid": 7, "window_id": 3, "key": "enter" })),
            ("hotkey", json!({ "pid": 7, "window_id": 3, "keys": ["ctrl", "s"] })),
            ("hotkey", json!({ "pid": 7, "window_id": 3, "keys": ["alt", "s"] })),
        ] {
            assert_eq!(met(tool, args.clone()).await, None, "{args}");
        }
        // Alt+S sends in Outlook only.
        let mut run = run_with(procs());
        let app = App { key: "olk.exe".into(), name: "olk".into(), stem: "olk".into() };
        run.apps.insert((7, Some(3)), app);
        let args = json!({ "pid": 7, "window_id": 3, "keys": ["alt", "s"] });
        assert_eq!(sending(&run, "hotkey", &args).unwrap().0, "press Alt+S (this often sends)");
    }

    #[tokio::test]
    async fn a_control_can_be_named_once_its_window_was_read() {
        let click = |args: Value| json!({ "pid": 7, "window_id": 3, "steps": [{ "click": args }] });
        // Found, and then held to the same question as its token.
        for named in [json!({ "name": "senden" }), json!({ "role": "button", "name": "Senden" })] {
            assert_eq!(met("run_steps", click(named)).await.as_deref(), Some("step"));
        }
        let password = json!({ "pid": 7, "window_id": 3, "steps": [{ "tool": "set_value", "args": { "role": "textfield", "name": "PIN", "value": "1" } }] });
        assert_eq!(met("run_steps", password).await.as_deref(), Some("That is a password field. You type passwords yourself."));
        for unknown in [json!({ "name": "Dreieck" }), json!({ "role": "link", "name": "Senden" }), json!({ "name": "Senden", "nth": 0 }), json!({ "name": "Senden", "app": "notepad" })] {
            assert_eq!(met("run_steps", click(unknown)).await.as_deref(), Some(NAME_BY_ID));
        }

        let mut run = run_with(procs());
        let shape = |label: &str| Element { window: Some(3), ..element(label, false, 7) };
        run.elements.insert("s00000001:31".into(), shape("Dreieck"));
        run.elements.insert("s00000002:31".into(), shape("Dreieck"));
        let args = click(json!({ "name": "Dreieck" }));
        assert_eq!(run.by_token("run_steps", &args)["steps"][0]["click"], json!({ "element_token": "s00000002:31" }), "the newest read");
        run.elements.insert("s00000002:40".into(), shape("Dreieck"));
        assert_eq!(run.by_token("run_steps", &args), args, "two of that name: not for me to pick");
        let other = json!({ "pid": 7, "window_id": 4, "steps": [{ "click": { "name": "Dreieck" } }] });
        assert_eq!(run.by_token("run_steps", &other), other, "another window");
    }

    #[test]
    fn drags_in_front_are_given_a_pause() {
        let batch = |mode: &str, extra: Value| {
            let drag = json!({ "drag": { "from_x": 1, "from_y": 1, "to_x": 9, "to_y": 9, "delivery_mode": mode } });
            let mut args = json!({ "pid": 7, "steps": [drag, drag] });
            args.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
            prepare("run_steps", &args).unwrap().0.get("delay_ms").cloned()
        };
        assert_eq!(batch("foreground", json!({})), Some(300.into()));
        assert_eq!(batch("foreground", json!({ "delay_ms": 50 })), Some(300.into()));
        assert_eq!(batch("foreground", json!({ "delay_ms": 900 })), Some(900.into()));
        assert_eq!(batch("background", json!({})), None);
    }

    #[tokio::test]
    async fn the_front_can_be_given_for_the_task() {
        let _turn = TURN.lock().await;
        let f = Fixture::new();
        f.db.add_capability_grant("desktop-app", "notepad.exe").unwrap();
        let mut run = run_with(procs());
        run.elements.insert("s:2".into(), element("Send", false, 7));
        let env = f.env("c", "r");
        let front = json!({ "pid": 7, "delivery_mode": "foreground" });
        let (out, _) = tokio::join!(admit(&env, &mut run, "click", &front), f.answer(Decision::Chat));
        out.unwrap();
        admit(&env, &mut run, "click", &front).await.unwrap();
        assert_eq!(f.asked(), 1, "the rest of the run is covered");
        // Not a send, and not a turn from outside.
        let send = json!({ "element_token": "s:2", "delivery_mode": "foreground" });
        let (out, request) = tokio::join!(admit(&env, &mut run, "click", &send), f.answer(Decision::Once));
        out.unwrap();
        assert_eq!(request["capability"], "step");
        assert!(!run_with(procs()).fronted.contains("Notepad"), "the next run asks again");
    }

    #[test]
    fn enter_and_a_line_break_are_asked_in_a_chat_app() {
        let asked = |stem: &str, tool: &str, mut args: Value| {
            let mut run = run_with(procs());
            run.apps.insert((7, Some(3)), App { key: format!("{stem}.exe"), name: stem.into(), stem: stem.into() });
            args["pid"] = 7.into();
            args["window_id"] = 3.into();
            sending(&run, tool, &args).map(|(act, _, _)| act)
        };
        let enter = || json!({ "key": "enter" });
        for app in ["ms-teams", "teams", "whatsapp", "whatsapp.root", "slack", "discord", "telegram", "signal"] {
            assert_eq!(asked(app, "press_key", enter()).as_deref(), Some("press Enter (this often sends)"), "{app}");
            assert_eq!(asked(app, "hotkey", json!({ "keys": ["return"] })).as_deref(), Some("press Enter (this often sends)"));
            for text in ["hi\n", "a\r\nb"] {
                let act = asked(app, "type_text", json!({ "text": text }));
                assert_eq!(act.as_deref(), Some("type text with a line break (this often sends)"));
            }
            assert_eq!(asked(app, "type_text", json!({ "text": "hi" })), None);
            assert_eq!(asked(app, "set_value", json!({ "value": "a\nb" })), None, "presses nothing");
            assert_eq!(asked(app, "hotkey", json!({ "keys": ["shift", "enter"] })), None, "a new line");
        }
        for app in ["notepad", "excel", "explorer"] {
            assert_eq!(asked(app, "press_key", enter()), None);
            assert_eq!(asked(app, "type_text", json!({ "text": "a\nb" })), None);
        }
    }

    #[tokio::test]
    async fn delete_is_asked_except_in_text() {
        for args in [
            json!({ "pid": 7, "window_id": 3, "key": "Delete" }),
            json!({ "pid": 7, "window_id": 3, "key": "del", "modifiers": ["shift"] }),
            json!({ "element_token": "s1:1", "key": "shift+delete" }),
        ] {
            assert_eq!(met("press_key", args).await.as_deref(), Some("step"));
        }
        assert_eq!(met("hotkey", json!({ "pid": 7, "window_id": 3, "keys": ["shift", "delete"] })).await.as_deref(), Some("step"));
        assert_eq!(met("press_key", json!({ "element_token": "s1:2", "key": "delete" })).await, None);
        assert_eq!(met("press_key", json!({ "pid": 7, "window_id": 3, "key": "backspace" })).await, None);
        assert_eq!(met("hotkey", json!({ "pid": 7, "window_id": 3, "keys": ["ctrl", "d"] })).await, None, "only in Explorer");
    }

    #[test]
    fn a_double_and_a_right_click_are_clicks() {
        let steps = json!({ "pid": 7, "steps": [{ "double_click": { "x": 1, "y": 2 } }, { "tool": "right_click", "args": { "x": 1, "y": 2 } }] });
        let (sent, calls) = prepare("run_steps", &steps).unwrap();
        assert_eq!(sent["steps"][0], json!({ "tool": "click", "args": { "pid": 7, "x": 1, "y": 2, "count": 2 } }));
        assert_eq!(sent["steps"][1]["args"]["button"], "right");
        assert!(calls.iter().skip(1).all(|(tool, _)| tool == "click"));
    }

    /// What a model once sent: a piece of the JSON as the name of an option.
    #[test]
    fn a_broken_step_is_told_how_to_write_it() {
        let steps = json!({ "pid": 7, "steps": [{ "tool": "set_value", "args\": {": ", " }] });
        let err = prepare("run_steps", &steps).unwrap_err();
        assert!(err.contains(STEP_FORM) && err.contains("call set_value"), "{err}");
    }

    #[test]
    fn a_batch_offers_only_the_steps_that_go_through() {
        let mut spec = json!({ "function": { "description": "", "parameters": { "properties": {
            "steps": { "items": { "properties": { "tool": { "enum": ["click", "double_click", "drag", "move_cursor"] } } } }
        } } } });
        offer("run_steps", &mut spec);
        let offered = spec.pointer("/function/parameters/properties/steps/items/properties/tool/enum").unwrap();
        let offered: Vec<&str> = offered.as_array().unwrap().iter().filter_map(Value::as_str).collect();
        assert!(offered.contains(&"drag") && offered.contains(&"right_click") && !offered.contains(&"move_cursor"));
        for tool in offered {
            assert!(prepare("run_steps", &json!({ "pid": 7, "steps": [{ "tool": tool, "args": {} }] })).is_ok(), "{tool}");
        }
        assert!(POLICY.contains("- drag\n"));
    }

    #[tokio::test]
    async fn a_send_is_asked_however_it_is_aimed() {
        for (name, args) in [
            ("click", json!({ "element_token": "s1:1" })),
            ("click", json!({ "pid": 7, "window_id": 3, "x": 20, "y": 15 })),
            ("click", json!({ "pid": 7, "x": "20", "y": "15" })),
            ("press_key", json!({ "element_token": "s1:1", "key": "Enter" })),
            ("run_steps", json!({ "pid": 7, "window_id": 3, "steps": [{ "click": { "x": 20, "y": 15 } }] })),
        ] {
            assert_eq!(met(name, args.clone()).await.as_deref(), Some("step"), "{name} {args}");
        }
        for (name, args) in [
            ("click", json!({ "pid": 7, "window_id": 3, "x": 300, "y": 300 })),
            ("press_key", json!({ "element_token": "s1:1", "key": "tab" })),
            ("click", json!({ "element_token": "s1:2" })),
        ] {
            assert_eq!(met(name, args.clone()).await, None, "{name} {args}");
        }
    }

    #[tokio::test]
    async fn a_password_field_is_refused_however_it_is_aimed() {
        for (name, args) in [
            ("set_value", json!({ "element_token": "s1:2", "value": "x" })),
            ("type_text", json!({ "pid": 7, "window_id": 3, "x": 20, "y": 55, "text": "x" })),
            ("press_key", json!({ "element_token": "s1:2", "key": "a" })),
            ("hotkey", json!({ "element_token": "s1:2", "keys": ["ctrl", "v"] })),
            ("run_steps", json!({ "pid": 7, "window_id": 3, "steps": [{ "type": { "x": 20, "y": 55, "text": "x" } }] })),
        ] {
            let refused = met(name, args.clone()).await;
            assert_eq!(refused.as_deref(), Some("That is a password field. You type passwords yourself."), "{name} {args}");
        }
        assert_eq!(met("press_key", json!({ "element_token": "s1:2", "key": "tab" })).await, None);
    }

    /// The driver fronts a window to pick from its menu, whatever the delivery mode says.
    #[tokio::test]
    async fn a_menu_asks_for_the_front() {
        let menu = |path: Value| json!({ "pid": 7, "window_id": 3, "path": path, "delivery_mode": "background" });
        assert_eq!(met("invoke_menu", menu(json!(["File", "Save"]))).await.as_deref(), Some("takeover"));
        assert_eq!(met("invoke_menu", menu(json!("File > Send"))).await.as_deref(), Some("takeover step"));
    }

    #[test]
    fn the_send_words_are_english_and_german() {
        let button = |label: &str| sends(&element(label, false, 7));
        for label in ["Send", "Reply all", "Senden", "Bezahlen", "Jetzt kaufen", "Buy now", "Place order", "Submit", "Delete"] {
            assert!(button(label), "{label}");
        }
        for label in ["Save", "Speichern", "OK", "Cancel", "Sendung verfolgen"] {
            assert!(!button(label), "{label}");
        }
        assert!(!sends(&Element { role: "ListItem".into(), ..element("Your order has shipped", false, 7) }));
    }

    // ---- sent and received ----

    fn tools() -> Vec<McpTool> {
        serde_json::from_value(json!([
            { "name": "get_window_state", "inputSchema": { "properties": { "session": {} } } },
            { "name": "run_steps", "inputSchema": { "properties": {} } }
        ]))
        .unwrap()
    }

    #[test]
    fn shape_adds_the_session_only_where_the_schema_has_it() {
        assert_eq!(shape("get_window_state", &json!({}), &tools(), true)["session"], "Poiesis");
        assert!(shape("run_steps", &json!({}), &tools(), true).get("session").is_none());
    }

    #[test]
    fn a_blind_model_asks_for_no_screenshot() {
        let out = shape("get_window_state", &json!({ "include_screenshot": true }), &tools(), false);
        assert_eq!(out["include_screenshot"], false);
        let out = shape("run_steps", &json!({ "observe": { "pid": 7 } }), &tools(), false);
        assert_eq!(out["observe"]["include_screenshot"], false);
        let (sent, _) = prepare("run_steps", &json!({ "steps": [], "observe": true })).unwrap();
        let out = shape("run_steps", &sent, &tools(), false);
        assert_eq!(out["observe"]["include_screenshot"], false);
    }

    #[test]
    fn a_seeing_model_asks_for_1280() {
        for (given, sent) in [(json!({}), 1280), (json!({ "max_image_dimension": 0 }), 1280), (json!({ "max_image_dimension": 4000 }), 1280), (json!({ "max_image_dimension": 800 }), 800)] {
            assert_eq!(shape("get_window_state", &given, &tools(), true)["max_image_dimension"], sent);
        }
    }

    /// Without this the driver lists no elements, and every element_token is refused.
    #[test]
    fn every_read_asks_for_the_elements() {
        for sees in [true, false] {
            assert_eq!(shape("get_window_state", &json!({ "tree_format": "markdown" }), &tools(), sees)["tree_format"], "both");
            assert_eq!(shape("run_steps", &json!({ "observe": {} }), &tools(), sees)["observe"]["tree_format"], "both");
        }
        assert!(shape("run_steps", &json!({}), &tools(), true).get("observe").is_none());
    }

    #[test]
    fn a_picture_comes_with_a_full_read() {
        let read = |args: Value, sees| shape("get_window_state", &args, &tools(), sees).get("since").cloned();
        assert_eq!(read(json!({ "since": "s1" }), true), None);
        assert_eq!(read(json!({ "since": "s1" }), false), Some("s1".into()));
        assert_eq!(read(json!({ "since": "s1", "include_screenshot": false }), true), Some("s1".into()));
        let look = |observe: Value| shape("run_steps", &json!({ "observe": observe }), &tools(), true)["observe"].get("since").cloned();
        assert_eq!(look(json!({ "include_screenshot": true })), Some(Value::Null));
        assert_eq!(look(json!({})), None);
    }

    #[test]
    fn a_batch_has_longer_than_its_own_minute() {
        assert!(limit("run_steps") > Duration::from_secs(60));
        assert_eq!(limit("click"), TIMEOUT);
    }

    /// What 0.73.7 answers to `since`: the rows that changed, under a new snapshot.
    #[test]
    fn rows_that_did_not_change_keep_their_meaning() {
        let mut run = DesktopRun::default();
        seen(&mut run);
        let changes = |id: &str, diff: &str| {
            reply(json!({ "observation": { "ok": true, "state": {
                "snapshot_id": id, "pid": 7, "window_id": 3, "since": "s1", "since_status": "diff", "tree_diff": diff,
                "elements": [{ "element_token": format!("{id}:0"), "role": "Window", "label": "New title" }]
            } } }))
        };
        take_in(&mut run, &changes("s2", "~ [0] Window"), None, false);
        assert_eq!(run.elements["s2:0"].label.as_deref(), Some("New title"));
        assert!(run.elements["s2:2"].is_password);
        take_in(&mut run, &changes("s3", "+ [0] Window\nreindexed: [1-2] -> [2-3]"), None, false);
        assert!(!run.elements.contains_key("s3:2"), "moved rows are read again");
    }

    /// An action's answer repeats the token it used, without what the control is.
    #[test]
    fn an_answer_does_not_make_a_control_forget_itself() {
        let mut run = DesktopRun::default();
        seen(&mut run);
        take_in(&mut run, &reply(json!({ "element_token": "s1:2", "verified": false })), Some((7, Some(3))), false);
        assert!(run.elements["s1:2"].is_password);
    }

    fn reply(structured: Value) -> McpReply {
        McpReply { text: "window_id=3 pid=7 elements=1".into(), images: vec![], structured: Some(structured), is_error: false }
    }

    #[test]
    fn take_in_learns_labels_and_password_fields() {
        let mut run = DesktopRun::default();
        take_in(
            &mut run,
            &reply(json!({ "app_name": "Notepad.exe", "elements": [{
                "element_token": "s:1", "label": "Secret", "role": "edit", "is_password": true,
                "screenshot_frame": { "x": 1.4, "y": 2, "width": 30, "height": 4 }
            }] })),
            Some((7, Some(3))),
            false,
        );
        let e = &run.elements["s:1"];
        assert_eq!((e.label.as_deref(), e.is_password, e.pid), (Some("Secret"), true, Some(7)));
        assert_eq!(e.frame, Some(Rect { x: 1, y: 2, w: 30, h: 4 }));
        assert_eq!(run.names[&7], "Notepad");
    }

    #[test]
    fn the_snapshot_line_is_added_once() {
        let mut run = DesktopRun::default();
        let text = take_in(&mut run, &reply(json!({ "snapshot_id": "s9" })), None, false);
        assert!(text.starts_with("snapshot_id=s9  (element_token is \"s9:N\" for row [N])\n"));
        let again = McpReply { text: text.clone(), ..reply(json!({ "snapshot_id": "s9" })) };
        assert_eq!(take_in(&mut run, &again, None, false), text);
    }

    #[test]
    fn only_the_newest_three_pictures_stay() {
        let dir = tempfile::tempdir().unwrap();
        let mut run = DesktopRun::default();
        let paths: Vec<PathBuf> = (0..5).map(|i| dir.path().join(format!("desktop-{i}.png"))).collect();
        for p in &paths {
            std::fs::write(p, "x").unwrap();
            keep_picture(&mut run, p.clone());
        }
        assert_eq!(paths.iter().map(|p| p.exists()).collect::<Vec<_>>(), [false, false, true, true, true]);
    }

    /// The whole call against a stand-in driver: asked, sent, answered, pictured, logged.
    #[tokio::test]
    async fn a_call_goes_through_and_comes_back_with_a_picture() {
        let _turn = TURN.lock().await;
        let f = Fixture::new();
        f.db.add_capability_grant("desktop-app", "notepad.exe").unwrap();
        let dir = tempfile::tempdir().unwrap();
        let pool = McpPool::new(HashMap::new());
        pool.lock().await.insert(ID.to_string(), fake_driver().await);
        let mut run = run_with(procs());
        let env = f.env("call", "r");
        let (text, view) = call(&env, &mut run, &pool, dir.path(), dir.path(), "get_window_state", &json!({ "pid": 7 }), true)
            .await
            .unwrap();
        assert!(text.contains("snapshot_id=s1") && text.contains("A window."));
        assert!(view.unwrap().is_file());
        // The stand-in lists elements only when asked, as the driver does. So the call that
        // follows may use the token it was given.
        assert_eq!(run.elements["s1:0"].window, Some(3));
        admit(&env, &mut run, "click", &json!({ "element_token": "s1:0" })).await.unwrap();
        let panel = panel_of("call").unwrap();
        assert_eq!((panel.app.as_str(), panel.title.as_str(), panel.live), ("Notepad", "list.txt", true));
        assert_eq!(panel.trail, ["looked at Notepad"]);
        assert_eq!(f.db.count_activity_since("desktop", "did: ", 0).unwrap(), 1);
    }

    /// `VC-9`: what is in front is in front already. Another window of the app is still asked about.
    #[tokio::test]
    async fn a_window_in_front_is_not_asked_about_and_another_one_is() {
        let _turn = TURN.lock().await;
        let f = Fixture::new();
        f.db.add_capability_grant("desktop-app", "notepad.exe").unwrap();
        let mut run = run_with(procs());
        let env = Env { front: Some(3), ..f.env("front", "r") };
        let click = |window: u64| json!({ "pid": 7, "window_id": window, "x": 1, "y": 1, "delivery_mode": "foreground" });
        admit(&env, &mut run, "click", &click(3)).await.unwrap();
        assert_eq!(f.asked(), 0);
        let other = click(4);
        let (out, asked) = tokio::join!(admit(&env, &mut run, "click", &other), f.answer(Decision::Deny));
        assert!(out.unwrap_err().contains("said no"));
        assert_eq!(asked["capability"], "takeover");
    }

    /// `VC-10`: a command without a model asks for a new app like any other call.
    #[tokio::test]
    async fn an_instant_asks_for_a_new_app() {
        let _turn = TURN.lock().await;
        let f = Fixture::new();
        let mut run = run_with(procs());
        let front = crate::voice_control::Front { app: "Notepad".into(), key: "notepad.exe".into(), pid: 7, window_id: 3 };
        let (tool, args) = crate::voice_control::instant::Instant::ScrollDown.call(&front);
        let env = Env { front: Some(3), quick: true, ..f.env("instant", "voice-instant") };
        let (out, asked) = tokio::join!(admit(&env, &mut run, tool, &args), f.answer(Decision::Deny));
        assert_eq!(asked["capability"], "desktop");
        assert!(out.unwrap_err().starts_with("The person said no"));
    }

    fn scroll_front() -> (&'static str, Value) {
        let front = crate::voice_control::Front { app: "Notepad".into(), key: "notepad.exe".into(), pid: 7, window_id: 3 };
        crate::voice_control::instant::Instant::ScrollDown.call(&front)
    }

    /// `D14`: one yes for the app, for this session and no other chat.
    #[tokio::test]
    async fn a_yes_on_the_phone_lasts_for_the_session_and_not_for_another_chat() {
        let _turn = TURN.lock().await;
        let f = Fixture::new();
        let (tool, args) = scroll_front();
        let mut run = run_with(procs());
        let env = Env { remote: true, phone: true, ..f.env("phone", "r1") };
        let (out, asked) = tokio::join!(admit(&env, &mut run, tool, &args), f.answer(Decision::Chat));
        assert_eq!(asked["capability"], "desktop");
        assert!(out.is_ok(), "{out:?}");
        drop(run);
        let mut run = run_with(procs());
        let env = Env { remote: true, phone: true, ..f.env("phone", "r2") };
        assert!(admit(&env, &mut run, tool, &args).await.is_ok(), "not asked again");
        drop(run);
        let mut run = run_with(procs());
        let env = Env { remote: true, phone: true, ..f.env("another", "r3") };
        let (out, asked) = tokio::join!(admit(&env, &mut run, tool, &args), f.answer(Decision::Deny));
        assert_eq!(asked["capability"], "desktop");
        assert!(out.is_err());
    }

    #[tokio::test]
    async fn a_yes_for_always_at_the_computer_does_not_count_on_the_phone() {
        let _turn = TURN.lock().await;
        let f = Fixture::new();
        f.db.add_capability_grant("desktop-app", "notepad.exe").unwrap();
        let (tool, args) = scroll_front();
        let mut run = run_with(procs());
        let env = Env { remote: true, phone: true, ..f.env("phone", "r") };
        let (out, asked) = tokio::join!(admit(&env, &mut run, tool, &args), f.answer(Decision::Deny));
        assert_eq!(asked["capability"], "desktop");
        assert!(out.is_err());
    }

    #[tokio::test]
    async fn an_ordinary_phone_turn_still_asks_each_time() {
        let _turn = TURN.lock().await;
        let f = Fixture::new();
        f.perms.add_chat_app("c", "notepad.exe");
        let (tool, args) = scroll_front();
        let mut run = run_with(procs());
        let env = Env { remote: true, ..f.env("c", "r") };
        let (out, asked) = tokio::join!(admit(&env, &mut run, tool, &args), f.answer(Decision::Deny));
        assert_eq!(asked["capability"], "desktop");
        assert!(out.is_err());
    }

    /// `VC-9`: the bar's kept driver ends when a run works with its own, and only then.
    #[tokio::test]
    async fn the_kept_driver_ends_when_another_one_is_used() {
        let _turn = TURN.lock().await;
        let kept = Arc::new(McpPool::new(HashMap::new()));
        kept.lock().await.insert(ID.to_string(), fake_driver().await);
        keep(&kept);
        end_kept_unless(&kept).await;
        assert!(kept.lock().await.contains_key(ID));
        end_kept_unless(&McpPool::new(HashMap::new())).await;
        assert!(!kept.lock().await.contains_key(ID));
    }

    // ---- step words ----

    #[test]
    fn each_tool_has_its_words() {
        let mut run = DesktopRun::default();
        run.names.insert(7, "Notepad".into());
        run.elements.insert("s:1".into(), element("Text editor", false, 7));
        let said = |name: &str, args: Value, sees: bool| {
            let (v, t) = words(Some(&run), name, &args, sees);
            format!("{v} {t}")
        };
        let on = json!({ "element_token": "s:1" });
        assert_eq!(said("list_windows", json!({}), true), "looked for open windows");
        assert_eq!(said("list_windows", json!({ "app": "notepad" }), true), "looked for notepad");
        assert_eq!(said("get_window_state", json!({ "pid": 7 }), true), "looked at Notepad");
        assert_eq!(said("get_window_state", json!({ "pid": 7 }), false), "read Notepad");
        assert_eq!(said("verify_state", json!({ "pid": 7 }), true), "checked Notepad");
        assert_eq!(said("click", on.clone(), true), "clicked \u{201c}Text editor\u{201d} in Notepad");
        assert_eq!(said("click", json!({ "pid": 7, "count": 2 }), true), "double-clicked in Notepad");
        assert_eq!(said("click", json!({ "pid": 7, "button": "right" }), true), "right-clicked in Notepad");
        assert_eq!(said("type_text", on.clone(), true), "typed into \u{201c}Text editor\u{201d} in Notepad");
        assert_eq!(said("press_key", json!({ "pid": 7, "key": "s", "modifiers": ["ctrl"] }), true), "pressed Ctrl+S in Notepad");
        assert_eq!(said("hotkey", json!({ "pid": 7, "keys": ["ctrl", "s"] }), true), "pressed Ctrl+S in Notepad");
        assert_eq!(said("set_value", on, true), "filled in \u{201c}Text editor\u{201d} in Notepad");
        assert_eq!(said("scroll", json!({ "pid": 7 }), true), "scrolled Notepad");
        assert_eq!(said("invoke_menu", json!({ "pid": 7, "path": ["File", "Save"] }), true), "chose File > Save in Notepad");
        assert_eq!(said("run_steps", json!({ "pid": 7, "steps": [] }), true), "worked in Notepad");
        assert_eq!(words(None, "scroll", &json!({ "pid": 7 }), false).1, "the app");
    }
}
