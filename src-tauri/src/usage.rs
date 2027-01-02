//! Agent usage per provider instance: token/cost totals (persisted in `agent/usage.json`)
//! and the last plan-limit windows the host reported (stored separately, refreshed on demand).
use crate::agent::{
    self,
    adapter::TokenUsage,
    pricing::{Prices, Rate},
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{borrow::Cow, collections::HashMap, path::PathBuf};

/// Limits older than this (or last tried this long ago) are re-read on demand.
pub const STALE_MS: u64 = 60_000;

#[derive(Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum WindowKind {
    Session,
    Weekly,
    #[serde(other)]
    Other,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageWindow {
    pub id: String,
    pub kind: WindowKind,
    pub label: String,
    pub used_percent: f64,
    #[serde(default)]
    pub scope: LimitScope,
    #[serde(default)]
    pub duration_minutes: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resets_at: Option<String>,
}

#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(tag = "type", content = "id", rename_all = "camelCase")]
pub enum LimitScope {
    #[default]
    Unknown,
    Account,
    Model(String),
    ModelFamily(String),
    Surface(String),
}

impl UsageWindow {
    fn blocks(&self, model: Option<&str>, now: u64) -> bool {
        let applies = match &self.scope {
            LimitScope::Account => true,
            LimitScope::Model(id) => !id.is_empty() && Some(id.as_str()) == model,
            _ => false,
        };
        applies
            && self.used_percent == 100.0
            && self.resets_at.as_ref().is_none_or(|reset| {
                chrono::DateTime::parse_from_rfc3339(reset)
                    .is_ok_and(|at| at.timestamp_millis() > now as i64)
            })
    }
}

/// Cumulative over every finished run of one provider instance.
#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct UsageTotals {
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cache_read_tokens: u64,
    pub cache_write_tokens: u64,
    /// `None` until a run reported a cost; later runs without one add nothing.
    pub cost_usd: Option<f64>,
    pub runs: u64,
    pub estimated_tokens: bool,
    pub estimated_cost: bool,
    pub unpriced: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cache_savings_usd: Option<f64>,
}
impl UsageTotals {
    /// One finished run; `usage` is the host's per-run token object (absent for providers without one).
    fn add_run(&mut self, usage: &Value) {
        let n = |key: &str| usage[key].as_u64().unwrap_or(0);
        self.runs += 1;
        if let Some(saved) = usage["cacheSavingsUsd"].as_f64() {
            *self.cache_savings_usd.get_or_insert(0.0) += saved;
        }
        self.estimated_tokens |= usage["estimatedTokens"] == true;
        self.estimated_cost |= usage["estimatedCost"] == true;
        self.unpriced |= usage["unpriced"] == true;
        self.input_tokens += n("inputTokens");
        self.output_tokens += n("outputTokens");
        self.cache_read_tokens += n("cacheReadTokens");
        self.cache_write_tokens += n("cacheWriteTokens");
        if let Some(cost) = usage["costUsd"].as_f64().filter(|c| *c >= 0.0) {
            self.cost_usd = Some(self.cost_usd.unwrap_or(0.0) + cost);
        }
    }
}

