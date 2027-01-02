use super::{Part, Presented, Role, Status, silence, wakes};
use crate::dart::Dv;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Turn {
    pub user: Option<usize>,
    pub assistant: Vec<usize>,
    pub final_at: Option<usize>,
    pub kept: Vec<usize>,
}

impl Turn {
    fn is_final(&self, at: usize) -> bool {
        Some(at) == self.final_at || self.kept.contains(&at)
    }
    pub fn intermediate(&self) -> Vec<usize> {
        self.assistant
            .iter()
            .enumerate()
            .filter(|(i, _)| !self.is_final(*i))
            .map(|(_, m)| *m)
            .collect()
    }
    pub fn finals(&self) -> Vec<usize> {
        self.assistant
            .iter()
            .enumerate()
            .filter(|(i, _)| self.is_final(*i))
            .map(|(_, m)| *m)
            .collect()
    }
    pub fn ordered(&self) -> Vec<usize> {
        let mut out: Vec<usize> = self.user.into_iter().collect();
        out.extend(self.intermediate());
        out.extend(self.finals());
        out
    }
    pub fn first(&self) -> usize {
        self.user.unwrap_or_else(|| self.assistant[0])
    }
    pub fn key<'a>(&self, messages: &'a [&Presented]) -> &'a str {
        let anchor = self
            .user
            .or_else(|| self.intermediate().first().copied())
            .or_else(|| self.finals().first().copied());
        anchor.map_or("", |i| messages[i].id.as_str())
    }
}

pub fn group(messages: &[&Presented]) -> Vec<Turn> {
    let mut turns = Vec::new();
    let mut user: Option<usize> = None;
    let mut assistant: Option<Vec<usize>> = None;
    let flush = |turns: &mut Vec<Turn>,
                 user: &mut Option<usize>,
                 assistant: &mut Option<Vec<usize>>| {
        let Some(rows) = assistant.take() else {
            return;
        };
        let final_at = rows
            .iter()
            .rposition(|&i| messages[i].has_text() || silence::is_silent(messages[i]));
        let kept_from = |closing: usize| {
            rows.iter()
                .enumerate()
                .filter(|&(at, &i)| {
                    let message = messages[i];
                    is_voice_turn(message)
                        || message.has("notice")
                        || (at >= closing && message.has("image"))
                })
                .map(|(at, _)| at)
                .collect()
        };
        let mut turn = Turn {
            user: user.take(),
            kept: kept_from(closing_run(messages, &rows)),
            assistant: rows.clone(),
            final_at,
        };
        let folded: Vec<&Presented> = turn.intermediate().iter().map(|&i| messages[i]).collect();
        if summarize(&folded).is_empty() {
            turn.kept = kept_from(0);
        }
        turns.push(turn);
    };
    for (i, message) in messages.iter().enumerate() {
        let opens = message.role == Some(Role::User) && !only_tool_results(message);
        if opens || wakes::is_wake(message) {
            flush(&mut turns, &mut user, &mut assistant);
            user = Some(i);
            assistant = Some(Vec::new());
        } else {
            assistant.get_or_insert_with(Vec::new).push(i);
        }
    }
    flush(&mut turns, &mut user, &mut assistant);
    turns
}

fn closing_run(messages: &[&Presented], rows: &[usize]) -> usize {
    let answers = |i: usize| {
        let message = messages[i];
        message.has_text()
            || message.has("image")
            || message
                .parts
                .iter()
                .any(|p| p.tool_name() == Some("ExitPlanMode"))
    };
    let Some(last) = rows.iter().rposition(|&i| answers(i)) else {
        return rows.len();
    };
    rows[..last]
        .iter()
        .rposition(|&i| {
            !answers(i) && !messages[i].has("notice") && !summarizes_as_tasks(messages[i])
        })
        .map_or(0, |at| at + 1)
}

fn summarizes_as_tasks(message: &Presented) -> bool {
    summarize(&[message])
        .iter()
        .all(|(category, _)| *category == StepCategory::Tasks)
}

pub fn only_tool_results(message: &Presented) -> bool {
    message.continues_turn
        && !message.has_text()
        && message.attachments.is_empty()
        && !message.parts.is_empty()
        && message.parts.iter().all(|p| p.kind == "tool_result")
}

