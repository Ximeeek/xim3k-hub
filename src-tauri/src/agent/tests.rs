use super::*;
use adapter::{Adapter, Driver, Event, Launch, Probe, Turn};
use mcp::{DelegateRequest, Delegator, TaskState};
use std::{thread, time::Duration};

fn event(agent: &Agent, sid: &str, ev: Value) {
    agent.apply_event_value(sid, None, ev);
}

fn agent() -> (tempfile::TempDir, Agent) {
    let dir = tempfile::tempdir().unwrap();
    let agent = Agent::new(dir.path());
    (dir, agent)
}

fn folder(dir: &tempfile::TempDir, name: &str) -> String {
    let path = dir.path().join(name);
    fs::create_dir_all(&path).unwrap();
    path.to_string_lossy().into_owned()
}

fn default_provider(agent: &Agent) -> String {
    agent.view().providers[0].id.clone()
}

#[test]
fn api_availability_survives_restart() {
    let (dir, agent) = agent();
    let p = agent.add_provider("api", "Fixture").unwrap();
    assert!(p.enabled);
    agent.with(|s| {
        s.data
            .providers
            .iter_mut()
            .find(|item| item.id == p.id)
            .unwrap()
            .enabled = false;
        s.dirty_data = true;
    });
    agent.flush().unwrap();
    assert!(
        !Agent::new(dir.path())
            .view()
            .providers
            .iter()
            .find(|item| item.id == p.id)
            .unwrap()
            .enabled
    );
}

#[test]
fn state_persists_and_corruption_is_quarantined() {
    let (dir, agent) = agent();
    let provider = default_provider(&agent);
    let project = agent.create_project(&folder(&dir, "p"), None).unwrap();
    agent
        .create_session(&project.id, &provider, Some("hello"))
        .unwrap();
    let reloaded = Agent::new(dir.path()).view();
    assert_eq!(reloaded.projects[0].project.name, "p");
    assert_eq!(reloaded.projects[0].sessions[0].title, "Orchestrator");
    assert_eq!(reloaded.projects[0].sessions[1].title, "hello");
    assert_eq!(reloaded.providers[0].id, provider);

    fs::write(dir.path().join("agent/state.json"), b"{ not json").unwrap();
    let fresh = Agent::new(dir.path()).view();
    assert!(fresh.projects.is_empty() && fresh.providers.len() == 1);
    let quarantined = fs::read_dir(dir.path().join("agent"))
        .unwrap()
        .any(|e| e.unwrap().file_name().to_string_lossy().contains("corrupt"));
    assert!(quarantined);
}

#[test]
fn project_rules_and_cascading_delete() {
    let (dir, agent) = agent();
    let provider = default_provider(&agent);
    let path = folder(&dir, "work");
    let project = agent.create_project(&path, Some("  Mine  ")).unwrap();
    assert_eq!(project.name, "Mine");
    assert!(agent.create_project(&path, None).is_err());
    assert!(agent
        .create_project(&format!("{path}/missing"), None)
        .is_err());
    assert!(agent.rename_project("not-a-uuid", "x").is_err());
    let session = agent.create_session(&project.id, &provider, None).unwrap();
    agent
        .send(&session.id, "   ", SendOpts::default())
        .unwrap_err();
    event(
        &agent,
        &session.id,
        json!({"kind": "text", "messageId": "m", "delta": "hi"}),
    );
    let file = dir
        .path()
        .join(format!("agent/sessions/{}.json", session.id));
    agent.flush().unwrap();
    assert!(file.is_file());
    agent.delete_project(&project.id).unwrap();
    assert!(!file.exists() && agent.view().projects.is_empty());
    assert!(Path::new(&path).is_dir(), "user folder must survive");
}

#[test]
fn events_assemble_into_the_transcript() {
    let (dir, agent) = agent();
    let provider = default_provider(&agent);
    let project = agent.create_project(&folder(&dir, "p"), None).unwrap();
    let sid = agent
        .create_session(&project.id, &provider, None)
        .unwrap()
        .id;
    for ev in [
        json!({"kind": "status", "status": "running"}),
        json!({"kind": "session", "providerSessionId": "prov-1"}),
        json!({"kind": "text", "messageId": "a", "delta": "Hel"}),
        json!({"kind": "tool", "toolUseId": "t1", "name": "Bash", "input": {"c": 1}, "state": "started", "output": null}),
        json!({"kind": "text", "messageId": "a", "delta": "lo"}),
        json!({"kind": "tool", "toolUseId": "t1", "name": "Bash", "input": {"c": 1}, "state": "done", "output": "x".repeat(5000)}),
        json!({"kind": "done", "durationMs": 5, "costUsd": null}),
    ] {
        event(&agent, &sid, ev);
    }
    event(
        &agent,
        "00000000-0000-4000-8000-000000000000",
        json!({"kind": "done"}),
    );
    let view = agent.get_session(&sid).unwrap();
    assert!(view.session.status == Status::Idle);
    assert_eq!(view.session.provider_session_id.as_deref(), Some("prov-1"));
    assert_eq!(view.messages.len(), 2);
    assert_eq!(view.messages[0].text, "Hello");
    let tool = view.messages[1].tool.as_ref().unwrap();
    assert_eq!(tool.state, "done");
    assert_eq!(tool.output.as_ref().unwrap().len(), MAX_TOOL_OUTPUT);

    for i in 0..MAX_MESSAGES + 5 {
        event(
            &agent,
            &sid,
            json!({"kind": "text", "messageId": format!("n{i}"), "delta": "."}),
        );
    }
    let messages = agent.get_session(&sid).unwrap().messages;
    assert_eq!(messages.len(), MAX_MESSAGES);
    assert_eq!(
        messages.last().unwrap().id,
        format!("n{}", MAX_MESSAGES + 4)
    );
}

#[test]
fn provider_rules() {
    let (dir, agent) = agent();
    let default = default_provider(&agent);
    agent.remove_provider(&default).unwrap();
    let restarted = Agent::new(dir.path());
    assert!(!restarted.with(|s| s.seed_providers(&[adapters::driver("claude").unwrap()])));
    assert!(restarted.view().providers.is_empty());
    let extra = agent.add_provider("claude", "Work").unwrap();
    let profile = PathBuf::from(extra.profile_dir.clone().unwrap());
    assert!(profile.is_dir() && profile.starts_with(dir.path()));
    let project = agent.create_project(&folder(&dir, "p"), None).unwrap();
    let session = agent.create_session(&project.id, &extra.id, None).unwrap();
    agent.with(|s| s.data.sessions.last_mut().unwrap().status = Status::Running);
    assert!(agent.remove_provider(&extra.id).is_err());
    agent.with(|s| s.data.sessions.last_mut().unwrap().status = Status::Idle);
    agent.remove_provider(&extra.id).unwrap();
    assert!(!profile.exists() && agent.view().providers.is_empty());
    assert!(agent.get_session(&session.id).is_ok());
}

fn att(name: &str, mime: &str, bytes: &[u8]) -> AttachmentIn {
    AttachmentIn {
        id: None,
        provenance: None,
        name: name.into(),
        mime: mime.into(),
        data_base64: STANDARD.encode(bytes),
    }
}

fn session_in(dir: &tempfile::TempDir, agent: &Agent) -> String {
    let project = agent.create_project(&folder(dir, "p"), None).unwrap();
    let provider = default_provider(agent);
    agent
        .create_session(&project.id, &provider, None)
        .unwrap()
        .id
}

#[test]
fn context_survives_reload_but_rejects_replaced_adapters_and_threads() {
    let (dir, agent) = agent();
    let sid = session_in(&dir, &agent);
    agent.with(|s| {
        s.adapter_ids.insert(sid.clone(), 42);
    });
    event(
        &agent,
        &sid,
        json!({"kind":"session","providerSessionId":"thread","model":"actual"}),
    );
    agent.on_adapter_event(
        &sid,
        42,
        Event::Context {
            used: 999,
            capacity: Some(1000),
        },
    );
    agent.on_adapter_event(
        &sid,
        41,
        Event::Context {
            used: 1,
            capacity: None,
        },
    );
    agent.flush().unwrap();
    let reopened = Agent::new(dir.path());
    let saved = reopened.get_session(&sid).unwrap().session.context.unwrap();
    assert_eq!(saved.used, 999);
    assert_eq!(saved.effective_model.as_deref(), Some("actual"));
    assert_eq!(saved.model, None);
    event(
        &reopened,
        &sid,
        json!({"kind":"session","providerSessionId":"other"}),
    );
    assert!(reopened
        .get_session(&sid)
        .unwrap()
        .session
        .context
        .is_none());
}

