//! The name of the app this machine opens a file with, so the file menu can say
//! "Open with Visual Studio Code" instead of "the default app".
//!
//! Only the name: the opening itself stays with the opener plugin. `None` means
//! the OS names nothing, and the menu falls back to the plain wording.

use std::path::Path;

/// Windows keys the association on the extension alone.
#[cfg(windows)]
pub fn name_for(path: &Path) -> Option<String> {
    use windows_sys::Win32::UI::Shell::{
        AssocQueryStringW, ASSOCF_INIT_IGNOREUNKNOWN, ASSOCF_NOTRUNCATE, ASSOCSTR_FRIENDLYAPPNAME,
    };
    let ext: Vec<u16> = format!(".{}\0", path.extension()?.to_str()?).encode_utf16().collect();
    let mut buf = [0u16; 260];
    let mut len = buf.len() as u32;
    // SAFETY: `ext` is NUL-terminated, and `len` is the size of `buf` in characters.
    let hr = unsafe {
        AssocQueryStringW(
            // An unknown extension must fail, not answer with the "Pick an app" dialog.
            ASSOCF_INIT_IGNOREUNKNOWN | ASSOCF_NOTRUNCATE,
            ASSOCSTR_FRIENDLYAPPNAME,
            ext.as_ptr(),
            std::ptr::null(),
            buf.as_mut_ptr(),
            &mut len,
        )
    };
    if hr < 0 {
        return None;
    }
    let end = buf.iter().position(|&c| c == 0)?;
    (end > 0).then(|| String::from_utf16_lossy(&buf[..end]))
}

/// Asks Launch Services through the system's own script host, so no AppKit binding.
#[cfg(target_os = "macos")]
pub fn name_for(path: &Path) -> Option<String> {
    const SCRIPT: &str = "function run(argv) { ObjC.import('AppKit'); \
        const app = $.NSWorkspace.sharedWorkspace.URLForApplicationToOpenURL($.NSURL.fileURLWithPath(argv[0])); \
        return app.isNil() ? '' : ObjC.unwrap(app.lastPathComponent); }";
    let name = stdout_of("osascript", &["-l".as_ref(), "JavaScript".as_ref(), "-e".as_ref(), SCRIPT.as_ref(), path.as_os_str()])?;
    Some(name.strip_suffix(".app").unwrap_or(&name).to_string())
}

/// The freedesktop way: file type, then its default `.desktop` entry, then that entry's name.
#[cfg(all(unix, not(target_os = "macos")))]
pub fn name_for(path: &Path) -> Option<String> {
    use std::path::PathBuf;
    let mime = stdout_of("xdg-mime", &["query".as_ref(), "filetype".as_ref(), path.as_os_str()])?;
    let entry = stdout_of("xdg-mime", &["query".as_ref(), "default".as_ref(), mime.as_ref()])?;

    let home = std::env::var_os("XDG_DATA_HOME")
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|h| Path::new(&h).join(".local/share")));
    let shared = std::env::var("XDG_DATA_DIRS").unwrap_or_else(|_| "/usr/local/share:/usr/share".into());
    home.into_iter().chain(std::env::split_paths(&shared)).find_map(|dir| {
        let text = std::fs::read_to_string(dir.join("applications").join(&entry)).ok()?;
        // The first `Name=` is the main section's; actions come after it.
        text.lines().find_map(|l| l.strip_prefix("Name=")).map(str::to_string)
    })
}

#[cfg(unix)]
fn stdout_of(program: &str, args: &[&std::ffi::OsStr]) -> Option<String> {
    let out = std::process::Command::new(program).args(args).output().ok()?;
    let text = String::from_utf8_lossy(&out.stdout).trim().to_string();
    (out.status.success() && !text.is_empty()).then_some(text)
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;

    #[test]
    fn a_text_file_has_an_app_and_a_made_up_type_has_none() {
        assert!(name_for(Path::new("a.txt")).is_some());
        assert_eq!(name_for(Path::new("a.poiesis-no-such-type")), None);
        assert_eq!(name_for(Path::new("no-extension")), None);
    }
}
