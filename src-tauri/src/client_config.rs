//! Additive, source-preserving client configuration edits.
//!
//! This module deliberately does not read or write files. Callers must provide
//! the exact input bytes, create a backup, and guard the eventual replacement.
//! Existing server names are never replaced, including names owned by the hub.

use serde_json::{Map, Value};
use std::{collections::HashSet, ops::Range};

const MAX_CONFIG_BYTES: usize = 4 * 1024 * 1024;
const MAX_JSON_DEPTH: usize = 128;

#[derive(Debug, Clone)]
pub enum ConfigFormat {
    Json { server_key: String, vscode: bool },
    Jsonc { server_key: String, vscode: bool },
    JsonComments { server_key: String, vscode: bool },
    Toml,
}

#[derive(Debug, Clone)]
pub struct MergeOutput {
    pub bytes: Vec<u8>,
    pub added: Vec<String>,
    pub unchanged: Vec<String>,
    pub conflicts: Vec<String>,
}

#[derive(Debug)]
pub struct RemovalOutput {
    pub bytes: Vec<u8>,
    pub removed: Vec<String>,
    pub retained: Vec<String>,
}

/// Read only the named MCP map, using the same strict grammar as additive edits.
pub fn server_entries(
    original: &[u8],
    format: &ConfigFormat,
) -> Result<Map<String, Value>, String> {
    if original.len() > MAX_CONFIG_BYTES {
        return Err("Client configuration exceeds the 4 MiB safety limit.".into());
    }
    let content = original
        .strip_prefix(&[0xef, 0xbb, 0xbf])
        .unwrap_or(original);
    let text = std::str::from_utf8(content).map_err(|_| "Client configuration must be UTF-8.")?;
    match format {
        ConfigFormat::Toml => {
            let document = toml_edit::ImDocument::parse(text)
                .map_err(|_| "Client TOML configuration is invalid.")?;
            match document.as_table().get("mcp_servers") {
                None => Ok(Map::new()),
                Some(item) => toml_item_json(item)
                    .and_then(|value| value.as_object().cloned())
                    .ok_or_else(|| {
                        "The existing mcp_servers section must be a supported table.".into()
                    }),
            }
        }
        ConfigFormat::Json { server_key, .. }
        | ConfigFormat::Jsonc { server_key, .. }
        | ConfigFormat::JsonComments { server_key, .. } => {
            let (comments, trailing) = json_options(format);
            let root = JsonParser::parse(text, comments, trailing)?;
            if !root.value.is_object() {
                return Err("Client configuration root must be an object.".into());
            }
            match root.value.get(server_key) {
                None => Ok(Map::new()),
                Some(value) => value
                    .as_object()
                    .cloned()
                    .ok_or_else(|| "The existing MCP server section must be an object.".into()),
            }
        }
    }
}

fn json_options(format: &ConfigFormat) -> (bool, bool) {
    match format {
        ConfigFormat::Jsonc { .. } => (true, true),
        ConfigFormat::JsonComments { .. } => (true, false),
        _ => (false, false),
    }
}

/// Remove only entries whose entire current object still matches proven ownership.
/// All edits are source spans; surviving settings are never reserialized.
pub fn remove_config(
    original: &[u8],
    format: &ConfigFormat,
    owned: &Map<String, Value>,
) -> Result<RemovalOutput, String> {
    let current = server_entries(original, format)?;
    let mut removed = Vec::new();
    let mut retained = Vec::new();
    for (name, expected) in owned {
        if !name.starts_with("xim3k-") || !expected.is_object() {
            return Err("A saved MCP ownership entry is invalid; no settings were changed.".into());
        }
        match current.get(name) {
            Some(value) if value == expected => removed.push(name.clone()),
            Some(_) => retained.push(name.clone()),
            None => (),
        }
    }
    if removed.is_empty() {
        return Ok(RemovalOutput {
            bytes: original.to_vec(),
            removed,
            retained,
        });
    }
    let (bom, content) = original
        .strip_prefix(&[0xef, 0xbb, 0xbf])
        .map_or((false, original), |bytes| (true, bytes));
    let text = std::str::from_utf8(content).map_err(|_| "Client configuration must be UTF-8.")?;
    let selected: HashSet<_> = removed.iter().map(String::as_str).collect();
    let output = match format {
        ConfigFormat::Toml => remove_toml(text, &selected)?,
        ConfigFormat::Json { server_key, .. }
        | ConfigFormat::Jsonc { server_key, .. }
        | ConfigFormat::JsonComments { server_key, .. } => {
            let (comments, trailing) = json_options(format);
            let root = JsonParser::parse(text, comments, trailing)?;
            let section = root
                .members
                .as_ref()
                .and_then(|members| members.iter().find(|member| member.key == *server_key))
                .ok_or("The MCP server section disappeared; no settings were changed.")?;
            let members = section
                .node
                .members
                .as_ref()
                .ok_or("The MCP server section is not an object.")?;
            let mut ranges = Vec::new();
            for (index, member) in members.iter().enumerate() {
                if selected.contains(member.key.as_str()) {
                    ranges.push(member.key_start..member.node.span.end);
                }
                let mut parser = JsonParser {
                    text,
                    position: member.node.span.end,
                    jsonc: comments,
                    trailing_commas: trailing,
                };
                parser.space()?;
                if parser.byte() == Some(b',') {
                    let keep = !selected.contains(member.key.as_str())
                        && (members[index + 1..]
                            .iter()
                            .any(|next| !selected.contains(next.key.as_str()))
                            || section.node.trailing_comma);
                    if !keep {
                        ranges.push(parser.position..parser.position + 1);
                    }
                }
            }
            let output = remove_ranges(text, ranges)?;
            let after = JsonParser::parse(&output, comments, trailing)?;
            let mut expected = root.value;
            for name in &removed {
                expected[server_key]
                    .as_object_mut()
                    .ok_or("Invalid MCP section.")?
                    .remove(name);
            }
            if after.value != expected {
                return Err(
                    "The disconnect edit changed another setting; no changes were applied.".into(),
                );
            }
            output
        }
    };
    let mut bytes = Vec::with_capacity(output.len() + 3);
    if bom {
        bytes.extend_from_slice(&[0xef, 0xbb, 0xbf]);
    }
    bytes.extend_from_slice(output.as_bytes());
    let after = server_entries(&bytes, format)?;
    let mut expected = current;
    for name in &removed {
        expected.remove(name);
    }
    if after != expected {
        return Err("The disconnect edit did not validate; no changes were applied.".into());
    }
    Ok(RemovalOutput {
        bytes,
        removed,
        retained,
    })
}

