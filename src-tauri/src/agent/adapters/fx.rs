//! fx CLI driver (`fx acp` via shared ACP client + `fx status`/`fx models` CLI probe),
//! ported from T3 Code (MIT).
use crate::{
    agent::{
        adapter::{Adapter, Driver, Launch, Probe},
        adapters::acp::{self, AcpConfig, SessionState},
        Mode, ModelInfo,
    },
    io,
    usage::Limits,
};
use serde_json::Value;
use std::{collections::HashSet, fs, path::PathBuf, time::Duration};

const PROBE_TIMEOUT: Duration = Duration::from_secs(15);
const FX_DEFAULT_MODEL_SLUG: &str = "default";
const FX_EFFORT_LEVELS: &[&str] = &["auto", "low", "medium", "high", "xhigh", "max"];
const FX_BUILT_IN_BACKENDS: &[(&str, &str)] = &[
    ("gateway", "Vercel AI Gateway"),
    ("codex", "Codex subscription"),
    ("grok", "Grok subscription"),
];

pub const DRIVER: Driver = Driver {
    kind: "fx",
    label: "fx",
    binaries: &["fx"],
    home_env: Some("FX_HOME"),
    login_args: &["login"],
    open,
    models,
    usage,
};

fn acp_config() -> AcpConfig {
    let mut config = AcpConfig::new(&["acp"]);
    config.resolve_model = Some(resolve_fx_model);
    config.map_mode = Some(map_fx_mode);
    config
}

fn resolve_fx_model(raw: &str, session: &SessionState) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed == FX_DEFAULT_MODEL_SLUG {
        return String::new();
    }
    if session.models.iter().any(|m| m.id == trimmed) {
        return trimmed.to_owned();
    }
    // shortcut: AcpConfig::resolve_model returns one model id and cannot also switch `provider`;
    // strip known `<backend>:` prefix so models on the active backend match fx's `model` option.
    if let Some((backend, model)) = trimmed.split_once(':') {
        let is_builtin = FX_BUILT_IN_BACKENDS
            .iter()
            .any(|(id, _)| id.eq_ignore_ascii_case(backend));
        let is_advertised = session
            .config_options
            .iter()
            .find(|o| o.id == "provider")
            .is_some_and(|o| o.choices.iter().any(|c| c.value == backend));
        if (is_builtin || is_advertised) && !model.trim().is_empty() {
            return model.trim().to_owned();
        }
    }
    trimmed.to_owned()
}

fn map_fx_mode(mode: Mode, session: &SessionState) -> Vec<(&'static str, &'static str)> {
    let has_mode = |candidate: &str| {
        session
            .config_options
            .iter()
            .find(|o| o.id == "mode")
            .is_some_and(|o| o.choices.iter().any(|c| c.value == candidate))
            || session.modes.iter().any(|m| m.id == candidate)
    };
    let target = match mode {
        Mode::Plan => "ask",
        Mode::Chat => ["full-access", "auto", "code"]
            .into_iter()
            .find(|m| has_mode(m))
            .unwrap_or("auto"),
    };
    vec![("mode", target)]
}

fn open(launch: Launch) -> Result<Box<dyn Adapter>, String> {
    acp::open(launch, acp_config())
}

fn env_var<'a>(env: &'a [(String, String)], key: &str) -> Option<&'a str> {
    env.iter()
        .find(|(k, _)| k.eq_ignore_ascii_case(key))
        .map(|(_, v)| v.as_str())
        .map(str::trim)
        .filter(|v| !v.is_empty())
}

fn fx_profile_dir(env: &[(String, String)]) -> Option<PathBuf> {
    if let Some(fx_home) = env_var(env, "FX_HOME") {
        return Some(PathBuf::from(fx_home));
    }
    if let Some(home) = env_var(env, "HOME").or_else(|| env_var(env, "USERPROFILE")) {
        return Some(PathBuf::from(home).join(".fx"));
    }
    dirs::home_dir().map(|h| h.join(".fx"))
}

