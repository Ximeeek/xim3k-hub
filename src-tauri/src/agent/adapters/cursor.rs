//! Cursor driver (ACP runtime + HTTP model catalog & usage limits), ported from T3 Code (MIT).
use crate::{
    agent::{
        adapter::{Adapter, Driver, Launch, Probe},
        adapters::acp::{self, AcpConfig},
        ModelInfo,
    },
    usage::{Limits, UsageWindow, WindowKind},
};
use serde_json::{json, Value};
use std::time::Duration;

const DEFAULT_CURSOR_BACKEND_URL: &str = "https://api.cursor.com";
const DEFAULT_CURSOR_API_ENDPOINT: &str = "https://api2.cursor.sh";
const HTTP_TIMEOUT: Duration = Duration::from_secs(10);

pub const DRIVER: Driver = Driver {
    kind: "cursor",
    label: "Cursor",
    binaries: &["cursor-agent", "agent"],
    home_env: None,
    login_args: &["login"],
    open,
    models,
    usage,
};

fn acp_config() -> AcpConfig {
    AcpConfig::new(&["acp"])
}

fn open(launch: Launch) -> Result<Box<dyn Adapter>, String> {
    acp::open(launch, acp_config())
}

fn models(probe: &Probe) -> Result<Vec<ModelInfo>, String> {
    if let Some(api_key) = env_value(&probe.env, "CURSOR_API_KEY") {
        let base_url = env_value(&probe.env, "CURSOR_BACKEND_URL")
            .unwrap_or_else(|| DEFAULT_CURSOR_BACKEND_URL.into());
        let base_url = base_url.trim_end_matches('/');
        if let Ok(list) = fetch_catalog_models(base_url, &api_key) {
            if !list.is_empty() {
                return Ok(list);
            }
        }
    }
    acp::probe_models(probe, &acp_config())
}

fn usage(probe: &Probe) -> Result<Limits, String> {
    let endpoint = env_value(&probe.env, "CURSOR_API_ENDPOINT")
        .unwrap_or_else(|| DEFAULT_CURSOR_API_ENDPOINT.into());
    let endpoint = endpoint.trim_end_matches('/');

    let mut token = env_value(&probe.env, "CURSOR_AUTH_TOKEN");
    if token.is_none() {
        if let Some(api_key) = env_value(&probe.env, "CURSOR_API_KEY") {
            if endpoint != DEFAULT_CURSOR_API_ENDPOINT {
                return Ok(Limits {
                    unavailable: Some(
                        "Cursor usage for an API key requires the default Cursor endpoint.".into(),
                    ),
                    ..Default::default()
                });
            }
            token = exchange_api_key(&api_key).ok();
        }
    }

    let Some(token) = token else {
        return Ok(Limits {
            unavailable: Some(
                "Sign in with Cursor (`CURSOR_AUTH_TOKEN` or `CURSOR_API_KEY`) to read usage limits."
                    .into(),
            ),
            ..Default::default()
        });
    };

    match fetch_usage_limits(endpoint, &token) {
        Ok(limits) => Ok(limits),
        Err(message) => Ok(Limits {
            unavailable: Some(message),
            ..Default::default()
        }),
    }
}

fn env_value(env: &[(String, String)], key: &str) -> Option<String> {
    env.iter()
        .rev()
        .find(|(k, _)| k == key)
        .map(|(_, v)| v.trim())
        .filter(|v| !v.is_empty())
        .map(str::to_owned)
        .or_else(|| {
            std::env::var(key)
                .ok()
                .map(|v| v.trim().to_owned())
                .filter(|v| !v.is_empty())
        })
}

fn http_client() -> Result<reqwest::blocking::Client, String> {
    reqwest::blocking::Client::builder()
        .connect_timeout(HTTP_TIMEOUT)
        .timeout(HTTP_TIMEOUT)
        .build()
        .map_err(|e| format!("Cannot build HTTP client: {e}"))
}

fn fetch_catalog_models(base_url: &str, api_key: &str) -> Result<Vec<ModelInfo>, String> {
    let client = http_client()?;
    let resp = client
        .get(format!("{base_url}/v1/models"))
        .bearer_auth(api_key)
        .send()
        .map_err(|e| format!("Cursor model request failed: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!(
            "Cursor /v1/models returned HTTP {}.",
            resp.status()
        ));
    }
    let body: Value = resp
        .json()
        .map_err(|e| format!("Invalid Cursor /v1/models JSON: {e}"))?;
    Ok(parse_catalog_models(&body))
}

fn exchange_api_key(api_key: &str) -> Result<String, String> {
    let client = http_client()?;
    let resp = client
        .post(format!(
            "{DEFAULT_CURSOR_API_ENDPOINT}/auth/exchange_user_api_key"
        ))
        .bearer_auth(api_key)
        .json(&json!({}))
        .send()
        .map_err(|e| format!("Cursor API key exchange failed: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!(
            "Cursor API key exchange returned HTTP {}.",
            resp.status()
        ));
    }
    let body: Value = resp
        .json()
        .map_err(|e| format!("Invalid Cursor key exchange JSON: {e}"))?;
    body["accessToken"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .ok_or_else(|| "Cursor key exchange omitted accessToken.".into())
}

