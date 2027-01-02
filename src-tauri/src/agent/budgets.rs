//! Task supervision uses provider observations, never the character-count fallback.
use super::{
    adapter::{TokenUsage, Turn},
    lock, now_ms, Agent, Provider, State, Work,
};
use crate::usage::{Usage, UsageWindow};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet, VecDeque};

#[derive(Default, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Budget {
    tokens: u64,
    points: f64,
    minutes: u64,
    reserve_five: f64,
    reserve_week: f64,
    stop_loops: bool,
}

impl Budget {
    fn validate(self) -> Result<(), String> {
        if self.tokens > 1_000_000_000
            || [self.points, self.reserve_five, self.reserve_week]
                .iter()
                .any(|v| !(0.0..=100.0).contains(v))
            || self.points > 0.0 && !matches!(self.minutes, 300 | 10080)
        {
            return Err("Invalid budget or quota window.".into());
        }
        Ok(())
    }
    fn reserve(self, minutes: u64) -> f64 {
        match minutes {
            300 => self.reserve_five,
            10080 => self.reserve_week,
            _ => 0.,
        }
    }
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Reading {
    bucket: String,
    minutes: u64,
    reset: String,
    baseline: f64,
    used: f64,
    checked: u64,
    threshold: Option<f64>,
    invalid: bool,
    samples: VecDeque<(u64, f64)>,
}

impl Reading {
    fn new(w: &UsageWindow, at: u64, b: Budget) -> Self {
        let minutes = w.duration_minutes.unwrap_or_default();
        let mut r = Self {
            bucket: w.id.clone(),
            minutes,
            reset: w.resets_at.clone().unwrap_or_default(),
            baseline: w.used_percent,
            used: w.used_percent,
            checked: at,
            threshold: None,
            invalid: false,
            samples: VecDeque::from([(at, w.used_percent)]),
        };
        r.configure(b);
        r
    }
    fn configure(&mut self, b: Budget) {
        let reserve = b.reserve(self.minutes);
        let limit = (b.points > 0. && self.minutes == b.minutes)
            .then(|| (self.baseline + b.points).min(100.));
        self.threshold = if reserve > 0. {
            Some(limit.unwrap_or(100.).min(100. - reserve))
        } else {
            limit
        };
    }
    fn update(&mut self, w: &UsageWindow, at: u64) {
        if self.invalid
            || at < self.checked
            || w.id != self.bucket
            || w.duration_minutes != Some(self.minutes)
        {
            return;
        }
        if w.resets_at.as_ref() != Some(&self.reset) || w.used_percent < self.used {
            self.invalid = true;
            self.samples.clear();
            return;
        }
        if at.saturating_sub(self.checked) > 120_000 {
            self.samples.clear();
        }
        if at > self.checked && self.samples.back().is_none_or(|(_, v)| *v < w.used_percent) {
            self.samples.push_back((at, w.used_percent));
            if self.samples.len() > 12 {
                self.samples.pop_front();
            }
        }
        self.used = w.used_percent;
        self.checked = at;
    }
    fn matches_current(&self, w: &UsageWindow, at: u64) -> bool {
        !self.invalid
            && self.minutes == w.duration_minutes.unwrap_or_default()
            && self.bucket == w.id
            && Some(&self.reset) == w.resets_at.as_ref()
            && at >= self.checked
            && w.used_percent >= self.used
    }
    fn fraction(&self, now: u64) -> Option<f64> {
        if self.invalid
            || now.checked_sub(self.checked)? >= crate::usage::STALE_MS
            || chrono::DateTime::parse_from_rfc3339(&self.reset)
                .ok()?
                .timestamp_millis()
                <= now as i64
        {
            return None;
        }
        let threshold = self.threshold?;
        Some(if self.used >= threshold {
            1.
        } else {
            (self.used - self.baseline) / (threshold - self.baseline)
        })
    }
}
#[derive(Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub(super) struct Ledger {
    defaults: HashMap<String, Budget>,
    chats: HashMap<String, Budget>,
    tasks: VecDeque<Task>,
}
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Task {
    id: String,
    session: String,
    parent: Option<String>,
    project: String,
    account: String,
    kind: String,
    model: String,
    effort: Option<super::Effort>,
    generation: u64,
    thread: Option<String>,
    started: u64,
    ended: Option<u64>,
    status: String,
    budget: Budget,
    windows: Vec<Reading>,
    usage: Option<TokenUsage>,
    estimate: Option<f64>,
    tools: u32,
    retries: u32,
    warning: bool,
    loop_warning: bool,
    stopped: bool,
    #[serde(skip)]
    seen: HashSet<String>,
    #[serde(skip)]
    failures: VecDeque<(u64, u64)>,
}