fn remove_ranges(text: &str, mut ranges: Vec<Range<usize>>) -> Result<String, String> {
    ranges.sort_by_key(|range| range.start);
    let mut combined: Vec<Range<usize>> = Vec::new();
    for range in ranges {
        if range.start > range.end
            || range.end > text.len()
            || !text.is_char_boundary(range.start)
            || !text.is_char_boundary(range.end)
        {
            return Err("Cannot safely locate a managed configuration entry.".into());
        }
        if let Some(last) = combined.last_mut().filter(|last| last.end >= range.start) {
            last.end = last.end.max(range.end);
        } else {
            combined.push(range);
        }
    }
    let mut result = text.to_owned();
    for range in combined.into_iter().rev() {
        result.replace_range(range, "");
    }
    Ok(result)
}

fn remove_toml(text: &str, selected: &HashSet<&str>) -> Result<String, String> {
    let document =
        toml_edit::ImDocument::parse(text).map_err(|_| "Client TOML configuration is invalid.")?;
    let section = document
        .as_table()
        .get("mcp_servers")
        .ok_or("Missing MCP server section.")?;
    let table = section
        .as_table_like()
        .ok_or("MCP server section is not a table.")?;
    let mut ranges = Vec::new();
    if section.is_inline_table() {
        let entries: Vec<_> = table.iter().collect();
        for (index, (name, item)) in entries.iter().enumerate() {
            let key = table
                .key(name)
                .and_then(toml_edit::Key::span)
                .ok_or("Cannot locate an inline MCP key.")?;
            let span = item.span().ok_or("Cannot locate an inline MCP value.")?;
            if selected.contains(name) {
                ranges.push(key.start..span.end);
            }
            let end = entries
                .get(index + 1)
                .and_then(|(name, _)| table.key(name))
                .and_then(toml_edit::Key::span)
                .map_or(
                    section.span().ok_or("Missing inline section bounds.")?.end - 1,
                    |span| span.start,
                );
            if let Some(comma) = text[span.end..end].find(',') {
                let keep = !selected.contains(name)
                    && entries[index + 1..]
                        .iter()
                        .any(|(name, _)| !selected.contains(name));
                if !keep {
                    ranges.push(span.end + comma..span.end + comma + 1);
                }
            }
        }
    } else {
        for name in selected {
            let item = table.get(name).ok_or("A managed TOML entry disappeared.")?;
            collect_toml_removal(text, table.key(name), item, &mut ranges)?;
        }
    }
    let output = remove_ranges(text, ranges)?;
    let after = toml_edit::ImDocument::parse(output.as_str())
        .map_err(|_| "The proposed TOML disconnect did not validate.")?;
    let mut expected =
        toml_verification_value(&toml_edit::Item::Table(document.as_table().clone()))
            .ok_or("Unsupported TOML value; no changes were applied.")?;
    for name in selected {
        expected["mcp_servers"]
            .as_object_mut()
            .ok_or("Invalid MCP table.")?
            .remove(*name);
    }
    // Removing the final child of an implicit parent also removes that parent.
    if expected["mcp_servers"]
        .as_object()
        .is_some_and(Map::is_empty)
        && !after.as_table().contains_key("mcp_servers")
    {
        expected.as_object_mut().unwrap().remove("mcp_servers");
    }
    let actual = toml_verification_value(&toml_edit::Item::Table(after.as_table().clone()))
        .ok_or("Unsupported TOML value; no changes were applied.")?;
    if actual != expected {
        return Err(
            "The TOML disconnect edit changed another setting; no changes were applied.".into(),
        );
    }
    Ok(output)
}

// Tagged TOML-only values are used solely for whole-document verification,
// never for matching a JSON launcher to a preexisting user's TOML entry.
fn toml_verification_value(item: &toml_edit::Item) -> Option<Value> {
    match item {
        toml_edit::Item::Table(table) => Some(Value::Object(
            table
                .iter()
                .map(|(key, item)| Some((key.to_owned(), toml_verification_value(item)?)))
                .collect::<Option<Map<_, _>>>()?,
        )),
        toml_edit::Item::ArrayOfTables(tables) => Some(Value::Array(
            tables
                .iter()
                .map(|table| toml_verification_value(&toml_edit::Item::Table(table.clone())))
                .collect::<Option<Vec<_>>>()?,
        )),
        toml_edit::Item::Value(toml_edit::Value::Datetime(value)) => {
            Some(serde_json::json!({"$toml_datetime": value.value().to_string()}))
        }
        toml_edit::Item::Value(toml_edit::Value::Array(values)) => Some(Value::Array(
            values
                .iter()
                .map(|value| toml_verification_value(&toml_edit::Item::Value(value.clone())))
                .collect::<Option<Vec<_>>>()?,
        )),
        toml_edit::Item::Value(toml_edit::Value::InlineTable(table)) => Some(Value::Object(
            table
                .iter()
                .map(|(key, value)| {
                    Some((
                        key.to_owned(),
                        toml_verification_value(&toml_edit::Item::Value(value.clone()))?,
                    ))
                })
                .collect::<Option<Map<_, _>>>()?,
        )),
        _ => toml_item_json(item),
    }
}

