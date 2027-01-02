use super::{Part, blocks, hidden, map, parts};
use crate::chat::{Message, trim};
use crate::dart::{Dv, DvMap};
use std::collections::{BTreeMap, HashSet};

fn words<'a>(record: &'a DvMap, key: &str) -> Option<&'a str> {
    record
        .get(key)
        .as_str()
        .map(trim)
        .filter(|text| !text.is_empty())
}

fn agent(fields: Vec<(&str, Option<Dv>)>) -> Part {
    let present = fields
        .into_iter()
        .filter_map(|(key, value)| Some((key, value.filter(|v| !v.is_null())?)))
        .collect();
    Part::new("agent", None, Some(map(present)))
}

fn owned(text: Option<&str>) -> Option<Dv> {
    text.map(|t| Dv::Str(t.to_owned()))
}

fn receivers(block: &DvMap) -> Vec<&DvMap> {
    let Dv::List(threads) = block.get("receiverThreadIds") else {
        return Vec::new();
    };
    let Dv::Map(known) = block.get("receiverAgents") else {
        return Vec::new();
    };
    threads
        .iter()
        .filter_map(|thread| match known.get(thread.as_str()?) {
            Dv::Map(receiver) => Some(receiver),
            _ => None,
        })
        .collect()
}

fn task_title(path: &str) -> Option<String> {
    let name = path.split('/').rfind(|part| !part.is_empty())?;
    let mut spaced = String::new();
    let mut previous: Option<char> = None;
    for letter in name.chars() {
        let boundary = letter.is_ascii_uppercase()
            && previous.is_some_and(|p| p.is_ascii_lowercase() || p.is_ascii_digit());
        if boundary {
            spaced.push(' ');
        }
        spaced.push(letter);
        previous = Some(letter);
    }
    let title = spaced
        .split(|c: char| c == '_' || c == '-' || c.is_whitespace())
        .filter_map(|word| {
            let mut letters = word.chars();
            let first = letters.next()?;
            Some(first.to_uppercase().chain(letters).collect::<String>())
        })
        .collect::<Vec<_>>()
        .join(" ");
    (!title.is_empty()).then_some(title)
}

fn codex_name(receivers: &[&DvMap], threads: usize, title: Option<&str>) -> String {
    let named = receivers.iter().find_map(|receiver| {
        let (role, nickname) = (words(receiver, "role")?, words(receiver, "nickname")?);
        Some(format!("{nickname} ({role})"))
    });
    let first = |key: &str| receivers.iter().find_map(|r| words(r, key));
    named
        .or_else(|| first("role").map(str::to_owned))
        .or_else(|| first("nickname").map(str::to_owned))
        .or_else(|| title.map(str::to_owned))
        .unwrap_or_else(|| {
            if threads > 1 {
                format!("Codex ({threads})")
            } else {
                "Codex".to_owned()
            }
        })
}

pub(super) fn codex(block: &DvMap) -> Option<Part> {
    let threads = match block.get("receiverThreadIds") {
        Dv::List(threads) => threads.len(),
        _ => 0,
    };
    let states: Vec<&str> = match block.get("agentsStates") {
        Dv::Map(states) => states
            .iter()
            .filter_map(|(_, state)| match state {
                Dv::Map(state) => state.get("status").as_str(),
                _ => None,
            })
            .collect(),
        _ => Vec::new(),
    };
    let in_progress = block.get("status").is_str("inProgress");
    if in_progress && threads == 0 && states.is_empty() {
        return None;
    }
    let receivers = receivers(block);
    let title = receivers
        .iter()
        .find_map(|r| r.get("agentPath").as_str().and_then(task_title));
    let name = codex_name(&receivers, threads, title.as_deref());
    let only = receivers.first().filter(|_| threads == 1);
    let configured = |key: &str| {
        owned(
            only.and_then(|r| words(r, key))
                .or_else(|| words(block, key)),
        )
    };
    let prompt = words(block, "prompt");
    let description = title
        .as_deref()
        .filter(|t| *t != name)
        .or_else(|| prompt.and_then(|p| p.lines().map(trim).find(|line| !line.is_empty())));
    let failed = block.get("status").is_str("failed") || states.contains(&"errored");
    let running = !failed
        && (in_progress
            || states
                .iter()
                .any(|state| matches!(*state, "pendingInit" | "running")));
    Some(agent(vec![
        ("agentId", Some(block.get("agentBlockId").clone())),
        ("description", owned(description)),
        ("prompt", owned(prompt)),
        ("model", configured("model")),
        ("reasoningEffort", configured("reasoningEffort")),
        ("subagentType", Some(Dv::Str(name))),
        ("isRunning", Some(Dv::Bool(running))),
        ("isError", Some(Dv::Bool(failed))),
    ]))
}