impl Task {
    fn ratio(&self, now: u64) -> f64 {
        let mut ratio = 0_f64;
        if let Some(t) = self.usage {
            if self.budget.tokens > 0 {
                ratio = total(t) as f64 / self.budget.tokens as f64;
            }
        }
        self.windows
            .iter()
            .filter_map(|w| w.fraction(now))
            .fold(ratio, f64::max)
    }
    fn tool(&mut self, e: &Value, now: u64) {
        use std::hash::{Hash, Hasher};
        let Some(id) = e["toolUseId"].as_str() else {
            return;
        };
        if e["state"] == "started" || !self.seen.insert(id.into()) {
            return;
        }
        self.tools += 1;
        if e["state"] == "done" {
            if matches!(
                e["name"].as_str(),
                Some("Edit" | "Write" | "apply_patch" | "fileChange" | "write_file")
            ) {
                self.failures.clear()
            }
            return;
        }
        if e["state"] != "error" || e["input"].is_null() || e["input"] == json!({}) {
            return;
        }
        let mut h = std::collections::hash_map::DefaultHasher::new();
        e["name"].hash(&mut h);
        e["input"].hash(&mut h);
        self.failures.push_back((now, h.finish()));
        while self.failures.len() > 6
            || self
                .failures
                .front()
                .is_some_and(|(t, _)| now.saturating_sub(*t) > 300_000)
        {
            self.failures.pop_front();
        }
        if self.failures.len() == 6
            && self
                .failures
                .iter()
                .zip(self.failures.iter().skip(2))
                .all(|(a, b)| a.1 == b.1)
        {
            self.loop_warning = true
        }
    }
}
fn total(t: TokenUsage) -> u64 {
    t.input_tokens
        .saturating_add(t.output_tokens)
        .saturating_add(t.cache_read_tokens)
        .saturating_add(t.cache_write_tokens)
}
fn key(sid: &str, account: &str) -> String {
    format!("{account}/{sid}")
}
impl Ledger {
    pub(super) fn recover(&mut self) -> bool {
        let mut changed = false;
        for t in self.tasks.iter_mut().filter(|t| t.ended.is_none()) {
            t.status = "Disconnected · stop unconfirmed".into();
            t.ended = Some(now_ms());
            changed = true;
        }
        changed
    }
    fn active(&mut self, sid: &str) -> Option<&mut Task> {
        self.tasks
            .iter_mut()
            .find(|t| t.session == sid && t.ended.is_none())
    }
    pub(super) fn owns(&self, sid: &str, id: &str) -> bool {
        self.tasks
            .iter()
            .any(|t| t.session == sid && t.id == id && t.ended.is_none())
    }
    pub(super) fn forget_chat(&mut self, sid: &str) {
        self.chats
            .retain(|key, _| !key.ends_with(&format!("/{sid}")));
    }
    pub(super) fn stopping(&self, sid: &str) -> bool {
        self.tasks
            .iter()
            .any(|t| t.session == sid && t.ended.is_none() && t.stopped)
    }
    pub(super) fn invalidate(&mut self, account: &str) {
        self.defaults.remove(account);
        self.chats
            .retain(|key, _| !key.starts_with(&format!("{account}/")));
        for t in self
            .tasks
            .iter_mut()
            .filter(|t| t.account == account && t.ended.is_none())
        {
            for w in &mut t.windows {
                w.invalid = true
            }
        }
    }
    fn config(&self, sid: &str, account: &str) -> Budget {
        let defaults = self.defaults.get(account).copied().unwrap_or_default();
        let mut b = self
            .chats
            .get(&key(sid, account))
            .copied()
            .unwrap_or(defaults);
        b.reserve_five = defaults.reserve_five;
        b.reserve_week = defaults.reserve_week;
        b
    }
    pub(super) fn admit(&self, sid: &str, p: &Provider, usage: &Usage) -> Result<(), String> {
        self.admitted_windows(sid, p, usage).map(|_| ())
    }
    fn admitted_windows(
        &self,
        sid: &str,
        p: &Provider,
        usage: &Usage,
    ) -> Result<Vec<(UsageWindow, u64)>, String> {
        let b = self.config(sid, &p.id);
        let windows = usage.account_windows(&p.id, now_ms());
        for minutes in [300, 10080] {
            let reserve = b.reserve(minutes);
            if reserve <= 0. && !(b.minutes == minutes && b.points > 0.) {
                continue;
            }
            let (w, _) = windows.iter()
                .find(|(w, _)| w.duration_minutes == Some(minutes))
                .ok_or("Budget requires a unique, fresh account window. Refresh usage or change your budget.")?;
            if p.kind == "api" {
                return Err("No unique subscription window.".into());
            }
            if w.used_percent >= 100. - reserve {
                return Err("Account reserve reached. Review Usage & Budgets.".into());
            }
        }
        Ok(windows)
    }
}

