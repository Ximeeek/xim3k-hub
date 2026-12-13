use serde::{Deserialize, Serialize};
use std::{
    borrow::Cow,
    collections::BTreeSet,
    fs,
    io::Read,
    path::{Path, PathBuf},
};

const MAX_FILES: usize = 5_000;
const NOTE_BYTES: u64 = 4_096;

#[derive(Clone, PartialEq, Serialize, Deserialize)]
pub struct Vault {
    pub(super) path: String,
    label: String,
    selected: Vec<String>,
}

#[derive(Serialize)]
pub struct VaultNote {
    pub(super) path: String,
    pub(super) title: String,
    description: String,
    #[serde(skip)]
    pub(super) suggestion: super::skill_suggest::Metadata,
}

#[derive(Serialize)]
pub struct VaultScan {
    pub(super) notes: Vec<VaultNote>,
    truncated: bool,
}

fn linked(metadata: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        // Junctions and other reparse points can redirect traversal too.
        if metadata.file_attributes() & 0x400 != 0 {
            return true;
        }
    }
    metadata.file_type().is_symlink()
}

pub(super) fn directory(path: &str) -> Result<PathBuf, String> {
    let path = Path::new(path);
    if !path.is_absolute() {
        return Err("Vault paths must be absolute.".into());
    }
    let metadata = fs::symlink_metadata(path).map_err(|e| format!("Cannot open vault: {e}"))?;
    if !metadata.is_dir() || linked(&metadata) {
        return Err("The vault must be a directory.".into());
    }
    fs::canonicalize(path)
        .map(super::plain)
        .map_err(|e| format!("Cannot resolve vault: {e}"))
}

impl Vault {
    pub(super) fn validate(&mut self) -> Result<(), String> {
        if self.selected.iter().any(|entry| {
            entry.contains(['\\', ':', '\0'])
                || entry.trim_end_matches('/').is_empty()
                || entry
                    .strip_suffix('/')
                    .unwrap_or(entry)
                    .split('/')
                    .any(|part| part.is_empty() || part == "." || part == "..")
        }) {
            return Err("Selected note paths must be relative to the vault.".into());
        }
        self.path = directory(&self.path)?.to_string_lossy().into_owned();
        Ok(())
    }

    pub(super) fn visit_notes(&self, visit: impl FnMut(&Path, VaultNote) -> bool) -> bool {
        if self.selected.is_empty() {
            return false;
        }
        directory(&self.path)
            .and_then(|root| walk(&root, Some(&self.selected), MAX_FILES, visit))
            .unwrap_or(false)
    }
}

pub(super) fn scan(path: &str) -> Result<VaultScan, String> {
    let root = directory(path)?;
    let mut notes = Vec::new();
    let truncated = walk(&root, None, MAX_FILES, |_, note| {
        notes.push(note);
        true
    })?;
    notes.sort_unstable_by(|a, b| a.path.cmp(&b.path));
    Ok(VaultScan { notes, truncated })
}

fn walk(
    root: &Path,
    selected: Option<&[String]>,
    max_files: usize,
    mut visit: impl FnMut(&Path, VaultNote) -> bool,
) -> Result<bool, String> {
    let entries = root
        .read_dir()
        .map_err(|e| format!("Cannot read vault: {e}"))?;
    let selected =
        selected.map(|entries| entries.iter().map(String::as_str).collect::<BTreeSet<_>>());
    let mut dirs = vec![(String::new(), entries)];
    let mut files = 0;
    while let Some((prefix, entries)) = dirs.last_mut() {
        let Some(entry) = entries.next() else {
            dirs.pop();
            continue;
        };
        let Ok(entry) = entry else { continue };
        let Ok(kind) = entry.file_type() else {
            continue;
        };
        let name = entry.file_name();
        if kind.is_dir() {
            if name.to_string_lossy().starts_with('.') {
                continue;
            }
        } else if !kind.is_file()
            || !Path::new(&name)
                .extension()
                .is_some_and(|ext| ext.eq_ignore_ascii_case("md"))
        {
            continue;
        }
        let mut relative = format!("{prefix}{}", name.to_string_lossy());
        if kind.is_dir() {
            relative.push('/');
        }
        if selected.as_ref().is_some_and(|selection| {
            let path = relative.as_str();
            !selection.contains(path)
                && !prefix
                    .match_indices('/')
                    .any(|(index, _)| selection.contains(&prefix[..=index]))
                && !(kind.is_dir()
                    && selection
                        .range(path..)
                        .next()
                        .is_some_and(|entry| entry.starts_with(path)))
        }) {
            continue;
        }
        let Ok(metadata) = entry.metadata() else {
            continue;
        };
        if linked(&metadata) {
            continue;
        }
        let path = entry.path();
        if kind.is_dir() {
            if let Ok(entries) = path.read_dir() {
                dirs.push((relative, entries));
            }
        } else {
            if files == max_files {
                return Ok(true);
            }
            files += 1;
            if let Some(note) = read_note(&path, relative) {
                if !visit(&path, note) {
                    return Ok(true);
                }
            }
        }
    }
    Ok(false)
}

