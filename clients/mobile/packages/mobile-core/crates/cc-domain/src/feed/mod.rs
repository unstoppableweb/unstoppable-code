mod ask_user;
pub mod rows;
mod silence;
mod turn_ends;
pub mod turns;
pub mod visual;

pub use ask_user::is_ask_user_tool;
pub use rows::{Projection, Row, ToolResult, project};
pub use silence::{ReplyContext, reply_contexts};
pub use turn_ends::end_reasons;
pub use turns::{StepCategory, TurnTimer};
pub use visual::VisualRef;

use std::collections::BTreeMap;

use crate::chat::{Message, trim};
use crate::dart::{Dv, DvMap};

#[derive(Debug, Clone)]
pub struct FeedText {
    pub additional: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Role {
    User,
    Assistant,
    System,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Status {
    Streaming,
    Complete,
    Failed,
    Cancelled,
}

#[derive(Debug, Clone, PartialEq)]
pub struct WatcherFired {
    pub kind: String,
    pub combined: Option<Vec<(String, String)>>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Attachment {
    pub id: String,
    pub filename: String,
    pub media_type: String,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Part {
    pub kind: String,
    pub tool_family: Option<String>,
    pub data: Option<DvMap>,
    pub visual: Option<VisualRef>,
}

impl Part {
    fn new(kind: &str, tool_family: Option<&str>, data: Option<DvMap>) -> Self {
        Self {
            kind: kind.to_owned(),
            tool_family: tool_family.map(str::to_owned),
            data,
            visual: None,
        }
    }
    fn field(&self, key: &str) -> &Dv {
        self.data.as_ref().map_or(&Dv::Null, |d| d.get(key))
    }
    pub fn tool_name(&self) -> Option<&str> {
        let name = self
            .field("toolName")
            .as_str()
            .or_else(|| self.field("name").as_str());
        name.filter(|n| !n.is_empty())
    }
    pub fn thinking_text(&self) -> Option<&str> {
        let text = self
            .field("text")
            .as_str()
            .or_else(|| self.field("thinking").as_str());
        text.filter(|t| !trim(t).is_empty())
    }
    pub fn tool_use_id(&self) -> Option<&str> {
        self.field("toolUseId").as_str()
    }
    pub fn tool_output(&self) -> Option<&str> {
        self.field("output")
            .as_str()
            .filter(|o| !trim(o).is_empty())
    }
    pub fn is_tool_error(&self) -> bool {
        self.field("isError").is_true()
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct Presented {
    pub uid: u64,
    pub id: String,
    pub role: Option<Role>,
    pub status: Status,
    pub text: String,
    pub watcher_fired: Option<WatcherFired>,
    pub attachments: Vec<Attachment>,
    pub occurred_at_ms: Option<i64>,
    pub continues_turn: bool,
    pub may_become_silent: bool,
    pub silenced: bool,
    pub parts: Vec<Part>,
}

impl Presented {
    pub fn is_streaming(&self) -> bool {
        self.status == Status::Streaming
    }
    pub fn has_text(&self) -> bool {
        !trim(&self.text).is_empty()
    }
    pub fn without_visuals(mut self) -> Self {
        for part in &mut self.parts {
            part.visual = None;
        }
        self
    }
    pub fn has_visual(&self) -> bool {
        self.parts
            .iter()
            .any(|p| p.visual.is_some() && p.tool_use_id().is_some_and(|id| !id.is_empty()))
    }
}

pub fn hidden(raw: &DvMap) -> bool {
    raw.get("hidden").is_true()
        || raw.get("parentBlockId").as_str().is_some()
        || raw.get("parentToolUseId").as_str().is_some()
}

fn blocks(raw: &DvMap) -> Vec<&DvMap> {
    match raw.get("blocks") {
        Dv::List(items) => items
            .iter()
            .filter_map(|b| match b {
                Dv::Map(m) => Some(m),
                _ => None,
            })
            .collect(),
        _ => Vec::new(),
    }
}

fn message_text(blocks: &[&DvMap]) -> String {
    blocks
        .iter()
        .filter(|b| b.get("type").is_str("text"))
        .filter_map(|b| b.get("text").as_str())
        .filter(|t| !t.is_empty())
        .collect::<Vec<_>>()
        .join("\n\n")
}

const RENDERED: [&str; 8] = [
    "text",
    "voice_turn",
    "thinking",
    "tool_use",
    "tool_result",
    "turn_timer",
    "file_references",
    "image",
];

fn has_reference(block: &DvMap) -> bool {
    !block.get("textRef").is_null()
        || !block.get("blocksRef").is_null()
        || !block.get("fullOutputRef").is_null()
}

fn tool_family(name: &Dv) -> Option<&'static str> {
    let name = name.as_str()?;
    if is_ask_user_tool(name) {
        return Some("ask-user");
    }
    Some(match name {
        "Read" | "ReadLines" | "read_file" => "read",
        "Edit" | "MultiEdit" | "file_change" | "apply_patch" => "edit",
        "Write" | "write_file" => "write",
        "Bash" | "PowerShell" | "command" | "exec_command" | "shell_command" => "bash",
        "Grep" | "grep" => "grep",
        "Glob" | "glob" => "glob",
        "TodoWrite" | "TaskCreate" | "TaskUpdate" | "TaskList" | "TaskGet" | "TaskStop" => "todo",
        "Agent" | "Task" | "SendMessage" | "Workflow" | "TaskOutput" => "agent",
        "Skill" => "skill",
        "EnterPlanMode" | "ExitPlanMode" => "plan",
        "WebSearch" | "WebFetch" => "web",
        _ => return None,
    })
}

fn or<'a>(a: &'a Dv, b: &'a Dv) -> &'a Dv {
    if a.is_null() { b } else { a }
}

fn map(entries: Vec<(&str, Dv)>) -> DvMap {
    let mut out = DvMap::new();
    for (key, value) in entries {
        out.insert(key.to_owned(), value);
    }
    out
}

fn parts(
    block: &DvMap,
    text: &FeedText,
    end_reasons: &BTreeMap<String, String>,
    out: &mut Vec<Part>,
) {
    let kind = block.get("type");
    match kind.as_str() {
        Some("thinking") => out.push(Part::new(
            "thinking",
            None,
            Some(map(vec![("text", block.get("text").clone())])),
        )),
        Some("tool_use") => {
            let display = match block.get("display") {
                Dv::Map(d) => d,
                _ => block,
            };
            let name = or(
                or(display.get("toolName"), block.get("toolName")),
                block.get("name"),
            );
            out.push(Part::new(
                "tool_use",
                tool_family(name),
                Some(map(vec![
                    ("toolUseId", block.get("toolUseId").clone()),
                    ("toolName", name.clone()),
                    (
                        "input",
                        or(display.get("input"), block.get("input")).clone(),
                    ),
                ])),
            ));
        }
        Some("tool_result") => out.push(Part {
            visual: VisualRef::of_tool_result(block),
            ..Part::new(
                "tool_result",
                None,
                Some(map(vec![
                    ("toolUseId", block.get("toolUseId").clone()),
                    ("output", block.get("output").clone()),
                    ("isError", Dv::Bool(block.get("isError").is_true())),
                ])),
            )
        }),
        Some("turn_timer") => {
            let mut data = DvMap::new();
            for key in [
                "turnId",
                "userMessageId",
                "spawnedBy",
                "startedAt",
                "pausedAt",
                "resumedAt",
                "accumulatedPausedDurationMs",
                "completedAt",
            ] {
                if !block.get(key).is_null() {
                    data.insert(key.into(), block.get(key).clone());
                }
            }
            if !block.get("completedAt").is_null()
                && let Some(reason) = block
                    .get("userMessageId")
                    .as_str()
                    .and_then(|owner| end_reasons.get(owner))
            {
                data.insert("endReason".into(), Dv::Str(reason.clone()));
            }
            out.push(Part::new("turn_timer", None, Some(data)));
        }
        Some("file_references") => out.push(Part::new(
            "attachment",
            None,
            Some(map(vec![("references", block.get("references").clone())])),
        )),
        Some("image") => out.push(Part::new("image", None, None)),
        Some("voice_turn") => {
            let speaker = block.get("speaker").as_str();
            let words = block.get("text").as_str().map(trim).unwrap_or_default();
            if let Some(speaker) = speaker.filter(|s| matches!(*s, "user" | "agent"))
                && !words.is_empty()
            {
                out.push(Part::new(
                    "voice_turn",
                    None,
                    Some(map(vec![
                        ("speaker", Dv::Str(speaker.to_owned())),
                        ("text", block.get("text").clone()),
                        ("occurredAt", block.get("timestamp").clone()),
                    ])),
                ));
            }
        }
        Some("text") => {}
        other => out.push(Part::new(
            other.unwrap_or("unknown"),
            None,
            Some(map(vec![("text", Dv::Str(text.additional.clone()))])),
        )),
    }
    if has_reference(block) {
        out.push(Part::new(
            "content_reference",
            None,
            Some(map(vec![("text", Dv::Str(text.additional.clone()))])),
        ));
    }
}

fn visible_text(blocks: &[&DvMap], words: &str, text: &FeedText) -> String {
    let additional = blocks.iter().any(|b| {
        !b.get("type")
            .as_str()
            .is_some_and(|t| RENDERED.contains(&t))
            || has_reference(b)
    });
    let mut out = Vec::new();
    if !words.is_empty() {
        out.push(words);
    }
    if additional {
        out.push(text.additional.as_str());
    }
    out.join("\n\n")
}

fn watcher_fired(value: &Dv) -> Option<WatcherFired> {
    let Dv::Map(value) = value else { return None };
    let kind = value.get("kind").as_str()?.to_owned();
    if !value.contains_key("combinedWatchers") {
        return Some(WatcherFired {
            kind,
            combined: None,
        });
    }
    let Dv::List(combined) = value.get("combinedWatchers") else {
        return None;
    };
    let mut entries = Vec::new();
    for entry in combined {
        let Dv::Map(entry) = entry else { return None };
        let (Some(k), Some(t)) = (entry.get("kind").as_str(), entry.get("text").as_str()) else {
            return None;
        };
        entries.push((k.to_owned(), t.to_owned()));
    }
    Some(WatcherFired {
        kind,
        combined: Some(entries),
    })
}

fn media_type(filename: &str) -> Option<&'static str> {
    let dot = filename.rfind('.')?;
    if dot == 0 || dot == filename.len() - 1 {
        return None;
    }
    Some(match filename[dot + 1..].to_lowercase().as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "pdf" => "application/pdf",
        "docx" => "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "xlsx" => "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "txt" => "text/plain",
        "md" | "markdown" => "text/markdown",
        "csv" => "text/csv",
        "html" | "htm" => "text/html",
        "json" => "application/json",
        _ => return None,
    })
}

fn attachments(raw: &DvMap) -> Vec<Attachment> {
    let Dv::List(paths) = raw.get("attachmentPaths") else {
        return Vec::new();
    };
    paths
        .iter()
        .filter_map(Dv::as_str)
        .map(|path| {
            let filename = path.rsplit(['/', '\\']).next().unwrap_or(path).to_owned();
            Attachment {
                id: path.to_owned(),
                media_type: media_type(&filename)
                    .unwrap_or("application/octet-stream")
                    .to_owned(),
                filename,
            }
        })
        .collect()
}

fn continues_turn(role: &str, blocks: &[&DvMap]) -> bool {
    let starts_false = |b: &DvMap, key: &str| match b.get(key) {
        Dv::Map(m) => matches!(m.get("startsTurn"), Dv::Bool(false)),
        _ => false,
    };
    role == "user"
        && ((!blocks.is_empty() && blocks.iter().all(|b| b.get("type").is_str("tool_result")))
            || blocks.iter().any(|b| {
                b.get("type").is_str("text")
                    && (starts_false(b, "steering") || starts_false(b, "asyncQuestionAnswer"))
            }))
}

pub fn present(
    message: &Message,
    text: &FeedText,
    end_reasons: &BTreeMap<String, String>,
    context: ReplyContext,
) -> Option<Presented> {
    let raw = &*message.raw;
    if hidden(raw) {
        return None;
    }
    let id = message.id().ok()?.to_owned();
    let role = raw.get("role").as_str().unwrap_or("system");
    let blocks = blocks(raw);
    let status = if raw.get("isStreaming").is_true() {
        Status::Streaming
    } else {
        match raw.get("status").as_str() {
            Some("streaming") => Status::Streaming,
            Some("failed") => Status::Failed,
            Some("cancelled") => Status::Cancelled,
            _ => Status::Complete,
        }
    };
    let mut out = Vec::new();
    for block in &blocks {
        parts(block, text, end_reasons, &mut out);
    }
    let words = message_text(&blocks);
    let silenced = silence::silences(raw, &words, context);
    let shown = if silenced { "" } else { words.as_str() };
    if silenced {
        out.extend(silence::part(raw, context));
    }
    Some(Presented {
        uid: message.uid,
        id,
        role: match role {
            "user" => Some(Role::User),
            "assistant" => Some(Role::Assistant),
            "system" => Some(Role::System),
            _ => None,
        },
        status,
        text: visible_text(&blocks, shown, text),
        watcher_fired: watcher_fired(raw.get("watcherFired")),
        attachments: attachments(raw),
        #[allow(clippy::cast_possible_truncation)]
        occurred_at_ms: match raw.get("timestamp") {
            Dv::Int(n) => Some(*n),
            Dv::Float(f) if f.is_finite() => Some(f.trunc() as i64),
            _ => None,
        },
        continues_turn: continues_turn(role, &blocks),
        may_become_silent: silence::may_become_silent(raw, &words, context.bot_chat),
        silenced,
        parts: out,
    })
}
