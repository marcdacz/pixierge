//! Shared Pixierge application engine.

#[cfg(target_os = "macos")]
pub mod catalog;

#[cfg(target_os = "macos")]
pub mod scoped_source;

#[cfg(target_os = "macos")]
pub mod source_session;
