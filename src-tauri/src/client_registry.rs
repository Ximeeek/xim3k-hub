use crate::client_config::ConfigFormat;
use std::collections::BTreeMap;
use std::ffi::OsString;
use std::fs;
use std::path::{Path, PathBuf};

/// A concrete local configuration destination, never a command to execute.
pub struct TargetSpec {
    pub id: String,
    pub name: String,
    pub description: String,
    pub surfaces: Vec<String>,
    pub config_path: PathBuf,
    pub format: ConfigFormat,
    pub docs_url: String,
    pub restart_hint: String,
    pub evidence: Vec<String>,
    pub unsupported: Option<String>,
}

const OVERRIDE_NAMES: &[&str] = &[
    "CODEX_HOME",
    "CLAUDE_CONFIG_DIR",
    "COPILOT_HOME",
    "GEMINI_CLI_HOME",
    "CLINE_MCP_SETTINGS_PATH",
    "CLINE_DATA_DIR",
    "CLINE_DIR",
    "CONTINUE_GLOBAL_DIR",
    "HOME",
];

struct DiscoveryContext {
    home: PathBuf,
    roaming: PathBuf,
    local: PathBuf,
    program_files: Vec<PathBuf>,
    path_dirs: Vec<PathBuf>,
    overrides: BTreeMap<String, OsString>,
    windows: bool,
}

impl DiscoveryContext {
    fn isolated(root: &Path) -> Result<Self, String> {
        if !root.is_absolute() {
            return Err(
                "XIM3K_HUB_CLIENTS_ROOT must be an absolute path; no client files were inspected."
                    .into(),
            );
        }
        Ok(Self {
            home: root.join("Home"),
            roaming: root.join("Roaming"),
            local: root.join("Local"),
            program_files: Vec::new(),
            path_dirs: Vec::new(),
            overrides: BTreeMap::new(),
            windows: true,
        })
    }

    fn from_environment() -> Result<Self, String> {
        // Resolve isolation before reading any real home, PATH, or client override.
        if let Some(root) = std::env::var_os("XIM3K_HUB_CLIENTS_ROOT") {
            return Self::isolated(Path::new(&root));
        }
        let home =
            dirs::home_dir().ok_or("Could not determine the local user's home directory.")?;
        let roaming =
            dirs::config_dir().ok_or("Could not determine the local configuration directory.")?;
        let local =
            dirs::data_local_dir().ok_or("Could not determine the local application directory.")?;
        if !home.is_absolute() || !roaming.is_absolute() || !local.is_absolute() {
            return Err("Client discovery requires absolute local user directories.".into());
        }
        let path_dirs = std::env::var_os("PATH")
            .map(|value| {
                std::env::split_paths(&value)
                    .filter(|path| path.is_absolute())
                    .take(256)
                    .collect()
            })
            .unwrap_or_default();
        let program_files = ["ProgramFiles", "ProgramFiles(x86)"]
            .into_iter()
            .filter_map(std::env::var_os)
            .map(PathBuf::from)
            .filter(|path| path.is_absolute())
            .collect();
        let overrides = OVERRIDE_NAMES
            .iter()
            .filter_map(|name| {
                std::env::var_os(name)
                    .filter(|value| !value.is_empty())
                    .map(|value| ((*name).to_owned(), value))
            })
            .collect();
        Ok(Self {
            home,
            roaming,
            local,
            program_files,
            path_dirs,
            overrides,
            windows: cfg!(windows),
        })
    }

    fn override_path(&self, name: &str, default: PathBuf) -> (PathBuf, Option<String>) {
        match self.overrides.get(name) {
            Some(value) => {
                let path = PathBuf::from(value);
                let problem = (!path.is_absolute()).then(|| {
                    format!("{name} is relative. Choose an absolute client configuration path; the default file will not be edited.")
                });
                (path, problem)
            }
            None => (default, None),
        }
    }

    fn executable_evidence(&self, names: &[&str], known: &[PathBuf]) -> Vec<String> {
        let mut found = Vec::new();
        for path in known {
            if path.is_file() {
                found.push(format!("Application executable exists: {}", path.display()));
            }
        }
        for dir in &self.path_dirs {
            for name in names {
                let candidates = if self.windows {
                    ["exe", "cmd", "bat", "com"]
                        .iter()
                        .map(|extension| dir.join(format!("{name}.{extension}")))
                        .collect::<Vec<_>>()
                } else {
                    vec![dir.join(name)]
                };
                for path in candidates {
                    if path.is_file() {
                        found.push(format!(
                            "Executable candidate found on PATH: {}",
                            path.display()
                        ));
                    }
                }
            }
        }
        found.sort();
        found.dedup();
        found
    }

