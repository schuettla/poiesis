//! `VC-17`: is the computer locked, and keeping it awake while a phone works with it. I never
//! unlock it, and never ask for or keep the Windows password.

/// `WTS_SESSIONSTATE_LOCK`. Unknown counts as not locked.
#[cfg_attr(not(windows), allow(dead_code))]
fn locked(flags: i32) -> bool {
    flags == 0
}

#[cfg(windows)]
pub fn is_locked() -> bool {
    use windows_sys::Win32::System::RemoteDesktop::{
        WTSFreeMemory, WTSQuerySessionInformationW, WTSSessionInfoEx, WTSINFOEXW, WTS_CURRENT_SERVER_HANDLE,
        WTS_CURRENT_SESSION,
    };

    let mut buffer: *mut u16 = std::ptr::null_mut();
    let mut bytes = 0u32;
    // SAFETY: the call only reads, and gives a buffer that is freed below.
    let got = unsafe {
        WTSQuerySessionInformationW(WTS_CURRENT_SERVER_HANDLE, WTS_CURRENT_SESSION, WTSSessionInfoEx, &mut buffer, &mut bytes)
    };
    if got == 0 || buffer.is_null() {
        return false;
    }
    // SAFETY: the buffer is a `WTSINFOEXW` when it is long enough, and level 1 is the only level.
    let is_locked = bytes as usize >= std::mem::size_of::<WTSINFOEXW>()
        && unsafe {
            let info = &*buffer.cast::<WTSINFOEXW>();
            info.Level == 1 && locked(info.Data.WTSInfoExLevel1.SessionFlags)
        };
    // SAFETY: the buffer came from the call above.
    unsafe { WTSFreeMemory(buffer.cast()) };
    is_locked
}

#[cfg(not(windows))]
pub fn is_locked() -> bool {
    false
}

/// Keeps the computer and its screen on until it is dropped. A screen saver still starts.
pub struct Awake {
    #[cfg(windows)]
    _held: std::sync::mpsc::Sender<()>,
}

impl Awake {
    #[cfg(windows)]
    pub fn hold() -> Self {
        use windows_sys::Win32::System::Power::{
            SetThreadExecutionState, ES_CONTINUOUS, ES_DISPLAY_REQUIRED, ES_SYSTEM_REQUIRED,
        };

        let (held, released) = std::sync::mpsc::channel::<()>();
        // The state belongs to the thread that set it, so one thread holds it and lets go.
        std::thread::spawn(move || {
            // SAFETY: the call only changes this thread's own execution state.
            unsafe { SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED | ES_DISPLAY_REQUIRED) };
            // Returns when `Awake` is dropped.
            let _ = released.recv();
            unsafe { SetThreadExecutionState(ES_CONTINUOUS) };
        });
        Awake { _held: held }
    }

    #[cfg(not(windows))]
    pub fn hold() -> Self {
        Awake {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unknown_is_not_locked() {
        assert!(locked(0));
        assert!(!locked(1), "unlocked");
        assert!(!locked(-1), "unknown");
    }
}