pub(super) fn delegated(block: &DvMap) -> Part {
    let status = block.get("status").as_str().unwrap_or_default();
    let live = matches!(status, "pending" | "running");
    let error = match block.get("error") {
        Dv::Map(error) => words(error, "message"),
        _ => None,
    };
    let result = words(block, "finalText")
        .or(error)
        .or_else(|| words(block, "partialText"));
    let usage = match block.get("usage") {
        Dv::Map(usage) => Some(Dv::Map(usage.clone())),
        _ => None,
    };
    let model = words(block, "requestedModelLabel").or_else(|| words(block, "selectedModelId"));
    agent(vec![
        ("agentId", Some(block.get("agentBlockId").clone())),
        ("description", owned(words(block, "description"))),
        ("prompt", owned(words(block, "prompt"))),
        ("model", owned(model)),
        (
            "reasoningEffort",
            owned(
                words(block, "effectiveThinkingLevel")
                    .or_else(|| words(block, "requestedThinkingLevel")),
            ),
        ),
        (
            "runInBackground",
            Some(Dv::Bool(block.get("executionMode").is_str("background"))),
        ),
        ("result", owned(result)),
        ("usage", usage),
        ("ownSession", Some(Dv::Bool(!live))),
        (
            "outcome",
            owned(match status {
                "cancelled" => Some("Cancelled"),
                "interrupted" => Some("Interrupted"),
                "pending" => Some("Queued"),
                _ => None,
            }),
        ),
        ("isRunning", Some(Dv::Bool(status == "running"))),
        (
            "isError",
            Some(Dv::Bool(matches!(status, "failed" | "deadline_exceeded"))),
        ),
    ])
}

pub fn managed_calls(messages: &[Message]) -> Vec<Vec<String>> {
    let managed: HashSet<&str> = messages
        .iter()
        .filter(|m| !hidden(&m.raw))
        .flat_map(|m| blocks(&m.raw))
        .filter(|b| b.get("type").is_str("delegated_agent_call"))
        .filter_map(|b| b.get("parentToolCallId").as_str())
        .collect();
    messages
        .iter()
        .map(|message| {
            if managed.is_empty() {
                return Vec::new();
            }
            blocks(&message.raw)
                .into_iter()
                .filter(|b| b.get("type").is_str("tool_use"))
                .filter_map(|b| b.get("toolUseId").as_str())
                .filter(|id| managed.contains(id))
                .map(str::to_owned)
                .collect()
        })
        .collect()
}

pub fn agent_steps(messages: &[Message], agent_id: &str) -> Vec<Part> {
    let mut out = Vec::new();
    for message in messages {
        let raw = &*message.raw;
        let parent = raw
            .get("parentBlockId")
            .as_str()
            .or_else(|| raw.get("parentToolUseId").as_str());
        if parent != Some(agent_id) || raw.get("hidden").is_true() {
            continue;
        }
        let Ok(id) = message.id() else { continue };
        for (ordinal, block) in blocks(raw).into_iter().enumerate() {
            match block.get("type").as_str() {
                Some("turn_timer") => {}
                Some("text") => {
                    if words(block, "text").is_some() {
                        out.push(Part::new(
                            "text",
                            None,
                            Some(map(vec![("text", block.get("text").clone())])),
                        ));
                    }
                }
                _ => parts(id, ordinal, block, &BTreeMap::new(), &mut out),
            }
        }
    }
    out
}
