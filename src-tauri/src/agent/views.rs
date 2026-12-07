//! `EYE-2`/`EYE-3`: a picture a tool hands to a model that can see.
//!
//! A `tool` message takes text only on every OpenAI-compatible server, so the
//! picture goes in a `user` message of its own, after the tool results. In the
//! transcript and the session log that message holds the file's path under
//! [`KEY`], never the bytes. [`expand`] turns it into an image part just before
//! a request is sent, and only the newest one: a picture costs about a page of
//! text on every request it rides along with.

use std::borrow::Cow;
use std::path::Path;

use serde_json::{json, Value};

/// The private key on a view message. It never reaches a provider.
pub const KEY: &str = "poiesis_view";

/// What is sent is at most this large: a wider picture is shrunk, and what is left
/// below the height is cut off. Shrinking a long page to fit would leave it too
/// small to read.
const MAX_WIDTH: u32 = 1280;
const MAX_HEIGHT: u32 = 1600;
/// Over this a PNG is sent as a JPEG instead (every provider has a size limit).
const MAX_PNG_BYTES: usize = 3_500_000;
const JPEG_QUALITY: u8 = 80;
/// A file larger than this is not opened at all.
const MAX_FILE_BYTES: u64 = 32 * 1024 * 1024;

const OLDER: &str = "[An earlier picture of the page, no longer shown.]";
const GONE: &str = "[A picture of the page that is no longer on disk.]";
const NOT_SHOWN: &str = "[A picture of the page, not shown to this model.]";

/// The message that stands for the picture `tool` took.
pub fn message(tool: &str, path: &Path) -> Value {
    let mut m = json!({ "role": "user", "content": format!("[The page after {tool}, as a picture.]") });
    m[KEY] = Value::String(path.to_string_lossy().into_owned());
    m
}

/// Whether this `user` message is a picture rather than something the person said.
pub fn is_view(message: &Value) -> bool {
    message.get(KEY).is_some()
}

/// Turn every view message into what a provider can read. The newest becomes text
/// plus an image part; older ones, and all of them when `see` is false, become a
/// short note. A file that is gone becomes a note too.
pub fn expand(messages: &[Value], see: bool) -> Cow<'_, [Value]> {
    let Some(newest) = messages.iter().rposition(is_view) else {
        return Cow::Borrowed(messages);
    };
    let out = messages
        .iter()
        .enumerate()
        .map(|(i, m)| {
            if !is_view(m) {
                return m.clone();
            }
            let text = m["content"].as_str().unwrap_or_default();
            let content = if !see {
                Value::String(NOT_SHOWN.into())
            } else if i != newest {
                Value::String(OLDER.into())
            } else {
                match m[KEY].as_str().map(|p| data_url(Path::new(p))) {
                    Some(Ok(url)) => json!([
                        { "type": "text", "text": text },
                        { "type": "image_url", "image_url": { "url": url } },
                    ]),
                    _ => Value::String(GONE.into()),
                }
            };
            json!({ "role": "user", "content": content })
        })
        .collect();
    Cow::Owned(out)
}

/// Whether `shown`, as [`expand`] made it from `messages`, carries a picture.
pub fn shows_a_picture(messages: &[Value], shown: &[Value]) -> bool {
    messages.iter().zip(shown).any(|(was, now)| is_view(was) && now["content"].is_array())
}

/// Whether [`data_url`] will cut the bottom off this picture.
pub fn is_cut(path: &Path) -> bool {
    image::image_dimensions(path).is_ok_and(|(width, height)| {
        u64::from(height) * u64::from(width.min(MAX_WIDTH)) > u64::from(MAX_HEIGHT) * u64::from(width)
    })
}