#[test]
fn explicit_draft_access_is_bound_to_one_new_session_until_restart() {
    let (dir, agent) = agent();
    let other = session_in(&dir, &agent);
    let account = default_provider(&agent);
    let project = agent.get_session(&other).unwrap().session.project_id;
    let session = agent
        .create_with_access(&project, &account, None, Some(requests::Policy::Full))
        .unwrap();
    agent.with(|s| {
        assert_eq!(
            s.effective_policy(&session.id, &account),
            requests::Policy::Full
        );
        assert!(!s.access.contains_key(&other));
    });
    let api = agent.add_provider("api", "Text").unwrap();
    assert!(agent
        .create_with_access(&project, &api.id, None, Some(requests::Policy::Full))
        .is_err());
    Agent::new(dir.path()).with(|s| assert!(s.access.is_empty()));
}

#[test]
fn local_references_are_not_attachments_and_never_enter_api_handoff() {
    let (dir, agent) = agent();
    let sid = session_in(&dir, &agent);
    let rx = fake(&agent);
    let file = dir.path().join("żółć file.txt");
    fs::write(&file, "local content").unwrap();
    let paths = vec![
        file.to_string_lossy().to_string(),
        dir.path().to_string_lossy().to_string(),
    ];
    agent
        .send(
            &sid,
            "inspect",
            SendOpts {
                local_paths: paths.clone(),
                ..Default::default()
            },
        )
        .unwrap();
    let launch = opened(&rx);
    let request = sent(&rx);
    let prompt = request["prompt"].as_str().unwrap();
    assert!(prompt.contains(&json!(paths).to_string()));
    assert!(!prompt.contains("local content"));
    done(&launch);
    let messages = agent.get_session(&sid).unwrap().messages;
    assert_eq!(messages[0].local_paths, paths);
    assert!(messages[0].attachments.is_none());
    assert_eq!(messages[0].text, "inspect");
    let api = agent.add_provider("api", "Text").unwrap();
    assert!(agent
        .send(
            &sid,
            "inspect",
            SendOpts {
                provider_id: Some(api.id),
                local_paths: paths,
                ..Default::default()
            }
        )
        .is_err());
    assert_eq!(fs::read_to_string(file).unwrap(), "local content");
}

#[test]
fn attachment_names_are_sanitized() {
    assert_eq!(safe_name("../../etc/pass:wd"), "pass_wd");
    assert_eq!(safe_name(r"C:\Users\example\a?b.png"), "a_b.png");
    assert_eq!(safe_name(".."), "file");
    assert_eq!(safe_name("  "), "file");
    assert_eq!(safe_name(&"a".repeat(300)).len(), 120);
}

#[test]
fn attachment_limits() {
    let one = |n: usize| att("a.bin", "text/plain", &vec![0; n]);
    assert!(prepare((0..9).map(|_| one(1)).collect()).is_err());
    assert!(prepare(vec![one(MAX_ATTACHMENT_BYTES + 1)]).is_err());
    assert!(prepare(vec![one(MAX_ATTACHMENT_BYTES)]).is_ok());
    let three = (0..4).map(|_| one(MAX_ATTACHMENT_BYTES)).collect();
    assert!(prepare(three).err().unwrap().contains("total"));
    let bad = AttachmentIn {
        id: None,
        provenance: None,
        name: "x".into(),
        mime: "image/png".into(),
        data_base64: "***".into(),
    };
    assert!(prepare(vec![bad]).is_err());
    let kinds = prepare(vec![
        att("a.png", "image/PNG; charset=x", b"1"),
        att("b.svg", "image/svg+xml", b"2"),
        att("c.webp", "image/webp", b"3"),
    ])
    .unwrap();
    assert_eq!(
        kinds.iter().map(|k| k.image).collect::<Vec<_>>(),
        [true, false, true]
    );
}

fn capture(agent: &Agent) -> Arc<Mutex<Vec<(String, Value)>>> {
    let seen = Arc::new(Mutex::new(Vec::new()));
    let sink = seen.clone();
    agent.configure(move |name, payload| {
        lock(&sink).push((name.into(), payload));
    });
    seen
}

#[test]
fn finished_runs_feed_totals_and_limit_events_feed_windows() {
    let (dir, agent) = agent();
    let seen = capture(&agent);
    let (sid, provider) = (session_in(&dir, &agent), default_provider(&agent));
    let usage = |name: &str| {
        let all = lock(&seen);
        let found = all.iter().rfind(|(n, _)| n == name).cloned();
        found.map(|(_, payload)| payload).unwrap()
    };
    let start = |sid: &str| {
        agent.with(|state| {
            lock(&agent.0.usage).start(state.session(sid).unwrap(), "claude", None, "test");
        })
    };
    start(&sid);
    event(
        &agent,
        &sid,
        json!({"kind": "done", "durationMs": 1, "costUsd": 0.25, "usage": {
            "inputTokens": 5, "outputTokens": 6, "cacheReadTokens": 7, "cacheWriteTokens": 8, "costUsd": 0.25}}),
    );
    let payload = usage("agent-usage");
    assert_eq!(payload["providerId"], json!(provider));
    assert_eq!(payload["totals"]["runs"], 1);
    assert_eq!(payload["totals"]["cacheWriteTokens"], 8);
    let history = &payload["history"][0];
    assert_eq!(history["sessionId"], sid);
    let days = history["days"].as_object().unwrap();
    assert_eq!(days.len(), 1);
    assert_eq!(days.values().next().unwrap()["inputTokens"], 5);
    assert_eq!(payload["totals"]["costUsd"], 0.25);
    assert_eq!(payload["windows"], json!([]));
    // Limits arrive as a session event and never touch the transcript.
    let limits = json!({"kind": "usage", "plan": "pro", "windows": [
        {"id": "session", "kind": "session", "label": "Session", "usedPercent": 25.0}]});
    event(&agent, &sid, limits);
    let payload = usage("agent-usage");
    assert_eq!(payload["plan"], "pro");
    assert_eq!(payload["windows"][0]["usedPercent"], 25.0);
    assert_eq!(payload["totals"]["runs"], 1);
    assert!(agent.get_session(&sid).unwrap().messages.is_empty());
    assert!(lock(&seen)
        .iter()
        .all(|(n, p)| n != "agent-event" || p["event"]["kind"] != "usage"));
    let child = agent
        .with(|state| state.create_child(&sid, &provider, "Child"))
        .unwrap();
    start(&child.id);
    event(
        &agent,
        &child.id,
        json!({"kind":"text","messageId":"m","delta":"12345678"}),
    );
    let meter = |agent: &Agent| {
        serde_json::to_value(
            lock(&agent.0.usage).meter(&sid, [sid.as_str(), child.id.as_str()].into_iter()),
        )
        .unwrap()
    };
    let live = meter(&agent);
    assert_eq!(live["chat"].as_array().unwrap().len(), 1);
    assert_eq!(live["project"][1]["totals"]["outputTokens"], 2);
    assert_eq!(live["project"][1]["totals"]["estimatedTokens"], true);
    assert_eq!(live["active"], true);
    event(&agent, &child.id, json!({"kind": "done"}));
    event(&agent, &child.id, json!({"kind": "done"}));
    assert_eq!(meter(&agent)["project"][1]["totals"]["runs"], 1);
    assert_eq!(usage("agent-usage")["totals"]["runs"], 2);
    // Totals survive a restart.
    let restarted = Agent::new(dir.path());
    assert_eq!(meter(&restarted)["project"], meter(&agent)["project"]);
    let rows = restarted.usage(Some(&provider));
    let totals = rows.map(|r| serde_json::to_value(&r[0]).unwrap()["totals"].clone());
    assert_eq!(totals.as_ref().map(|t| t["runs"].clone()), Ok(json!(2)));
}

