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

fn tool_output_tail(output: &str) -> &str {
    let start = output
        .char_indices()
        .rev()
        .nth(crate::agent::MAX_TOOL_OUTPUT)
        .map_or(0, |(idx, ch)| idx + ch.len_utf8());
    &output[start..]
}

fn append_tool_output(output: &mut String, delta: &str) {
    output.push_str(delta);
    let offset = output.len() - tool_output_tail(output).len();
    output.drain(..offset);
}

fn acp_diff_text(diff: &serde_json::Value) -> Option<String> {
    let path = diff["path"].as_str().unwrap_or_default();
    if let Some(patch) = diff["patch"]["text"]
        .as_str()
        .or_else(|| diff["patch"].as_str())
    {
        return Some(format!("diff {path}\n{patch}"));
    }
    let old = diff["oldText"].as_str();
    let new = diff["newText"].as_str();
    if old.is_none() && new.is_none() {
        return (!path.is_empty()).then(|| format!("diff {path}"));
    }
    let mut output = format!("diff {path}");
    for (prefix, text) in [('-', old), ('+', new)] {
        if let Some(text) = text {
            for line in text.lines() {
                output.push('\n');
                output.push(prefix);
                output.push_str(line);
            }
        }
    }
    Some(output)
}

pub fn driver(kind: &str) -> Option<&'static Driver> {
    DRIVERS.iter().copied().find(|d| d.kind == kind)
}