impl Agent {
    pub(super) fn start_task(
        &self,
        sid: &str,
        id: &str,
        generation: u64,
        turn: &Turn,
    ) -> Result<(), String> {
        let monitor = self.with(|s| -> Result<_, String> {
            let session = s.session(sid)?;
            let p = s.provider(&session.provider_instance_id)?;
            let usage = lock(&self.0.usage);
            let ledger = &s.data.budgets;
            let admitted = ledger.admitted_windows(sid, p, &usage)?;
            let b = ledger.config(sid, &p.id);
            let windows: Vec<_> = admitted
                .iter()
                .map(|(w, at)| Reading::new(w, *at, b))
                .collect();
            let monitor = (!windows.is_empty()).then(|| p.id.clone());
            let task = Task {
                id: id.into(),
                session: sid.into(),
                parent: session.parent_session_id.clone(),
                project: session.project_id.clone(),
                account: p.id.clone(),
                kind: p.kind.clone(),
                model: turn
                    .model
                    .or(session.effective_model.as_deref())
                    .unwrap_or_default()
                    .into(),
                effort: turn.effort,
                generation,
                thread: session.provider_session_id.clone(),
                started: now_ms(),
                ended: None,
                status: "Running".into(),
                budget: b,
                windows,
                usage: None,
                estimate: None,
                tools: 0,
                retries: 0,
                warning: false,
                loop_warning: false,
                stopped: false,
                seen: HashSet::new(),
                failures: VecDeque::new(),
            };
            let ledger = &mut s.data.budgets;
            if ledger.active(sid).is_some() {
                return Err("A task is already active.".into());
            }
            ledger.tasks.push_front(task);
            if ledger.tasks.len() > 200 {
                if let Some(i) = ledger.tasks.iter().rposition(|t| t.ended.is_some()) {
                    ledger.tasks.remove(i);
                }
            }
            s.dirty_data = true;
            Ok(monitor)
        })?;
        self.flush()?;
        if let Some(account) = monitor {
            let weak = std::sync::Arc::downgrade(&self.0);
            let (sid, id) = (sid.to_string(), id.to_string());
            tauri::async_runtime::spawn(async move {
                loop {
                    tokio::time::sleep(std::time::Duration::from_secs(30)).await;
                    let Some(agent) = weak.upgrade().map(Agent) else {
                        break;
                    };
                    match agent.with(|s| {
                        s.data
                            .budgets
                            .active(&sid)
                            .filter(|t| t.id == id && !t.stopped)
                            .map(|t| {
                                t.windows
                                    .iter()
                                    .any(|r| !r.invalid && r.threshold.is_some())
                            })
                    }) {
                        None => break,
                        Some(false) => continue,
                        Some(true) => {}
                    }
                    let a = account.clone();
                    let _ = tauri::async_runtime::spawn_blocking(move || {
                        agent.usage_inner(Some(&a), false)
                    })
                    .await;
                }
            });
        }
        self.radar_changed();
        Ok(())
    }
    fn radar_changed(&self) {
        if let Some(emit) = self.0.emitter.get() {
            emit("agent-radar", Value::Null)
        }
    }
    pub(super) fn observe_limits(&self, account: &str) {
        let sessions = self.with(|s| {
            s.data
                .budgets
                .tasks
                .iter()
                .filter(|t| t.ended.is_none() && t.account == account)
                .map(|t| (t.session.clone(), t.generation))
                .collect::<Vec<_>>()
        });
        for (sid, g) in sessions {
            self.task_event(&sid, Some(g), &json!({"kind":"limits"}))
        }
    }
    pub(super) fn task_event(&self, sid: &str, generation: Option<u64>, e: &Value) {
        let now = now_ms();
        let mut notices = Vec::new();
        let mut stop = None;
        let result = self.with(|s| {
            if generation.is_some_and(|g| s.adapter_ids.get(sid) != Some(&g)) {
                return None;
            }
            let t = s.data.budgets.active(sid)?;
            if generation.is_some_and(|g| g != t.generation)
                || e["task"].as_str().is_some_and(|id| id != t.id)
            {
                return None;
            }
            let was_loop = t.loop_warning;
            let kind = e["kind"].as_str()?;
            if let Ok(u) = serde_json::from_value::<TokenUsage>(e["usage"].clone()) {
                if u.has_tokens() && t.usage.is_none_or(|p| total(u) >= total(p)) {
                    t.usage = Some(u)
                }
            }
            let terminal = matches!(kind, "done" | "error");
            match kind {
                "session" => {
                    if let Some(thread) = e["providerSessionId"].as_str() {
                        t.thread = Some(thread.into())
                    }
                    if let Some(model) = e["model"].as_str() {
                        t.model = model.into()
                    }
                }
                "tool" => t.tool(e, now),
                "retrying" => t.retries += 1,
                "limits" => {
                    for (w, at) in lock(&self.0.usage).account_windows(&t.account, now) {
                        for r in &mut t.windows {
                            let valid = !r.invalid;
                            r.update(&w, at);
                            if valid && r.invalid {
                                notices.push("reset")
                            }
                        }
                    }
                }
                "done" | "error" => {
                    t.ended = Some(now);
                    t.status = if e["interrupted"] == true {
                        if t.stopped {
                            notices.push("paused")
                        }
                        "Interrupted"
                    } else if t.stopped && (kind == "error" || t.kind != "codex") {
                        notices.push("unconfirmed");
                        "Stop unconfirmed"
                    } else if kind == "error" {
                        "Failed"
                    } else {
                        "Completed"
                    }
                    .into();
                    t.estimate = t
                        .usage
                        .filter(|u| total(*u) <= 200_000)
                        .and_then(|u| lock(&self.0.usage).estimate(&t.model, u));
                    t.seen.clear();
                    t.failures.clear();
                }
                _ => {}
            }
            if !was_loop && t.loop_warning {
                notices.push("loop")
            }
            let ratio = t.ratio(now);
            let reached = ratio >= 1. || t.loop_warning && t.budget.stop_loops;
            // A guard takes precedence over a simultaneous replacement. A final-only
            // report can still prevent an unsent follow-up from consuming more quota.
            if t.parent.is_none() && (reached || kind == "stop") {
                if let Some(session) = s.data.sessions.iter_mut().find(|x| x.id == sid) {
                    session.pending.clear();
                }
            }
            if !terminal && !t.stopped && t.parent.is_none() {
                if reached || matches!(kind, "stop" | "replace") {
                    t.stopped = true;
                    t.status = "Stopping".into();
                    stop = Some((t.id.clone(), t.generation));
                } else if ratio >= 0.8 && !t.warning {
                    t.warning = true;
                    notices.push("budget")
                }
            }
            s.dirty_data = true;
            Some((t.id.clone(), terminal))
        });
        let Some((id, terminal)) = result else { return };
        for name in notices {
            self.notice(sid, name, &id)
        }
        if let Some((id, g)) = stop {
            if self
                .dispatch_work(sid, Work::StopTask(id.clone(), g))
                .is_err()
            {
                self.stop_unconfirmed(sid, &id)
            }
            let weak = std::sync::Arc::downgrade(&self.0);
            let sid = sid.to_string();
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(std::time::Duration::from_secs(12)).await;
                if let Some(agent) = weak.upgrade().map(Agent) {
                    agent.stop_unconfirmed(&sid, &id)
                }
            });
        }
        if terminal || e["kind"] != "tool" || e["state"] != "started" {
            self.radar_changed();
        }
        self.flush_soon();
    }
    pub(super) fn stop_unconfirmed(&self, sid: &str, id: &str) {
        if self.with(|s| {
            if let Some(t) = s
                .data
                .budgets
                .active(sid)
                .filter(|t| t.id == id && t.status == "Stopping")
            {
                t.status = "Stop unconfirmed".into();
                if let Some(session) = s.data.sessions.iter_mut().find(|x| x.id == sid) {
                    session.pending.clear();
                }
                s.dirty_data = true;
                true
            } else {
                false
            }
        }) {
            self.notice(sid, "unconfirmed", id);
            self.radar_changed();
            self.flush_soon();
        }
    }
}