fn is_valid_backend_id(id: &str) -> bool {
    let mut chars = id.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    if !first.is_ascii_alphabetic() {
        return false;
    }
    if !chars.all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-') {
        return false;
    }
    !FX_BUILT_IN_BACKENDS
        .iter()
        .any(|(builtin, _)| builtin.eq_ignore_ascii_case(id))
}

fn parse_configured_backends(raw: &str) -> Vec<String> {
    let Ok(parsed) = serde_json::from_str::<Value>(raw) else {
        return Vec::new();
    };
    let Some(providers) = parsed["providers"].as_object() else {
        return Vec::new();
    };
    let mut ids: Vec<String> = providers
        .keys()
        .filter(|id| is_valid_backend_id(id))
        .cloned()
        .collect();
    ids.sort();
    ids
}

fn read_configured_backends(env: &[(String, String)]) -> Vec<String> {
    let Some(dir) = fx_profile_dir(env) else {
        return Vec::new();
    };
    fs::read_to_string(dir.join("settings.json"))
        .map(|raw| parse_configured_backends(&raw))
        .unwrap_or_default()
}

fn run_fx_json(probe: &Probe, args: &[&str], extra_env: &[(&str, &str)]) -> Result<Value, String> {
    let mut cmd = io::command(&probe.cli);
    cmd.args(args);
    for (k, v) in &probe.env {
        cmd.env(k, v);
    }
    for (k, v) in extra_env {
        cmd.env(k, v);
    }
    let stdout = io::run_process(cmd, PROBE_TIMEOUT)?;
    serde_json::from_str::<Value>(stdout.trim())
        .map_err(|e| format!("fx returned invalid JSON: {e}"))
}

fn fx_effort_levels() -> Vec<String> {
    FX_EFFORT_LEVELS.iter().map(|&s| s.to_owned()).collect()
}

fn parse_backend_models(backend_id: &str, backend_name: &str, value: &Value) -> Vec<ModelInfo> {
    let Some(ids) = value["ids"].as_array() else {
        return Vec::new();
    };
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for raw_id in ids {
        let Some(model_id) = raw_id.as_str().map(str::trim).filter(|s| !s.is_empty()) else {
            continue;
        };
        if !seen.insert(model_id.to_owned()) {
            continue;
        }
        out.push(ModelInfo {
            supports_images: None,
            id: format!("{backend_id}:{model_id}"),
            name: model_id.to_owned(),
            description: backend_name.to_owned(),
            supports_effort: true,
            effort_levels: fx_effort_levels(),
        });
    }
    out
}

