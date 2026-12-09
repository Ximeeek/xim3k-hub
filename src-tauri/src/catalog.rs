use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::{Component, Path};

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Manifest {
    pub schema_version: u32,
    pub id: String,
    pub name: String,
    pub category: String,
    pub runtime: RuntimeSpec,
    pub install: InstallSpec,
    pub launch: LaunchSpec,
    pub health: HealthSpec,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RuntimeSpec {
    pub kind: String,
    pub minimum_major: u32,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct InstallSpec {
    pub package_manager: String,
    #[serde(default)]
    pub package_manager_version: Option<String>,
    pub build_script: String,
    pub frozen_lockfile: bool,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct LaunchSpec {
    pub entrypoint: String,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub env: BTreeMap<String, String>,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HealthSpec {
    pub minimum_tools: usize,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
#[serde(rename_all = "camelCase")]
pub struct ConfigField {
    pub key: String,
    pub label: String,
    pub description: String,
    pub secret: bool,
    pub placeholder: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub options: Vec<ConfigOption>,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ConfigOption {
    pub value: String,
    pub label: String,
}
#[derive(Clone)]
pub struct CatalogEntry {
    pub id: &'static str,
    pub name: &'static str,
    pub repo: &'static str,
    pub description: &'static str,
    pub tags: Vec<&'static str>,
    pub prefix: &'static str,
}
pub fn catalog() -> Vec<CatalogEntry> {
    vec![
        CatalogEntry { id: "underc0de", name: "Underc0de", repo: "underc0de-mcp", description: "Explore the Spanish-speaking security community. Live topics, exact citations, and layered forum access.", tags: vec!["Security research", "Spanish", "Forums"], prefix: "UNDERC0DE_" },
        CatalogEntry { id: "elhacker", name: "elhacker.net", repo: "elhacker-mcp", description: "A direct line to decades of technical discussion. Search threads, inspect messages, and follow original sources.", tags: vec!["Web security", "Spanish", "Forums"], prefix: "ELHACKER_" },
        CatalogEntry { id: "bugbounty-forum", name: "bugbounty.forum", repo: "bugbounty-forum-mcp", description: "Follow the conversation behind the finding. Public bug bounty posts, replies, author context, and references.", tags: vec!["Bug bounty", "Web security", "Community"], prefix: "BBF_" },
        CatalogEntry { id: "unknowncheats", name: "UnknownCheats", repo: "unknowcheats-mcp", description: "Deep hacking and security research with persistent browser sessions, structured threads, and offline search.", tags: vec!["Hacking", "Kernel", "Forums"], prefix: "UC_" },
        CatalogEntry { id: "reddit", name: "Reddit Research", repo: "reddit-hacking-mcp", description: "Connect curated security communities, deep archive search, and local research in one MCP server.", tags: vec!["Security research", "Archives", "Reddit"], prefix: "REDDIT_" },
        CatalogEntry { id: "stackoverflow", name: "Stack Overflow", repo: "stackoverflow-mcp", description: "Research programming questions through attributed Stack Overflow posts, answers, and code. In development; may not work as expected.", tags: vec!["Programming", "Research", "Q&A"], prefix: "STACKOVERFLOW_" },
    ]
}
pub const ROBLOX_STUDIO: &str = "roblox-studio";
const SYSTEM_ERROR: &str =
    "Roblox Studio's MCP server is built into Roblox Studio and is managed there.";
/// Placeholder revision for usage sidecars: system sources have no commits.
pub const SYSTEM_REVISION: &str = "0000000000000000000000000000000000000000";
/// A source already on disk (not downloaded from GitHub). It has no install,
/// update, rollback or uninstall; `catalog()` deliberately stays GitHub-only.
pub struct SystemSource {
    pub id: &'static str,
    pub name: &'static str,
    pub description: &'static str,
    pub repository: &'static str,
    pub category: &'static str,
    pub tags: &'static [&'static str],
}
pub const SYSTEM_SOURCES: [SystemSource; 1] = [SystemSource {
    id: ROBLOX_STUDIO,
    name: "Roblox Studio",
    description: "Control Roblox Studio from your AI client: read and edit scripts, inspect the data model, playtest and more. Uses the MCP server built into Studio.",
    repository: "https://create.roblox.com/docs/studio/mcp",
    category: "roblox-mcp",
    tags: &["Roblox", "Game development", "Studio"],
}];
pub fn system_source(id: &str) -> Option<&'static SystemSource> {
    SYSTEM_SOURCES.iter().find(|s| s.id == id)
}
/// Every id a client can launch: GitHub catalog entries, then system sources.
pub fn source_ids() -> impl Iterator<Item = &'static str> {
    catalog()
        .into_iter()
        .map(|e| e.id)
        .chain(SYSTEM_SOURCES.iter().map(|s| s.id))
}
pub fn known_source(id: &str) -> Result<(), String> {
    if system_source(id).is_some() {
        Ok(())
    } else {
        entry(id).map(drop)
    }
}
/// Where the launcher lives, if this platform has one. Never shown to users.
pub fn studio_launcher() -> Option<std::path::PathBuf> {
    if cfg!(windows) {
        dirs::data_local_dir().map(|d| d.join("Roblox").join("mcp.bat"))
    } else if cfg!(target_os = "macos") {
        Some("/Applications/RobloxStudio.app/Contents/MacOS/StudioMCP".into())
    } else {
        None
    }
}
pub fn launcher_command(launcher: &Path) -> std::process::Command {
    if cfg!(windows) {
        let mut command = crate::io::command("cmd.exe");
        command.arg("/c").arg(launcher);
        command
    } else {
        crate::io::command(launcher)
    }
}
/// GitHub entries only. System sources get the explanatory error instead of
/// "Unknown MCP", so install/update/rollback/uninstall/config all refuse clearly.
pub fn entry(id: &str) -> Result<CatalogEntry, String> {
    if system_source(id).is_some() {
        return Err(SYSTEM_ERROR.into());
    }
    catalog().into_iter().find(|e| e.id == id).ok_or_else(|| {
        "Unknown MCP. This hub only installs verified Ximeeek repositories in its catalog.".into()
    })
}
pub fn safe_relative(path: &str) -> bool {
    !path.is_empty()
        && !path.contains('\\')
        && !path.contains(':')
        && !path.chars().any(|c| c.is_control())
        && path
            .split('/')
            .all(|p| !p.is_empty() && p != "." && p != "..")
        && Path::new(path)
            .components()
            .all(|p| matches!(p, Component::Normal(_)))
}
pub fn valid_commit(value: &str) -> bool {
    value.len() == 40 && value.bytes().all(|b| b.is_ascii_hexdigit())
}
pub fn legacy_manifest(e: &CatalogEntry) -> Manifest {
    let reddit = e.id == "reddit";
    let stackoverflow = e.id == "stackoverflow";
    Manifest {
        schema_version: 1,
        id: e.id.into(),
        name: e.name.into(),
        category: "hacking-mcp".into(),
        runtime: RuntimeSpec {
            kind: "node".into(),
            minimum_major: 22,
        },
        install: InstallSpec {
            package_manager: if reddit { "pnpm" } else { "npm" }.into(),
            package_manager_version: reddit.then(|| "12.15.0".into()),
            build_script: "build".into(),
            frozen_lockfile: true,
        },
        launch: LaunchSpec {
            entrypoint: if reddit {
                "dist/bin.js"
            } else if stackoverflow {
                "dist/server.js"
            } else {
                "dist/cli.js"
            }
            .into(),
            args: if reddit || stackoverflow {
                vec![]
            } else {
                vec!["serve".into()]
            },
            env: if reddit {
                BTreeMap::from([("TRANSPORT_TYPE".into(), "stdio".into())])
            } else if stackoverflow {
                BTreeMap::from([
                    ("STACKOVERFLOW_TRANSPORT".into(), "auto".into()),
                    ("STACKOVERFLOW_TIMEOUT_MS".into(), "20000".into()),
                    ("STACKOVERFLOW_OPERATION_TIMEOUT_MS".into(), "120000".into()),
                ])
            } else {
                BTreeMap::new()
            },
        },
        health: HealthSpec {
            minimum_tools: if stackoverflow { 10 } else { 1 },
        },
    }
}
pub fn validate_manifest(m: &Manifest, e: &CatalogEntry) -> Result<(), String> {
    if m.schema_version != 1 {
        return Err(format!(
            "Manifest schema {} requires a newer hub. The installed version has been preserved.",
            m.schema_version
        ));
    }
    if m.id != e.id || m.category != "hacking-mcp" {
        return Err("Manifest identity/category does not match this catalog entry.".into());
    }
    if m.runtime.kind != "node" || !(22..=100).contains(&m.runtime.minimum_major) {
        return Err("Unsupported manifest runtime.".into());
    }
    if !["npm", "pnpm"].contains(&m.install.package_manager.as_str())
        || !m.install.frozen_lockfile
        || m.install.build_script != "build"
    {
        return Err("Unsupported installation contract. Use npm/pnpm, a frozen lockfile, and the build script.".into());
    }
    if m.install.package_manager == "pnpm" {
        let version = m
            .install
            .package_manager_version
            .as_deref()
            .ok_or("pnpm requires a pinned packageManagerVersion.")?;
        if version.split('.').count() != 3
            || !version
                .split('.')
                .all(|p| !p.is_empty() && p.bytes().all(|c| c.is_ascii_digit()))
        {
            return Err("pnpm version must be an exact major.minor.patch version.".into());
        }
    }
    if !safe_relative(&m.launch.entrypoint)
        || !m.launch.entrypoint.starts_with("dist/")
        || !m.launch.entrypoint.ends_with(".js")
    {
        return Err("MCP entrypoint must be a relative dist/*.js file.".into());
    }
    if m.launch.args.len() > 20
        || m.launch
            .args
            .iter()
            .any(|a| a.len() > 1000 || a.chars().any(|c| c.is_control()))
    {
        return Err("Invalid manifest launch arguments.".into());
    }
    if m.health.minimum_tools == 0 || m.health.minimum_tools > 10000 {
        return Err("Invalid minimumTools health threshold.".into());
    }
    for (key, value) in &m.launch.env {
        if !allowed_env(e, key) || value.len() > 16384 || value.contains('\0') {
            return Err(format!("Invalid manifest environment key: {key}"));
        }
        if key == "TRANSPORT_TYPE" && value != "stdio" {
            return Err("Hub-managed MCP servers require stdio transport.".into());
        }
    }
    Ok(())
}
pub fn allowed_env(e: &CatalogEntry, key: &str) -> bool {
    (key.starts_with(e.prefix) || (e.id == "reddit" && key == "TRANSPORT_TYPE"))
        && key.len() <= 128
        && key
            .bytes()
            .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b'_')
}
pub fn config_fields(e: &CatalogEntry) -> Vec<ConfigField> {
    let definitions: Vec<(&str, &str, &str, bool, &str)> = match e.id {
        "underc0de" => vec![
            (
                "UNDERC0DE_TRANSPORT",
                "Forum transport",
                "auto, http, browser, or solver. Official API tools remain browser-free.",
                false,
                "auto",
            ),
            (
                "UNDERC0DE_HTML_SOLVER_URL",
                "HTML solver URL",
                "Optional local FlareSolverr-compatible helper for challenged forum pages.",
                false,
                "http://127.0.0.1:8191",
            ),
            (
                "UNDERC0DE_CHROME_PATH",
                "Browser executable",
                "Optional absolute path to your installed Chromium browser.",
                false,
                "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
            ),
        ],
        "unknowncheats" => vec![
            (
                "UC_BROWSER_ENGINE",
                "Browser engine",
                "Use chromium or camoufox. A browser/session may be needed for forum access.",
                false,
                "chromium",
            ),
            (
                "UC_CHROME_PATH",
                "Browser executable",
                "Absolute path to an installed supported Chromium browser.",
                false,
                "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
            ),
            (
                "UC_HTML_SOLVER_URL",
                "HTML solver URL",
                "Optional local FlareSolverr-compatible helper.",
                false,
                "http://127.0.0.1:8191",
            ),
        ],
        "reddit" => vec![
            (
                "REDDIT_AUTH_MODE",
                "Authentication mode",
                "auto supports keyless research. authenticated requires existing API access.",
                false,
                "auto",
            ),
            (
                "REDDIT_ACCESS_TOKEN",
                "OAuth access token",
                "Optional existing Reddit OAuth bearer token. Stored only on this computer.",
                true,
                "Optional",
            ),
            (
                "REDDIT_CLIENT_ID",
                "Client ID",
                "Optional credentials for existing approved Reddit API access.",
                false,
                "Optional",
            ),
            (
                "REDDIT_CLIENT_SECRET",
                "Client secret",
                "Optional Reddit application secret. Stored only on this computer.",
                true,
                "Optional",
            ),
            (
                "REDDIT_SEARCH_BACKEND",
                "Search backend",
                "auto, local, arctic, or reddit, depending on server support.",
                false,
                "auto",
            ),
        ],
        "stackoverflow" => vec![
            (
                "STACKOVERFLOW_TRANSPORT",
                "HTML transport",
                "Automatic HTTP with local solver recovery, direct HTTP only, or solver only. No credentials are required.",
                false,
                "auto",
            ),
            (
                "STACKOVERFLOW_SOLVER_AUTO_START",
                "Provision Windows helper",
                "Allow lazy provisioning of the pinned local helper on Windows during source requests. Discovery never starts it.",
                false,
                "true",
            ),
            (
                "STACKOVERFLOW_SOLVER_URL",
                "Local solver endpoint",
                "Optional existing local FlareSolverr-compatible /v1 endpoint; no API token or Stack Overflow account is needed.",
                false,
                "http://127.0.0.1:8191/v1",
            ),
            (
                "STACKOVERFLOW_TIMEOUT_MS",
                "HTTP timeout (milliseconds)",
                "Per-request HTTP budget. Default 20000; the overall operation deadline also applies.",
                false,
                "20000",
            ),
            (
                "STACKOVERFLOW_OPERATION_TIMEOUT_MS",
                "Operation timeout (milliseconds)",
                "Overall research-call budget, including helper recovery. Default 120000, maximum 300000. The AI client's tool timeout must allow this budget.",
                false,
                "120000",
            ),
        ],
        "elhacker" => vec![(
            "ELHACKER_TIMEOUT_MS",
            "Request timeout",
            "Optional request budget in milliseconds; the server default is used when empty.",
            false,
            "20000",
        )],
        _ => vec![(
            "BBF_TIMEOUT_MS",
            "Request timeout",
            "Optional request budget in milliseconds; the server default is used when empty.",
            false,
            "20000",
        )],
    };
    definitions
        .into_iter()
        .map(|(key, label, description, secret, placeholder)| {
            let options = match key {
                "REDDIT_AUTH_MODE" => vec![
                    ConfigOption {
                        value: "auto".into(),
                        label: "Automatic".into(),
                    },
                    ConfigOption {
                        value: "authenticated".into(),
                        label: "Require Reddit OAuth".into(),
                    },
                ],
                "REDDIT_SEARCH_BACKEND" => vec![
                    ConfigOption {
                        value: "auto".into(),
                        label: "Automatic".into(),
                    },
                    ConfigOption {
                        value: "reddit".into(),
                        label: "Live Reddit".into(),
                    },
                    ConfigOption {
                        value: "arctic".into(),
                        label: "Arctic Shift archive".into(),
                    },
                    ConfigOption {
                        value: "local".into(),
                        label: "Existing local index".into(),
                    },
                ],
                "STACKOVERFLOW_TRANSPORT" => vec![
                    ConfigOption {
                        value: "auto".into(),
                        label: "Automatic".into(),
                    },
                    ConfigOption {
                        value: "http".into(),
                        label: "HTTP only".into(),
                    },
                    ConfigOption {
                        value: "solver".into(),
                        label: "Local solver".into(),
                    },
                ],
                "STACKOVERFLOW_SOLVER_AUTO_START" => vec![
                    ConfigOption {
                        value: "true".into(),
                        label: "Enabled".into(),
                    },
                    ConfigOption {
                        value: "false".into(),
                        label: "Disabled".into(),
                    },
                ],
                _ => Vec::new(),
            };
            ConfigField {
                key: key.into(),
                label: label.into(),
                description: description.into(),
                secret,
                placeholder: placeholder.into(),
                options,
            }
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn confines_paths() {
        for p in [
            "../x",
            "/x",
            "C:/x",
            "dist\\x.js",
            "dist/../x",
            "dist/./x",
            "",
            "dist/x\0.js",
        ] {
            assert!(!safe_relative(p), "{p}");
        }
        assert!(safe_relative("dist/cli.js"));
    }
    #[test]
    fn rejects_new_contract_without_overwriting() {
        let e = entry("reddit").unwrap();
        let mut m = legacy_manifest(&e);
        m.schema_version = 2;
        assert!(validate_manifest(&m, &e).unwrap_err().contains("newer hub"));
    }
    #[test]
    fn all_embedded_contracts_valid() {
        for e in catalog() {
            validate_manifest(&legacy_manifest(&e), &e).unwrap();
        }
    }
    #[test]
    fn reject_identity_and_manager_injection() {
        let e = entry("reddit").unwrap();
        let mut m = legacy_manifest(&e);
        m.id = "other".into();
        assert!(validate_manifest(&m, &e).is_err());
        m.id = e.id.into();
        m.install.package_manager_version = Some("1.0.0 --eval pwn".into());
        assert!(validate_manifest(&m, &e).is_err());
    }
    #[test]
    fn sha_is_exact() {
        assert!(valid_commit(&"a".repeat(40)));
        for s in ["main", "../x", &"g".repeat(40), &"a".repeat(41)] {
            assert!(!valid_commit(s));
        }
    }
    #[test]
    fn environment_cannot_change_process_loader() {
        let e = entry("reddit").unwrap();
        for k in ["PATH", "NODE_OPTIONS", "REDDIT_bad", "REDDIT_FOO=BAR"] {
            assert!(!allowed_env(&e, k));
        }
        assert!(allowed_env(&e, "REDDIT_ACCESS_TOKEN"));
    }
    #[test]
    fn unknown_manifest_properties_are_not_silently_ignored() {
        let e = entry("reddit").unwrap();
        let mut value = serde_json::to_value(legacy_manifest(&e)).unwrap();
        value["install"]["command"] = serde_json::json!("unrecognized");
        assert!(serde_json::from_value::<Manifest>(value).is_err());
    }
    #[test]
    fn manifest_cannot_request_http_transport() {
        let e = entry("reddit").unwrap();
        let mut m = legacy_manifest(&e);
        m.launch
            .env
            .insert("TRANSPORT_TYPE".into(), "httpStream".into());
        assert!(validate_manifest(&m, &e).is_err());
    }
    #[test]
    fn stackoverflow_has_its_actual_stdio_recipe_and_environment_namespace() {
        let e = entry("stackoverflow").unwrap();
        assert_eq!(e.repo, "stackoverflow-mcp");
        let m = legacy_manifest(&e);
        assert_eq!(m.launch.entrypoint, "dist/server.js");
        assert!(m.launch.args.is_empty());
        assert_eq!(m.install.package_manager, "npm");
        assert_eq!(m.health.minimum_tools, 10);
        assert!(allowed_env(&e, "STACKOVERFLOW_SOLVER_URL"));
        assert!(!allowed_env(&e, "BBF_TIMEOUT_MS"));
        assert!(!allowed_env(&e, "NODE_OPTIONS"));
        let fields = config_fields(&e);
        assert!(fields.iter().all(|f| f.key.starts_with("STACKOVERFLOW_")));
        assert!(fields.iter().all(|f| !f.secret));
    }
    #[test]
    fn roblox_studio_is_a_system_source_outside_the_github_catalog() {
        let s = system_source(ROBLOX_STUDIO).unwrap();
        assert_eq!(s.category, "roblox-mcp");
        assert_eq!(s.tags, ["Roblox", "Game development", "Studio"]);
        assert_eq!(s.repository, "https://create.roblox.com/docs/studio/mcp");
        assert!(catalog().iter().all(|e| e.id != ROBLOX_STUDIO));
        assert!(entry(ROBLOX_STUDIO)
            .err()
            .is_some_and(|e| e.contains("managed there")));
        assert!(known_source(ROBLOX_STUDIO).is_ok() && known_source("nope").is_err());
        assert_eq!(source_ids().last(), Some(ROBLOX_STUDIO));
    }
}