/// The picture as a data URL, at most 1280 px wide and 1600 px high: the file's
/// own PNG when it already fits, else shrunk to the width and cut off at the
/// height, and a JPEG if still too large.
pub fn data_url(path: &Path) -> Result<String, String> {
    use base64::Engine as _;
    let size = std::fs::metadata(path).map_err(|e| e.to_string())?.len();
    if size > MAX_FILE_BYTES {
        return Err("the picture is too large".into());
    }
    let bytes = std::fs::read(path).map_err(|e| e.to_string())?;
    let url = |mime: &str, bytes: &[u8]| {
        format!("data:{mime};base64,{}", base64::engine::general_purpose::STANDARD.encode(bytes))
    };
    let reader = image::ImageReader::new(std::io::Cursor::new(&bytes))
        .with_guessed_format()
        .map_err(|e| e.to_string())?;
    let format = reader.format();
    let (width, height) = reader.into_dimensions().map_err(|e| e.to_string())?;
    let fits = width <= MAX_WIDTH && height <= MAX_HEIGHT;
    if fits && format == Some(image::ImageFormat::Png) && bytes.len() <= MAX_PNG_BYTES {
        return Ok(url("image/png", &bytes));
    }
    let mut img = image::load_from_memory(&bytes).map_err(|e| e.to_string())?;
    if img.width() > MAX_WIDTH {
        img = img.resize(MAX_WIDTH, u32::MAX, image::imageops::FilterType::Triangle);
    }
    if img.height() > MAX_HEIGHT {
        img = img.crop_imm(0, 0, img.width(), MAX_HEIGHT);
    }
    let mut png = Vec::new();
    img.write_to(&mut std::io::Cursor::new(&mut png), image::ImageFormat::Png).map_err(|e| e.to_string())?;
    if png.len() <= MAX_PNG_BYTES {
        return Ok(url("image/png", &png));
    }
    // A JPEG has no transparency, so the picture is flattened first.
    let mut jpeg = Vec::new();
    image::codecs::jpeg::JpegEncoder::new_with_quality(&mut jpeg, JPEG_QUALITY)
        .encode_image(&img.to_rgb8())
        .map_err(|e| e.to_string())?;
    Ok(url("image/jpeg", &jpeg))
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    /// A plain PNG of this size, on disk.
    pub(crate) fn png(dir: &Path, name: &str, width: u32, height: u32) -> std::path::PathBuf {
        let path = dir.join(name);
        image::RgbImage::from_pixel(width, height, image::Rgb([200, 30, 30])).save(&path).unwrap();
        path
    }

    fn size_of(url: &str) -> (u32, u32) {
        use base64::Engine as _;
        let data = url.split_once("base64,").unwrap().1;
        let bytes = base64::engine::general_purpose::STANDARD.decode(data).unwrap();
        let img = image::load_from_memory(&bytes).unwrap();
        (img.width(), img.height())
    }

    #[test]
    fn only_the_newest_view_is_a_picture_and_the_key_never_survives() {
        let dir = tempfile::tempdir().unwrap();
        let (a, b) = (png(dir.path(), "a.png", 4, 4), png(dir.path(), "b.png", 4, 4));
        let messages = vec![
            json!({ "role": "user", "content": "look" }),
            message("browser_screenshot", &a),
            message("browser_screenshot", &b),
        ];
        let shown = expand(&messages, true);
        assert_eq!(shown[0], messages[0]);
        assert_eq!(shown[1], json!({ "role": "user", "content": OLDER }));
        assert_eq!(shown[2]["content"][0]["text"], "[The page after browser_screenshot, as a picture.]");
        assert!(shown[2]["content"][1]["image_url"]["url"].as_str().unwrap().starts_with("data:image/png;base64,"));
        assert!(shown.iter().all(|m| !is_view(m)));
        assert!(shows_a_picture(&messages, &shown));
        // A second pass changes nothing.
        assert_eq!(expand(&shown, false).as_ref(), shown.as_ref());
    }

    #[test]
    fn a_model_that_cannot_see_and_a_file_that_is_gone_get_a_note() {
        let dir = tempfile::tempdir().unwrap();
        let there = vec![message("browser_screenshot", &png(dir.path(), "a.png", 4, 4))];
        let blind = expand(&there, false);
        assert_eq!(blind[0], json!({ "role": "user", "content": NOT_SHOWN }));
        assert!(!shows_a_picture(&there, &blind));
        let gone = vec![message("browser_screenshot", &dir.path().join("nope.png"))];
        assert_eq!(expand(&gone, true)[0]["content"], GONE);
    }

    #[test]
    fn a_transcript_without_views_is_not_copied() {
        let messages = vec![json!({ "role": "user", "content": "hi" })];
        assert!(matches!(expand(&messages, true), Cow::Borrowed(_)));
    }

    #[test]
    fn a_tall_full_page_picture_keeps_its_width_and_is_cut_off() {
        let dir = tempfile::tempdir().unwrap();
        let tall = png(dir.path(), "tall.png", 1280, 6000);
        assert_eq!(size_of(&data_url(&tall).unwrap()), (1280, 1600));
        assert!(is_cut(&tall));
        // A wider one is shrunk first, then cut.
        let wide = png(dir.path(), "wide.png", 2560, 8000);
        assert_eq!(size_of(&data_url(&wide).unwrap()), (1280, 1600));
        assert!(is_cut(&wide));
        let screen = png(dir.path(), "screen.png", 1280, 900);
        assert_eq!(size_of(&data_url(&screen).unwrap()), (1280, 900));
        // A large screen's picture fits once it is shrunk: nothing is cut.
        let hidpi = png(dir.path(), "hidpi.png", 2560, 1800);
        assert_eq!(size_of(&data_url(&hidpi).unwrap()), (1280, 900));
        assert!(!is_cut(&screen) && !is_cut(&hidpi));
        assert!(data_url(&dir.path().join("nope.png")).is_err());
        assert!(!is_cut(&dir.path().join("nope.png")));
    }
}
