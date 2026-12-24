//! Kiro CLI driver (`kiro-cli acp --agent-engine=v3 --auth-method=cli`), ported from T3 Code (MIT).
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
use std::time::Duration;

const KIRO_ACP_ARGS: &[&str] = &["acp", "--agent-engine=v3", "--auth-method=cli"];
const KIRO_DEFAULT_MODEL_SLUG: &str = "default";
const KIRO_FALLBACK_DEFAULT_MODEL: &str = "auto";
const PROBE_TIMEOUT: Duration = Duration::from_secs(15);

pub const DRIVER: Driver = Driver {
    kind: "kiro",
    label: "Kiro",
    binaries: &["kiro-cli"],
    home_env: None,
    login_args: &["login"],
    open,
    models,
    usage,
};

fn acp_config() -> AcpConfig {
    let mut config = AcpConfig::new(KIRO_ACP_ARGS);
    // Kiro's `allow_always` writes a workspace-wide consent rule; restrict auto-allow to `allow_once`.
    config.allow_always_on_permission = false;
    config.ignore_subtask_updates = true;
    config.resolve_model = Some(resolve_kiro_model);
    config.map_mode = Some(map_kiro_mode);
    config
}

fn resolve_kiro_model(raw: &str, _session: &SessionState) -> String {
    if raw == KIRO_DEFAULT_MODEL_SLUG {
        KIRO_FALLBACK_DEFAULT_MODEL.into()
    } else {
        raw.to_owned()
    }
}

fn map_kiro_mode(mode: Mode, session: &SessionState) -> Vec<(&'static str, &'static str)> {
    match mode {
        Mode::Chat => vec![("autopilot", "on")],
        Mode::Plan => {
            let has_plan_mode = session
                .config_options
                .iter()
                .find(|o| o.id == "mode")
                .is_some_and(|o| o.choices.iter().any(|c| c.value == "plan"));
            if has_plan_mode {
                vec![("mode", "plan"), ("autopilot", "off")]
            } else {
                vec![("autopilot", "off")]
            }
        }
    }
}

fn open(launch: Launch) -> Result<Box<dyn Adapter>, String> {
    acp::open(launch, acp_config())
}

fn models(probe: &Probe) -> Result<Vec<ModelInfo>, String> {
    // Running `--list-models` while signed out opens a browser login flow; check `whoami` first.
    let mut whoami = io::command(&probe.cli);
    whoami.args(["whoami", "--format", "json"]);
    for (k, v) in &probe.env {
        whoami.env(k, v);
    }
    if io::run_process(whoami, PROBE_TIMEOUT).is_err() {
        return Err("Kiro CLI is not signed in. Run `kiro-cli login`.".into());
    }

    let mut list_cmd = io::command(&probe.cli);
    list_cmd.args(["chat", "--list-models", "--format", "json"]);
    for (k, v) in &probe.env {
        list_cmd.env(k, v);
    }
    if let Ok(stdout) = io::run_process(list_cmd, PROBE_TIMEOUT) {
        if let Ok(parsed) = serde_json::from_str::<Value>(stdout.trim()) {
            let models = parse_kiro_models(&parsed);
            if !models.is_empty() {
                return Ok(models);
            }
        }
    }

    Ok(fallback_kiro_models())
}

fn usage(_probe: &Probe) -> Result<Limits, String> {
    Ok(Limits {
        unavailable: Some("Kiro does not report usage limits.".into()),
        ..Default::default()
    })
}

fn fallback_kiro_models() -> Vec<ModelInfo> {
    vec![ModelInfo {
        supports_images: None,
        id: KIRO_DEFAULT_MODEL_SLUG.into(),
        name: "Kiro default".into(),
        description: String::new(),
        supports_effort: false,
        effort_levels: Vec::new(),
    }]
}