fn read_note(path: &Path, relative: String) -> Option<VaultNote> {
    let mut bytes = Vec::new();
    fs::File::open(path)
        .ok()?
        .take(NOTE_BYTES)
        .read_to_end(&mut bytes)
        .ok()?;
    let decoded;
    let text = if let Some((little_endian, data)) = bytes
        .strip_prefix(&[0xff, 0xfe])
        .map(|data| (true, data))
        .or_else(|| bytes.strip_prefix(&[0xfe, 0xff]).map(|data| (false, data)))
    {
        decoded = String::from_utf16_lossy(
            &data
                .as_chunks::<2>()
                .0
                .iter()
                .map(|&pair| {
                    if little_endian {
                        u16::from_le_bytes(pair)
                    } else {
                        u16::from_be_bytes(pair)
                    }
                })
                .collect::<Vec<_>>(),
        )
        .into();
        &decoded
    } else {
        decoded = String::from_utf8_lossy(&bytes);
        &decoded
    };
    let text = text.trim_start_matches('\u{feff}');
    let (metadata, body) = split_frontmatter(text);
    let mut lines = metadata.lines().peekable();
    let mut title = None;
    let mut name = None;
    let mut description = None;
    while let Some(line) = lines.next() {
        let Some((key, value)) = line.split_once(':') else {
            continue;
        };
        let field = match key.trim_end() {
            "name" => &mut name,
            "title" => &mut title,
            "description" => &mut description,
            _ => continue,
        };
        let value = value.trim();
        let value = if value.starts_with(['|', '>'])
            && value[1..]
                .chars()
                .all(|c| matches!(c, '+' | '-' | '1'..='9'))
        {
            let mut value = String::new();
            while lines
                .peek()
                .is_some_and(|line| line.starts_with(char::is_whitespace) || line.is_empty())
            {
                let line = lines.next().unwrap().trim();
                if !line.is_empty() {
                    if !value.is_empty() {
                        value.push(' ');
                    }
                    value.push_str(line);
                }
            }
            Cow::Owned(value)
        } else {
            Cow::Borrowed(
                value
                    .strip_prefix('"')
                    .and_then(|value| value.strip_suffix('"'))
                    .or_else(|| {
                        value
                            .strip_prefix('\'')
                            .and_then(|value| value.strip_suffix('\''))
                    })
                    .unwrap_or(value),
            )
        };
        if !value.is_empty() {
            *field = Some(value);
        }
    }
    let title = name
        .as_deref()
        .or(title.as_deref())
        .or_else(|| {
            body.lines()
                .filter_map(|line| line.trim().strip_prefix("# ").map(str::trim))
                .find(|heading| !heading.is_empty())
        })
        .map_or_else(
            || {
                path.file_stem()
                    .unwrap_or_default()
                    .to_string_lossy()
                    .into_owned()
            },
            |title| title.chars().take(200).collect(),
        );
    let declared_description = description.as_deref();
    let description = description
        .as_deref()
        .or_else(|| body.lines().map(str::trim).find(|line| !line.is_empty()));
    Some(VaultNote {
        suggestion: super::skill_suggest::Metadata {
            tagged: super::skill_suggest::tagged(metadata),
            description: declared_description
                .unwrap_or_default()
                .chars()
                .take(200)
                .collect(),
        },
        path: relative,
        title,
        description: description.unwrap_or_default().chars().take(200).collect(),
    })
}