fn models(probe: &Probe) -> Result<Vec<ModelInfo>, String> {
    // Never open `fx acp` to list models; every ACP session persists under `~/.fx`.
    let base_status = run_fx_json(probe, &["status", "--json"], &[]).ok();
    let default_model = base_status
        .as_ref()
        .and_then(|s| s["model"].as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let mut out = vec![ModelInfo {
        supports_images: None,
        id: FX_DEFAULT_MODEL_SLUG.into(),
        name: match default_model {
            Some(m) => format!("Default ({m})"),
            None => "Default".into(),
        },
        description: String::new(),
        supports_effort: true,
        effort_levels: fx_effort_levels(),
    }];

    let mut backends: Vec<(String, String)> = FX_BUILT_IN_BACKENDS
        .iter()
        .map(|(id, name)| ((*id).to_owned(), (*name).to_owned()))
        .collect();
    for custom in read_configured_backends(&probe.env) {
        backends.push((custom.clone(), custom));
    }

    let mut any_ok = base_status.is_some();
    for (id, name) in backends {
        let env = [
            ("FX_PROVIDER", id.as_str()),
            ("FX_MODEL", FX_DEFAULT_MODEL_SLUG),
        ];
        let status = run_fx_json(probe, &["status", "--json"], &env).ok();
        if status.is_some() {
            any_ok = true;
        }
        let signed_out = status
            .as_ref()
            .and_then(|s| s["auth"].as_str())
            .map(str::trim)
            == Some("missing");
        if signed_out {
            continue;
        }
        if let Ok(models_json) = run_fx_json(probe, &["models", "--json"], &env) {
            any_ok = true;
            out.extend(parse_backend_models(&id, &name, &models_json));
        }
    }

    if !any_ok {
        return Err("Failed to query fx CLI status and models.".into());
    }
    Ok(out)
}

fn usage(_probe: &Probe) -> Result<Limits, String> {
    Ok(Limits {
        plan: None,
        windows: Vec::new(),
        unavailable: Some("fx usage limits are unavailable.".into()),
        ..Default::default()
    })
}

#[cfg(test)]
mod tests {
    #[test]
    fn streams_acp_thinking() {
        super::super::acp::assert_thinking_chunk(&super::acp_config());
    }

    use super::*;
    use crate::agent::adapters::acp::{ConfigOption, ModeOption, ModelCandidate, SelectChoice};
    use serde_json::json;

    #[test]
    fn parses_custom_backends_and_excludes_builtins() {
        let raw = r#"{
            "providers": {
                "gateway": {},
                "Codex": {},
                "openrouter": {},
                "my-proxy_2": {},
                "1invalid": {},
                "bad space": {}
            }
        }"#;
        assert_eq!(
            parse_configured_backends(raw),
            vec!["my-proxy_2", "openrouter"]
        );
    }

    #[test]
    fn parses_backend_models_and_deduplicates() {
        let parsed = parse_backend_models(
            "codex",
            "Codex subscription",
            &json!({ "ids": ["gpt-5", "gpt-5", "gpt-5-mini", ""] }),
        );
        assert_eq!(parsed.len(), 2);
        assert_eq!(parsed[0].id, "codex:gpt-5");
        assert_eq!(parsed[0].name, "gpt-5");
        assert_eq!(parsed[0].description, "Codex subscription");
        assert!(parsed[0].supports_effort);
        assert_eq!(parsed[1].id, "codex:gpt-5-mini");
    }

    #[test]
    fn resolves_fx_models_and_maps_modes() {
        let session = SessionState {
            config_options: vec![
                ConfigOption {
                    id: "mode".into(),
                    category: Some("mode".into()),
                    kind: "select".into(),
                    current_value: Some("auto".into()),
                    choices: vec![
                        SelectChoice {
                            value: "ask".into(),
                            name: "Ask".into(),
                            description: None,
                        },
                        SelectChoice {
                            value: "auto".into(),
                            name: "Auto".into(),
                            description: None,
                        },
                        SelectChoice {
                            value: "full-access".into(),
                            name: "Full access".into(),
                            description: None,
                        },
                    ],
                },
                ConfigOption {
                    id: "provider".into(),
                    category: None,
                    kind: "select".into(),
                    current_value: Some("gateway".into()),
                    choices: vec![SelectChoice {
                        value: "openrouter".into(),
                        name: "openrouter".into(),
                        description: None,
                    }],
                },
            ],
            modes: vec![ModeOption {
                id: "code".into(),
                name: "Code".into(),
            }],
            models: vec![ModelCandidate {
                id: "anthropic/claude-sonnet-4".into(),
                name: "Claude Sonnet 4".into(),
                description: None,
                meta: None,
            }],
            ..SessionState::default()
        };

        assert_eq!(resolve_fx_model("default", &session), "");
        assert_eq!(
            resolve_fx_model("gateway:anthropic/claude-sonnet-4", &session),
            "anthropic/claude-sonnet-4"
        );
        assert_eq!(
            resolve_fx_model("openrouter:z-ai/glm-4", &session),
            "z-ai/glm-4"
        );
        assert_eq!(
            map_fx_mode(Mode::Chat, &session),
            vec![("mode", "full-access")]
        );
        assert_eq!(map_fx_mode(Mode::Plan, &session), vec![("mode", "ask")]);
    }
}
