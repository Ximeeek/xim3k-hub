//! Optional presentation contract, separate from the schema-1 launch manifest.
use crate::catalog::{self, CatalogEntry, ConfigField};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SetupSpec {
    pub schema_version: u32,
    pub title: String,
    pub description: String,
    pub fields: Vec<ConfigField>,
    pub profiles: Vec<SetupProfile>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SetupProfile {
    pub id: String,
    pub label: String,
    pub description: String,
    pub values: BTreeMap<String, String>,
    #[serde(default)]
    pub clear: Vec<String>,
    pub fields: Vec<String>,
    #[serde(default)]
    pub required: Vec<String>,
}

fn text(value: &str, max: usize) -> bool {
    !value.trim().is_empty() && value.len() <= max && !value.chars().any(char::is_control)
}

pub fn validate(spec: &SetupSpec, entry: &CatalogEntry) -> Result<(), String> {
    let invalid =
        || "Invalid MCP setup metadata. Update the repository's xim3k-hub.setup.json.".to_string();
    if spec.schema_version != 1
        || !text(&spec.title, 120)
        || !text(&spec.description, 2000)
        || spec.fields.len() > 30
        || spec.profiles.is_empty()
        || spec.profiles.len() > 8
    {
        return Err(invalid());
    }
    let mut keys = BTreeSet::new();
    for field in &spec.fields {
        if !catalog::allowed_env(entry, &field.key)
            || !keys.insert(field.key.clone())
            || !text(&field.label, 120)
            || !text(&field.description, 1000)
            || field.placeholder.len() > 160
            || field.placeholder.chars().any(char::is_control)
            || field.options.len() > 20
            || (field.secret && !field.options.is_empty())
        {
            return Err(invalid());
        }
        let mut options = BTreeSet::new();
        for option in &field.options {
            if !text(&option.value, 160)
                || !text(&option.label, 120)
                || !options.insert(&option.value)
            {
                return Err(invalid());
            }
        }
    }
    let mut ids = BTreeSet::new();
    for profile in &spec.profiles {
        if !text(&profile.id, 64)
            || !profile
                .id
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
            || !ids.insert(&profile.id)
            || !text(&profile.label, 120)
            || !text(&profile.description, 1000)
            || profile.values.len() > 30
            || profile.clear.len() > 30
            || profile.fields.len() > 30
            || profile.required.len() > 30
        {
            return Err(invalid());
        }
        for key in profile
            .fields
            .iter()
            .chain(&profile.required)
            .chain(&profile.clear)
            .chain(profile.values.keys())
        {
            if !keys.contains(key) {
                return Err(invalid());
            }
        }
        if profile.fields.iter().collect::<BTreeSet<_>>().len() != profile.fields.len()
            || profile
                .required
                .iter()
                .any(|key| !profile.fields.contains(key))
            || profile
                .clear
                .iter()
                .any(|key| profile.fields.contains(key) || profile.values.contains_key(key))
        {
            return Err(invalid());
        }
        for (key, value) in &profile.values {
            let field = spec
                .fields
                .iter()
                .find(|field| &field.key == key)
                .ok_or_else(invalid)?;
            // Public defaults must never contain credential material.
            if field.secret
                || ["TOKEN", "SECRET", "PASSWORD", "API_KEY"]
                    .iter()
                    .any(|part| key.contains(part))
                || !text(value, 1000)
                || (!field.options.is_empty() && !field.options.iter().any(|o| &o.value == value))
            {
                return Err(invalid());
            }
        }
    }
    Ok(())
}

pub fn validate_profile(
    spec: &SetupSpec,
    profile_id: &str,
    env: &BTreeMap<String, String>,
) -> Result<(), String> {
    let profile = spec
        .profiles
        .iter()
        .find(|p| p.id == profile_id)
        .ok_or("Unknown setup profile.")?;
    for key in &profile.required {
        if env.get(key).is_none_or(|value| value.trim().is_empty()) {
            let label = spec
                .fields
                .iter()
                .find(|field| &field.key == key)
                .map(|f| f.label.as_str())
                .unwrap_or("Required setting");
            return Err(format!("{label} is required for {}.", profile.label));
        }
    }
    if profile
        .values
        .iter()
        .any(|(key, value)| env.get(key) != Some(value))
        || profile
            .clear
            .iter()
            .any(|key| env.get(key).is_some_and(|v| !v.is_empty()))
    {
        return Err("The setup mode changed. Select the mode again before saving.".into());
    }
    Ok(())
}

pub fn legacy(entry: &CatalogEntry) -> Option<SetupSpec> {
    (entry.id == "reddit").then(|| {
        serde_json::from_str(include_str!("../resources/reddit.setup.json"))
            .expect("bundled Reddit setup metadata")
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn reddit_profiles_require_reddit_credentials_only_for_live_modes() {
        let entry = catalog::entry("reddit").unwrap();
        let spec = legacy(&entry).unwrap();
        validate(&spec, &entry).unwrap();
        for profile in &spec.profiles {
            let mut env = profile.values.clone();
            assert_eq!(
                validate_profile(&spec, &profile.id, &env).is_ok(),
                profile.id == "archive"
            );
            for key in &profile.required {
                env.insert(key.clone(), "synthetic-credential".into());
            }
            validate_profile(&spec, &profile.id, &env).unwrap();
        }
    }
    #[test]
    fn metadata_rejects_loader_keys_secrets_unknown_fields_and_unbounded_input() {
        let entry = catalog::entry("reddit").unwrap();
        let mut spec = legacy(&entry).unwrap();
        spec.fields[0].key = "NODE_OPTIONS".into();
        assert!(validate(&spec, &entry).is_err());
        let mut spec = legacy(&entry).unwrap();
        spec.profiles[0]
            .values
            .insert("REDDIT_ACCESS_TOKEN".into(), "synthetic".into());
        assert!(validate(&spec, &entry).is_err());
        let mut value = serde_json::to_value(legacy(&entry).unwrap()).unwrap();
        value["command"] = serde_json::json!("ignored-command");
        assert!(serde_json::from_value::<SetupSpec>(value).is_err());
        let mut spec = legacy(&entry).unwrap();
        spec.description = "x".repeat(2001);
        assert!(validate(&spec, &entry).is_err());
    }
}
