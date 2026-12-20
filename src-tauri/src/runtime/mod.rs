//! Runtime management subsystem — the heart of the architecture (PRD §7.3–7.4).
//!
//! Responsible for: surveying hardware, resolving the correct prebuilt
//! `llama-server` asset, downloading and verifying it, spawning it as a
//! lifecycle-managed child process on a dynamic loopback port, and proxying
//! streamed completions back to the UI.

pub mod decideserver;
pub mod download;
pub mod embedserver;
pub mod gguf;
pub mod hardware;
pub mod imageengine;
pub mod jobobject;
pub mod manager;
pub mod manifest;
pub mod process;
pub mod proxy;
pub mod rerankserver;
#[cfg(feature = "voice")]
pub mod voice;
#[cfg(feature = "voice")]
pub mod live;
#[cfg(feature = "voice")]
pub mod voice_catalog;
#[cfg(feature = "voice")]
pub mod voice_floor;
#[cfg(feature = "voice")]
pub mod voice_session;
#[cfg(feature = "voice")]
pub mod voice_speech;
pub mod watchdog;
pub mod window;

pub use manager::RuntimeManager;
pub use decideserver::DecideManager;
pub use embedserver::EmbedManager;
pub use rerankserver::RerankManager;