    fn extension_evidence(&self, prefix: &str) -> Vec<String> {
        let mut evidence = Vec::new();
        for directory in [
            ".vscode",
            ".vscode-insiders",
            ".cursor",
            ".windsurf",
            ".antigravity",
        ] {
            let directory = self.home.join(directory).join("extensions");
            let Ok(entries) = fs::read_dir(&directory) else {
                continue;
            };
            // A bounded immediate-child scan, not a recursive filesystem search.
            for entry in entries.take(512).flatten() {
                let name = entry.file_name().to_string_lossy().to_ascii_lowercase();
                if name.starts_with(prefix)
                    && entry.file_type().map(|kind| kind.is_dir()).unwrap_or(false)
                {
                    evidence.push(format!(
                        "IDE extension directory exists: {}",
                        entry.path().display()
                    ));
                }
            }
        }
        evidence.sort();
        evidence.dedup();
        evidence
    }
}

fn json(server_key: &str) -> ConfigFormat {
    ConfigFormat::Json {
        server_key: server_key.into(),
        vscode: false,
    }
}

fn jsonc(server_key: &str, vscode: bool) -> ConfigFormat {
    ConfigFormat::Jsonc {
        server_key: server_key.into(),
        vscode,
    }
}

#[allow(clippy::too_many_arguments)]
fn target(
    id: &str,
    name: &str,
    description: &str,
    surfaces: &[&str],
    config_path: PathBuf,
    format: ConfigFormat,
    docs_url: &str,
    restart_hint: &str,
    unsupported: Option<String>,
) -> TargetSpec {
    let evidence = if config_path.is_file() {
        vec!["Configuration file exists".into()]
    } else {
        Vec::new()
    };
    TargetSpec {
        id: id.into(),
        name: name.into(),
        description: description.into(),
        surfaces: surfaces.iter().map(|value| (*value).into()).collect(),
        config_path,
        format,
        docs_url: docs_url.into(),
        restart_hint: restart_hint.into(),
        evidence,
        unsupported,
    }
}

fn directory_evidence(target: &mut TargetSpec, path: &Path, label: &str) {
    if path.is_dir() {
        target
            .evidence
            .push(format!("{label} directory exists: {}", path.display()));
    }
}

