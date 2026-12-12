//! One driver per provider, ported from T3 Code (MIT, https://github.com/pingdotgg/t3code).
use crate::agent::adapter::Driver;

pub mod acp;
pub mod antigravity;
pub mod claude;
pub mod codex;
pub mod cursor;
pub mod fx;
pub mod grok;
pub mod kiro;
pub mod muse;
pub mod opencode;
pub mod pi;

pub const DRIVERS: &[&Driver] = &[
    &claude::DRIVER,
    &codex::DRIVER,
    &antigravity::DRIVER,
    &cursor::DRIVER,
    &grok::DRIVER,
    &opencode::DRIVER,
    &pi::DRIVER,
    &kiro::DRIVER,
    &fx::DRIVER,
    &muse::DRIVER,
];

pub fn driver(kind: &str) -> Option<&'static Driver> {
    DRIVERS.iter().copied().find(|d| d.kind == kind)
}