fn kiro_effort_levels(model_id: &str) -> Vec<String> {
    const CLAUDE: &[&str] = &["low", "medium", "high", "xhigh", "max"];
    const CLAUDE_4_6: &[&str] = &["low", "medium", "high", "max"];
    const GPT_5_6: &[&str] = &["none", "low", "medium", "high", "xhigh", "max"];
    const KIMI_K3: &[&str] = &["low", "high", "max"];
    let slice: &[&str] = match model_id {
        "claude-fable-5.1" | "claude-opus-5.5" | "claude-opus-5" | "claude-opus-4.8"
        | "claude-opus-4.7" | "claude-sonnet-5.5" | "claude-sonnet-5" => CLAUDE,
        "claude-opus-4.6" | "claude-sonnet-4.6" => CLAUDE_4_6,
        "gpt-5.6-sol" | "gpt-5.6-terra" | "gpt-5.6-luna" => GPT_5_6,
        "kimi-k3" => KIMI_K3,
        _ => &[],
    };
    slice.iter().map(|s| (*s).to_owned()).collect()
}

pub(crate) fn parse_kiro_models(value: &Value) -> Vec<ModelInfo> {
    let Some(items) = value["models"].as_array() else {
        return Vec::new();
    };
    if items.is_empty() {
        return Vec::new();
    }
    let default_id = value["default_model"]
        .as_str()
        .unwrap_or(KIRO_FALLBACK_DEFAULT_MODEL);
    let mut out = Vec::with_capacity(items.len() + 1);
    let mut saw_default = false;

    for item in items {
        let Some(model_id) = item["model_id"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        let model_name = item["model_name"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(model_id)
            .to_owned();

        if model_id == default_id {
            saw_default = true;
            out.push(ModelInfo {
                supports_images: None,
                id: KIRO_DEFAULT_MODEL_SLUG.into(),
                name: model_name,
                description: String::new(),
                supports_effort: false,
                effort_levels: Vec::new(),
            });
        } else {
            let effort_levels = kiro_effort_levels(model_id);
            out.push(ModelInfo {
                supports_images: None,
                id: model_id.to_owned(),
                name: model_name,
                description: String::new(),
                supports_effort: !effort_levels.is_empty(),
                effort_levels,
            });
        }
    }

    if !saw_default {
        out.insert(
            0,
            ModelInfo {
                supports_images: None,
                id: KIRO_DEFAULT_MODEL_SLUG.into(),
                name: "Kiro default".into(),
                description: String::new(),
                supports_effort: false,
                effort_levels: Vec::new(),
            },
        );
    }
    out
}

#[cfg(test)]
mod tests {
    #[test]
    fn streams_acp_thinking() {
        super::super::acp::assert_thinking_chunk(&super::acp_config());
    }

    use super::*;
    use serde_json::json;

    #[test]
    fn parses_kiro_list_models_json_with_effort_and_default_slug() {
        let sample = json!({
            "default_model": "auto",
            "models": [
                { "model_id": "auto", "model_name": "Auto" },
                { "model_id": "claude-sonnet-4.6", "model_name": "Claude Sonnet 4.6" },
                { "model_id": "gpt-5.6-sol", "model_name": "GPT 5.6 Sol" }
            ]
        });
        let models = parse_kiro_models(&sample);
        assert_eq!(models.len(), 3);
        assert_eq!(models[0].id, "default");
        assert_eq!(models[0].name, "Auto");
        assert!(!models[0].supports_effort);

        assert_eq!(models[1].id, "claude-sonnet-4.6");
        assert!(models[1].supports_effort);
        assert_eq!(
            models[1].effort_levels,
            vec!["low", "medium", "high", "max"]
        );

        assert_eq!(models[2].id, "gpt-5.6-sol");
        assert_eq!(models[2].effort_levels[0], "none");
    }

    #[test]
    fn kiro_resolves_default_model_and_maps_modes() {
        let session = SessionState::default();
        assert_eq!(resolve_kiro_model("default", &session), "auto");
        assert_eq!(
            resolve_kiro_model("claude-sonnet-4.6", &session),
            "claude-sonnet-4.6"
        );
        assert_eq!(
            map_kiro_mode(Mode::Chat, &session),
            vec![("autopilot", "on")]
        );
        assert_eq!(
            map_kiro_mode(Mode::Plan, &session),
            vec![("autopilot", "off")]
        );
    }
}