fn provider_id(agent: &Agent, label: &str) -> String {
    let view = agent.view();
    let found = view.providers.iter().find(|p| p.label == label);
    found.unwrap().id.clone()
}

fn children(agent: &Agent) -> Vec<Session> {
    let view = agent.view();
    let all = view.projects.into_iter().flat_map(|p| p.sessions);
    all.filter(|s| s.parent_session_id.is_some()).collect()
}

fn parent_tool(agent: &Agent, parent: &str) -> Vec<ToolCall> {
    let messages = agent.get_session(parent).unwrap().messages;
    messages.into_iter().filter_map(|m| m.tool).collect()
}

enum Call {
    Open(Launch),
    Send(Value),
    Interrupt,
}
struct FakeAdapter(mpsc::Sender<Call>, adapter::Emit);

impl Adapter for FakeAdapter {
    fn send(&mut self, turn: &Turn<'_>) -> Result<(), String> {
        self.0.send(Call::Send(json!({
            "prompt": turn.prompt, "model": turn.model, "effort": turn.effort, "mode": turn.mode,
            "images": turn.images.iter().map(|img| &img.path).collect::<Vec<_>>(),
        }))).map_err(|e| e.to_string())
    }

    fn interrupt(&mut self) -> Result<(), String> {
        let _ = self.0.send(Call::Interrupt);
        (self.1)(Event::Error {
            message: "Interrupted by user".into(),
        });
        Ok(())
    }
}

static FAKE_DRIVER: Driver = Driver {
    kind: "claude",
    label: "Claude",
    binaries: &["xim3k-test-fake"],
    home_env: Some("CLAUDE_CONFIG_DIR"),
    login_args: &[],
    open: |_| unreachable!("test factory handles adapter creation"),
    models: |probe| {
        if probe.env.iter().any(|(key, _)| key == "CLAUDE_CONFIG_DIR") {
            thread::sleep(Duration::from_millis(100));
        }
        Ok(vec![serde_json::from_value(
            json!({"id":"m1","name":"M1","description":"d",
            "supportsEffort":true,"effortLevels":["low","high"]}),
        )
        .unwrap()])
    },
    usage: |probe: &Probe| {
        if probe.env.iter().any(|(key, _)| key == "CLAUDE_CONFIG_DIR") {
            return Err("unavailable".into());
        }
        Ok(serde_json::from_value(json!({"plan":"pro","windows":[]})).unwrap())
    },
};

fn fake(agent: &Agent) -> mpsc::Receiver<Call> {
    let (tx, rx) = mpsc::channel();
    agent.0.test_driver.set(&FAKE_DRIVER).ok().unwrap();
    agent
        .0
        .test_open
        .set(Box::new(move |launch| {
            let emit = launch.emit.clone();
            tx.send(Call::Open(launch)).map_err(|e| e.to_string())?;
            Ok(Box::new(FakeAdapter(tx.clone(), emit)))
        }))
        .ok()
        .unwrap();
    rx
}

fn next(rx: &mpsc::Receiver<Call>) -> Call {
    rx.recv_timeout(Duration::from_secs(5)).unwrap()
}

fn opened(rx: &mpsc::Receiver<Call>) -> Launch {
    let Call::Open(launch) = next(rx) else {
        panic!("expected adapter open")
    };
    launch
}

fn sent(rx: &mpsc::Receiver<Call>) -> Value {
    let Call::Send(turn) = next(rx) else {
        panic!("expected adapter send")
    };
    turn
}

fn done(launch: &Launch) {
    (launch.emit)(Event::Done {
        duration_ms: 5,
        cost_usd: None,
        usage: None,
    });
    (launch.emit)(Event::Status {
        status: Status::Idle,
    });
}

#[test]
fn send_reuses_adapter_queues_turns_and_exit_fails_running() {
    let (dir, agent) = agent();
    let sid = session_in(&dir, &agent);
    let rx = fake(&agent);
    agent.send(&sid, "first", SendOpts::default()).unwrap();
    let launch = opened(&rx);
    assert_eq!(sent(&rx)["prompt"], "first");
    agent.send(&sid, "second", SendOpts::default()).unwrap();
    assert!(rx.try_recv().is_err());
    done(&launch);
    assert_eq!(sent(&rx)["prompt"], "second");
    assert_eq!(
        agent.get_session(&sid).unwrap().session.status,
        Status::Running
    );
    (launch.emit)(Event::Exited);
    let view = agent.get_session(&sid).unwrap();
    assert_eq!(view.session.status, Status::Error);
    assert_eq!(view.session.title, "first");
    assert!(view.messages.last().unwrap().text.starts_with("Error:"));
    assert_eq!(
        view.messages
            .iter()
            .filter(|m| m.role == Role::User)
            .count(),
        2
    );
}

#[test]
fn send_stores_attachments_settings_and_cleans_up() {
    let (dir, agent) = agent();
    let sid = session_in(&dir, &agent);
    let rx = fake(&agent);
    agent
        .send(
            &sid,
            "",
            SendOpts {
                model: Some(" claude-x ".into()),
                effort: Some(Effort::High),
                mode: Some(Mode::Plan),
                attachments: vec![
                    att("../shot.png", "image/png", b"png"),
                    att("notes.txt", "text/plain", b"hello"),
                ],
                ..Default::default()
            },
        )
        .unwrap();
    let launch = opened(&rx);
    let turn = sent(&rx);
    assert_eq!(turn["model"], "claude-x");
    assert_eq!(turn["effort"], "high");
    assert_eq!(turn["mode"], "plan");
    assert_eq!(
        fs::read(turn["images"][0].as_str().unwrap()).unwrap(),
        b"png"
    );
    let path = turn["prompt"]
        .as_str()
        .unwrap()
        .strip_prefix("\nAttached file: ")
        .unwrap();
    assert_eq!(fs::read(path).unwrap(), b"hello");
    let view = agent.get_session(&sid).unwrap();
    assert_eq!(view.session.title, DEFAULT_TITLE);
    let refs = view.messages[0].attachments.as_ref().unwrap();
    assert_eq!(
        (refs[0].name.as_str(), refs[0].kind.as_str()),
        ("shot.png", "image")
    );
    assert!(!serde_json::to_string(&view.messages)
        .unwrap()
        .contains("cG5n"));

    (launch.emit)(Event::Session {
        provider_session_id: "p".into(),
        model: Some("claude-real".into()),
    });
    let session = agent.get_session(&sid).unwrap().session;
    assert_eq!(session.model.as_deref(), Some("claude-x"));
    assert_eq!(session.effective_model.as_deref(), Some("claude-real"));
    done(&launch);
    agent.send(&sid, "again", SendOpts::default()).unwrap();
    let turn = sent(&rx);
    assert_eq!(turn["model"], "claude-x");
    assert_eq!(turn["mode"], "plan");
    done(&launch);
    agent
        .send(
            &sid,
            "x",
            SendOpts {
                model: Some(String::new()),
                ..Default::default()
            },
        )
        .unwrap();
    assert!(sent(&rx)["model"].is_null());
    agent.delete_session(&sid).unwrap();
    assert!(!dir.path().join("agent/attachments").join(&sid).exists());
}

#[test]
fn rejected_send_and_restart_recovery_preserve_state() {
    let (dir, agent) = agent();
    let sid = session_in(&dir, &agent);
    assert!(agent
        .send(
            &sid,
            "x",
            SendOpts {
                model: Some("bad\nmodel".into()),
                attachments: vec![att("notes.txt", "text/plain", b"hello")],
                ..Default::default()
            }
        )
        .is_err());
    assert!(!dir.path().join("agent/attachments").join(&sid).exists());

    let old = json!({"schemaVersion": 1, "sessions": [{"id": sid, "projectId": "p",
        "providerInstanceId": "q", "title": "t", "providerSessionId": null,
        "createdAt": 1, "updatedAt": 2, "status": "idle"}]});
    let state: Data = serde_json::from_value(old).unwrap();
    let s = &state.sessions[0];
    assert!(s.model.is_none() && s.effort.is_none() && s.mode == Mode::Chat);

    let rx = fake(&agent);
    agent.send(&sid, "go", SendOpts::default()).unwrap();
    let launch = opened(&rx);
    sent(&rx);
    (launch.emit)(Event::Session {
        provider_session_id: "resume-me".into(),
        model: None,
    });
    drop(agent);
    let reloaded = Agent::new(dir.path());
    assert_eq!(
        reloaded.get_session(&sid).unwrap().session.status,
        Status::Error
    );
    let rx = fake(&reloaded);
    reloaded
        .send(&sid, "continue", SendOpts::default())
        .unwrap();
    assert_eq!(opened(&rx).resume.as_deref(), Some("resume-me"));
    sent(&rx);
}