/// What the host reports about plan limits (session event and `usage` reply share it).
#[derive(Clone, Default, Serialize, Deserialize)]
pub struct Limits {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subject: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ordinary: Option<bool>,
    #[serde(default)]
    pub plan: Option<String>,
    #[serde(default)]
    pub windows: Vec<UsageWindow>,
    #[serde(default)]
    pub unavailable: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderUsage {
    #[serde(skip_serializing_if = "Option::is_none")]
    ordinary: Option<bool>,
    provider_id: String,
    checked_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    plan: Option<String>,
    windows: Vec<UsageWindow>,
    #[serde(skip_serializing_if = "Option::is_none")]
    unavailable: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    rate: Option<Rate>,
    totals: UsageTotals,
    history: Vec<HistoryRow>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct HistoryRow {
    session_id: String,
    model: String,
    totals: UsageTotals,
    days: HashMap<String, UsageTotals>,
}

#[derive(Serialize, Deserialize)]
struct Cached {
    limits: Limits,
    #[serde(skip)]
    error: Option<String>,
    /// When `limits` were read (shown to the UI).
    checked_ms: u64,
    /// Last read attempt, successful or not (drives staleness).
    tried_ms: u64,
}

#[derive(Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
struct File<'a> {
    schema_version: u32,
    totals: Cow<'a, HashMap<String, UsageTotals>>,
    sessions: Cow<'a, HashMap<String, Vec<MeterRow>>>,
    rate: Option<Rate>,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MeterRow {
    session_id: String,
    title: String,
    provider_id: String,
    provider_kind: String,
    model: String,
    totals: UsageTotals,
    #[serde(default)]
    days: HashMap<String, UsageTotals>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Meter {
    chat: Vec<MeterRow>,
    project: Vec<MeterRow>,
    active: bool,
    pricing_path: PathBuf,
    rate: Option<Rate>,
}

struct Live {
    input: u64,
    output_chars: u64,
    measured: Option<TokenUsage>,
    reported_cost: Option<f64>,
    last_emit: Option<std::time::Instant>,
    row: MeterRow,
}

impl Live {
    fn reading(&self) -> TokenUsage {
        let mut tokens = self.measured.unwrap_or(TokenUsage {
            input_tokens: self.input,
            output_tokens: self.output_chars.div_ceil(4),
            ..TokenUsage::default()
        });
        tokens.cost_usd = self.reported_cost.or(tokens.cost_usd);
        tokens
    }
}

pub struct Usage {
    path: PathBuf,
    totals: HashMap<String, UsageTotals>,
    cached: HashMap<String, Cached>,
    generations: HashMap<String, u64>,
    sessions: HashMap<String, Vec<MeterRow>>,
    live: HashMap<String, Live>,
    prices: Prices,
    pricing_path: PathBuf,
    rate: Option<Rate>,
}

impl Usage {
    /// `dir` is the agent state directory; an unreadable file is quarantined and totals restart.
    pub fn load(dir: &std::path::Path) -> Self {
        let path = dir.join("usage.json");
        let saved = agent::read_json::<File>(&path).unwrap_or_default();
        let pricing_path = dir.join("pricing.json");
        Usage {
            path,
            totals: saved.totals.into_owned(),
            sessions: saved.sessions.into_owned(),
            rate: saved.rate,
            prices: Prices::load(&pricing_path),
            pricing_path,
            live: HashMap::new(),
            generations: HashMap::new(),
            cached: agent::read_json(&dir.join("quota-v1.json")).unwrap_or_default(),
        }
    }

    fn save(&self) -> Result<(), String> {
        let file = File {
            schema_version: 1,
            totals: Cow::Borrowed(&self.totals),
            sessions: Cow::Borrowed(&self.sessions),
            rate: self.rate.clone(),
        };
        agent::storage::write_json(&self.path, &file)
    }

    pub fn set_rate(&mut self, rate: Rate) {
        self.rate = Some(rate);
        let _ = self.save();
    }

    pub fn start(
        &mut self,
        session: &agent::Session,
        provider_kind: &str,
        model: Option<&str>,
        prompt: &str,
    ) {
        self.live.insert(
            session.id().to_owned(),
            Live {
                input: (prompt.chars().count() as u64).div_ceil(4),
                output_chars: 0,
                measured: None,
                reported_cost: None,
                last_emit: None,
                row: MeterRow {
                    session_id: session.id().to_owned(),
                    title: session.title().to_owned(),
                    provider_id: session.provider_id().to_owned(),
                    provider_kind: provider_kind.to_owned(),
                    model: model.unwrap_or("").to_owned(),
                    totals: UsageTotals::default(),
                    days: HashMap::new(),
                },
            },
        );
    }

    pub fn discard(&mut self, sid: &str) {
        self.live.remove(sid);
    }

    pub fn progress(&mut self, sid: &str, event: &Value) -> Option<Value> {
        let run = self.live.get_mut(sid)?;
        match event["kind"].as_str()? {
            "tokens" => {
                let usage: TokenUsage = serde_json::from_value(event["usage"].clone()).ok()?;
                if usage.has_tokens() {
                    run.measured = Some(usage);
                }
                if usage.cost_usd.is_some() {
                    run.reported_cost = usage.cost_usd;
                }
            }
            "text" | "thinking" if run.measured.is_none() => {
                run.output_chars += event["delta"].as_str()?.chars().count() as u64;
            }
            "session" => {
                run.row.model = event["model"].as_str()?.to_owned();
                return None;
            }
            _ => return None,
        }
        let now = std::time::Instant::now();
        if run
            .last_emit
            .is_some_and(|last| now.duration_since(last).as_millis() < 250)
        {
            return None;
        }
        run.last_emit = Some(now);
        Some(
            json!({"kind":"tokens", "usage": priced(&self.prices, &run.row.model, run.reading(), run.measured.is_none())}),
        )
    }

    pub fn finish(&mut self, sid: &str, provider: &str, event: &Value) {
        let final_usage = serde_json::from_value::<TokenUsage>(event["usage"].clone()).ok();
        let reported_cost = event["costUsd"].as_f64();
        let usage = if let Some(run) = self.live.remove(sid) {
            let measured = final_usage.filter(|u| u.has_tokens()).or(run.measured);
            let mut tokens = measured.unwrap_or_else(|| run.reading());
            tokens.cost_usd = reported_cost
                .or_else(|| final_usage.and_then(|u| u.cost_usd))
                .or(run.reported_cost)
                .or(tokens.cost_usd);
            let detail = priced(&self.prices, &run.row.model, tokens, measured.is_none());
            let rows = self.sessions.entry(sid.to_owned()).or_default();
            let row = if let Some(row) = rows
                .iter_mut()
                .find(|r| r.provider_id == run.row.provider_id && r.model == run.row.model)
            {
                row
            } else {
                rows.push(run.row);
                rows.last_mut().unwrap()
            };
            row.totals.add_run(&detail);
            let day = iso(agent::now_ms())[..10].to_owned();
            row.days.entry(day).or_default().add_run(&detail);
            detail
        } else {
            // Terminal events without an active turn may be duplicates.
            return;
        };
        let _ = self.add_run(provider, &usage);
    }

    pub fn meter<'a>(&self, sid: &str, sessions: impl Iterator<Item = &'a str>) -> Meter {
        let mut project = Vec::new();
        let mut active = false;
        for id in sessions {
            let mut rows = self.sessions.get(id).cloned().unwrap_or_default();
            if let Some(run) = self.live.get(id) {
                active = true;
                let mut live = run.row.clone();
                let row = rows
                    .iter_mut()
                    .find(|r| r.provider_id == live.provider_id && r.model == live.model);
                let detail = priced(
                    &self.prices,
                    &live.model,
                    run.reading(),
                    run.measured.is_none(),
                );
                if let Some(row) = row {
                    row.totals.add_run(&detail);
                } else {
                    live.totals.add_run(&detail);
                    rows.push(live);
                }
            }
            project.extend(rows);
        }
        let chat = project
            .iter()
            .filter(|row| row.session_id == sid)
            .cloned()
            .collect();
        Meter {
            chat,
            project,
            active,
            pricing_path: self.pricing_path.clone(),
            rate: self.rate.clone(),
        }
    }

    fn add_run(&mut self, id: &str, usage: &Value) -> Result<(), String> {
        self.totals.entry(id.into()).or_default().add_run(usage);
        self.save()
    }

    fn save_limits(&self) {
        let path = self.path.with_file_name("quota-v1.json");
        if agent::storage::write_json(&path, &self.cached).is_err() {
            let _ = std::fs::remove_file(path);
        }
    }

    pub fn invalidate_limits(&mut self, id: &str) {
        *self.generations.entry(id.into()).or_default() += 1;
        self.cached.remove(id);
        self.save_limits();
    }

    pub(crate) fn subject(&self, id: &str) -> Option<&str> {
        self.cached.get(id)?.limits.subject.as_deref()
    }
    pub(crate) fn rolling(&mut self, id: &str, mut limits: Limits, now: u64) {
        if let Some(old) = self.cached.get(id) {
            limits.subject.clone_from(&old.limits.subject);
            if now.saturating_sub(old.checked_ms) < STALE_MS && limits.plan.is_none() {
                limits.plan.clone_from(&old.limits.plan)
            }
        }
        self.set_limits(id, limits, now)
    }
    pub fn set_limits(&mut self, id: &str, limits: Limits, now: u64) {
        let cached = Cached {
            limits,
            error: None,
            checked_ms: now,
            tried_ms: now,
        };
        *self.generations.entry(id.into()).or_default() += 1;
        self.cached.insert(id.into(), cached);
        self.save_limits();
    }
    /// A failed read keeps the previous windows (their `checkedAt` shows the age).
    pub fn set_failed(&mut self, id: &str, error: String, now: u64) {
        let cached = self.cached.entry(id.into()).or_insert_with(|| Cached {
            limits: Limits::default(),
            error: None,
            checked_ms: now,
            tried_ms: now,
        });
        cached.tried_ms = now;
        cached.error = Some(error);
    }
    pub(crate) fn account_windows(&self, id: &str, now: u64) -> Vec<(UsageWindow, u64)> {
        let Some(c) = self.cached.get(id) else {
            return vec![];
        };
        if c.error.is_some()
            || c.limits.unavailable.is_some()
            || now
                .checked_sub(c.checked_ms)
                .is_none_or(|age| age >= STALE_MS)
        {
            return vec![];
        }
        // Only a unique account window can supply a baseline or a live update.
        let mut windows: Vec<_> = c
            .limits
            .windows
            .iter()
            .filter(|w| {
                matches!(w.scope, LimitScope::Account)
                    && matches!(w.duration_minutes, Some(300 | 10080))
                    && (0.0..=100.0).contains(&w.used_percent)
                    && w.resets_at.as_ref().is_some_and(|at| {
                        chrono::DateTime::parse_from_rfc3339(at)
                            .is_ok_and(|at| at.timestamp_millis() > now as i64)
                    })
            })
            .map(|w| (w.clone(), c.checked_ms))
            .collect();
        for minutes in [300, 10080] {
            let matches = |(w, _): &(UsageWindow, u64)| w.duration_minutes == Some(minutes);
            if windows.iter().filter(|w| matches(w)).nth(1).is_some() {
                windows.retain(|w| !matches(w));
            }
        }
        windows
    }
    pub(crate) fn estimate(&self, model: &str, usage: TokenUsage) -> Option<f64> {
        self.prices.cost(model, usage)
    }
    pub fn exhausted(&self, id: &str, model: Option<&str>, now: u64) -> Option<String> {
        let cached = self.cached.get(id)?;
        let age = now.checked_sub(cached.checked_ms)?;
        let fresh = cached.error.is_none() && age < STALE_MS;
        if cached.limits.unavailable.is_some() || age >= 7 * 86_400_000 {
            return None;
        }
        if fresh && cached.limits.ordinary == Some(false) {
            return Some("Included usage is unavailable on this account.".into());
        }
        if cached.limits.ordinary == Some(true) {
            return None;
        }
        let labels: Vec<_> = cached
            .limits
            .windows
            .iter()
            .filter(|window| fresh && window.blocks(model, now))
            .map(|w| {
                format!(
                    "{} · {}",
                    w.label,
                    w.resets_at.as_deref().unwrap_or("Reset time unavailable")
                )
            })
            .collect();
        (!labels.is_empty()).then(|| {
            format!(
                "Quota exhausted: {}. Switch account or refresh limits.",
                labels.join(", ")
            )
        })
    }

    pub fn has_limits(&self, id: &str) -> bool {
        self.cached.contains_key(id)
    }

    pub fn generation(&self, id: &str) -> u64 {
        self.generations.get(id).copied().unwrap_or_default()
    }

    pub fn is_stale(&self, id: &str, now: u64) -> bool {
        self.cached
            .get(id)
            .is_none_or(|c| now.saturating_sub(c.tried_ms) > STALE_MS)
    }
    pub fn forget(&mut self, id: &str) {
        self.invalidate_limits(id);
        if self.totals.remove(id).is_some() {
            let _ = self.save();
        }
    }
    pub fn snapshot(&self, id: &str, now: u64) -> ProviderUsage {
        let cached = self.cached.get(id);
        let limits = cached.map(|c| c.limits.clone()).unwrap_or_default();
        ProviderUsage {
            ordinary: limits.ordinary,
            provider_id: id.into(),
            checked_at: iso(cached.map_or(now, |c| c.checked_ms)),
            plan: limits.plan,
            windows: limits.windows,
            error: cached.and_then(|entry| entry.error.clone()),
            unavailable: limits.unavailable,
            rate: self.rate.clone(),
            totals: self.totals.get(id).cloned().unwrap_or_default(),
            history: self
                .sessions
                .values()
                .flatten()
                .filter(|row| row.provider_id == id)
                .map(|row| HistoryRow {
                    session_id: row.session_id.clone(),
                    model: row.model.clone(),
                    totals: row.totals.clone(),
                    days: row.days.clone(),
                })
                .collect(),
        }
    }
}

fn priced(prices: &Prices, model: &str, mut tokens: TokenUsage, estimated: bool) -> Value {
    tokens.cost_usd = tokens
        .cost_usd
        .filter(|cost| cost.is_finite() && *cost >= 0.0);
    let reported = tokens.cost_usd.is_some();
    if !reported && tokens.has_tokens() {
        tokens.cost_usd = prices.cost(model, tokens);
    }
    let mut detail = json!(tokens);
    if tokens.cache_read_tokens > 0 {
        let read = TokenUsage {
            cache_read_tokens: tokens.cache_read_tokens,
            ..Default::default()
        };
        let fresh = TokenUsage {
            input_tokens: tokens.cache_read_tokens,
            ..Default::default()
        };
        if let (Some(full), Some(cached)) = (prices.cost(model, fresh), prices.cost(model, read)) {
            detail["cacheSavingsUsd"] = json!(full - cached);
        }
    }
    detail["estimatedTokens"] = json!(estimated);
    detail["estimatedCost"] = json!(!reported && tokens.cost_usd.is_some());
    detail["unpriced"] = json!(tokens.cost_usd.is_none());
    detail
}

/// `YYYY-MM-DDTHH:MM:SS.mmmZ` (days-to-civil algorithm, proleptic Gregorian).
fn iso(ms: u64) -> String {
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
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}.{millis:03}Z",
        rem / 3600,
        rem % 3600 / 60,
        rem % 60
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn limits(value: Value) -> Limits {
        serde_json::from_value(value).unwrap()
    }

    #[test]
    fn iso_formats_known_instants() {
        assert_eq!(iso(0), "1970-01-01T00:00:00.000Z");
        assert_eq!(iso(1_796_857_505_000), "2026-12-09T23:05:05.000Z");
        assert_eq!(iso(951_782_400_123), "2000-02-29T00:00:00.123Z");
    }

    #[test]
    fn totals_accumulate_and_persist_across_restarts() {
        let dir = tempfile::tempdir().unwrap();
        let mut usage = Usage::load(dir.path());
        let run = json!({"inputTokens": 10, "outputTokens": 20, "cacheReadTokens": 30, "cacheWriteTokens": 40, "costUsd": 0.5});
        usage.add_run("a", &run).unwrap();
        usage.add_run("a", &run).unwrap();
        // A run without token details still counts; one without cost keeps the cost as is.
        usage
            .add_run("a", &json!({"inputTokens": 1, "costUsd": null}))
            .unwrap();
        usage.add_run("b", &Value::Null).unwrap();
        let reloaded = Usage::load(dir.path());
        let a = reloaded.snapshot("a", 0).totals;
        assert_eq!(
            (
                a.input_tokens,
                a.output_tokens,
                a.cache_read_tokens,
                a.cache_write_tokens,
                a.runs
            ),
            (21, 40, 60, 80, 3)
        );
        assert_eq!(a.cost_usd, Some(1.0));
        let b = reloaded.snapshot("b", 0).totals;
        assert_eq!((b.runs, b.cost_usd), (1, None));
        assert_eq!(reloaded.snapshot("none", 0).totals.runs, 0);
    }

    #[test]
    fn corrupt_file_is_quarantined_and_forget_removes_totals() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("usage.json"), b"{ nope").unwrap();
        let mut usage = Usage::load(dir.path());
        assert_eq!(usage.snapshot("a", 0).totals.runs, 0);
        assert!(!dir.path().join("usage.json").exists());
        usage.add_run("a", &Value::Null).unwrap();
        usage.forget("a");
        assert_eq!(Usage::load(dir.path()).snapshot("a", 0).totals.runs, 0);
    }

    #[test]
    fn serializes_camel_case_with_optional_fields_omitted() {
        let mut usage = Usage::load(tempfile::tempdir().unwrap().path());
        let sample = json!({"plan": "pro", "windows": [
            {"id": "session", "kind": "session", "label": "Session", "usedPercent": 25.0, "resetsAt": "2026-12-09T22:50:00.322Z"},
            {"id": "w", "kind": "weekly", "label": "Weekly", "usedPercent": 30.0},
            {"id": "x", "kind": "future-kind", "label": "X", "usedPercent": 1.0}]});
        usage.set_limits("p", limits(sample), 1_796_857_505_000);
        let v = serde_json::to_value(usage.snapshot("p", 0)).unwrap();
        assert_eq!(v["providerId"], "p");
        assert_eq!(v["checkedAt"], "2026-12-09T23:05:05.000Z");
        assert_eq!(v["plan"], "pro");
        assert!(v.get("unavailable").is_none());
        assert_eq!(v["windows"][0]["usedPercent"], 25.0);
        assert_eq!(v["windows"][0]["resetsAt"], "2026-12-09T22:50:00.322Z");
        assert!(v["windows"][1].get("resetsAt").is_none());
        let kinds: Vec<_> = v["windows"]
            .as_array()
            .unwrap()
            .iter()
            .map(|w| w["kind"].as_str().unwrap())
            .collect();
        assert_eq!(kinds, ["session", "weekly", "other"]);
        let totals = &v["totals"];
        assert_eq!(totals["inputTokens"], 0);
        assert_eq!(totals["costUsd"], Value::Null);
        assert_eq!(totals["runs"], 0);
        assert!(
            totals.get("cacheWriteTokens").is_some() && totals.get("cacheReadTokens").is_some()
        );
    }

    #[test]
    fn budget_windows_require_a_single_fresh_reading_per_duration() {
        let dir = tempfile::tempdir().unwrap();
        let mut usage = Usage::load(dir.path());
        let window = |id: &str, duration: u64| {
            json!({
                "scope":{"type":"account"}, "id":id, "kind":"weekly",
                "durationMinutes": duration, "label":id, "usedPercent":25,
                "resetsAt":iso(50_000)
            })
        };
        usage.set_limits(
            "a",
            limits(json!({"windows":[
                window("five",300), window("one",10080), window("two",10080)
            ]})),
            1000,
        );
        let windows = usage.account_windows("a", 1001);
        assert_eq!(windows.len(), 1);
        assert_eq!(windows[0].0.id, "five");
        assert!(usage.account_windows("a", 999).is_empty());
        assert!(usage.account_windows("a", 50_000).is_empty());
        usage.set_failed("a", "offline".into(), 1100);
        assert!(usage.account_windows("a", 1101).is_empty());
    }

    #[test]
    fn only_valid_scoped_measurements_deny_admission() {
        let mut usage = Usage::load(tempfile::tempdir().unwrap().path());
        let observation = |used: f64| {
            limits(json!({"windows":[{
                "scope":{"type":"model","id":"one"}, "id":"w", "kind":"weekly",
                "label":"Weekly", "usedPercent":used, "resetsAt":iso(4000)
            }]}))
        };
        usage.set_limits("a", observation(99.6), 1000);
        assert!(usage.exhausted("a", Some("one"), 1100).is_none());
        usage.set_limits("a", observation(100.0), 1200);
        assert!(usage.exhausted("a", Some("one"), 1300).is_some());
        assert!(usage.exhausted("a", Some("two"), 1300).is_none());
        assert!(usage.exhausted("b", Some("one"), 1300).is_none());
        assert!(usage.exhausted("a", Some("one"), 4000).is_none());
        usage.set_failed("a", "offline".into(), 1400);
        assert!(usage.exhausted("a", Some("one"), 1500).is_none());
    }

    #[test]
    fn confirmed_reset_survives_reload_and_failed_refresh() {
        let dir = tempfile::tempdir().unwrap();
        let mut usage = Usage::load(dir.path());
        usage.set_limits(
            "a",
            limits(json!({"windows":[{
                "scope":{"type":"account"}, "id":"w", "kind":"weekly",
                "label":"Weekly", "usedPercent":100, "resetsAt":iso(500000)
            }]})),
            1000,
        );
        let mut usage = Usage::load(dir.path());
        usage.set_failed("a", "offline".into(), 90000);
        assert!(usage.exhausted("a", None, 100000).is_none());
        assert!(usage.exhausted("a", None, 500000).is_none());
        let old = usage.generation("a");
        usage.invalidate_limits("a");
        assert_ne!(old, usage.generation("a"));
        assert!(Usage::load(dir.path())
            .exhausted("a", None, 100000)
            .is_none());
    }

    #[test]
    fn staleness_and_failures_keep_previous_windows() {
        let mut usage = Usage::load(tempfile::tempdir().unwrap().path());
        assert!(usage.is_stale("p", 0));
        let good = limits(
            json!({"windows": [{"id": "s", "kind": "session", "label": "Session", "usedPercent": 5.0}]}),
        );
        usage.set_limits("p", good, 1_000);
        assert!(!usage.is_stale("p", 1_000 + STALE_MS));
        assert!(usage.is_stale("p", 1_001 + STALE_MS));
        usage.set_failed("p", "offline".into(), 100_000);
        assert!(!usage.is_stale("p", 100_000 + STALE_MS)); // a failure is not retried at once
        let v = serde_json::to_value(usage.snapshot("p", 200_000)).unwrap();
        assert_eq!(v["error"], "offline");
        assert_eq!(v["windows"].as_array().unwrap().len(), 1);
        assert_eq!(v["checkedAt"], iso(1_000)); // the age of the kept windows stays visible
        usage.set_failed("q", "none yet".into(), 5);
        let q = serde_json::to_value(usage.snapshot("q", 9)).unwrap();
        assert_eq!(
            (q["error"].as_str(), q["windows"].as_array().map(Vec::len)),
            (Some("none yet"), Some(0))
        );
    }
}
