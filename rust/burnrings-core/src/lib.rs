//! The BurnRings collector core and its Antigravity source, in Rust.
//!
//! A spike: one source ported from the JavaScript collector (`collector/`),
//! with the part of the core it rides on. `src/main.rs` is the process;
//! everything else is here so that it can be tested without one.

pub mod antigravity;
pub mod collector;
pub mod gauge;
pub mod history;
pub mod http;
pub mod lock;
pub mod method;
pub mod model;
pub mod refresh;
pub mod settings;
pub mod source;
pub mod statusline;
pub mod text;
pub mod tokens;
pub mod widget;