#[test]
fn models_cache_timeout_and_usage_failures_are_isolated() {
    let (_dir, agent) = agent();
    let _rx = fake(&agent);
    let provider = default_provider(&agent);
    let list = agent
        .models_within(&provider, Duration::from_secs(1))
        .unwrap();
    assert_eq!(list.models[0].effort_levels, ["low", "high"]);
    assert_eq!(
        agent
            .models_within(&provider, Duration::ZERO)
            .unwrap()
            .models[0]
            .id,
        "m1"
    );
    let extra = agent.add_provider("claude", "Other").unwrap();
    let timeout = agent
        .models_within(&extra.id, Duration::from_millis(5))
        .unwrap();
    assert!(timeout.error.unwrap().contains("time"));
    assert!(agent.models_within("nope", Duration::ZERO).is_err());
    let usage = serde_json::to_value(agent.usage(None).unwrap()).unwrap();
    assert_eq!(usage[0]["plan"], "pro");
    assert_eq!(
        usage[1]["error"],
        "Could not read quota from this provider."
    );
}

fn delegating() -> (tempfile::TempDir, Agent, mpsc::Receiver<Call>, String) {
    let (dir, agent) = agent();
    agent.with(|s| {
        s.seed_providers(&[
            adapters::driver("codex").unwrap(),
            adapters::driver("gemini").unwrap(),
        ])
    });
    let parent = session_in(&dir, &agent);
    let rx = fake(&agent);
    (dir, agent, rx, parent)
}

fn delegate(agent: &Agent, parent: &str, who: &str, task: &str) -> Result<mcp::TaskInfo, String> {
    agent.delegate(
        parent,
        DelegateRequest {
            agent: who.into(),
            task: task.into(),
            title: None,
            model: None,
        },
    )
}

#[test]
fn delegation_launch_links_child_and_mirrors_completion() {
    let (_dir, agent, rx, parent) = delegating();
    let seen = capture(&agent);
    agent.send(&parent, "start", SendOpts::default()).unwrap();
    let launch = opened(&rx);
    assert!(launch.mcp.is_some());
    assert!(launch.instructions.unwrap().contains("ChatGPT"));
    sent(&rx);
    let task = delegate(&agent, &parent, "codex", "do task").unwrap();
    let launch = opened(&rx);
    assert!(launch.mcp.is_none() && launch.instructions.is_none());
    assert_eq!(sent(&rx)["prompt"], "do task");
    let child = children(&agent).remove(0);
    assert_eq!(child.parent_session_id.as_deref(), Some(parent.as_str()));
    assert_eq!(child.title, "do task");
    assert_eq!(
        parent_tool(&agent, &parent)[0].tool_use_id,
        format!("delegate-{}", child.id)
    );
    assert!(delegate(&agent, &child.id, "Claude", "nested")
        .unwrap_err()
        .contains("cannot delegate"));
    (launch.emit)(Event::Text {
        message_id: "a".into(),
        delta: "answer".into(),
    });
    done(&launch);
    let result = agent.status(&parent, &task.task_id, None).unwrap();
    assert_eq!(result.state, TaskState::Done);
    assert_eq!(result.result.as_deref(), Some("answer"));
    let view = agent.get_session(&parent).unwrap();
    assert_eq!(
        view.messages.last().unwrap().child_session_id.as_deref(),
        Some(child.id.as_str())
    );
    assert!(lock(&seen)
        .iter()
        .any(|(name, payload)| name == "agent-event"
            && payload["sessionId"] == parent
            && payload["event"]["childSessionId"] == child.id
            && payload["event"]["state"] == "done"));
}

#[test]
fn delegation_limits_queue_and_interrupt_cascades() {
    for per_parent in [false, true] {
        let (_dir, agent, rx, parent) = delegating();
        let targets = if per_parent {
            ["Claude", "ChatGPT", "Antigravity"].as_slice()
        } else {
            ["ChatGPT"].as_slice()
        };
        let limit = if per_parent { 8 } else { 3 };
        let tasks: Vec<_> = (0..=limit)
            .map(|i| {
                delegate(
                    &agent,
                    &parent,
                    targets[i % targets.len()],
                    &format!("do {i}"),
                )
                .unwrap()
            })
            .collect();
        let mut launches = Vec::new();
        let mut sent_count = 0;
        while launches.len() < limit || sent_count < limit {
            match next(&rx) {
                Call::Open(launch) => launches.push(launch),
                Call::Send(_) => sent_count += 1,
                Call::Interrupt => panic!("unexpected interrupt"),
            }
        }
        assert_eq!(children(&agent).len(), limit);
        assert_eq!(tasks[limit].state, TaskState::Queued);
        done(&launches[0]);
        opened(&rx);
        assert_eq!(sent(&rx)["prompt"], format!("do {limit}"));
        agent.interrupt(&parent).unwrap();
        for _ in 0..limit {
            assert!(matches!(next(&rx), Call::Interrupt));
        }
        assert!(lock(&agent.0.deleg).running.is_empty());
        assert_eq!(
            agent
                .status(&parent, &tasks[limit].task_id, None)
                .unwrap()
                .state,
            TaskState::Cancelled
        );
    }
}

#[test]
fn provider_registry_controls_discovery_profiles_and_login() {
    let (dir, agent) = agent();
    let driver = adapters::driver("codex").unwrap();
    assert_eq!(
        providers::profile_env(driver, Some("d")),
        [("CODEX_HOME".into(), "d".into())]
    );
    assert!(providers::profile_env(driver, None).is_empty());
    let login = providers::login_command(driver, Some("d"), None);
    assert_eq!(login.get_args().last().unwrap(), "login");
    assert!(login.get_envs().any(|(key, _)| key == "CODEX_HOME"));
    fs::write(
        dir.path()
            .join(if cfg!(windows) { "codex.exe" } else { "codex" }),
        b"",
    )
    .unwrap();
    let kinds = providers::provider_kinds_in(&[dir.path().into()]);
    assert_eq!(kinds.len(), adapters::DRIVERS.len());
    assert!(kinds.iter().any(|p| p.kind == "codex" && p.installed));
    assert!(agent.with(|s| s.seed_providers(&[driver])));
    assert!(!agent.with(|s| s.seed_providers(&[driver])));
    assert_eq!(provider_id(&agent, "ChatGPT"), agent.view().providers[1].id);
    assert!(agent.add_provider("unknown-kind", "X").is_err());
    let old = json!({"providers": [{"id":"p","label":"Claude","profileDir":null,"createdAt":1}]});
    let data: Data = serde_json::from_value(old).unwrap();
    assert!(data.providers[0].kind == "claude" && data.providers[0].allow_sub_agent);
}

#[test]
fn delegate_resolution_and_parent_delete() {
    let (dir, agent, rx, parent) = delegating();
    let work = agent.add_provider("codex", "Work").unwrap();
    let list = agent.view().providers;
    let by = |name| providers::resolve_delegate(&list, name).map(|p| p.label.as_str());
    assert_eq!(by(&work.id), Some("Work"));
    assert_eq!(by("chatgpt"), Some("ChatGPT"));
    assert_eq!(by("codex"), Some("ChatGPT"));
    assert_eq!(by("nope"), None);
    agent
        .set_provider_sub_agent(&provider_id(&agent, "Antigravity"), false)
        .unwrap();
    assert!(delegate(&agent, &parent, "Antigravity", "work")
        .unwrap_err()
        .contains("Unknown agent"));
    let task = delegate(&agent, &parent, "ChatGPT", "work").unwrap();
    let launch = opened(&rx);
    sent(&rx);
    let child = children(&agent).remove(0);
    (launch.emit)(Event::Exited);
    assert_eq!(
        agent.status(&parent, &task.task_id, None).unwrap().state,
        TaskState::Error
    );
    assert_eq!(parent_tool(&agent, &parent)[0].state, "error");
    let transcript = dir.path().join(format!("agent/sessions/{}.json", child.id));
    assert!(transcript.is_file());
    agent.delete_session(&parent).unwrap();
    let view = agent.view();
    assert_eq!(view.projects[0].sessions.len(), 1);
    assert!(view.projects[0].sessions[0].orchestrator);
    assert!(!transcript.exists());
}