fn collect_toml_removal(
    text: &str,
    key: Option<&toml_edit::Key>,
    item: &toml_edit::Item,
    ranges: &mut Vec<Range<usize>>,
) -> Result<(), String> {
    if let Some(table) = item.as_table() {
        if !table.is_implicit() && !table.is_dotted() {
            ranges.push(table.span().ok_or("Cannot locate a managed TOML table.")?);
            for (_, child) in table.iter().filter(|(_, child)| child.is_table()) {
                let child_table = child.as_table().unwrap();
                if !child_table.is_implicit() && !child_table.is_dotted() {
                    collect_toml_removal(text, None, child, ranges)?;
                }
            }
        } else {
            for (name, child) in table.iter() {
                collect_toml_removal(text, table.key(name), child, ranges)?;
            }
        }
    } else {
        let key = key
            .and_then(toml_edit::Key::span)
            .ok_or("Cannot locate a managed TOML key.")?;
        let span = item.span().ok_or("Cannot locate a managed TOML value.")?;
        let start = text[..key.start].rfind('\n').map_or(0, |offset| offset + 1);
        ranges.push(start..span.end);
    }
    Ok(())
}

/// Return a proposed additive edit. An error means no proposed bytes exist.
/// Conflicting server names are skipped, never overwritten.
pub fn merge_config(
    original: &[u8],
    format: &ConfigFormat,
    servers: &Map<String, Value>,
) -> Result<MergeOutput, String> {
    if original.len() > MAX_CONFIG_BYTES {
        return Err("Client configuration exceeds the 4 MiB safety limit.".into());
    }
    for (name, server) in servers {
        if !name.starts_with("xim3k-") || name.len() <= "xim3k-".len() || !server.is_object() {
            return Err("Only named xim3k hub server objects may be added.".into());
        }
    }
    let (bom, content) = if let Some(content) = original.strip_prefix(&[0xef, 0xbb, 0xbf]) {
        (true, content)
    } else {
        (false, original)
    };
    let text = std::str::from_utf8(content)
        .map_err(|_| "Client configuration must be UTF-8; its existing encoding was preserved.")?;
    let mut result = match format {
        ConfigFormat::Json { server_key, vscode } => {
            merge_json(text, server_key, *vscode, false, false, servers)?
        }
        ConfigFormat::Jsonc { server_key, vscode } => {
            merge_json(text, server_key, *vscode, true, true, servers)?
        }
        ConfigFormat::JsonComments { server_key, vscode } => {
            merge_json(text, server_key, *vscode, true, false, servers)?
        }
        ConfigFormat::Toml => merge_toml(text, servers)?,
    };
    if bom {
        let mut bytes = Vec::with_capacity(result.bytes.len() + 3);
        bytes.extend_from_slice(&[0xef, 0xbb, 0xbf]);
        bytes.extend_from_slice(&result.bytes);
        result.bytes = bytes;
    }
    if result.bytes.len() > MAX_CONFIG_BYTES {
        return Err("The proposed client configuration exceeds the 4 MiB safety limit.".into());
    }
    Ok(result)
}

fn newline(text: &str) -> &'static str {
    match text.find('\n') {
        Some(index) if index > 0 && text.as_bytes()[index - 1] == b'\r' => "\r\n",
        _ => "\n",
    }
}

fn merge_json(
    original: &str,
    server_key: &str,
    vscode: bool,
    jsonc: bool,
    trailing_commas: bool,
    servers: &Map<String, Value>,
) -> Result<MergeOutput, String> {
    let text = original;
    let root = JsonParser::parse(text, jsonc, trailing_commas)?;
    let members = root
        .members
        .as_ref()
        .ok_or("Client configuration root must be an object.")?;
    let section = members.iter().find(|member| member.key == server_key);
    let empty = Map::new();
    let existing = match section {
        Some(_) => root
            .value
            .get(server_key)
            .ok_or("The existing MCP server section is unavailable.")?
            .as_object()
            .ok_or("The existing MCP server section must be an object; it was preserved.")?,
        None => &empty,
    };
    let mut added = Vec::new();
    let mut unchanged = Vec::new();
    let mut conflicts = Vec::new();
    let mut missing = Map::new();
    for (name, server) in servers {
        let mut server = server.clone();
        if vscode {
            server["type"] = Value::String("stdio".into());
        }
        match existing.get(name) {
            Some(value) if value == &server => unchanged.push(name.clone()),
            Some(_) => conflicts.push(name.clone()),
            None => {
                added.push(name.clone());
                missing.insert(name.clone(), server);
            }
        }
    }
    let output = if missing.is_empty() {
        original.to_string()
    } else if let Some(section) = section {
        append_json_members(text, &section.node, &missing)?
    } else {
        let mut property = Map::new();
        property.insert(server_key.to_string(), Value::Object(missing));
        append_json_members(text, &root, &property)?
    };
    JsonParser::parse(&output, jsonc, trailing_commas)?;
    Ok(MergeOutput {
        bytes: output.into_bytes(),
        added,
        unchanged,
        conflicts,
    })
}

fn line_indent(text: &str, offset: usize) -> &str {
    let start = text[..offset].rfind('\n').map_or(0, |i| i + 1);
    let line = &text[start..offset];
    let len = line
        .bytes()
        .take_while(|c| matches!(c, b' ' | b'\t'))
        .count();
    &line[..len]
}

fn indent_unit(text: &str) -> &str {
    for line in text.lines() {
        let count = line
            .bytes()
            .take_while(|c| matches!(c, b' ' | b'\t'))
            .count();
        if count != 0 && !line[count..].trim().is_empty() {
            return &line[..count];
        }
    }
    "  "
}

