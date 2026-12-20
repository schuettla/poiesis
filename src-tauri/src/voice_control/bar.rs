//! `VC-1`: the bar's window. It never takes the focus, so the person's app stays in front and
//! keeps the keyboard.

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, PhysicalPosition, PhysicalSize, WebviewUrl, WebviewWindowBuilder};

use crate::agent::desktop::{Ring, ScreenRect};

/// The window's label. `capabilities/default.json` names it too.
pub const LABEL: &str = "voicebar";
/// The window in logical pixels: a card of 560 x 112 and 12 px around it for its shadow.
const WIDTH: f64 = 584.0;
const HEIGHT: f64 = 136.0;
/// Between the window and the bottom of the work area, in logical pixels.
const BOTTOM_GAP: f64 = 24.0;

/// Where the window goes: centred, just above the bottom of a work area. `work` is x, y, width
/// and height. Everything is in physical pixels, except the sizes above.
fn place(work: (i32, i32, u32, u32), scale: f64) -> (i32, i32) {
    let (x, y, width, height) = work;
    let left = f64::from(x) + (f64::from(width) - WIDTH * scale) / 2.0;
    let top = f64::from(y) + f64::from(height) - (HEIGHT + BOTTOM_GAP) * scale;
    (left.round() as i32, top.round() as i32)
}

/// The place on the monitor the mouse is on, with that monitor's scale.
fn spot(app: &AppHandle) -> tauri::Result<Option<((i32, i32), f64)>> {
    let mouse = app.cursor_position()?;
    let monitor = match app.monitor_from_point(mouse.x, mouse.y)? {
        Some(monitor) => Some(monitor),
        None => app.primary_monitor()?,
    };
    Ok(monitor.map(|m| {
        let area = m.work_area();
        let work = (area.position.x, area.position.y, area.size.width, area.size.height);
        (place(work, m.scale_factor()), m.scale_factor())
    }))
}

/// Opens the bar, or leaves it as it is when it is open. Do not call this on the main thread:
/// on Windows, building a window inside an event handler never returns.
pub fn open(app: &AppHandle) -> tauri::Result<()> {
    if let Some(window) = app.get_webview_window(LABEL) {
        return window.show();
    }
    let spot = spot(app)?;
    // It is built visible on purpose. Only the first show of a window leaves the focus alone; a
    // window built hidden and shown later would take it.
    let mut builder = WebviewWindowBuilder::new(app, LABEL, WebviewUrl::App("voicebar.html".into()))
        .title("Voice control")
        .inner_size(WIDTH, HEIGHT)
        .decorations(false)
        .transparent(true)
        .shadow(false)
        .resizable(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .focusable(false)
        .focused(false);
    if let Some(((x, y), scale)) = spot {
        builder = builder.position(f64::from(x) / scale, f64::from(y) / scale);
    }
    let window = builder.build()?;
    // The builder takes logical pixels only, and with two monitors of different scale those can
    // mean a place on the other one.
    if let Some(((x, y), _)) = spot {
        window.set_position(PhysicalPosition::new(x, y))?;
    }
    #[cfg(windows)]
    crate::mic_permission::allow_for(app, LABEL);
    Ok(())
}

/// Closes the bar for real, so its page is gone and the mic with it.
pub fn close(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(LABEL) {
        let _ = window.destroy();
    }
}

// ---- the ring (`VC-12`) ----

/// The window the rings are drawn in. It lies over one monitor, and every click goes through it.
pub const POINT_LABEL: &str = "voicepoint";
/// The window is there already and has other rings to show.
const POINT_EVENT: &str = "poiesis-voice-point";
/// How long a ring stays.
const POINT_FOR: Duration = Duration::from_secs(10);
/// How often the ringed window is looked at.
const POINT_LOOK: Duration = Duration::from_millis(250);

/// A ring in the screen's pixels, from the top left of its monitor.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Placed {
    pub label: String,
    pub x: i32,
    pub y: i32,
    pub w: i32,
    pub h: i32,
}

/// What the ring's page draws.
#[derive(Debug, Clone, Serialize)]
pub struct Points {
    pub scale: f64,
    pub mode: &'static str,
    pub items: Vec<Placed>,
}

static POINTS: Mutex<Option<Points>> = Mutex::new(None);
/// Counts the showings, so the watcher of an older one leaves a newer one alone.
static POINTING: AtomicU64 = AtomicU64::new(0);

/// What is to be drawn now.
pub fn points() -> Option<Points> {
    POINTS.lock().unwrap_or_else(|e| e.into_inner()).clone()
}

/// The ring from its monitor's top left. A monitor left of the main one starts below zero.
fn placed(origin: (i32, i32), label: &str, r: ScreenRect) -> Placed {
    Placed { label: label.to_string(), x: r.x - origin.0, y: r.y - origin.1, w: r.w, h: r.h }
}

/// Where a window is: `None` when it is gone, hidden or minimized.
#[cfg(windows)]
fn window_place(window_id: u64) -> Option<(i32, i32, i32, i32)> {
    use windows_sys::Win32::Foundation::RECT;
    use windows_sys::Win32::UI::WindowsAndMessaging::{GetWindowRect, IsIconic, IsWindowVisible};

    let window = window_id as usize as _;
    let mut r = RECT { left: 0, top: 0, right: 0, bottom: 0 };
    // SAFETY: the calls only read, and `r` is ours. An id that is no window makes them fail.
    let there = unsafe { IsWindowVisible(window) != 0 && IsIconic(window) == 0 && GetWindowRect(window, &mut r) != 0 };
    there.then_some((r.left, r.top, r.right, r.bottom))
}