#[test]
fn parent_interrupt_cancels_waiting_delegations_and_child_interrupt_is_local() {
    let (_dir, agent, rx, parent) = delegating();
    let tasks: Vec<_> = (0..5)
        .map(|i| delegate(&agent, &parent, "ChatGPT", &format!("do {i}")).unwrap())
        .collect();
    let mut sends = 0;
    while sends < 3 {
        if matches!(next(&rx), Call::Send(_)) {
            sends += 1;
        }
    }
    let child = children(&agent)[0].id.clone();
    agent.interrupt(&child).unwrap();
    // The local interrupt frees one slot, leaving the other two running.
    let mut calls = [false; 3];
    for _ in 0..3 {
        let i = match next(&rx) {
            Call::Interrupt => 0,
            Call::Open(_) => 1,
            Call::Send(_) => 2,
        };
        calls[i] = true;
    }
    assert!(calls.into_iter().all(|seen| seen));
    assert_eq!(
        (lock(&agent.0.deleg).running.len(), children(&agent).len()),
        (3, 4)
    );
    assert_eq!(
        agent
            .status(&parent, &tasks[4].task_id, None)
            .unwrap()
            .state,
        TaskState::Queued
    );

    agent.interrupt(&parent).unwrap();
    for _ in 0..3 {
        assert!(matches!(next(&rx), Call::Interrupt));
    }
    assert!(rx.try_recv().is_err());
    assert_eq!(
        agent
            .status(&parent, &tasks[4].task_id, None)
            .unwrap()
            .state,
        TaskState::Cancelled
    );
    assert!(parent_tool(&agent, &parent)
        .iter()
        .all(|tool| tool.state == "error"));
}

#[test]
fn parent_close_revokes_the_mcp_endpoint() {
    let (dir, agent) = agent();
    agent.start_mcp();
    let parent = session_in(&dir, &agent);
    let rx = fake(&agent);
    agent
        .set_provider_sub_agent(&default_provider(&agent), false)
        .unwrap();
    agent.send(&parent, "open", SendOpts::default()).unwrap();
    let launch = opened(&rx);
    sent(&rx);
    let endpoint = launch.mcp.unwrap();
    let request = || {
        reqwest::blocking::Client::new()
            .post(&endpoint.url)
            .bearer_auth(&endpoint.token)
            .json(&json!({"jsonrpc":"2.0","id":1,"method":"tools/list"}))
            .send()
            .unwrap()
            .status()
    };
    assert_eq!(request().as_u16(), 200);
    agent.delete_session(&parent).unwrap();
    assert_eq!(request().as_u16(), 401);
}