fn append_json_members(
    text: &str,
    object: &JsonNode,
    additions: &Map<String, Value>,
) -> Result<String, String> {
    let members = object
        .members
        .as_ref()
        .ok_or("Cannot add MCP entries to a non-object section.")?;
    let close = object.span.end - 1;
    let parent_indent = line_indent(text, object.span.start);
    let member_indent = members
        .first()
        .map(|m| line_indent(text, m.key_start))
        .filter(|indent| indent.len() > parent_indent.len())
        .map(str::to_string)
        .unwrap_or_else(|| format!("{parent_indent}{}", indent_unit(text)));
    let eol = newline(text);
    let mut rendered = Vec::new();
    for (key, value) in additions {
        let encoded = serde_json::to_string_pretty(value).map_err(|e| e.to_string())?;
        let mut lines = encoded.split('\n');
        let first = lines.next().unwrap_or_default();
        let mut property = format!(
            "{member_indent}{}: {first}",
            serde_json::to_string(key).map_err(|e| e.to_string())?
        );
        for line in lines {
            property.push_str(eol);
            property.push_str(&member_indent);
            property.push_str(line);
        }
        rendered.push(property);
    }
    let mut edits = Vec::new();
    if let Some(last) = members.last() {
        if !object.trailing_comma {
            // The comma belongs before any original line/block comment.
            edits.push((last.node.span.end, ",".to_string()));
        }
    }
    let close_line = text[..close].rfind('\n').map_or(0, |i| i + 1);
    let close_has_own_line = close_line > object.span.start
        && text[close_line..close]
            .bytes()
            .all(|c| matches!(c, b' ' | b'\t' | b'\r'));
    let properties = rendered.join(&format!(",{eol}"));
    let insertion = if close_has_own_line {
        (close_line, format!("{properties}{eol}"))
    } else {
        (close, format!("{eol}{properties}{eol}{parent_indent}"))
    };
    edits.push(insertion);
    edits.sort_by_key(|(offset, _)| *offset);
    let mut result = text.to_string();
    for (offset, addition) in edits.into_iter().rev() {
        result.insert_str(offset, &addition);
    }
    Ok(result)
}

#[derive(Debug)]
struct JsonMember {
    key: String,
    key_start: usize,
    node: JsonNode,
}

#[derive(Debug)]
struct JsonNode {
    value: Value,
    span: Range<usize>,
    members: Option<Vec<JsonMember>>,
    trailing_comma: bool,
}

/// A bounded JSON/JSONC grammar parser retaining source ranges and rejecting
/// duplicate keys before serde_json's normal last-key-wins behavior can occur.
struct JsonParser<'a> {
    text: &'a str,
    position: usize,
    jsonc: bool,
    trailing_commas: bool,
}

impl<'a> JsonParser<'a> {
    fn parse(text: &'a str, jsonc: bool, trailing_commas: bool) -> Result<JsonNode, String> {
        let mut parser = Self {
            text,
            position: 0,
            jsonc,
            trailing_commas,
        };
        parser.space()?;
        let node = parser.node(0)?;
        parser.space()?;
        if parser.position != text.len() {
            return parser.error("Unexpected content after the root value");
        }
        Ok(node)
    }

    fn error<T>(&self, message: &str) -> Result<T, String> {
        Err(format!(
            "Client configuration is invalid at byte {}: {message}. No existing settings were changed.",
            self.position
        ))
    }

    fn byte(&self) -> Option<u8> {
        self.text.as_bytes().get(self.position).copied()
    }

    fn space(&mut self) -> Result<(), String> {
        loop {
            match self.byte() {
                Some(b' ' | b'\r' | b'\n' | b'\t') => self.position += 1,
                Some(b'/') if self.jsonc => match self.text.as_bytes().get(self.position + 1) {
                    Some(b'/') => {
                        self.position += 2;
                        while !matches!(self.byte(), None | Some(b'\r' | b'\n')) {
                            self.position += 1;
                        }
                    }
                    Some(b'*') => {
                        self.position += 2;
                        let Some(end) = self.text[self.position..].find("*/") else {
                            return self.error("Unterminated block comment");
                        };
                        self.position += end + 2;
                    }
                    _ => return self.error("Invalid comment"),
                },
                _ => break,
            }
        }
        Ok(())
    }

    fn string(&mut self) -> Result<String, String> {
        let start = self.position;
        if self.byte() != Some(b'"') {
            return self.error("Expected a quoted property name");
        }
        self.position += 1;
        loop {
            match self.byte() {
                Some(b'"') => {
                    self.position += 1;
                    return serde_json::from_str(&self.text[start..self.position])
                        .map_err(|_| "Client configuration contains an invalid JSON string; no settings were changed.".into());
                }
                Some(b'\\') => {
                    self.position += 1;
                    if self.byte().is_none() {
                        return self.error("Unterminated escape sequence");
                    }
                    self.position += 1;
                }
                Some(c) if c < 0x20 => return self.error("Unescaped control character in string"),
                Some(_) => self.position += 1,
                None => return self.error("Unterminated string"),
            }
        }
    }

    fn node(&mut self, depth: usize) -> Result<JsonNode, String> {
        if depth >= MAX_JSON_DEPTH {
            return self.error("JSON nesting exceeds the safety limit");
        }
        self.space()?;
        let start = self.position;
        let mut members = None;
        let mut trailing_comma = false;
        let value = match self.byte() {
            Some(b'{') => {
                self.position += 1;
                self.space()?;
                let mut seen = HashSet::new();
                let mut map = Map::new();
                let mut properties = Vec::new();
                while self.byte() != Some(b'}') {
                    let key_start = self.position;
                    let key = self.string()?;
                    if !seen.insert(key.clone()) {
                        // Do not echo property names: configurations can contain secrets.
                        return self.error("Duplicate object property");
                    }
                    self.space()?;
                    if self.byte() != Some(b':') {
                        return self.error("Expected a colon after the property name");
                    }
                    self.position += 1;
                    let mut node = self.node(depth + 1)?;
                    // Ranges retain no duplicate copies of nested config values.
                    // This bounds memory even for a deeply nested large file.
                    map.insert(key.clone(), node.value.take());
                    properties.push(JsonMember {
                        key,
                        key_start,
                        node,
                    });
                    self.space()?;
                    match self.byte() {
                        Some(b',') => {
                            self.position += 1;
                            self.space()?;
                            if self.byte() == Some(b'}') {
                                if !self.trailing_commas {
                                    return self
                                        .error("Trailing commas are not accepted by this client");
                                }
                                trailing_comma = true;
                            }
                        }
                        Some(b'}') => break,
                        _ => return self.error("Expected a comma or closing brace"),
                    }
                }
                self.position += 1;
                members = Some(properties);
                Value::Object(map)
            }
            Some(b'[') => {
                self.position += 1;
                self.space()?;
                let mut values = Vec::new();
                while self.byte() != Some(b']') {
                    values.push(self.node(depth + 1)?.value);
                    self.space()?;
                    match self.byte() {
                        Some(b',') => {
                            self.position += 1;
                            self.space()?;
                            if self.byte() == Some(b']') && !self.trailing_commas {
                                return self
                                    .error("Trailing commas are not accepted by this client");
                            }
                        }
                        Some(b']') => break,
                        _ => return self.error("Expected a comma or closing bracket"),
                    }
                }
                self.position += 1;
                Value::Array(values)
            }
            Some(b'"') => Value::String(self.string()?),
            Some(b't' | b'f' | b'n' | b'-' | b'0'..=b'9') => {
                while matches!(
                    self.byte(),
                    Some(b'a'..=b'z' | b'A'..=b'Z' | b'0'..=b'9' | b'-' | b'+' | b'.')
                ) {
                    self.position += 1;
                }
                serde_json::from_str(&self.text[start..self.position])
                    .map_err(|_| "Client configuration contains an invalid JSON literal; no settings were changed.".to_string())?
            }
            _ => return self.error("Expected a JSON value"),
        };
        Ok(JsonNode {
            value,
            span: start..self.position,
            members,
            trailing_comma,
        })
    }
}