#[cfg(not(windows))]
fn window_place(_: u64) -> Option<(i32, i32, i32, i32)> {
    None
}

/// Draws rings over the monitor of the first one, and says how many. They go after ten seconds, or
/// when that window moves or closes. Not on the main thread, as [`open`].
pub fn point(app: &AppHandle, rings: &[Ring]) -> Result<usize, String> {
    // Elsewhere the driver's places are not the screen's pixels.
    if !cfg!(windows) {
        return Err("I can't draw on the screen here yet. Tell them in words.".to_string());
    }
    let control = app.state::<super::VoiceControl>();
    if !control.is_open() {
        return Err("Voice control is closed.".to_string());
    }
    let has_place: Vec<(&Ring, ScreenRect)> =
        rings.iter().filter_map(|ring| Some((ring, ring.screen.filter(|r| r.w > 0 && r.h > 0)?))).collect();
    let Some((first, rect)) = has_place.first().copied() else {
        return Err("This app doesn't say where that control is. Tell them in words.".to_string());
    };
    let window_id = first.at.1;
    let stood = window_id.and_then(window_place);
    if window_id.is_some() && stood.is_none() {
        return Err("That window is minimized or closed. Tell them in words.".to_string());
    }
    let centre = |r: ScreenRect| (f64::from(r.x) + f64::from(r.w) / 2.0, f64::from(r.y) + f64::from(r.h) / 2.0);
    let (x, y) = centre(rect);
    let monitor = app
        .monitor_from_point(x, y)
        .map_err(|e| e.to_string())?
        .ok_or("It is off the screen right now. Scroll to it first, or tell them in words.")?;
    let (at, size) = (*monitor.position(), *monitor.size());
    let on_it = |r: ScreenRect| {
        let (x, y) = centre(r);
        (f64::from(at.x)..f64::from(at.x) + f64::from(size.width)).contains(&x)
            && (f64::from(at.y)..f64::from(at.y) + f64::from(size.height)).contains(&y)
    };
    let items: Vec<Placed> =
        has_place.iter().filter(|(_, r)| on_it(*r)).map(|(ring, r)| placed((at.x, at.y), &ring.label, *r)).collect();
    let count = items.len();
    let mine = POINTING.fetch_add(1, Ordering::SeqCst) + 1;
    let scale = monitor.scale_factor();
    *POINTS.lock().unwrap_or_else(|e| e.into_inner()) = Some(Points { scale, mode: control.mode(), items });
    cover(app, at, size, scale).map_err(|e| format!("I could not draw the ring: {e}"))?;

    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let began = Instant::now();
        loop {
            tokio::time::sleep(POINT_LOOK).await;
            if POINTING.load(Ordering::SeqCst) != mine {
                return;
            }
            if began.elapsed() >= POINT_FOR || window_id.and_then(window_place) != stood {
                unpoint(&app);
                return;
            }
        }
    });
    Ok(count)
}

/// The ring's window over a whole monitor. It takes no focus and no click.
fn cover(app: &AppHandle, at: PhysicalPosition<i32>, size: PhysicalSize<u32>, scale: f64) -> tauri::Result<()> {
    if let Some(window) = app.get_webview_window(POINT_LABEL) {
        window.set_position(at)?;
        window.set_size(size)?;
        return app.emit_to(POINT_LABEL, POINT_EVENT, ());
    }
    // Built visible, as the bar is, so it takes no focus.
    let window = WebviewWindowBuilder::new(app, POINT_LABEL, WebviewUrl::App("voicepoint.html".into()))
        .title("Voice control")
        .position(f64::from(at.x) / scale, f64::from(at.y) / scale)
        .inner_size(f64::from(size.width) / scale, f64::from(size.height) / scale)
        .decorations(false)
        .transparent(true)
        .shadow(false)
        .resizable(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .focusable(false)
        .focused(false)
        .build()?;
    window.set_ignore_cursor_events(true)?;
    // The builder takes logical pixels only, as for the bar.
    window.set_position(at)?;
    window.set_size(size)
}

/// Takes the rings off the screen.
pub fn unpoint(app: &AppHandle) {
    POINTING.fetch_add(1, Ordering::SeqCst);
    *POINTS.lock().unwrap_or_else(|e| e.into_inner()) = None;
    if let Some(window) = app.get_webview_window(POINT_LABEL) {
        let _ = window.destroy();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn it_sits_centred_above_the_bottom_of_the_work_area() {
        // 1920 x 1080 with a taskbar of 48.
        assert_eq!(place((0, 0, 1920, 1032), 1.0), (668, 872));
    }

    #[test]
    fn a_second_monitor_with_its_own_scale_counts() {
        // Right of the first one, at 150 %: the window is 876 x 204 there.
        assert_eq!(place((1920, -200, 2560, 1368), 1.5), (2762, 928));
    }

    #[test]
    fn a_monitor_on_the_left_keeps_its_negative_place() {
        let ring = placed((-1920, 0), "Bold", ScreenRect { x: -1800, y: 100, w: 30, h: 20 });
        assert_eq!(ring, Placed { label: "Bold".into(), x: 120, y: 100, w: 30, h: 20 });
    }
}