#[test]
fn checkpoints_restore_worktree_and_chat_without_changing_user_git_state() {
    fn git(cwd: &Path, args: &[&str]) -> String {
        let out = crate::io::command("git")
            .arg("-C")
            .arg(cwd)
            .args(args)
            .output()
            .unwrap();
        assert!(
            out.status.success(),
            "{args:?}: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        String::from_utf8(out.stdout).unwrap().trim().to_owned()
    }
    let (dir, agent) = agent();
    let workspace = PathBuf::from(folder(&dir, "worktree"));
    git(&workspace, &["init"]);
    git(&workspace, &["config", "user.name", "Checkpoint Test"]);
    git(
        &workspace,
        &["config", "user.email", "checkpoint@example.invalid"],
    );
    git(&workspace, &["config", "commit.gpgSign", "false"]);
    fs::write(workspace.join("tracked.txt"), "committed").unwrap();
    fs::write(workspace.join("deleted.txt"), "will be restored").unwrap();
    fs::write(workspace.join(".gitignore"), "private.txt\n").unwrap();
    git(&workspace, &["add", "."]);
    git(&workspace, &["commit", "-m", "Fixture"]);
    let head = git(&workspace, &["rev-parse", "HEAD"]);
    let branch = git(&workspace, &["symbolic-ref", "HEAD"]);
    fs::write(workspace.join("tracked.txt"), "staged").unwrap();
    git(&workspace, &["add", "tracked.txt"]);
    let index = fs::read(workspace.join(".git/index")).unwrap();
    fs::write(workspace.join("tracked.txt"), "before first turn").unwrap();
    fs::write(workspace.join("private.txt"), "secret").unwrap();

    let p = agent
        .create_project(workspace.to_str().unwrap(), None)
        .unwrap();
    let provider = default_provider(&agent);
    let chat = agent.create_session(&p.id, &provider, None).unwrap();
    let rx = fake(&agent);
    agent.send(&chat.id, "first", SendOpts::default()).unwrap();
    let launch = opened(&rx);
    sent(&rx);
    native_session(&launch, "original-native");
    fs::write(workspace.join("tracked.txt"), "first turn").unwrap();
    fs::write(workspace.join("was-visible.txt"), "old visible file").unwrap();
    done(&launch);

    agent.send(&chat.id, "second", SendOpts::default()).unwrap();
    sent(&rx);
    fs::remove_file(workspace.join("deleted.txt")).unwrap();
    fs::write(workspace.join("new.txt"), "generated").unwrap();
    fs::write(workspace.join("tracked.txt"), "second turn").unwrap();
    let checkpoints = agent.checkpoints(&chat.id).unwrap();
    let second = checkpoints.last().unwrap().message_id.clone();
    assert!(agent
        .revert_checkpoint(&chat.id, &second)
        .unwrap_err()
        .contains("finish"));
    done(&launch);

    let checkpoints = agent.checkpoints(&chat.id).unwrap();
    assert!(checkpoints.iter().all(|checkpoint| checkpoint.has_diff));
    let diff = agent.checkpoint_diff(&chat.id, &second).unwrap();
    assert!(diff.files.contains("D\tdeleted.txt"));
    assert!(diff.files.contains("A\tnew.txt"));
    assert!(diff.patch.contains("+second turn"));
    assert!(!diff.patch.contains("private.txt"));

    let other = agent.create_session(&p.id, &provider, None).unwrap();
    agent
        .send(&other.id, "other chat", SendOpts::default())
        .unwrap();
    let other_launch = opened(&rx);
    sent(&rx);
    assert!(agent
        .revert_checkpoint(&chat.id, &second)
        .unwrap_err()
        .contains("finish"));
    done(&other_launch);

    fs::write(
        workspace.join(".gitignore"),
        "private.txt\nwas-visible.txt\n",
    )
    .unwrap();
    fs::write(workspace.join("was-visible.txt"), "new ignored content").unwrap();
    fs::write(workspace.join("private.txt"), "changed private").unwrap();
    fs::write(workspace.join("manual.txt"), "manual edit after turn").unwrap();
    agent.revert_checkpoint(&chat.id, &second).unwrap();
    assert_eq!(
        fs::read_to_string(workspace.join("tracked.txt")).unwrap(),
        "first turn"
    );
    assert_eq!(
        fs::read_to_string(workspace.join("private.txt")).unwrap(),
        "changed private"
    );
    assert_eq!(
        fs::read_to_string(workspace.join("was-visible.txt")).unwrap(),
        "new ignored content"
    );
    assert_eq!(
        fs::read_to_string(workspace.join("deleted.txt")).unwrap(),
        "will be restored"
    );
    assert!(!workspace.join("new.txt").exists());
    assert!(!workspace.join("manual.txt").exists());
    assert_eq!(fs::read(workspace.join(".git/index")).unwrap(), index);
    assert_eq!(git(&workspace, &["rev-parse", "HEAD"]), head);
    assert_eq!(git(&workspace, &["symbolic-ref", "HEAD"]), branch);
    assert!(git(&workspace, &["stash", "list"]).is_empty());
    let prefix = format!("refs/xim3k/checkpoints/{}/", chat.id);
    let refs = git(
        &workspace,
        &["for-each-ref", "--format=%(refname)", &prefix],
    );
    let safety = refs
        .lines()
        .find(|reference| reference.contains("/safety-"))
        .unwrap();
    assert_eq!(
        git(&workspace, &["show", &format!("{safety}:manual.txt")]),
        "manual edit after turn"
    );
    assert!(git(&workspace, &["ls-tree", "-r", "--name-only", safety])
        .lines()
        .all(|path| path != "private.txt"));

    let reloaded = Agent::new(dir.path());
    let history = reloaded.get_session(&chat.id).unwrap();
    assert_eq!(
        history
            .messages
            .iter()
            .map(|message| message.text.as_str())
            .collect::<Vec<_>>(),
        ["first"]
    );
    assert!(history.session.provider_session_id.is_none());
    let rx = fake(&reloaded);
    reloaded
        .send(&chat.id, "after rewind", SendOpts::default())
        .unwrap();
    let reopened = opened(&rx);
    assert!(reopened.resume.is_none());
    let prompt = sent(&rx)["prompt"].as_str().unwrap().to_owned();
    assert!(prompt.contains("User: first"));
    assert!(!prompt.contains("second"));
    done(&reopened);

    reloaded.delete_session(&chat.id).unwrap();
    assert!(git(
        &workspace,
        &["for-each-ref", "--format=%(refname)", &prefix]
    )
    .is_empty());
}

fn native_session(launch: &Launch, native: &str) {
    (launch.emit)(Event::Session {
        provider_session_id: native.into(),
        model: None,
    });
}

#[test]
fn provider_switch_hands_off_history_once_and_keeps_chat_across_restart() {
    let (dir, agent) = agent();
    let a = default_provider(&agent);
    let b = agent.add_provider("codex", "Second account").unwrap().id;
    let project = agent.create_project(&folder(&dir, "nongit"), None).unwrap();
    let sid = agent.create_session(&project.id, &a, None).unwrap().id;
    assert!(agent
        .checkpoints(&sid)
        .err()
        .unwrap()
        .contains("Git working tree"));
    let rx = fake(&agent);
    agent.send(&sid, "initial", SendOpts::default()).unwrap();
    let first = opened(&rx);
    assert_eq!(sent(&rx)["prompt"], "initial");
    native_session(&first, "native-a");
    (first.emit)(Event::Text {
        message_id: "answer-a".into(),
        delta: "Initial response".into(),
    });
    (first.emit)(Event::Tool {
        tool_use_id: "tool-1".into(),
        name: "Read".into(),
        input: Value::Null,
        state: adapter::ToolState::Done,
        output: Some("Short result".into()),
    });
    done(&first);

    let reloaded = Agent::new(dir.path());
    let rx = fake(&reloaded);
    reloaded
        .send(
            &sid,
            "same provider after restart",
            SendOpts {
                model: Some("new-model".into()),
                effort: Some(Effort::High),
                ..Default::default()
            },
        )
        .unwrap();
    let original = opened(&rx);
    assert_eq!(original.resume.as_deref(), Some("native-a"));
    assert_eq!(sent(&rx)["prompt"], "same provider after restart");
    done(&original);

    reloaded
        .send(
            &sid,
            "switch",
            SendOpts {
                provider_id: Some(b.clone()),
                ..Default::default()
            },
        )
        .unwrap();
    let second = opened(&rx);
    assert!(second.resume.is_none());
    let turn = sent(&rx);
    let prompt = turn["prompt"].as_str().unwrap();
    assert!(prompt.contains("User: initial"));
    assert!(prompt.contains("Assistant: Initial response"));
    assert!(prompt.contains("Tool: Read (done) Short result"));
    assert!(prompt.ends_with("Current user message:\nswitch"));
    assert!(turn["model"].is_null());
    native_session(&original, "stale-native");
    native_session(&second, "native-b");
    done(&second);
    reloaded
        .send(
            &sid,
            "continue",
            SendOpts {
                model: Some("b-model".into()),
                ..Default::default()
            },
        )
        .unwrap();
    assert_eq!(sent(&rx)["prompt"], "continue");
    done(&second);
    assert_eq!(
        reloaded
            .get_session(&sid)
            .unwrap()
            .session
            .provider_instance_id,
        b
    );
    assert_eq!(
        reloaded
            .get_session(&sid)
            .unwrap()
            .session
            .provider_session_id
            .as_deref(),
        Some("native-b")
    );

    let restarted = Agent::new(dir.path());
    let rx = fake(&restarted);
    restarted
        .send(&sid, "continue after restart", SendOpts::default())
        .unwrap();
    let resumed = opened(&rx);
    assert_eq!(resumed.resume.as_deref(), Some("native-b"));
    assert_eq!(sent(&rx)["prompt"], "continue after restart");
    done(&resumed);
    restarted
        .send(
            &sid,
            "switch back",
            SendOpts {
                provider_id: Some(a),
                ..Default::default()
            },
        )
        .unwrap();
    assert!(opened(&rx).resume.is_none());
    assert!(sent(&rx)["prompt"]
        .as_str()
        .unwrap()
        .contains("User: continue"));
    let history = restarted.get_session(&sid).unwrap().messages;
    assert_eq!(history.iter().filter(|m| m.role == Role::User).count(), 6);
    assert!(!history
        .iter()
        .any(|m| m.text.contains("Earlier conversation")));
}

#[test]
fn cumulative_token_events_are_replaced_within_a_turn_and_counted_once() {
    let (dir, agent) = agent();
    let sid = session_in(&dir, &agent);
    agent.with(|state| {
        lock(&agent.0.usage).start(state.session(&sid).unwrap(), "claude", None, "test");
    });
    for (input, output) in [(100, 10), (250, 30)] {
        event(
            &agent,
            &sid,
            json!({"kind": "tokens", "usage": {"inputTokens": input, "outputTokens": output}}),
        );
    }
    let totals = |agent: &Agent| {
        let meter = lock(&agent.0.usage).meter(&sid, [sid.as_str()].into_iter());
        serde_json::to_value(meter).unwrap()["chat"][0]["totals"].clone()
    };
    let live = totals(&agent);
    assert_eq!(
        (live["inputTokens"].as_u64(), live["outputTokens"].as_u64()),
        (Some(250), Some(30))
    );
    event(
        &agent,
        &sid,
        json!({"kind": "done", "durationMs": 1, "usage": {"inputTokens": 250, "outputTokens": 30}}),
    );
    let done = totals(&agent);
    assert_eq!(
        (done["inputTokens"].as_u64(), done["outputTokens"].as_u64()),
        (Some(250), Some(30))
    );
    assert_eq!(done["runs"], 1);
}

#[test]
fn standalone_chats_survive_restart_without_an_orchestrator() {
    let (dir, agent) = agent();
    let provider = default_provider(&agent);
    let chat = agent
        .create_session(STANDALONE_PROJECT_ID, &provider, None)
        .unwrap();
    let reopened = Agent::new(dir.path());
    assert_eq!(
        reopened.project_path(STANDALONE_PROJECT_ID).unwrap(),
        dir.path().join("agent/chats")
    );
    let projects = reopened.view().projects;
    assert_eq!(projects.len(), 1);
    assert_eq!(projects[0].sessions.len(), 1);
    assert_eq!(projects[0].sessions[0].id, chat.id);
}

#[cfg(windows)]
#[test]
fn migrates_and_reopens_private_files_without_plaintext() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("agent");
    let paths = [
        "state.json",
        "sessions/old.json",
        "usage.json",
        "attachments/chat/note.txt",
    ];
    let secret = br#"{"private":"sensitive test content"}"#;
    for name in paths {
        let path = root.join(name);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, secret).unwrap();
    }
    storage::migrate(&root).unwrap();
    storage::migrate(&root).unwrap();
    for name in paths {
        let path = root.join(name);
        assert!(!fs::read(&path)
            .unwrap()
            .windows(9)
            .any(|w| w == b"sensitive"));
        assert_eq!(storage::read(&path).unwrap(), secret);
    }
    let file = root.join("sessions/old.json");
    let mut damaged = fs::read(&file).unwrap();
    *damaged.last_mut().unwrap() ^= 1;
    fs::write(&file, damaged).unwrap();
    assert!(storage::read(&file).is_err());
}