fn discover(context: &DiscoveryContext) -> Vec<TargetSpec> {
    let mut targets = Vec::new();

    let (codex_home, codex_problem) =
        context.override_path("CODEX_HOME", context.home.join(".codex"));
    let mut codex = target(
        "codex",
        "Codex",
        "Shared local configuration for Codex CLI, the IDE extension, and the native app. Remote hosts and WSL need their own runtime.",
        &["CLI", "IDE", "Desktop"],
        codex_home.join("config.toml"),
        ConfigFormat::Toml,
        "https://developers.openai.com/codex/mcp/",
        "Use an available Codex MCP refresh control or start a new session. The hub cannot access the normal stdio app-server from outside.",
        codex_problem,
    );
    directory_evidence(&mut codex, &codex_home, "Codex configuration");
    codex.evidence.extend(
        context.executable_evidence(&["codex"], &[context.home.join(".local/bin/codex.exe")]),
    );
    codex
        .evidence
        .extend(context.extension_evidence("openai.chatgpt-"));
    targets.push(codex);

    let (claude_dir, claude_problem) =
        context.override_path("CLAUDE_CONFIG_DIR", context.home.join(".claude"));
    let standard_claude_path = if context.overrides.contains_key("CLAUDE_CONFIG_DIR") {
        claude_dir.join(".claude.json")
    } else {
        context.home.join(".claude.json")
    };
    let legacy_claude_path = claude_dir.join(".config.json");
    let claude_path = if legacy_claude_path.is_file() {
        legacy_claude_path
    } else {
        standard_claude_path
    };
    let mut claude = target(
        "claude-code",
        "Claude Code",
        "User-scoped MCP servers shared by local Claude Code CLI and its IDE integration. Account-specific and remote homes need an explicit export.",
        &["CLI", "IDE"],
        claude_path,
        json("mcpServers"),
        "https://code.claude.com/docs/en/mcp",
        "Use /mcp reconnect in the owning Claude Code session; start a new conversation if the server is not discovered.",
        claude_problem,
    );
    directory_evidence(&mut claude, &claude_dir, "Claude Code configuration");
    claude.evidence.extend(
        context.executable_evidence(&["claude"], &[context.home.join(".local/bin/claude.exe")]),
    );
    claude
        .evidence
        .extend(context.extension_evidence("anthropic.claude-code-"));
    targets.push(claude);

    let mut desktop = target(
        "claude-desktop",
        "Claude Desktop",
        "Claude Desktop's local stdio servers use a separate file from Claude Code. The website cannot run a local executable.",
        &["Desktop"],
        context.roaming.join("Claude/claude_desktop_config.json"),
        json("mcpServers"),
        "https://modelcontextprotocol.io/docs/develop/connect-local-servers",
        "Use Claude's Code-session MCP reload when available. Regular chat currently requires quitting and reopening Claude to load new servers.",
        None,
    );
    directory_evidence(
        &mut desktop,
        &context.roaming.join("Claude"),
        "Claude Desktop configuration",
    );
    desktop.evidence.extend(
        context.executable_evidence(&[], &[context.local.join("AnthropicClaude/claude.exe")]),
    );
    targets.push(desktop);
    let store_claude = context
        .local
        .join("Packages/Claude_pzs8sxrjxfjjc/LocalCache/Roaming/Claude/claude_desktop_config.json");
    if store_claude.is_file() {
        targets.push(target(
            "claude-desktop-store",
            "Claude Desktop · Store configuration",
            "An existing configuration in the known Claude Windows package. This path is exposed only because the file exists.",
            &["Desktop", "Store"],
            store_claude,
            json("mcpServers"),
            "https://modelcontextprotocol.io/docs/develop/connect-local-servers",
            "Use Claude's Code-session MCP reload when available. Regular chat currently requires quitting and reopening Claude to load new servers.",
            None,
        ));
    }

    let mut antigravity = target(
        "antigravity",
        "Antigravity",
        "Shared current user-level MCP configuration for local Antigravity CLI, IDE, and App surfaces.",
        &["CLI", "IDE", "Desktop"],
        context.home.join(".gemini/config/mcp_config.json"),
        json("mcpServers"),
        "https://antigravity.google/docs/mcp",
        "In Antigravity CLI, use /mcp reload. In the app, refresh MCP servers or restart only the affected server.",
        None,
    );
    antigravity.evidence.extend(context.executable_evidence(
        &["agy", "antigravity"],
        &[context.local.join("agy/bin/agy.exe")],
    ));
    if context
        .home
        .join(".gemini/antigravity-cli/settings.json")
        .is_file()
    {
        antigravity
            .evidence
            .push("Antigravity CLI preferences file exists".into());
    }
    directory_evidence(
        &mut antigravity,
        &context.home.join(".gemini/config"),
        "Antigravity configuration",
    );
    targets.push(antigravity);
    let legacy_antigravity = context.home.join(".gemini/antigravity/mcp_config.json");
    if legacy_antigravity.is_file() {
        targets.push(target(
            "antigravity-legacy",
            "Antigravity · legacy configuration",
            "Existing older IDE configuration. Kept separate from the current shared Antigravity file; no automatic migration.",
            &["IDE", "Legacy"],
            legacy_antigravity,
            json("mcpServers"),
            "https://antigravity.google/docs/mcp",
            "Refresh MCP servers in the owning Antigravity client; a full app restart is a last resort.",
            None,
        ));
    }

    let (copilot_home, copilot_problem) =
        context.override_path("COPILOT_HOME", context.home.join(".copilot"));
    let mut copilot = target(
        "copilot",
        "GitHub Copilot",
        "Native personal MCP configuration shared by Copilot CLI and current local VS Code Copilot sessions. Client trust and organization policy still apply.",
        &["CLI", "VS Code", "VS Code Insiders"],
        copilot_home.join("mcp-config.json"),
        json("mcpServers"),
        "https://code.visualstudio.com/docs/agents/reference/mcp-configuration",
        "Refresh MCP servers or start a new Copilot session. Authenticate or approve server startup in the client if prompted.",
        copilot_problem,
    );
    directory_evidence(&mut copilot, &copilot_home, "Copilot configuration");
    let mut code_executables = vec![
        context.local.join("Programs/Microsoft VS Code/Code.exe"),
        context
            .local
            .join("Programs/Microsoft VS Code Insiders/Code - Insiders.exe"),
    ];
    for directory in &context.program_files {
        code_executables.push(directory.join("Microsoft VS Code/Code.exe"));
        code_executables.push(directory.join("Microsoft VS Code Insiders/Code - Insiders.exe"));
    }
    copilot
        .evidence
        .extend(context.executable_evidence(&["copilot"], &code_executables));
    copilot
        .evidence
        .extend(context.extension_evidence("github.copilot-"));
    copilot
        .evidence
        .extend(context.extension_evidence("github.copilot-chat-"));
    targets.push(copilot);
    for (id, name, directory) in [
        ("vscode-legacy", "VS Code · editor-managed MCP", "Code"),
        (
            "vscode-insiders-legacy",
            "VS Code Insiders · editor-managed MCP",
            "Code - Insiders",
        ),
    ] {
        let path = context.roaming.join(directory).join("User/mcp.json");
        if path.is_file() {
            targets.push(target(
                id,
                name,
                "Existing Local-harness configuration using the servers schema. Kept separate from native Copilot configuration; no migration or source removal.",
                &["IDE", "Legacy"],
                path,
                jsonc("servers", true),
                "https://code.visualstudio.com/docs/agents/reference/mcp-configuration#editor-managed-configuration-for-local-harness-compatibility",
                "VS Code watches this editor-managed MCP file while the editor stays open. Autostart, trust, and active Copilot session rules still apply.",
                None,
            ));
        }
    }

    let mut cursor = target(
        "cursor",
        "Cursor",
        "Local Cursor-compatible global MCP configuration. Hosted cloud agents do not read this local file.",
        &["IDE", "Compatible local CLI"],
        context.home.join(".cursor/mcp.json"),
        json("mcpServers"),
        "https://cursor.com/docs/context/mcp",
        "Cursor IDE watches this configuration automatically. A new agent conversation can be needed if the current turn retains its old tools.",
        None,
    );
    directory_evidence(
        &mut cursor,
        &context.home.join(".cursor"),
        "Cursor configuration",
    );
    cursor.evidence.extend(context.executable_evidence(
        &["cursor"],
        &[context.local.join("Programs/cursor/Cursor.exe")],
    ));
    targets.push(cursor);

    for (id, name, channel) in [
        ("windsurf", "Windsurf", "windsurf"),
        ("windsurf-next", "Windsurf Next", "windsurf-next"),
        (
            "windsurf-insiders",
            "Windsurf Insiders",
            "windsurf-insiders",
        ),
    ] {
        let directory = context.home.join(".codeium").join(channel);
        let path = directory.join("mcp_config.json");
        if channel != "windsurf" && !path.is_file() {
            continue;
        }
        let mut windsurf = target(
            id,
            name,
            "Channel-specific local Windsurf MCP configuration. Devin Local uses a different native destination.",
            &["IDE"],
            path,
            json("mcpServers"),
            "https://docs.devin.ai/cli/reference/configuration/read-config-from",
            "Use Refresh in this Windsurf channel's MCP settings, then start a new Cascade conversation if needed.",
            None,
        );
        directory_evidence(&mut windsurf, &directory, "Windsurf channel configuration");
        if channel == "windsurf" {
            windsurf.evidence.extend(context.executable_evidence(
                &["windsurf"],
                &[context.local.join("Programs/Windsurf/Windsurf.exe")],
            ));
        }
        targets.push(windsurf);
    }

    let (gemini_home, gemini_problem) =
        context.override_path("GEMINI_CLI_HOME", context.home.clone());
    let mut gemini = target(
        "gemini-cli",
        "Gemini CLI",
        "Gemini CLI settings. Existing model, authentication, trust, and MCP allow/exclude settings are preserved.",
        &["CLI"],
        gemini_home.join(".gemini/settings.json"),
        ConfigFormat::JsonComments { server_key: "mcpServers".into(), vscode: false },
        "https://geminicli.com/docs/tools/mcp-server/",
        "Start a new Gemini CLI session to discover added or removed definitions. /mcp reload reconnects servers already known to this session only.",
        gemini_problem,
    );
    gemini
        .evidence
        .extend(context.executable_evidence(&["gemini"], &[]));
    targets.push(gemini);

    let (cline_home, cline_home_problem) = context.override_path("HOME", context.home.clone());
    let (cline_dir, cline_dir_problem) =
        context.override_path("CLINE_DIR", cline_home.join(".cline"));
    let (cline_data, cline_data_problem) =
        context.override_path("CLINE_DATA_DIR", cline_dir.join("data"));
    let (cline_path, cline_file_problem) = context.override_path(
        "CLINE_MCP_SETTINGS_PATH",
        cline_data.join("settings/cline_mcp_settings.json"),
    );
    let cline_problem = if context.overrides.contains_key("CLINE_MCP_SETTINGS_PATH") {
        cline_file_problem
    } else if context.overrides.contains_key("CLINE_DATA_DIR") {
        cline_data_problem
    } else if context.overrides.contains_key("CLINE_DIR") {
        cline_dir_problem
    } else {
        cline_home_problem
    };
    let mut cline = target(
        "cline-cli",
        "Cline CLI",
        "Standalone Cline CLI configuration, separate from the IDE extension's storage. Documented Cline path overrides are respected.",
        &["CLI"],
        cline_path,
        json("mcpServers"),
        "https://docs.cline.bot/mcp/mcp-overview",
        "Refresh MCP servers from Cline CLI if available, otherwise start a new Cline session.",
        cline_problem,
    );
    directory_evidence(&mut cline, &cline_data, "Cline CLI data");
    cline
        .evidence
        .extend(context.executable_evidence(&["cline"], &[]));
    targets.push(cline);

    for (host_id, host_name, host_directory) in [
        ("vscode", "VS Code", "Code"),
        ("vscode-insiders", "VS Code Insiders", "Code - Insiders"),
        ("cursor", "Cursor", "Cursor"),
        ("windsurf", "Windsurf", "Windsurf"),
    ] {
        let storage = context
            .roaming
            .join(host_directory)
            .join("User/globalStorage");
        let cline_path = storage.join("saoudrizwan.claude-dev/settings/cline_mcp_settings.json");
        if cline_path.is_file() || host_id == "vscode" {
            let unsupported = (!cline_path.is_file()).then(|| {
                "Open Cline's MCP configuration once in this editor so its exact settings file can be detected. An export is available meanwhile.".into()
            });
            targets.push(target(
                &format!("cline-{host_id}"),
                &format!("Cline · {host_name}"),
                "Existing local extension configuration for this editor. Portable, remote, or custom extension storage needs an explicit export.",
                &["IDE"],
                cline_path,
                json("mcpServers"),
                "https://docs.cline.bot/mcp/mcp-overview",
                "Cline watches this existing MCP settings file and reconciles changes without restarting the editor.",
                unsupported,
            ));
        }
        let roo_path = storage.join("rooveterinaryinc.roo-cline/settings/mcp_settings.json");
        if roo_path.is_file() {
            targets.push(target(
                &format!("roo-{host_id}"),
                &format!("Roo Code · {host_name}"),
                "Existing default extension storage. Roo customStoragePath and project overrides are separate; no approval or project settings are changed.",
                &["IDE"],
                roo_path,
                json("mcpServers"),
                "https://roocodeinc.github.io/Roo-Code/features/mcp/using-mcp-in-roo/",
                "Roo watches this MCP settings file and reconciles changes without restarting the editor.",
                None,
            ));
        }
    }

    let zed_path = if context.windows {
        context.roaming.join("Zed/settings.json")
    } else {
        context.home.join(".config/zed/settings.json")
    };
    let mut zed = target(
        "zed",
        "Zed",
        "Default local Zed settings using context_servers. Custom data-directory launches and agent tool filters remain separate.",
        &["IDE"],
        zed_path,
        jsonc("context_servers", false),
        "https://zed.dev/docs/ai/mcp",
        "Zed watches its settings file and reconciles context-server changes without restarting the editor.",
        None,
    );
    zed.evidence
        .extend(context.executable_evidence(&["zed"], &[]));
    targets.push(zed);

    let (continue_directory, continue_problem) =
        context.override_path("CONTINUE_GLOBAL_DIR", context.home.join(".continue"));
    let mut continue_client = target(
        "continue",
        "Continue",
        "Global Continue uses YAML. Export the standard MCP definition for manual insertion or a deliberately selected workspace drop-in; automatic YAML edits are unavailable.",
        &["IDE", "Export only"],
        continue_directory.join("config.yaml"),
        json("mcpServers"),
        "https://docs.continue.dev/customize/deep-dives/mcp",
        "Apply the exported definition through Continue's YAML configuration UI. Continue watches its configuration and reconnects changed MCPs; this hub target remains export only.",
        Some(continue_problem.unwrap_or_else(|| {
            "Continue's user configuration is YAML. This version offers export only and never rewrites that file.".into()
        })),
    );
    directory_evidence(
        &mut continue_client,
        &continue_directory,
        "Continue configuration",
    );
    continue_client
        .evidence
        .extend(context.extension_evidence("continue.continue-"));
    targets.push(continue_client);

    let devin_path = if context.windows {
        context.roaming.join("devin/mcp_config.json")
    } else {
        context.home.join(".config/devin/mcp_config.json")
    };
    let mut devin = target(
        "devin",
        "Devin Local / CLI",
        "Current dedicated personal MCP configuration. Older releases use config.json and own their migration; those files are not changed.",
        &["CLI", "IDE"],
        devin_path,
        json("mcpServers"),
        "https://docs.devin.ai/cli/extensibility/mcp/configuration",
        "Review /mcp status, then start a new Devin Local/CLI session if the saved definition is missing.",
        None,
    );
    devin
        .evidence
        .extend(context.executable_evidence(&["devin"], &[]));
    targets.push(devin);

    for target in &mut targets {
        target.evidence.sort();
        target.evidence.dedup();
    }
    targets
}

