//! Grok driver (ACP runtime), ported from T3 Code (MIT).
use crate::{
    agent::{
        adapter::{Adapter, Driver, Launch, Probe},
        adapters::acp::{self, AcpConfig},
        ModelInfo,
    },
    usage::Limits,
};

pub const DRIVER: Driver = Driver {
    kind: "grok",
    label: "Grok",
    binaries: &["grok"],
    home_env: Some("GROK_HOME"),
    login_args: &["login"],
    open,
    models,
    usage,
};

fn acp_config() -> AcpConfig {
    AcpConfig::new(&["acp"])
}

pub(crate) fn require_credentials(env: &[(String, String)]) -> Result<(), String> {
    let home = env
        .iter()
        .find(|(k, _)| k == "GROK_HOME")
        .map(|(_, v)| std::path::PathBuf::from(v))
        .or_else(|| std::env::var_os("GROK_HOME").map(Into::into))
        .or_else(|| dirs::home_dir().map(|p| p.join(".grok")));
    if home.is_some_and(|p| {
        p.join("auth.json")
            .metadata()
            .is_ok_and(|m| m.is_file() && m.len() > 2)
    }) || (!env.iter().any(|(k, _)| k == "GROK_HOME")
        && std::env::var("XAI_API_KEY").is_ok_and(|v| !v.trim().is_empty()))
    {
        Ok(())
    } else {
        Err("Authentication required".into())
    }
}

fn open(launch: Launch) -> Result<Box<dyn Adapter>, String> {
    require_credentials(&launch.env)?;
    acp::open(launch, acp_config())
}

fn models(probe: &Probe) -> Result<Vec<ModelInfo>, String> {
    require_credentials(&probe.env)?;
    acp::probe_models(probe, &acp_config())
}

fn usage(_probe: &Probe) -> Result<Limits, String> {
    Ok(Limits {
        unavailable: Some("Grok does not report usage limits.".into()),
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
    use crate::agent::adapters::acp::{models_from_session, parse_session_response};
    use serde_json::json;

    #[test]
    fn grok_acp_models_parse_with_reasoning_efforts() {
        let resp = json!({
            "sessionId": "grok-sess-1",
            "configOptions": [
                {
                    "id": "model",
                    "category": "model",
                    "type": "select",
                    "currentValue": "grok-4",
                    "options": [
                        { "value": "grok-4", "name": "Grok 4" },
                        { "value": "grok-3-mini", "name": "Grok 3 Mini" }
                    ]
                }
            ],
            "models": {
                "currentModelId": "grok-4",
                "availableModels": [
                    {
                        "modelId": "grok-4",
                        "name": "Grok 4",
                        "_meta": {
                            "reasoningEfforts": [
                                { "value": "low", "label": "Low" },
                                { "value": "medium", "label": "Medium" },
                                { "value": "high", "label": "High" }
                            ]
                        }
                    },
                    {
                        "modelId": "grok-3-mini",
                        "name": "Grok 3 Mini",
                        "_meta": { "supportsReasoningEffort": false }
                    }
                ]
            }
        });
        let session = parse_session_response(&resp, None, true, true);
        let models = models_from_session(&session);
        assert_eq!(models.len(), 2);
        assert_eq!(models[0].id, "grok-4");
        assert!(models[0].supports_effort);
        assert_eq!(models[0].effort_levels, vec!["low", "medium", "high"]);
        assert!(!models[1].supports_effort);
    }

    #[test]
    fn grok_usage_reports_unavailable() {
        let probe = Probe {
            cli: "grok".into(),
            env: Vec::new(),
        };
        let limits = usage(&probe).unwrap();
        assert!(limits.windows.is_empty());
        assert!(limits.unavailable.is_some());
    }
}