#[test]
fn encrypted_attachment_ownership_survives_restart() {
    let (dir, agent) = agent();
    let sid = session_in(&dir, &agent);
    let rx = fake(&agent);
    let text = "  zażółć 👋\r\n\n".repeat(4096);
    let mut paste = att("notes.txt", "text/plain", text.as_bytes());
    paste.provenance = Some("paste".into());
    let id = Uuid::new_v4().to_string();
    paste.id = Some(id.clone());
    agent
        .send(
            &sid,
            "topic",
            SendOpts {
                attachments: vec![
                    paste,
                    att("notes.txt", "text/plain", b"other"),
                    att("clip.png", "image/png", b"png"),
                ],
                ..Default::default()
            },
        )
        .unwrap();
    let launch = opened(&rx);
    sent(&rx);
    done(&launch);
    let restarted = Agent::new(dir.path());
    let view = restarted.get_session(&sid).unwrap();
    let msg = &view.messages[0];
    let refs = msg.attachments.as_ref().unwrap();
    assert_eq!(refs[0].provenance, "paste");
    assert_eq!(refs[0].bytes, text.len());
    assert_eq!(
        restarted.attachment(&sid, &msg.id, &id).unwrap(),
        STANDARD.encode(text.as_bytes())
    );
    assert_eq!(
        restarted
            .attachment(&sid, &msg.id, refs[1].id.as_ref().unwrap())
            .unwrap(),
        STANDARD.encode(b"other")
    );
    assert!(restarted.attachment(&sid, "wrong", &id).is_err());
    assert!(restarted.attachment("wrong", &msg.id, &id).is_err());
    assert!(restarted.attachment(&sid, &msg.id, "../state").is_err());
    restarted.delete_session(&sid).unwrap();
    assert!(restarted.attachment(&sid, &msg.id, &id).is_err());
    assert!(!restarted.with(|s| s.attachments_dir(&sid)).exists());
}

#[test]
fn turn_labels_are_masked_and_disambiguated() {
    let mut one = Provider::default_for("codex", "Account");
    one.email = Some("alexander@gmail.com".into());
    let mut two = Provider::default_for("codex", "Account");
    two.email = Some("alexis@gmail.com".into());
    let list = vec![one.clone(), two.clone()];
    assert_eq!(one.display_label(&[]), "alex…@g…");
    assert_ne!(one.display_label(&list), two.display_label(&list));
    assert!(!one.display_label(&list).contains("alexander"));
}

#[test]
fn command_review_is_bound_to_session_generation_and_single_use_ticket() {
    use requests::{Decision, Detail, Request};
    let (dir, agent) = agent();
    let sid = session_in(&dir, &agent);
    let path = dir.path().join("approved.txt");
    agent.with(|s| {
        s.adapter_ids.insert(sid.clone(), 42);
        s.data
            .sessions
            .iter_mut()
            .find(|x| x.id == sid)
            .unwrap()
            .status = Status::Running;
    });
    let issue = |id| {
        let target = path.clone();
        agent.request(
            &sid,
            42,
            Request {
                rpc_id: json!(id),
                turn: "turn-1".into(),
                detail: Detail::Command {
                    command: "fixture".into(),
                    cwd: "fixture".into(),
                    reason: String::new(),
                },
                timeout_ms: None,
                reply: Box::new(move |d| {
                    if matches!(d, Decision::Approve) {
                        fs::OpenOptions::new()
                            .create_new(true)
                            .write(true)
                            .open(target)
                            .unwrap();
                    }
                    Ok(())
                }),
            },
        );
        agent.with(|s| s.requests[&sid][0].ticket.clone())
    };
    let ticket = issue(1);
    assert!(agent.decide("other", &ticket, Decision::Approve).is_err());
    agent.decide(&sid, &ticket, Decision::Deny).unwrap();
    assert!(agent.decide(&sid, &ticket, Decision::Approve).is_err());
    let ticket = issue(2);
    agent.clear_requests(&sid);
    assert!(agent.decide(&sid, &ticket, Decision::Approve).is_err());
    let ticket = issue(3);
    agent.resolved(&sid, 42, &json!(3));
    assert!(agent.decide(&sid, &ticket, Decision::Approve).is_err());
    let ticket = issue(4);
    agent.with(|s| s.adapter_ids.insert(sid.clone(), 43));
    assert!(agent.decide(&sid, &ticket, Decision::Approve).is_err());
    agent.clear_requests(&sid);
    assert!(!path.exists());
    agent.with(|s| s.adapter_ids.insert(sid.clone(), 42));
    let ticket = issue(5);
    agent.decide(&sid, &ticket, Decision::Approve).unwrap();
    assert!(path.exists());
    assert!(agent.decide(&sid, &ticket, Decision::Approve).is_err());
}

#[test]
fn input_requests_and_completion_emit_only_generic_single_use_notices() {
    use requests::{Decision, Detail, Question, Request};
    let (dir, agent) = agent();
    let sid = session_in(&dir, &agent);
    let worker = fake(&agent);
    let (tx, notices) = mpsc::channel();
    agent.configure(move |name, payload| {
        if name == "agent-notice" {
            tx.send(payload).unwrap();
        }
    });
    agent
        .send(&sid, "private task", SendOpts::default())
        .unwrap();
    let launch = opened(&worker);
    assert_eq!(launch.policy, requests::Policy::Ask);
    sent(&worker);
    let (reply, result) = mpsc::channel();
    (launch.emit)(Event::Request(Request {
        rpc_id: json!(7),
        turn: "turn".into(),
        detail: Detail::Input {
            questions: vec![Question {
                prompt: "private question".into(),
                options: vec!["private answer".into()],
                free: false,
                ..Default::default()
            }],
        },
        timeout_ms: None,
        reply: Box::new(move |decision| reply.send(decision).map_err(|_| "Closed".into())),
    }));
    let ticket = agent.with(|s| s.requests[&sid][0].ticket.clone());
    assert_eq!(
        notices.try_recv().unwrap(),
        json!({"sessionId":sid,"id":ticket,"kind":"input"})
    );
    let answer = |value: &str| Decision::Answer {
        answers: vec![vec![value.into()]],
    };
    assert!(agent.decide(&sid, &ticket, Decision::Approve).is_err());
    assert!(agent.decide(&sid, &ticket, answer("invalid")).is_err());
    assert!(result.try_recv().is_err());
    agent
        .decide(&sid, &ticket, answer("private answer"))
        .unwrap();
    assert!(
        matches!(result.try_recv(), Ok(Decision::Answer { answers }) if answers == [["private answer"]])
    );
    assert!(agent.decide(&sid, &ticket, Decision::Cancel).is_err());
    let id = agent.with(|s| s.notice_turns[&sid].clone());
    done(&launch);
    assert_eq!(
        notices.try_recv().unwrap(),
        json!({"sessionId":sid,"id":id,"kind":"done"})
    );
    agent.terminal_notice(&sid, true);
    assert!(notices.try_recv().is_err());
}

#[test]
fn discovery_blocks_concurrent_and_restarted_unauthenticated_probes() {
    use std::sync::atomic::{AtomicUsize, Ordering};
    static CALLS: AtomicUsize = AtomicUsize::new(0);
    static DRIVER: Driver = Driver {
        kind: "grok",
        label: "Grok",
        binaries: &["fixture"],
        home_env: Some("GROK_HOME"),
        login_args: &["login"],
        open: |_| unreachable!(),
        usage: |_| unreachable!(),
        models: |_| {
            CALLS.fetch_add(1, Ordering::SeqCst);
            Err("Authentication required".into())
        },
    };
    let (dir, hub) = agent();
    let id = hub.add_provider("grok", "Fixture").unwrap().id;
    for instance in [hub.clone(), hub.clone()] {
        instance.0.test_driver.set(&DRIVER).ok();
        thread::scope(|scope| {
            for _ in 0..8 {
                scope.spawn(|| {
                    assert!(
                        instance
                            .models_within(&id, Duration::from_secs(2))
                            .unwrap()
                            .authentication_required
                    )
                });
            }
        });
    }
    hub.flush().unwrap();
    drop(hub);
    let restored = Agent::new(dir.path());
    restored.0.test_driver.set(&DRIVER).ok().unwrap();
    assert!(
        restored
            .models_within(&id, Duration::from_secs(2))
            .unwrap()
            .authentication_required
    );
    assert_eq!(CALLS.load(Ordering::SeqCst), 1);
}

