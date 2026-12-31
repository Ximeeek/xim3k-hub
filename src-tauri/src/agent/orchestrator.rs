use super::{find, run, vaults, Agent, Effort, Session, State, Status};
use serde::{Deserialize, Serialize};

const RULES: &str = "You are the project orchestrator. Split the user's request into tasks and delegate every substantial task to a sub-agent (choose provider/model per task from the agents list), in parallel when tasks are independent, giving each sub-agent disjoint files to avoid conflicts. Do not write or edit project code yourself. You may read code, review diffs and run quick checks (build, tests, lint) yourself; if a check or task is likely to take longer than about 2 minutes, delegate it. Review every result, send back fixes when needed, and report concisely. Always follow the project instructions below. When a listed skill note is relevant, read its file, or include its path in the task you delegate.";
const TITLE: &str = "Orchestrator";

#[derive(Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct ProjectSettings {
    pub(super) orchestrator: OrchestratorSettings,
    pub(super) vaults: Vec<vaults::Vault>,
}

#[derive(Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub(super) struct OrchestratorSettings {
    prompt: String,
    provider_id: Option<String>,
    pub(super) model: Option<String>,
    effort: Option<Effort>,
}

impl ProjectSettings {
    pub(super) fn uses_provider(&self, id: &str) -> bool {
        self.orchestrator.provider_id.as_deref() == Some(id)
    }

    pub(super) fn disconnect(&mut self, id: &str) {
        if self.uses_provider(id) {
            self.orchestrator.provider_id = None;
            self.orchestrator.model = None;
            self.orchestrator.effort = None;
        }
    }

    pub(super) fn instructions(&self, agents: Option<&str>) -> String {
        const MAX_NOTES: usize = 200;
        const MAX_INDEX_BYTES: usize = 16 * 1024;
        const TRUNCATED: &str = "The skills index was truncated.\n";
        let mut instructions = format!(
            "{RULES}\n\nProject instructions\n\n{}\n\nSkills index\n\n",
            self.orchestrator.prompt
        );
        let start = instructions.len();
        let mut notes = 0;
        for vault in &self.vaults {
            let truncated = vault.visit_notes(|path, note| {
                let line = note.index_line(path);
                if notes == MAX_NOTES
                    || instructions.len() - start + line.len() + TRUNCATED.len() > MAX_INDEX_BYTES
                {
                    return false;
                }
                notes += 1;
                instructions.push_str(&line);
                true
            });
            if truncated {
                instructions.push_str(TRUNCATED);
                break;
            }
        }
        if let Some(agents) = agents {
            instructions.push('\n');
            instructions.push_str(agents);
        }
        instructions
    }
}

impl State {
    pub(super) fn orchestrator_provider(&self, settings: &OrchestratorSettings) -> Option<&str> {
        settings
            .provider_id
            .as_deref()
            .and_then(|id| self.provider(id).ok())
            .filter(|p| p.enabled)
            .or_else(|| self.data.providers.iter().find(|p| p.enabled))
            .map(|provider| provider.id.as_str())
    }

    pub(super) fn ensure_orchestrators(&mut self) -> bool {
        let mut changed = false;
        for index in 0..self.data.projects.len() {
            changed |= self.ensure_orchestrator(index);
        }
        changed
    }

    pub(super) fn ensure_orchestrator(&mut self, project_index: usize) -> bool {
        if self.data.projects[project_index].id == super::STANDALONE_PROJECT_ID {
            return false;
        }
        let project = &self.data.projects[project_index];
        if self
            .data
            .sessions
            .iter()
            .any(|session| session.project_id == project.id && session.orchestrator)
        {
            return false;
        }
        let Some(provider) = self.orchestrator_provider(&project.settings.orchestrator) else {
            return false;
        };
        let project_id = project.id.clone();
        let provider = provider.to_owned();
        if self
            .create_session(&project_id, &provider, Some(TITLE), None)
            .is_err()
        {
            return false;
        }
        let index = self.data.sessions.len() - 1;
        self.data.sessions[index].orchestrator = true;
        self.sync_orchestrator(index, project_index);
        true
    }