fn merge_toml(original: &str, servers: &Map<String, Value>) -> Result<MergeOutput, String> {
    let document = toml_edit::ImDocument::parse(original)
        .map_err(|_| "Client TOML configuration is invalid or contains duplicate keys; no settings were changed.".to_string())?;
    let existing = document.as_table().get("mcp_servers");
    if existing.is_some_and(|section| !section.is_table_like()) {
        return Err("The existing mcp_servers section must be a table; it was preserved.".into());
    }
    let mut added = Vec::new();
    let mut unchanged = Vec::new();
    let mut conflicts = Vec::new();
    let mut missing = Map::new();
    for (name, server) in servers {
        let current = existing
            .and_then(toml_edit::Item::as_table_like)
            .and_then(|table| table.get(name));
        match current {
            Some(item) if toml_item_json(item).as_ref() == Some(server) => {
                unchanged.push(name.clone())
            }
            Some(_) => conflicts.push(name.clone()),
            None => {
                added.push(name.clone());
                missing.insert(name.clone(), server.clone());
            }
        }
    }
    let output = if missing.is_empty() {
        original.to_string()
    } else if let Some(inline) = existing.and_then(toml_edit::Item::as_inline_table) {
        let span = inline
            .span()
            .ok_or("Cannot determine the original inline table bounds.")?;
        if original.as_bytes().get(span.start) != Some(&b'{')
            || original.as_bytes().get(span.end - 1) != Some(&b'}')
        {
            return Err("Cannot safely edit the original inline table; it was preserved.".into());
        }
        let mut properties = Vec::new();
        for (name, server) in &missing {
            properties.push(format!(
                "{} = {}",
                toml_edit::Key::new(name.as_str()),
                json_toml_value(server)?
            ));
        }
        let separator = if inline.is_empty() { " " } else { ", " };
        let mut output = original.to_string();
        output.insert_str(
            span.end - 1,
            &format!("{separator}{} ", properties.join(", ")),
        );
        output
    } else {
        let eol = newline(original);
        let mut output = original.to_string();
        if !output.is_empty() && !output.ends_with('\n') {
            output.push_str(eol);
        }
        for (name, server) in &missing {
            if !output.is_empty() {
                output.push_str(eol);
            }
            output.push_str(&format!(
                "[mcp_servers.{}]{eol}",
                toml_edit::Key::new(name.as_str())
            ));
            for (key, value) in server.as_object().ok_or("Expected a server object.")? {
                output.push_str(&format!(
                    "{} = {}{eol}",
                    toml_edit::Key::new(key.as_str()),
                    json_toml_value(value)?
                ));
            }
        }
        output
    };
    toml_edit::ImDocument::parse(output.as_str()).map_err(|_| {
        "The proposed TOML addition did not validate; no settings were changed.".to_string()
    })?;
    Ok(MergeOutput {
        bytes: output.into_bytes(),
        added,
        unchanged,
        conflicts,
    })
}

fn json_toml_value(value: &Value) -> Result<toml_edit::Value, String> {
    Ok(match value {
        Value::String(value) => toml_edit::Value::from(value.as_str()),
        Value::Bool(value) => toml_edit::Value::from(*value),
        Value::Number(value) => {
            if let Some(value) = value.as_i64() {
                toml_edit::Value::from(value)
            } else if value.is_u64() {
                return Err("The server integer exceeds TOML's signed 64-bit range.".into());
            } else if let Some(value) = value.as_f64() {
                toml_edit::Value::from(value)
            } else {
                return Err("The server configuration contains an unsupported TOML number.".into());
            }
        }
        Value::Array(values) => {
            let mut array = toml_edit::Array::new();
            for value in values {
                array.push(json_toml_value(value)?);
            }
            toml_edit::Value::Array(array)
        }
        Value::Object(values) => {
            let mut table = toml_edit::InlineTable::new();
            for (key, value) in values {
                table.insert(key.as_str(), json_toml_value(value)?);
            }
            toml_edit::Value::InlineTable(table)
        }
        Value::Null => return Err("TOML server settings cannot contain null values.".into()),
    })
}

fn toml_item_json(item: &toml_edit::Item) -> Option<Value> {
    match item {
        toml_edit::Item::None => None,
        toml_edit::Item::Value(value) => toml_value_json(value),
        toml_edit::Item::Table(table) => {
            let mut result = Map::new();
            for (key, value) in table.iter() {
                result.insert(key.to_string(), toml_item_json(value)?);
            }
            Some(Value::Object(result))
        }
        toml_edit::Item::ArrayOfTables(_) => None,
    }
}