fn snapshot(s: &State) -> Value {
    let l = &s.data.budgets;
    let queue: HashMap<_, _> = s
        .data
        .sessions
        .iter()
        .filter(|x| !x.pending.is_empty())
        .map(|x| {
            (
                &x.id,
                x.pending
                    .iter()
                    .filter(|p| p.deferred.is_some())
                    .map(|p| json!({"id":p.message_id,"preview":super::cap(&p.prompt,80)}))
                    .collect::<Vec<_>>(),
            )
        })
        .collect();
    json!({"tasks":l.tasks,"defaults":l.defaults,"chats":l.chats,"queue":queue})
}
#[tauri::command]
pub fn agent_radar(agent: tauri::State<'_, Agent>) -> Value {
    agent.with(|s| snapshot(s))
}

#[tauri::command]
pub async fn agent_budget(
    account: String,
    session_id: Option<String>,
    budget: Budget,
    task: Option<String>,
    stop: bool,
    agent: tauri::State<'_, Agent>,
) -> Result<(), String> {
    let agent = agent.inner().clone();
    super::run(move || {
        budget.validate()?;
        let active = agent.with(|s| -> Result<_, String> {
            let p = s.provider(&account)?;
            if p.kind == "api"
                && (budget.points > 0. || budget.reserve_five > 0. || budget.reserve_week > 0.)
            {
                return Err("No subscription limits for API connections.".into());
            }
            let mut active = None;
            if let Some(sid) = &session_id {
                if s.session(sid)?.provider_instance_id != account {
                    return Err("Account changed.".into());
                }
                let ledger = &mut s.data.budgets;
                if let Some(t) = ledger.active(sid) {
                    if Some(&t.id) != task.as_ref() || t.stopped || t.parent.is_some() {
                        return Err("The task changed or is stopping.".into());
                    }
                    active = Some((t.generation, t.id.clone()));
                    if !stop {
                        let mut b = budget;
                        b.reserve_five = t.budget.reserve_five;
                        b.reserve_week = t.budget.reserve_week;
                        if b.points > 0. {
                            let usage = lock(&agent.0.usage);
                            let windows = usage.account_windows(&account, now_ms());
                            let (w, at) = windows.iter()
                                .find(|(w, _)| w.duration_minutes == Some(b.minutes))
                                .ok_or("Refresh the selected account window first.")?;
                            let reading = t.windows.iter_mut()
                                .find(|r| r.matches_current(w, *at))
                                .ok_or("No matching baseline for this window. Configure the next task instead.")?;
                            reading.update(w, *at);
                        }
                        t.budget = b;
                        for r in &mut t.windows {
                            r.configure(b);
                        }
                    }
                } else if task.is_some() || stop {
                    return Err("Task already ended.".into());
                }
                if !stop {
                    ledger.chats.insert(key(sid, &account), budget);
                }
            } else {
                if stop {
                    return Err("Select a task.".into());
                }
                s.data.budgets.defaults.insert(account, budget);
            }
            s.dirty_data = true;
            Ok(active)
        })?;
        if let (Some(sid), Some((generation, id))) = (session_id, active) {
            let kind = if stop { "stop" } else { "config" };
            agent.task_event(&sid, Some(generation), &json!({"kind":kind,"task":id}));
        }
        agent.radar_changed();
        agent.flush()
    })
    .await
}