fn fetch_usage_limits(endpoint: &str, token: &str) -> Result<Limits, String> {
    let client = http_client()?;
    let resp = client
        .post(format!(
            "{endpoint}/aiserver.v1.DashboardService/GetCurrentPeriodUsage"
        ))
        .bearer_auth(token)
        .header("connect-protocol-version", "1")
        .header("x-cursor-client-type", "cli")
        .json(&json!({}))
        .send()
        .map_err(|e| format!("Could not read Cursor usage limits: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!(
            "Cursor usage endpoint returned HTTP {}.",
            resp.status()
        ));
    }
    let body: Value = resp
        .json()
        .map_err(|e| format!("Invalid Cursor usage JSON: {e}"))?;
    Ok(cursor_usage_response_to_limits(&body))
}

pub(crate) fn parse_catalog_models(body: &Value) -> Vec<ModelInfo> {
    let Some(items) = body["items"].as_array() else {
        return Vec::new();
    };
    items
        .iter()
        .filter_map(|item| {
            let id = item["id"].as_str()?.trim().to_owned();
            if id.is_empty() {
                return None;
            }
            let name = item["displayName"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or(&id)
                .to_owned();
            let description = item["description"].as_str().unwrap_or("").trim().to_owned();
            let effort_levels = item["parameters"]
                .as_array()
                .and_then(|params| {
                    params.iter().find(|p| {
                        matches!(
                            p["id"].as_str(),
                            Some("effort" | "reasoning" | "reasoningEffort")
                        )
                    })
                })
                .and_then(|p| p["values"].as_array())
                .map(|vals| {
                    vals.iter()
                        .filter_map(|v| v["value"].as_str().map(str::to_owned))
                        .collect::<Vec<_>>()
                })
                .unwrap_or_default();
            Some(ModelInfo {
                supports_images: None,
                id,
                name,
                description,
                supports_effort: !effort_levels.is_empty(),
                effort_levels,
            })
        })
        .collect()
}

pub(crate) fn cursor_usage_response_to_limits(body: &Value) -> Limits {
    const WINDOWS: &[(&str, &str)] = &[
        ("totalPercentUsed", "Total"),
        ("autoPercentUsed", "Auto"),
        ("apiPercentUsed", "API"),
    ];

    let resets_at = parse_epoch_ms_iso(&body["billingCycleEnd"]);
    let mut windows = Vec::new();
    if let Some(plan) = body["planUsage"].as_object() {
        for &(id, label) in WINDOWS {
            let Some(raw) = plan.get(id).and_then(Value::as_f64) else {
                continue;
            };
            if !raw.is_finite() {
                continue;
            }
            windows.push(UsageWindow {
                scope: Default::default(),
                duration_minutes: None,
                id: id.into(),
                kind: WindowKind::Other,
                label: label.into(),
                used_percent: raw.clamp(0.0, 100.0),
                resets_at: resets_at.clone(),
            });
        }
    }

    if windows.is_empty() {
        Limits {
            unavailable: Some("Cursor usage limits are not available for this account.".into()),
            ..Default::default()
        }
    } else {
        Limits {
            plan: None,
            windows,
            unavailable: None,
            ..Default::default()
        }
    }
}

fn parse_epoch_ms_iso(val: &Value) -> Option<String> {
    let ms = match val {
        Value::Number(n) => n.as_u64(),
        Value::String(s) => s.trim().parse::<u64>().ok(),
        _ => None,
    }?;
    if ms == 0 {
        return None;
    }
    let (secs, millis) = (ms / 1000, ms % 1000);
    let rem = secs % 86_400;
    let z = (secs / 86_400) as i64 + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    Some(format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}.{millis:03}Z",
        rem / 3600,
        rem % 3600 / 60,
        rem % 60
    ))
}

#[cfg(test)]
mod tests {
    #[test]
    fn streams_acp_thinking() {
        super::super::acp::assert_thinking_chunk(&super::acp_config());
    }

    use super::*;

    #[test]
    fn parses_cursor_catalog_models_and_effort_params() {
        let sample = json!({
            "items": [
                {
                    "id": "claude-4.5-sonnet",
                    "displayName": "Claude 4.5 Sonnet",
                    "description": "Balanced coding model",
                    "parameters": [
                        {
                            "id": "reasoning",
                            "values": [
                                { "value": "low" },
                                { "value": "high" }
                            ]
                        }
                    ]
                },
                {
                    "id": "auto",
                    "displayName": "Auto"
                }
            ]
        });
        let models = parse_catalog_models(&sample);
        assert_eq!(models.len(), 2);
        assert_eq!(models[0].id, "claude-4.5-sonnet");
        assert_eq!(models[0].name, "Claude 4.5 Sonnet");
        assert!(models[0].supports_effort);
        assert_eq!(models[0].effort_levels, vec!["low", "high"]);
        assert!(!models[1].supports_effort);
        assert!(models[1].effort_levels.is_empty());
    }

    #[test]
    fn parses_cursor_usage_limits_json() {
        let sample = json!({
            "billingCycleStart": 1796800000000_u64,
            "billingCycleEnd": "1796857505000",
            "planUsage": {
                "totalPercentUsed": 42.5,
                "autoPercentUsed": 150.0,
                "apiPercentUsed": 10.0
            }
        });
        let limits = cursor_usage_response_to_limits(&sample);
        assert!(limits.unavailable.is_none());
        assert_eq!(limits.windows.len(), 3);
        assert_eq!(limits.windows[0].id, "totalPercentUsed");
        assert_eq!(limits.windows[0].used_percent, 42.5);
        assert_eq!(
            limits.windows[0].resets_at.as_deref(),
            Some("2026-12-09T23:05:05.000Z")
        );
        assert_eq!(limits.windows[1].used_percent, 100.0);

        let empty = cursor_usage_response_to_limits(&json!({}));
        assert!(empty.windows.is_empty());
        assert!(empty.unavailable.is_some());
    }
}