fn toml_value_json(value: &toml_edit::Value) -> Option<Value> {
    Some(match value {
        toml_edit::Value::String(value) => Value::String(value.value().clone()),
        toml_edit::Value::Integer(value) => Value::Number((*value.value()).into()),
        toml_edit::Value::Float(value) => {
            Value::Number(serde_json::Number::from_f64(*value.value())?)
        }
        toml_edit::Value::Boolean(value) => Value::Bool(*value.value()),
        toml_edit::Value::Array(values) => Value::Array(
            values
                .iter()
                .map(toml_value_json)
                .collect::<Option<Vec<_>>>()?,
        ),
        toml_edit::Value::InlineTable(table) => {
            let mut result = Map::new();
            for (key, value) in table.iter() {
                result.insert(key.to_string(), toml_value_json(value)?);
            }
            Value::Object(result)
        }
        toml_edit::Value::Datetime(_) => return None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn servers() -> Map<String, Value> {
        json!({"xim3k-reddit":{"command":"C:\\Program Files\\xim3k hub\\xim3k-hub.exe","args":["--mcp","reddit"],"env":{"XIM3K_HUB_DATA_DIR":"C:\\Users\\Zoë\\hub"}}})
            .as_object().unwrap().clone()
    }

    fn json_format() -> ConfigFormat {
        ConfigFormat::Json {
            server_key: "mcpServers".into(),
            vscode: false,
        }
    }

    fn jsonc_format() -> ConfigFormat {
        ConfigFormat::Jsonc {
            server_key: "servers".into(),
            vscode: true,
        }
    }

    #[test]
    fn disconnect_json_preserves_every_unmanaged_value_and_comment() {
        for (format, text) in [
            (json_format(), "{\"theme\":\"keep\",\"mcpServers\":{\"a\":{},\"xim3k-a\":{\"command\":\"hub\"},\"b\":{},\"xim3k-b\":{\"command\":\"hub\"}}}"),
            (ConfigFormat::Jsonc { server_key: "mcpServers".into(), vscode: false }, "{\r\n // root\r\n \"mcpServers\":{\"xim3k-a\":{\"command\":\"hub\"}, /* retain comment */ \"b\":{},\"xim3k-b\":{\"command\":\"hub\"},},\r\n \"secret\": \"untouched\",\r\n}"),
        ] {
            let owned: Map<_, _> = json!({"xim3k-a":{"command":"hub"}, "xim3k-b":{"command":"hub"}}).as_object().unwrap().clone();
            let output = remove_config(text.as_bytes(), &format, &owned).unwrap();
            assert_eq!(output.removed, ["xim3k-a", "xim3k-b"]);
            assert!(output.retained.is_empty());
            let after = String::from_utf8(output.bytes).unwrap();
            assert!(after.contains("\"b\":{}"));
            if text.contains("retain comment") { assert!(after.contains("/* retain comment */")); assert!(after.contains("\"secret\": \"untouched\"")); }
        }
        for text in [
            "{\"mcpServers\":{\"xim3k-reddit\":{\"command\":\"mine\"}}}",
            "{\"mcpServers\":{}}",
        ] {
            let output = remove_config(text.as_bytes(), &json_format(), &servers()).unwrap();
            assert_eq!(output.bytes, text.as_bytes());
            assert!(output.removed.is_empty());
        }
    }

    #[test]
    fn disconnect_json_all_comma_positions_bom_and_duplicate_rejection() {
        let owned: Map<_, _> = json!({"xim3k-a":{"command":"hub"}})
            .as_object()
            .unwrap()
            .clone();
        for body in [
            "\"xim3k-a\":{\"command\":\"hub\"}",
            "\"xim3k-a\":{\"command\":\"hub\"},\"other\":{}",
            "\"other\":{},\"xim3k-a\":{\"command\":\"hub\"}",
            "\"a\":{},\"xim3k-a\":{\"command\":\"hub\"},\"b\":{}",
        ] {
            let text = format!("\u{feff}{{\"mcpServers\":{{{body}}}}}");
            let output = remove_config(text.as_bytes(), &json_format(), &owned).unwrap();
            assert!(output.bytes.starts_with(&[0xef, 0xbb, 0xbf]));
            assert!(server_entries(&output.bytes, &json_format())
                .unwrap()
                .get("xim3k-a")
                .is_none());
        }
        assert!(remove_config(
            b"{\"mcpServers\":{},\"mcpServers\":{}}",
            &json_format(),
            &owned
        )
        .is_err());
    }

    #[test]
    fn disconnect_toml_tables_inline_and_dotted_entries_keep_unrelated_bytes() {
        let owned: Map<_, _> =
            json!({"xim3k-a":{"command":"hub","args":["--mcp","a"],"env":{"TOKEN":"managed"}}})
                .as_object()
                .unwrap()
                .clone();
        for text in [
            "# keep\r\nmodel = 'custom' # untouched\r\n[mcp_servers.'xim3k-a']\r\ncommand='hub'\r\nargs=['--mcp','a']\r\n[mcp_servers.'xim3k-a'.env]\r\nTOKEN='managed'\r\n[projects.'C:\\work']\r\ntrust_level='trusted'\r\n",
            "# keep\nmodel = 'custom' # untouched\nmcp_servers = { 'xim3k-a' = {command='hub',args=['--mcp','a'],env={TOKEN='managed'}}, personal={command='keep'} }\n",
            "# keep\nmodel = 'custom' # untouched\nmcp_servers.'xim3k-a'.command='hub'\nmcp_servers.'xim3k-a'.args=['--mcp','a']\nmcp_servers.'xim3k-a'.env.TOKEN='managed'\nmcp_servers.personal.command='keep'\n",
            "# keep\nmodel = 'custom' # untouched\n[mcp_servers]\n'xim3k-a'={command='hub',args=['--mcp','a'],env={TOKEN='managed'}}\npersonal={command='keep'}\n",
        ] {
            let output = remove_config(text.as_bytes(), &ConfigFormat::Toml, &owned).unwrap();
            assert_eq!(output.removed, ["xim3k-a"]);
            let after = String::from_utf8(output.bytes).unwrap();
            assert!(after.contains("model = 'custom' # untouched"));
            assert!(!after.contains("managed"));
            if text.contains("trust_level='trusted'") { assert!(after.contains("[projects.'C:\\work']\r\ntrust_level='trusted'\r\n")); }
            else { assert!(after.contains("command='keep'")); }
        }
        let text = "last_checked=2026-12-07T01:02:03Z # keep date\n[[projects]]\nname='keep-array'\n[mcp_servers.'xim3k-a']\ncommand='hub'\nargs=['--mcp','a']\nenv={TOKEN='managed'}\n";
        let output = remove_config(text.as_bytes(), &ConfigFormat::Toml, &owned).unwrap();
        assert!(String::from_utf8(output.bytes).unwrap().starts_with(
            "last_checked=2026-12-07T01:02:03Z # keep date\n[[projects]]\nname='keep-array'"
        ));
    }

    #[test]
    fn json_preserves_existing_sections_and_strings_exactly() {
        let original = br#"{"theme":"dark","mcpServers":{"my-own-server":{"command":"node","args":["{looks like syntax}","escaped\"quote"]}},"secret":"unchanged"}"#;
        let output = merge_config(original, &json_format(), &servers()).unwrap();
        assert_eq!(output.added, ["xim3k-reddit"]);
        let value: Value = serde_json::from_slice(&output.bytes).unwrap();
        let before: Value = serde_json::from_slice(original).unwrap();
        assert_eq!(value["theme"], before["theme"]);
        assert_eq!(value["secret"], before["secret"]);
        assert_eq!(
            value["mcpServers"]["my-own-server"],
            before["mcpServers"]["my-own-server"]
        );
        assert!(String::from_utf8(output.bytes).unwrap().contains(
            r#""my-own-server":{"command":"node","args":["{looks like syntax}","escaped\"quote"]}"#
        ));
    }

    #[test]
    fn jsonc_preserves_comments_crlf_and_trailing_commas() {
        let original = b"{\r\n  // root comment\r\n  \"inputs\": [],\r\n  \"servers\": {\r\n    \"old\": { \"command\": \"node\", }, // keep this\r\n  },\r\n}\r\n";
        let output = merge_config(original, &jsonc_format(), &servers()).unwrap();
        let text = String::from_utf8(output.bytes).unwrap();
        assert!(text.contains("\"old\": { \"command\": \"node\", }, // keep this\r\n"));
        assert!(text.contains("// root comment\r\n"));
        assert!(!text.replace("\r\n", "").contains('\n'));
        let parsed = JsonParser::parse(&text, true, true).unwrap();
        assert_eq!(parsed.value["servers"]["xim3k-reddit"]["type"], "stdio");
        assert_eq!(parsed.value["inputs"], json!([]));
    }

    #[test]
    fn jsonc_inserts_comma_before_an_original_line_comment() {
        let original = b"{\n \"servers\": {\n  \"old\": {} // preserve my comma position\n }\n}";
        let output = merge_config(original, &jsonc_format(), &servers()).unwrap();
        let text = String::from_utf8(output.bytes).unwrap();
        assert!(text.contains("\"old\": {}, // preserve my comma position"));
        JsonParser::parse(&text, true, true).unwrap();
    }

    #[test]
    fn json_adds_missing_map_and_preserves_utf8_bom() {
        let original = b"\xef\xbb\xbf{ \"language\": \"pl\" }";
        let output = merge_config(original, &json_format(), &servers()).unwrap();
        assert!(output.bytes.starts_with(b"\xef\xbb\xbf"));
        let value: Value = serde_json::from_slice(&output.bytes[3..]).unwrap();
        assert_eq!(value["language"], "pl");
        assert!(value["mcpServers"]["xim3k-reddit"].is_object());
    }

    #[test]
    fn json_is_idempotent_and_returns_identical_bytes() {
        let first = merge_config(b"{}", &json_format(), &servers()).unwrap();
        let second = merge_config(&first.bytes, &json_format(), &servers()).unwrap();
        assert_eq!(second.bytes, first.bytes);
        assert!(second.added.is_empty());
        assert_eq!(second.unchanged, ["xim3k-reddit"]);
    }

    #[test]
    fn json_collision_is_preserved_without_partial_overwrite() {
        let original = br#"{"mcpServers":{"xim3k-reddit":{"command":"my-own-wrapper","env":{"TOKEN":"private"}}}}"#;
        let output = merge_config(original, &json_format(), &servers()).unwrap();
        assert_eq!(output.bytes, original);
        assert_eq!(output.conflicts, ["xim3k-reddit"]);
        assert!(output.added.is_empty());
    }

    #[test]
    fn malformed_or_duplicate_json_is_refused_at_every_depth() {
        for text in [
            r#"{"mcpServers":{},"mcpServers":{}}"#,
            r#"{"other":{"secret":1,"secret":2}}"#,
            r#"{"other":[{"a":1,"\u0061":2}]}"#,
            r#"{"mcpServers":null}"#,
            r#"{"mcpServers":[]}"#,
            r#"{"mcpServers":{}} trailing"#,
            r#"{"mcpServers":{},}"#,
            r#"{/* comment */}"#,
            r#"{"key":"\uD800"}"#,
            r#"{"key":01}"#,
            r#"{"key":truefalse}"#,
            r#"{"key":"unclosed}"#,
            "[]",
            "null",
            "",
            " ",
        ] {
            assert!(
                merge_config(text.as_bytes(), &json_format(), &servers()).is_err(),
                "{text}"
            );
        }
        assert!(merge_config(&[0xff, 0xfe, 0x7b, 0], &json_format(), &servers()).is_err());
    }

    #[test]
    fn jsonc_malformed_comments_or_syntax_are_refused() {
        for text in [
            "{/* unterminated",
            "{\"servers\":{,,}}",
            "{\"servers\":{\"a\":1,,}}",
            "{\"servers\":{\"a\":1}/*}",
            "{\"servers\":{\"a\":1 \"b\":2}}",
        ] {
            assert!(
                merge_config(text.as_bytes(), &jsonc_format(), &servers()).is_err(),
                "{text}"
            );
        }
    }

    #[test]
    fn json_depth_is_bounded() {
        let value = format!("{{\"nested\":{}0{}}}", "[".repeat(140), "]".repeat(140));
        assert!(merge_config(value.as_bytes(), &json_format(), &servers()).is_err());
    }

    #[test]
    fn comments_only_client_rejects_trailing_commas_at_every_depth() {
        let format = ConfigFormat::JsonComments {
            server_key: "mcpServers".into(),
            vscode: false,
        };
        for input in [
            b"{\"mcpServers\":{},}".as_slice(),
            b"{\"nested\":[1,]}",
            b"{\"nested\":{\"a\":1,}}",
            b"",
        ] {
            assert!(merge_config(input, &format, &servers()).is_err());
        }
        let original = b"{\n// keep Gemini comment\n\"mcpServers\":{}\n}";
        let output = merge_config(original, &format, &servers()).unwrap();
        assert!(String::from_utf8_lossy(&output.bytes).contains("// keep Gemini comment"));
    }

    #[test]
    fn toml_appends_without_reserializing_any_original_byte() {
        let original = b"# keep exact layout\r\nmodel = 'custom-model' # and this\r\n[mcp_servers.original]\r\ncommand='my-wrapper'\r\nargs = ['x']\r\n[projects.'C:\\work']\r\ntrust_level = 'trusted'";
        let output = merge_config(original, &ConfigFormat::Toml, &servers()).unwrap();
        assert!(output.bytes.starts_with(original));
        let text = String::from_utf8(output.bytes).unwrap();
        assert!(!text.replace("\r\n", "").contains('\n'));
        let parsed = toml_edit::ImDocument::parse(text.as_str()).unwrap();
        assert_eq!(parsed["model"].as_str(), Some("custom-model"));
        assert_eq!(
            toml_item_json(&parsed["mcp_servers"]["xim3k-reddit"]),
            Some(servers()["xim3k-reddit"].clone())
        );
    }

    #[test]
    fn toml_inline_map_is_surgically_extended() {
        let original = "# inline\nmcp_servers = { existing = { command = 'keep', args = ['1'] } } # tail\nmodel='untouched'\n";
        let output = merge_config(original.as_bytes(), &ConfigFormat::Toml, &servers()).unwrap();
        let text = String::from_utf8(output.bytes).unwrap();
        assert!(text.starts_with(
            "# inline\nmcp_servers = { existing = { command = 'keep', args = ['1'] } "
        ));
        assert!(text.ends_with("} # tail\nmodel='untouched'\n"));
        let parsed = toml_edit::ImDocument::parse(text.as_str()).unwrap();
        assert_eq!(
            parsed["mcp_servers"]["existing"]["command"].as_str(),
            Some("keep")
        );
        assert!(parsed["mcp_servers"]["xim3k-reddit"].is_inline_table());
    }

    #[test]
    fn toml_is_idempotent_and_preserves_conflicts() {
        let first = merge_config(b"", &ConfigFormat::Toml, &servers()).unwrap();
        let second = merge_config(&first.bytes, &ConfigFormat::Toml, &servers()).unwrap();
        assert_eq!(first.bytes, second.bytes);
        assert_eq!(second.unchanged, ["xim3k-reddit"]);
        let original = b"[mcp_servers.xim3k-reddit]\ncommand = 'custom'\n";
        let output = merge_config(original, &ConfigFormat::Toml, &servers()).unwrap();
        assert_eq!(output.bytes, original);
        assert_eq!(output.conflicts, ["xim3k-reddit"]);
    }

    #[test]
    fn toml_duplicates_and_non_table_map_are_refused() {
        for text in [
            "mcp_servers=1",
            "mcp_servers=[]",
            "mcp_servers='keep'",
            "model='first'\nmodel='second'\n",
            "[other]\nsecret=1\nsecret=2\n",
            "mcp_servers={a={command='1'},a={command='2'}}",
            "[mcp_servers]\na=1\n[mcp_servers]\nb=2",
            "not valid toml",
        ] {
            assert!(
                merge_config(text.as_bytes(), &ConfigFormat::Toml, &servers()).is_err(),
                "{text}"
            );
        }
    }

    #[test]
    fn mixed_collision_and_addition_never_replaces_existing_value() {
        let mut desired = servers();
        desired.insert(
            "xim3k-other".into(),
            json!({"command":"hub","args":["--mcp","other"]}),
        );
        for (original, format) in [
            (
                "{\"mcpServers\":{\"xim3k-reddit\":{\"command\":\"mine\"}}}",
                json_format(),
            ),
            (
                "[mcp_servers.xim3k-reddit]\ncommand='mine'\n",
                ConfigFormat::Toml,
            ),
        ] {
            let output = merge_config(original.as_bytes(), &format, &desired).unwrap();
            assert_eq!(output.conflicts, ["xim3k-reddit"]);
            assert_eq!(output.added, ["xim3k-other"]);
            assert!(String::from_utf8(output.bytes).unwrap().contains("mine"));
        }
    }

    #[test]
    fn toml_escaping_and_numeric_limits_do_not_corrupt_settings() {
        let desired = json!({"xim3k-edge":{"command":"C:\\path\\quote\"\\hub.exe", "args":["line\nnext", "emoji 🦀", "}"]}})
            .as_object().unwrap().clone();
        let output = merge_config(b"mcp_servers = {}\n", &ConfigFormat::Toml, &desired).unwrap();
        let text = String::from_utf8(output.bytes).unwrap();
        let parsed = toml_edit::ImDocument::parse(text.as_str()).unwrap();
        assert_eq!(
            toml_item_json(&parsed["mcp_servers"]["xim3k-edge"]),
            Some(desired["xim3k-edge"].clone())
        );
        let too_large = json!({"xim3k-edge":{"command":"hub","number":u64::MAX}})
            .as_object()
            .unwrap()
            .clone();
        assert!(merge_config(b"", &ConfigFormat::Toml, &too_large).is_err());
    }
}