fn split_frontmatter(text: &str) -> (&str, &str) {
    if let Some((opening, rest)) = text.split_once('\n') {
        if opening.trim_end() == "---" {
            let mut offset = 0;
            for line in rest.split_inclusive('\n') {
                if matches!(line.trim_end(), "---" | "...") {
                    return (&rest[..offset], &rest[offset + line.len()..]);
                }
                offset += line.len();
            }
        }
    }
    ("", text)
}

impl VaultNote {
    pub(super) fn index_line(&self, path: &Path) -> String {
        format!(
            "- {} | {} | {}\n",
            self.title,
            self.description,
            path.display()
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scan_notes_and_skip_unrelated_files() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path();
        for folder in ["nested", ".obsidian", ".git", ".trash"] {
            fs::create_dir(path.join(folder)).unwrap();
            fs::write(path.join(folder).join("skill.md"), b"# Heading\nMore").unwrap();
        }
        fs::write(path.join("meta.md"), b"---\nname: 'Named skill'\ntitle: Other\ndescription: \"Short: summary\"\n---\n# Ignored").unwrap();
        fs::write(path.join("fallback.MD"), b"Description first\n\xff").unwrap();
        fs::write(path.join("notes.txt"), b"# Ignore").unwrap();
        let utf16 = "# Encoded".encode_utf16().flat_map(u16::to_le_bytes);
        fs::write(
            path.join("utf16.md"),
            [0xff, 0xfe].into_iter().chain(utf16).collect::<Vec<_>>(),
        )
        .unwrap();
        fs::write(path.join("block.md"), b"---\r\ntitle: Block\r\ndescription: >-\r\n  First line\r\n  second line\r\n---\r\nBody").unwrap();
        fs::write(
            path.join("bounded.md"),
            [
                vec![b'\n'; NOTE_BYTES as usize],
                b"# Beyond read limit".to_vec(),
            ]
            .concat(),
        )
        .unwrap();
        let result = scan(path.to_str().unwrap()).unwrap();
        assert!(!result.truncated);
        assert_eq!(
            result
                .notes
                .iter()
                .map(|note| (
                    note.path.as_str(),
                    note.title.as_str(),
                    note.description.as_str()
                ))
                .collect::<Vec<_>>(),
            [
                ("block.md", "Block", "First line second line"),
                ("bounded.md", "bounded", ""),
                ("fallback.MD", "fallback", "Description first"),
                ("meta.md", "Named skill", "Short: summary"),
                ("nested/skill.md", "Heading", "# Heading"),
                ("utf16.md", "Encoded", "# Encoded"),
            ]
        );
        assert!(walk(path, None, 2, |_, _| true).unwrap());

        let mut vault = Vault {
            path: path.to_string_lossy().into_owned(),
            label: "Notes".into(),
            selected: vec!["nested/".into()],
        };
        vault.validate().unwrap();
        let mut selected = Vec::new();
        assert!(!vault.visit_notes(|_, note| {
            selected.push(note.path);
            true
        }));
        assert_eq!(selected, ["nested/skill.md"]);
        for entry in [
            "../meta.md",
            "nested/../meta.md",
            "/meta.md",
            r"nested\skill.md",
        ] {
            vault.selected = vec![entry.into()];
            assert!(vault.validate().is_err());
        }
    }

    #[cfg(any(unix, windows))]
    #[test]
    fn scan_does_not_follow_symlinks() {
        let vault = tempfile::tempdir().unwrap();
        let external = tempfile::tempdir().unwrap();
        let note = external.path().join("external.md");
        fs::write(&note, "# Outside").unwrap();
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&note, vault.path().join("linked.md")).unwrap();
            std::os::unix::fs::symlink(external.path(), vault.path().join("linked")).unwrap();
        }
        #[cfg(windows)]
        {
            let linked = std::os::windows::fs::symlink_file(&note, vault.path().join("linked.md"));
            if linked
                .as_ref()
                .is_err_and(|error| error.raw_os_error() == Some(1314))
            {
                return;
            }
            linked.unwrap();
            std::os::windows::fs::symlink_dir(external.path(), vault.path().join("linked"))
                .unwrap();
        }
        assert!(scan(vault.path().to_str().unwrap())
            .unwrap()
            .notes
            .is_empty());
    }
}