pub fn is_voice_turn(message: &Presented) -> bool {
    message.role == Some(Role::System) && message.parts.iter().any(|p| p.kind == "voice_turn")
}

pub fn renderable(message: &Presented) -> bool {
    if message.has_text()
        || !message.attachments.is_empty()
        || message.has_exhibit()
        || silence::is_silent(message)
    {
        return true;
    }
    if message.role == Some(Role::User) && message.watcher_fired.is_some() {
        return true;
    }
    if !message.parts.is_empty() && message.parts.iter().all(|p| p.kind == "turn_timer") {
        return false;
    }
    if message.is_streaming() || matches!(message.status, Status::Failed | Status::Cancelled) {
        return true;
    }
    message.parts.iter().any(|p| {
        matches!(
            p.kind.as_str(),
            "tool_use" | "thinking" | "agent" | "voice_turn"
        )
    })
}

pub fn only_notices(message: &Presented) -> bool {
    !message.has_text()
        && message.has("notice")
        && message
            .parts
            .iter()
            .all(|p| matches!(p.kind.as_str(), "notice" | "turn_timer"))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TurnTimer {
    pub started_at: Option<i64>,
    pub paused_at: Option<i64>,
    pub resumed_at: Option<i64>,
    pub accumulated_paused_duration_ms: Option<i64>,
    pub completed_at: Option<i64>,
    pub end_reason: Option<String>,
}

impl TurnTimer {
    pub fn from_part(part: &Part) -> Option<Self> {
        if part.kind != "turn_timer" {
            return None;
        }
        let data = part.data.as_ref()?;
        #[allow(clippy::cast_possible_truncation)]
        let epoch = |key: &str| match data.get(key) {
            Dv::Int(n) => Some(*n),
            Dv::Float(f) if f.is_finite() => Some(f.trunc() as i64),
            _ => None,
        };
        Some(Self {
            started_at: epoch("startedAt"),
            paused_at: epoch("pausedAt"),
            resumed_at: epoch("resumedAt"),
            accumulated_paused_duration_ms: epoch("accumulatedPausedDurationMs"),
            completed_at: epoch("completedAt"),
            end_reason: data.get("endReason").as_str().map(str::to_owned),
        })
    }
    pub fn is_paused(&self) -> bool {
        self.completed_at.is_none() && self.paused_at.is_some() && self.resumed_at.is_none()
    }
    pub fn is_live(&self) -> bool {
        self.completed_at.is_none() && !self.is_paused()
    }
}

pub fn newest_timer(messages: &[&Presented]) -> Option<TurnTimer> {
    messages
        .iter()
        .rev()
        .find_map(|m| m.parts.iter().find_map(TurnTimer::from_part))
}

pub fn is_running(messages: &[&Presented]) -> bool {
    let mut streaming = false;
    let mut running_timer = false;
    let mut user_at: Option<i64> = None;
    let mut completed_at: Option<i64> = None;
    let mut streaming_at: Option<i64> = None;
    let mut running_started_at: Option<i64> = None;
    for message in messages {
        if message.role == Some(Role::User) && !message.continues_turn {
            streaming = false;
            running_timer = false;
            user_at = message.occurred_at_ms;
            completed_at = None;
            streaming_at = None;
            running_started_at = None;
        }
        let mut carries_timer = false;
        for timer in message.parts.iter().filter_map(TurnTimer::from_part) {
            carries_timer = true;
            if let Some(end) = timer.completed_at {
                if let Some(user) = user_at
                    && (end < user || (end == user && timer.started_at.is_some_and(|s| s < user)))
                {
                    continue;
                }
                if completed_at.is_none_or(|c| end > c) {
                    completed_at = Some(end);
                }
            } else {
                running_timer = true;
                if let Some(start) = timer.started_at
                    && running_started_at.is_none_or(|r| start > r)
                {
                    running_started_at = Some(start);
                }
            }
        }
        if message.is_streaming() && !carries_timer {
            streaming = true;
            if let Some(at) = message.occurred_at_ms
                && streaming_at.is_none_or(|s| at > s)
            {
                streaming_at = Some(at);
            }
        }
    }
    match completed_at {
        None => streaming || running_timer,
        Some(done) => {
            streaming_at.is_some_and(|s| s > done) || running_started_at.is_some_and(|r| r > done)
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum StepCategory {
    Messages,
    Thinking,
    Bash,
    Read,
    ReadLines,
    WriteEdit,
    Plan,
    Search,
    Grep,
    Web,
    Agent,
    Workflow,
    Tasks,
    TaskStop,
    Skills,
    Monitor,
    Claude,
    ScheduleWakeup,
    AskUser,
    ScriptOutput,
    Watcher,
    Canopy,
    AppAdvisor,
    PipelineEditor,
    ComputerUse,
    Mcp,
    Other,
}

fn computer_use(part: &Part) -> bool {
    part.tool_family.as_deref() == Some("computer-use")
        || matches!(
            part.tool_name(),
            Some("mcp__cua_repl__js" | "mcp__cua_repl__js_reset")
        )
}

fn tool_category(part: &Part) -> StepCategory {
    use StepCategory as C;
    let name = part.tool_name().unwrap_or("");
    if computer_use(part) {
        return C::ComputerUse;
    }
    match name {
        "Workflow" => return C::Workflow,
        "TaskStop" => return C::TaskStop,
        "ScheduleWakeup" => return C::ScheduleWakeup,
        "ReadLines" => return C::ReadLines,
        "request_user_input" => return C::AskUser,
        "ListMcpResourcesTool" => return C::Mcp,
        _ => {}
    }
    if let Some(family) = part.tool_family.as_deref() {
        let category = match family {
            "bash" => Some(C::Bash),
            "read" => Some(C::Read),
            "edit" | "write" => Some(C::WriteEdit),
            "plan" => Some(C::Plan),
            "glob" => Some(C::Search),
            "grep" => Some(C::Grep),
            "web" => Some(C::Web),
            "agent" => Some(C::Agent),
            "todo" => Some(C::Tasks),
            "skill" => Some(C::Skills),
            "monitor" => Some(C::Monitor),
            "claude" => Some(C::Claude),
            "ask-user" => Some(C::AskUser),
            "script-output" => Some(C::ScriptOutput),
            "watcher" => Some(C::Watcher),
            "canopy" => Some(C::Canopy),
            "app-advisor" => Some(C::AppAdvisor),
            "pipeline-editor" => Some(C::PipelineEditor),
            "computer-use" => Some(C::ComputerUse),
            _ => None,
        };
        if let Some(category) = category {
            return category;
        }
    }
    match name {
        "Bash" | "PowerShell" | "command" => C::Bash,
        "Read" => C::Read,
        "Write" | "Edit" | "NotebookEdit" => C::WriteEdit,
        "Glob" | "ToolSearch" => C::Search,
        "Grep" => C::Grep,
        "WebFetch" | "WebSearch" | "web_search" => C::Web,
        "Skill" => C::Skills,
        "Monitor" => C::Monitor,
        "TaskCreate" | "TaskUpdate" | "TaskList" | "TaskGet" | "TodoWrite" => C::Tasks,
        "Task" | "Agent" | "SendMessage" | "TaskOutput" => C::Agent,
        _ if super::is_ask_user_tool(name) => C::AskUser,
        _ if name.starts_with("mcp__") => C::Mcp,
        _ => C::Other,
    }
}

pub fn summarize(intermediate: &[&Presented]) -> Vec<(StepCategory, u32)> {
    let mut counts = std::collections::BTreeMap::<StepCategory, u32>::new();
    let mut bump = |c| *counts.entry(c).or_default() += 1;
    for message in intermediate {
        if message.has_text() {
            bump(StepCategory::Messages);
        }
        for part in &message.parts {
            match part.kind.as_str() {
                "thinking" if part.thinking_text().is_some() => bump(StepCategory::Thinking),
                "tool_use" => bump(tool_category(part)),
                "agent" => bump(StepCategory::Agent),
                _ => {}
            }
        }
    }
    counts.into_iter().collect()
}

pub fn collapsible(intermediate: &[&Presented]) -> bool {
    intermediate
        .iter()
        .any(|m| m.has_text() || m.parts.iter().any(|p| p.kind != "turn_timer"))
}