    fn sync_orchestrator(&mut self, session_index: usize, project_index: usize) {
        let settings = &self.data.projects[project_index].settings.orchestrator;
        let session = &self.data.sessions[session_index];
        let provider = self
            .orchestrator_provider(settings)
            .filter(|provider| *provider != session.provider_instance_id)
            .map(str::to_owned);
        let session = &mut self.data.sessions[session_index];
        if let Some(provider) = provider {
            self.access.remove(&session.id);
            self.data.read_only_sessions.remove(&session.id);
            self.adapter_ids.remove(&session.id);
            session.provider_instance_id = provider;
            session.provider_session_id = None;
            session.needs_handoff = true;
            session.effective_model = None;
            session.context = None;
            self.dirty_data = true;
        }
        if session.model != settings.model || session.effort != settings.effort {
            session.model.clone_from(&settings.model);
            session.effort = settings.effort;
            self.dirty_data = true;
        }
    }

    pub(super) fn prepare_orchestrator(
        &mut self,
        sid: &str,
    ) -> Option<(ProjectSettings, &Session)> {
        let session_index = self
            .data
            .sessions
            .iter()
            .position(|session| session.id == sid && session.orchestrator)?;
        let project_index = self
            .data
            .projects
            .iter()
            .position(|project| project.id == self.data.sessions[session_index].project_id)?;
        self.sync_orchestrator(session_index, project_index);
        Some((
            self.data.projects[project_index].settings.clone(),
            &self.data.sessions[session_index],
        ))
    }
}

impl Agent {
    pub(super) fn project_settings(&self, project_id: &str) -> Result<ProjectSettings, String> {
        self.with(|state| {
            let index = find(
                &state.data.projects,
                project_id,
                |project| &project.id,
                "project",
            )?;
            Ok(state.data.projects[index].settings.clone())
        })
    }

    fn set_project_settings(
        &self,
        project_id: &str,
        mut settings: ProjectSettings,
    ) -> Result<ProjectSettings, String> {
        for vault in &mut settings.vaults {
            vault.validate()?;
        }
        if let Some(model) = &mut settings.orchestrator.model {
            let trimmed = model.trim();
            if trimmed.chars().count() > 200 || trimmed.chars().any(char::is_control) {
                return Err("Invalid model.".into());
            }
            settings.orchestrator.model = (!trimmed.is_empty()).then(|| trimmed.to_owned());
        }
        self.with(|state| {
            let index = find(
                &state.data.projects,
                project_id,
                |project| &project.id,
                "project",
            )?;
            if let Some(provider) = &settings.orchestrator.provider_id {
                state.provider(provider)?;
            }
            state.data.projects[index].settings = settings.clone();
            state.dirty_data = true;
            state.ensure_orchestrator(index);
            if let Some(session_index) = state.data.sessions.iter().position(|session| {
                session.project_id == project_id
                    && session.orchestrator
                    && session.status != Status::Running
            }) {
                state.sync_orchestrator(session_index, index);
            }
            state.flush()
        })?;
        self.emit_state();
        Ok(settings)
    }
}

#[tauri::command]
pub async fn agent_project_settings(
    agent: tauri::State<'_, Agent>,
    project_id: String,
) -> Result<ProjectSettings, String> {
    let agent = agent.inner().clone();
    run(move || agent.project_settings(&project_id)).await
}

#[tauri::command]
pub async fn agent_set_project_settings(
    agent: tauri::State<'_, Agent>,
    project_id: String,
    settings: ProjectSettings,
) -> Result<ProjectSettings, String> {
    let agent = agent.inner().clone();
    run(move || agent.set_project_settings(&project_id, settings)).await
}

#[tauri::command]
pub async fn agent_scan_vault(path: String) -> Result<vaults::VaultScan, String> {
    run(move || vaults::scan(&path)).await
}

