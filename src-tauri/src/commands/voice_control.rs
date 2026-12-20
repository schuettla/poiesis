//! Voice control (`VC-2`, `VC-3`): what the bar and the settings call. The work is in
//! `crate::voice_control`.

use tauri::{AppHandle, Emitter, State};

use crate::permissions::Decision;
use crate::voice_control::{self, Problem, Said, View, VoiceControl};
use crate::PoiesisError;

type Cmd<T> = Result<T, PoiesisError>;

// Async, because a window must not be built on the main thread.
#[tauri::command]
pub async fn voice_control_open_cmd(app: AppHandle) -> Cmd<()> {
    voice_control::open(&app).map_err(PoiesisError::Message)
}

#[tauri::command]
pub fn voice_control_close_cmd(app: AppHandle) {
    voice_control::close(&app);
}

#[tauri::command]
pub async fn voice_control_state_cmd(app: AppHandle, control: State<'_, VoiceControl>) -> Cmd<View> {
    Ok(control.view(&app).await)
}

#[tauri::command]
pub async fn voice_control_say_cmd(
    app: AppHandle,
    control: State<'_, VoiceControl>,
    text: String,
) -> Result<Said, Problem> {
    control.say(&app, text, None).await
}

/// A button of a permission card in the bar (`VC-6`).
#[tauri::command]
pub fn voice_control_answer_cmd(app: AppHandle, control: State<'_, VoiceControl>, id: String, decision: Decision) {
    control.answer(&app, &id, decision);
}

#[tauri::command]
pub fn voice_control_stop_cmd(app: AppHandle, control: State<'_, VoiceControl>) {
    control.stop(&app);
}

#[tauri::command]
pub fn voice_control_shortcut_cmd(app: AppHandle, control: State<'_, VoiceControl>, spec: String) -> Cmd<()> {
    control.set_shortcut(&app, &spec).map_err(PoiesisError::Message)
}

/// The main window changed between `light` and `dark`.
#[tauri::command]
pub fn voice_control_mode_cmd(app: AppHandle, control: State<'_, VoiceControl>, mode: String) {
    control.set_mode(&app, &mode);
}

/// `VC-12`: the rings the page over the screen draws.
#[tauri::command]
pub fn voice_control_point_cmd() -> Option<voice_control::bar::Points> {
    voice_control::bar::points()
}

/// `VC-18`: asked before the live model is switched on. Gives what the question says about the price.
#[tauri::command]
pub async fn voice_control_live_check_cmd(mgr: State<'_, crate::runtime::RuntimeManager>) -> Cmd<String> {
    #[cfg(feature = "voice")]
    {
        use crate::runtime::live;
        let key = crate::cloud::get_key(crate::cloud::Provider::OpenRouter)
            .ok_or_else(|| PoiesisError::Message("Add an OpenRouter key in Models first.".into()))?;
        let price = live::check(&mgr.client, &live::models_url(), &key).await.map_err(PoiesisError::Message)?;
        Ok(live::price_line(price))
    }
    #[cfg(not(feature = "voice"))]
    {
        let _ = mgr;
        Err(PoiesisError::Message("This build has no voice.".into()))
    }
}

/// Bring the main window forward, on the bar's chat (`chat`) or on another view (`models`).
#[tauri::command]
pub fn voice_control_show_cmd(app: AppHandle, control: State<'_, VoiceControl>, view: String) {
    crate::tray::show_main(&app);
    let _ = match control.chat().filter(|_| view == "chat") {
        Some(chat) => app.emit(crate::waiting::OPEN_EVENT, chat),
        None => app.emit(voice_control::VIEW_EVENT, view),
    };
}