#[tauri::command]
pub async fn agent_save_receipt(app: tauri::AppHandle, png: String) -> Result<(), String> {
    use base64::{engine::general_purpose::STANDARD, Engine};
    use tauri_plugin_dialog::DialogExt;
    super::run(move || {
        if png.len() > 4_000_000 {
            return Err("Receipt too large.".into());
        }
        let data = STANDARD.decode(png).map_err(|_| "Invalid receipt.")?;
        if !data.starts_with(b"\x89PNG\r\n\x1a\n") {
            return Err("Expected PNG.".into());
        }
        if let Some(file) = app
            .dialog()
            .file()
            .add_filter("PNG", &["png"])
            .set_file_name("agent-receipt.png")
            .blocking_save_file()
        {
            let path = file.into_path().map_err(|_| "Select a local file.")?;
            if !path
                .extension()
                .is_some_and(|ext| ext.eq_ignore_ascii_case("png"))
            {
                return Err("Choose a PNG file.".into());
            }
            crate::io::atomic_write(&path, &data)?;
        }
        Ok(())
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::usage::{LimitScope, WindowKind};
    #[test]
    fn weekly_points_and_reserve_require_a_fresh_matching_window() {
        let mut window = UsageWindow {
            id: "p".into(),
            kind: WindowKind::Weekly,
            label: "Weekly".into(),
            used_percent: 25.,
            scope: LimitScope::Account,
            duration_minutes: Some(10080),
            resets_at: Some("2039-01-01T10:00:00Z".into()),
        };
        let mut budget = Budget {
            points: 5.,
            minutes: 10080,
            ..Budget::default()
        };
        let mut r = Reading::new(&window, 1000, budget);
        assert_eq!(r.threshold, Some(30.));
        assert!(r.matches_current(&window, 1000));
        assert!(!r.matches_current(&window, 999));
        window.id = "other".into();
        assert!(!r.matches_current(&window, 2000));
        window.used_percent = 95.;
        r.update(&window, 2000);
        assert_eq!(r.fraction(2000), Some(0.));
        window.id = "p".into();
        window.used_percent = 29.;
        r.update(&window, 3000);
        assert_eq!(r.fraction(3000), Some(0.8));
        assert_eq!(r.fraction(1000), None);
        assert_eq!(r.fraction(63000), None);
        budget.reserve_week = 71.;
        r.configure(budget);
        assert_eq!(r.fraction(3100), Some(1.));
        window.resets_at = Some("2040-01-01T10:00:00Z".into());
        assert!(!r.matches_current(&window, 4000));
        r.update(&window, 4000);
        assert_eq!(r.fraction(4100), None);
        assert!(r.samples.is_empty());
    }
    #[test]
    fn invalid_budgets_are_rejected() {
        assert!(Budget {
            points: 2.,
            minutes: 60,
            ..Budget::default()
        }
        .validate()
        .is_err());
        assert!(Budget {
            reserve_week: 101.,
            ..Budget::default()
        }
        .validate()
        .is_err());
    }
}