#[tauri::command]
pub async fn agent_default_orchestrator_rules() -> &'static str {
    RULES
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent::{
        adapter::{Adapter, Driver, Event, Launch, Turn},
        SendOpts,
    };
    use serde_json::{json, Value};
    use std::{fs, sync::mpsc, time::Duration};

    #[test]
    fn legacy_state_gains_one_pinned_orchestrator() {
        let root = tempfile::tempdir().unwrap();
        let project_id = uuid::Uuid::new_v4().to_string();
        let session_id = uuid::Uuid::new_v4().to_string();
        let state_dir = root.path().join("agent");
        fs::create_dir(&state_dir).unwrap();
        fs::write(state_dir.join("state.json"), json!({
            "schemaVersion": 1,
            "projects": [{"id": project_id, "name": "Legacy", "path": root.path(), "createdAt": 1}],
            "sessions": [{"id": session_id, "projectId": project_id, "providerInstanceId": "claude",
                "title": "Old chat", "providerSessionId": null, "createdAt": 2, "updatedAt": 2, "status": "idle"}]
        }).to_string()).unwrap();

        let agent = Agent::new(root.path());
        let view = agent.view();
        let [orchestrator, old] = &view.projects[0].sessions[..] else {
            panic!("expected two sessions")
        };
        assert!(orchestrator.orchestrator && !old.orchestrator);
        assert_eq!(old.id, session_id);
        assert_eq!(orchestrator.title, TITLE);
        assert!(agent.delete_session(&orchestrator.id).is_err());
        assert!(agent.rename_session(&orchestrator.id, "Renamed").is_err());
        assert!(agent.project_settings(&project_id).unwrap() == ProjectSettings::default());
        let reloaded = Agent::new(root.path()).view();
        assert_eq!(reloaded.projects[0].sessions.len(), 2);
        assert_eq!(reloaded.projects[0].sessions[0].id, orchestrator.id);
    }

    struct Fake(mpsc::Sender<Value>);

    impl Adapter for Fake {
        fn send(&mut self, turn: &Turn<'_>) -> Result<(), String> {
            self.0
                .send(json!({"model": turn.model, "effort": turn.effort, "mode": turn.mode}))
                .map_err(|error| error.to_string())
        }

        fn interrupt(&mut self) -> Result<(), String> {
            Ok(())
        }
    }

    static DRIVER: Driver = Driver {
        kind: "claude",
        label: "Claude",
        binaries: &[],
        home_env: Some("CLAUDE_CONFIG_DIR"),
        login_args: &[],
        open: |_| unreachable!(),
        models: |_| unreachable!(),
        usage: |_| unreachable!(),
    };

    #[test]
    fn orchestrator_launch_uses_project_settings_and_skills() {
        let root = tempfile::tempdir().unwrap();
        let agent = Agent::new(root.path());
        let project = agent
            .create_project(root.path().to_str().unwrap(), None)
            .unwrap();
        let provider = agent.add_provider("claude", "Custom").unwrap();
        let orchestrator = agent.view().projects[0].sessions[0].id.clone();
        let regular = agent
            .create_session(&project.id, &provider.id, None)
            .unwrap();
        // The index lists canonical paths; a CI temp dir can be an 8.3 short name (RUNNER~1).
        let note = vaults::directory(root.path().to_str().unwrap())
            .unwrap()
            .join("skill.md");
        fs::write(
            &note,
            "---\nname: Build skill\ndescription: Build instructions\n---\nBody",
        )
        .unwrap();
        let settings: ProjectSettings = serde_json::from_value(json!({
            "orchestrator": {"prompt": "Project-specific rules", "providerId": provider.id,
                "model": "chosen-model", "effort": "high"},
            "vaults": [{"path": root.path(), "label": "Notes", "selected": ["skill.md"]}]
        }))
        .unwrap();
        agent.with(|s| {
            let previous = s
                .session(&orchestrator)
                .unwrap()
                .provider_instance_id
                .clone();
            assert_ne!(previous, provider.id);
            s.access.insert(
                orchestrator.clone(),
                (previous, super::super::requests::Policy::Full),
            );
        });
        let saved = agent.set_project_settings(&project.id, settings).unwrap();
        assert!(!agent.with(|s| s.access.contains_key(&orchestrator)));
        let reloaded = Agent::new(root.path());
        assert!(saved == reloaded.project_settings(&project.id).unwrap());
        assert_eq!(
            reloaded
                .get_session(&orchestrator)
                .unwrap()
                .session
                .provider_instance_id,
            provider.id
        );
        let wire = serde_json::to_value(agent.get_session(&orchestrator).unwrap()).unwrap();
        assert_eq!(wire["orchestrator"], true);
        assert_eq!(wire["session"]["orchestrator"], true);

        let (launched, launches) = mpsc::channel::<Launch>();
        let (sent, turns) = mpsc::channel();
        agent.0.test_driver.set(&DRIVER).ok().unwrap();
        agent
            .0
            .test_open
            .set(Box::new(move |launch| {
                launched.send(launch).map_err(|error| error.to_string())?;
                Ok(Box::new(Fake(sent.clone())))
            }))
            .ok()
            .unwrap();
        agent.start_mcp();
        let timeout = Duration::from_secs(5);

        agent
            .send(
                &orchestrator,
                "Go",
                SendOpts {
                    model: Some("ignored".into()),
                    effort: Some(Effort::Low),
                    ..SendOpts::default()
                },
            )
            .unwrap();
        let launch = launches.recv_timeout(timeout).unwrap();
        let instructions = launch.instructions.as_deref().unwrap();
        for text in [
            RULES,
            "Project-specific rules",
            "Skills index",
            "Build skill",
            "Build instructions",
            note.to_str().unwrap(),
            "orchestrator_capabilities",
        ] {
            assert!(instructions.contains(text), "{text}");
        }
        assert_eq!(
            turns.recv_timeout(timeout).unwrap(),
            json!({"model": "chosen-model", "effort": "high", "mode": "chat"})
        );

        let mut updated = saved;
        updated.orchestrator.prompt = "New project rules".into();
        updated.orchestrator.model = None;
        updated.orchestrator.effort = None;
        agent.set_project_settings(&project.id, updated).unwrap();
        fs::write(note, "# Updated skill").unwrap();
        agent
            .send(&orchestrator, "Next", SendOpts::default())
            .unwrap();
        (launch.emit)(Event::Done {
            duration_ms: 1,
            cost_usd: None,
            usage: None,
        });
        (launch.emit)(Event::Status {
            status: Status::Idle,
        });
        let instructions = launches
            .recv_timeout(timeout)
            .unwrap()
            .instructions
            .unwrap();
        assert!(
            instructions.contains("New project rules") && instructions.contains("Updated skill")
        );
        assert_eq!(
            turns.recv_timeout(timeout).unwrap(),
            json!({"model": null, "effort": null, "mode": "chat"})
        );

        agent
            .send(&regular.id, "Regular chat", SendOpts::default())
            .unwrap();
        let instructions = launches
            .recv_timeout(timeout)
            .unwrap()
            .instructions
            .unwrap();
        assert!(instructions.contains("orchestrator_capabilities"));
        for text in [
            RULES,
            "Project-specific rules",
            "New project rules",
            "Skills index",
        ] {
            assert!(!instructions.contains(text));
        }
    }

    #[test]
    fn project_without_providers_gains_orchestrator_when_one_appears() {
        let root = tempfile::tempdir().unwrap();
        let agent = Agent::new(root.path());
        agent.with(|state| state.data.providers.clear());
        agent
            .create_project(root.path().to_str().unwrap(), None)
            .unwrap();
        assert!(agent.view().projects[0].sessions.is_empty());
        let provider = agent.add_provider("claude", "First").unwrap();
        let view = agent.view();
        let [session] = &view.projects[0].sessions[..] else {
            panic!("expected orchestrator")
        };
        assert!(session.orchestrator);
        assert_eq!(session.provider_instance_id, provider.id);
    }
}