pub fn discover_targets() -> Result<Vec<TargetSpec>, String> {
    Ok(discover(&DiscoveryContext::from_environment()?))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture() -> (tempfile::TempDir, DiscoveryContext) {
        let root = tempfile::tempdir().unwrap();
        let context = DiscoveryContext::isolated(root.path()).unwrap();
        (root, context)
    }

    fn write(path: &Path) {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        // Discovery must not parse, expose, or depend on configuration contents.
        fs::write(path, "not even valid configuration, deliberately").unwrap();
    }

    fn by_id(targets: &[TargetSpec], id: &str) -> usize {
        targets.iter().position(|target| target.id == id).unwrap()
    }

    #[test]
    fn isolated_defaults_stay_within_fixture_and_have_no_detection() {
        let (root, context) = fixture();
        let targets = discover(&context);
        assert!(targets.len() >= 12);
        for target in targets {
            assert!(target.config_path.starts_with(root.path()));
            assert!(target.evidence.is_empty(), "{}", target.id);
        }
        assert!(!context.home.exists());
    }

    #[test]
    fn relative_isolation_root_is_rejected() {
        assert!(DiscoveryContext::isolated(Path::new("relative-fixture")).is_err());
    }

    #[test]
    fn codex_custom_home_is_used_and_relative_override_is_not_fallen_back() {
        let (root, mut context) = fixture();
        let custom = root.path().join("custom-codex");
        context
            .overrides
            .insert("CODEX_HOME".into(), custom.clone().into_os_string());
        let targets = discover(&context);
        assert_eq!(
            targets[by_id(&targets, "codex")].config_path,
            custom.join("config.toml")
        );
        context
            .overrides
            .insert("CODEX_HOME".into(), "relative-codex".into());
        let targets = discover(&context);
        let codex = &targets[by_id(&targets, "codex")];
        assert!(codex.unsupported.as_deref().unwrap().contains("CODEX_HOME"));
        assert_eq!(
            codex.config_path,
            PathBuf::from("relative-codex/config.toml")
        );
    }

    #[test]
    fn claude_legacy_file_takes_precedence_only_when_present() {
        let (_root, context) = fixture();
        let targets = discover(&context);
        assert_eq!(
            targets[by_id(&targets, "claude-code")].config_path,
            context.home.join(".claude.json")
        );
        let legacy = context.home.join(".claude/.config.json");
        write(&legacy);
        let targets = discover(&context);
        assert_eq!(targets[by_id(&targets, "claude-code")].config_path, legacy);
    }

    #[test]
    fn claude_override_places_standard_file_inside_override_directory() {
        let (root, mut context) = fixture();
        let custom = root.path().join("claude-custom");
        context
            .overrides
            .insert("CLAUDE_CONFIG_DIR".into(), custom.clone().into_os_string());
        let targets = discover(&context);
        assert_eq!(
            targets[by_id(&targets, "claude-code")].config_path,
            custom.join(".claude.json")
        );
    }

    #[test]
    fn legacy_variants_are_not_invented_without_existing_files() {
        let (_root, context) = fixture();
        let targets = discover(&context);
        assert!(!targets.iter().any(|target| target.id.ends_with("-legacy")));
        let legacy = context.home.join(".gemini/antigravity/mcp_config.json");
        write(&legacy);
        write(&context.roaming.join("Code/User/mcp.json"));
        let targets = discover(&context);
        assert_eq!(
            targets[by_id(&targets, "antigravity-legacy")].config_path,
            legacy
        );
        assert!(!targets[by_id(&targets, "vscode-legacy")]
            .evidence
            .is_empty());
    }

    #[test]
    fn gemini_override_is_a_replacement_home_not_a_config_directory() {
        let (root, mut context) = fixture();
        let custom = root.path().join("gemini-home");
        context
            .overrides
            .insert("GEMINI_CLI_HOME".into(), custom.clone().into_os_string());
        let targets = discover(&context);
        assert_eq!(
            targets[by_id(&targets, "gemini-cli")].config_path,
            custom.join(".gemini/settings.json")
        );
    }

    #[test]
    fn cline_file_override_takes_precedence_over_data_and_directory_overrides() {
        let (root, mut context) = fixture();
        let file = root.path().join("custom/settings.json");
        context
            .overrides
            .insert("CLINE_DIR".into(), "relative-lower-priority".into());
        context
            .overrides
            .insert("CLINE_DATA_DIR".into(), "also-relative".into());
        context.overrides.insert(
            "CLINE_MCP_SETTINGS_PATH".into(),
            file.clone().into_os_string(),
        );
        let targets = discover(&context);
        let cline = &targets[by_id(&targets, "cline-cli")];
        assert_eq!(cline.config_path, file);
        assert!(cline.unsupported.is_none());
        context.overrides.remove("CLINE_MCP_SETTINGS_PATH");
        let targets = discover(&context);
        assert!(targets[by_id(&targets, "cline-cli")]
            .unsupported
            .as_deref()
            .unwrap()
            .contains("CLINE_DATA_DIR"));
    }

    #[test]
    fn extension_and_path_detection_only_inspect_immediate_known_paths() {
        let (root, mut context) = fixture();
        fs::create_dir_all(context.home.join(".vscode/extensions/openai.chatgpt-0.1.0")).unwrap();
        let bin = root.path().join("bin");
        write(&bin.join("gemini.cmd"));
        context.path_dirs.push(bin);
        let targets = discover(&context);
        assert!(targets[by_id(&targets, "codex")]
            .evidence
            .iter()
            .any(|value| value.contains("extension")));
        assert!(targets[by_id(&targets, "gemini-cli")]
            .evidence
            .iter()
            .any(|value| value.contains("PATH")));
        assert!(targets[by_id(&targets, "claude-code")].evidence.is_empty());
    }

    #[test]
    fn continue_remains_export_only_and_zed_uses_context_servers() {
        let (_root, context) = fixture();
        let targets = discover(&context);
        assert!(targets[by_id(&targets, "continue")].unsupported.is_some());
        assert!(
            matches!(&targets[by_id(&targets, "zed")].format, ConfigFormat::Jsonc { server_key, vscode: false } if server_key == "context_servers")
        );
    }

    #[test]
    fn cline_and_roo_editor_targets_require_existing_files() {
        let (_root, context) = fixture();
        let targets = discover(&context);
        assert!(targets[by_id(&targets, "cline-vscode")]
            .unsupported
            .is_some());
        assert!(!targets.iter().any(|target| target.id == "roo-vscode"));
        write(
            &context.roaming.join(
                "Code/User/globalStorage/rooveterinaryinc.roo-cline/settings/mcp_settings.json",
            ),
        );
        let targets = discover(&context);
        assert!(!targets[by_id(&targets, "roo-vscode")].evidence.is_empty());
    }
}
