//! `CU-18`: the two permissions macOS asks for before a program may look at another app's
//! window or act in it. Given to Poiesis, they also cover the driver it starts (D7). The
//! only place with these calls. On every other system there is nothing to allow.

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Permission {
    Accessibility,
    ScreenRecording,
}

impl Permission {
    /// The word the experiment card uses.
    pub fn from_word(word: &str) -> Option<Self> {
        match word {
            "accessibility" => Some(Self::Accessibility),
            "screen" => Some(Self::ScreenRecording),
            _ => None,
        }
    }
}

/// Never shows anything.
#[cfg(not(target_os = "macos"))]
pub fn granted(_: Permission) -> bool {
    true
}

/// Never shows anything.
#[cfg(target_os = "macos")]
pub fn granted(permission: Permission) -> bool {
    match permission {
        // SAFETY: no options, so the call only reads.
        Permission::Accessibility => unsafe { mac::AXIsProcessTrustedWithOptions(std::ptr::null()) != 0 },
        // SAFETY: the call only reads.
        Permission::ScreenRecording => unsafe { mac::CGPreflightScreenCaptureAccess() },
    }
}

#[cfg(not(target_os = "macos"))]
pub fn ask(_: Permission) -> Result<(), String> {
    Ok(())
}

/// Let macOS ask, which also puts Poiesis in the list, then open that list in System Settings.
/// macOS asks only once, so the settings page is what helps after that.
#[cfg(target_os = "macos")]
pub fn ask(permission: Permission) -> Result<(), String> {
    use core_foundation::base::TCFType;
    use core_foundation::boolean::CFBoolean;
    use core_foundation::dictionary::CFDictionary;
    use core_foundation::string::CFString;

    let page = match permission {
        Permission::Accessibility => {
            // SAFETY: the key is a constant string of the framework, and the dictionary lives
            // until after the call.
            unsafe {
                let prompt = CFString::wrap_under_get_rule(mac::kAXTrustedCheckOptionPrompt);
                let options = CFDictionary::from_CFType_pairs(&[(prompt.as_CFType(), CFBoolean::true_value().as_CFType())]);
                mac::AXIsProcessTrustedWithOptions(options.as_concrete_TypeRef());
            }
            "Privacy_Accessibility"
        }
        Permission::ScreenRecording => {
            // SAFETY: the call takes nothing.
            unsafe { mac::CGRequestScreenCaptureAccess() };
            "Privacy_ScreenCapture"
        }
    };
    std::process::Command::new("/usr/bin/open")
        .arg(format!("x-apple.systempreferences:com.apple.preference.security?{page}"))
        .spawn()
        .map(|_| ())
        .map_err(|e| format!("I couldn't open System Settings: {e}"))
}

#[cfg(target_os = "macos")]
mod mac {
    use core_foundation::dictionary::CFDictionaryRef;
    use core_foundation::string::CFStringRef;

    #[link(name = "ApplicationServices", kind = "framework")]
    extern "C" {
        pub static kAXTrustedCheckOptionPrompt: CFStringRef;
        /// Returns a `Boolean`, which is an unsigned char.
        pub fn AXIsProcessTrustedWithOptions(options: CFDictionaryRef) -> u8;
    }

    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        pub fn CGPreflightScreenCaptureAccess() -> bool;
        pub fn CGRequestScreenCaptureAccess() -> bool;
    }
}