#[test]
fn explicit_read_only_is_not_relaxed_on_restart() {
    let (dir, hub) = agent();
    let sid = session_in(&dir, &hub);
    let account = hub.add_provider("codex", "Restricted").unwrap();
    let project = hub.get_session(&sid).unwrap().session.project_id;
    let chat = hub
        .create_with_access(
            &project,
            &account.id,
            None,
            Some(requests::Policy::ReadOnly),
        )
        .unwrap();
    drop(hub);
    let restored = Agent::new(dir.path());
    restored.with(|s| {
        assert_eq!(
            s.effective_policy(&chat.id, &account.id),
            requests::Policy::ReadOnly
        );
        assert_eq!(s.effective_policy(&chat.id, "other"), requests::Policy::Ask);
    });
}

#[test]
fn task_budget_is_scoped_and_an_error_is_not_a_confirmed_stop() {
    let (dir, agent) = agent();
    let sid = session_in(&dir, &agent);
    let account = default_provider(&agent);
    let project = agent.get_session(&sid).unwrap().session.project_id;
    let other = agent.create_session(&project, &account, None).unwrap().id;
    let rx = fake(&agent);
    agent.with(|s| {
        s.data.budgets = serde_json::from_value(json!({"chats":{
            (format!("{account}/{sid}")):{"tokens":100}
        }}))
        .unwrap();
    });
    agent.send(&sid, "budgeted", SendOpts::default()).unwrap();
    let a = opened(&rx);
    sent(&rx);
    agent
        .send(&other, "independent", SendOpts::default())
        .unwrap();
    let b = opened(&rx);
    sent(&rx);
    let report = |launch: &Launch, n| {
        (launch.emit)(Event::Tokens {
            usage: adapter::TokenUsage {
                input_tokens: n,
                ..Default::default()
            },
        })
    };
    report(&b, 200);
    report(&a, 80);
    let snapshot = || {
        agent.with(|s| {
            serde_json::to_value(&s.data.budgets).unwrap()["tasks"]
                .as_array()
                .unwrap()
                .iter()
                .find(|t| t["session"] == sid)
                .unwrap()
                .clone()
        })
    };
    assert_eq!(snapshot()["warning"], true);
    report(&a, 100);
    report(&a, 100);
    assert!(matches!(next(&rx), Call::Interrupt));
    for _ in 0..100 {
        if snapshot()["ended"].is_number() {
            break;
        }
        thread::sleep(Duration::from_millis(10));
    }
    assert_eq!(snapshot()["status"], "Stop unconfirmed");
    assert_eq!(
        agent.get_session(&other).unwrap().session.status,
        Status::Running
    );
    done(&b);
    assert!(rx.try_recv().is_err());
}

#[test]
fn deferred_queue_is_bound_reorderable_and_waits_for_terminal() {
    let (dir, agent) = agent();
    let sid = session_in(&dir, &agent);
    let rx = fake(&agent);
    agent.send(&sid, "first", SendOpts::default()).unwrap();
    let launch = opened(&rx);
    sent(&rx);
    let (task, generation, account) = agent.with(|s| {
        (
            s.notice_turns[&sid].clone(),
            s.adapter_ids[&sid],
            s.session(&sid).unwrap().provider_instance_id.clone(),
        )
    });
    let control = |action: &str, id: &str, text: &str| {
        let (tx, ack) = mpsc::channel();
        let cmd=serde_json::from_value(json!({"action":action,"id":id,"text":text,"task":task,"generation":generation,"account":account})).unwrap();
        agent
            .dispatch_work(&sid, Work::Control(Box::new(cmd), tx))
            .unwrap();
        ack.recv_timeout(Duration::from_secs(3)).unwrap()
    };
    let a = Uuid::new_v4().to_string();
    let b = Uuid::new_v4().to_string();
    let c = Uuid::new_v4().to_string();
    control("queue", &a, "second").unwrap();
    assert!(control("queue", &a, "duplicate").is_err());
    control("queue", &b, "promote").unwrap();
    control("queue", &c, "cancel me").unwrap();
    control("first", &b, "").unwrap();
    control("cancel", &c, "").unwrap();
    assert!(rx.try_recv().is_err());
    done(&launch);
    assert_eq!(sent(&rx)["prompt"], "promote");
    assert!(control("queue", &c, "stale").is_err());
    done(&launch);
    assert_eq!(sent(&rx)["prompt"], "second");
    done(&launch);
    assert!(rx.try_recv().is_err());
}

#[test]
fn failure_detector_deduplicates_and_resets_on_write() {
    let (dir, agent) = agent();
    let sid = session_in(&dir, &agent);
    let rx = fake(&agent);
    agent.send(&sid, "review", SendOpts::default()).unwrap();
    let launch = opened(&rx);
    sent(&rx);
    let tool = |id: i32, name: &str, state: &str| {
        agent.task_event(&sid,None,&json!({"kind":"tool","toolUseId":id.to_string(),"state":state,"name":name,"input":{"test":"check"}}));
    };
    let warning = || {
        agent.with(|s| {
            serde_json::to_value(&s.data.budgets).unwrap()["tasks"][0]["loopWarning"].clone()
        })
    };
    for i in 0..10 {
        tool(i, "test", "done")
    }
    for i in 10..15 {
        tool(i, "test", "error");
        tool(i, "test", "error");
    }
    assert_eq!(warning(), false);
    tool(15, "Edit", "done");
    for i in 16..21 {
        tool(i, "test", "error")
    }
    assert_eq!(warning(), false);
    tool(21, "test", "error");
    assert_eq!(warning(), true);
    assert!(rx.try_recv().is_err());
    done(&launch);
}

#[test]
fn local_reference_identity_and_revalidation() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("notes # 1.txt");
    fs::write(&file, b"unchanged").unwrap();
    let paths = vec![
        file.to_string_lossy().to_string(),
        dir.path().to_string_lossy().to_string(),
    ];
    let refs = local_references(&paths).unwrap();
    assert_eq!(refs[0].kind, "file");
    assert_eq!(refs[1].kind, "folder");
    assert_eq!(refs[0].id, local_references(&paths).unwrap()[0].id);
    assert_eq!(fs::read(&file).unwrap(), b"unchanged");
    fs::remove_file(file).unwrap();
    assert!(local_references(&paths).is_err());
}

#[test]
fn task_recovery_preserves_observations_without_replaying() {
    let (dir, agent) = agent();
    let sid = session_in(&dir, &agent);
    let account = default_provider(&agent);
    let rx = fake(&agent);
    agent
        .send(&sid, "keep context", SendOpts::default())
        .unwrap();
    let _launch = opened(&rx);
    sent(&rx);
    let start = std::time::Instant::now();
    for i in 1..=1000 {
        agent.task_event(
            &sid,
            None,
            &json!({"kind":"tokens","usage":{"inputTokens":i,"outputTokens":25}}),
        );
    }
    println!("1000 ledger updates in {:?}", start.elapsed());
    agent.with(|s| {
        let mut ledger: budgets::Ledger =
            serde_json::from_value(serde_json::to_value(&s.data.budgets).unwrap()).unwrap();
        assert!(ledger.recover());
        assert!(!ledger.recover());
        let task = &serde_json::to_value(&ledger).unwrap()["tasks"][0];
        assert_eq!(task["usage"]["inputTokens"], 1000);
        assert_eq!(task["usage"]["outputTokens"], 25);
        assert_eq!(task["account"], account);
        assert_eq!(task["status"], "Disconnected · stop unconfirmed");
    });
    assert!(rx.try_recv().is_err());
}
