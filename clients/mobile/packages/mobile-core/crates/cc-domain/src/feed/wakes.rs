use super::{Part, Presented, blocks, hidden, map, silence::opens_turn};
use crate::chat::{Message, trim};
use crate::dart::{Dv, DvMap};
use std::collections::{HashMap, HashSet};

const KIND: &str = "wake_boundary";
const LABEL_CHARS: usize = 120;

fn timer(raw: &DvMap) -> Option<&DvMap> {
    let only = match blocks(raw).as_slice() {
        [only] if only.get("type").is_str("turn_timer") => *only,
        _ => return None,
    };
    let owned = raw.get("role").is_str("system")
        || (raw.get("role").is_str("assistant")
            && raw
                .get("id")
                .as_str()
                .is_some_and(|id| id.ends_with(":timer")));
    (owned && only.get("turnId").as_str().is_some()).then_some(only)
}

fn cause<'a>(raw: &'a DvMap, prompts: &HashSet<&str>) -> Option<&'a DvMap> {
    let timer = timer(raw)?;
    let Dv::Map(spawned_by) = timer.get("spawnedBy") else {
        return None;
    };
    let answers_prompt = timer
        .get("userMessageId")
        .as_str()
        .is_some_and(|id| prompts.contains(id));
    (!answers_prompt || spawned_by.get("toolsLoaded").is_true()).then_some(spawned_by)
}

fn label(input: &Dv) -> Option<String> {
    let parsed;
    let fields: HashMap<&str, &str> = match input {
        Dv::Map(input) => ["description", "command", "prompt"]
            .into_iter()
            .filter_map(|key| Some((key, input.get(key).as_str()?)))
            .collect(),
        Dv::Str(input) => {
            parsed = serde_json::from_str::<serde_json::Value>(input).ok()?;
            ["description", "command", "prompt"]
                .into_iter()
                .filter_map(|key| Some((key, parsed.get(key)?.as_str()?)))
                .collect()
        }
        _ => return None,
    };
    let first_line = |key: &str| fields.get(key).and_then(|text| text.lines().next());
    fields
        .get("description")
        .copied()
        .or_else(|| first_line("command"))
        .or_else(|| first_line("prompt"))
        .map(trim)
        .filter(|text| !text.is_empty())
        .map(|text| text.chars().take(LABEL_CHARS).collect())
}

fn labels(messages: &[Message], calls: &HashSet<&str>) -> HashMap<String, String> {
    let mut found = HashMap::new();
    if calls.is_empty() {
        return found;
    }
    for message in messages {
        for block in blocks(&message.raw) {
            if !block.get("type").is_str("tool_use") {
                continue;
            }
            let Some(id) = block.get("toolUseId").as_str() else {
                continue;
            };
            if calls.contains(id)
                && !found.contains_key(id)
                && let Some(label) = label(block.get("input"))
            {
                found.insert(id.to_owned(), label);
            }
        }
    }
    found
}

pub fn wakes(messages: &[Message]) -> Vec<Option<Part>> {
    let prompts: HashSet<&str> = messages
        .iter()
        .filter(|m| !hidden(&m.raw) && opens_turn(&m.raw))
        .filter_map(|m| m.raw.get("id").as_str())
        .collect();
    let causes: Vec<Option<&DvMap>> = messages
        .iter()
        .map(|m| cause(&m.raw, &prompts).filter(|_| !hidden(&m.raw)))
        .collect();
    let calls: HashSet<&str> = causes
        .iter()
        .flatten()
        .filter_map(|cause| cause.get("toolUseId").as_str())
        .collect();
    let labels = labels(messages, &calls);
    messages
        .iter()
        .zip(causes)
        .map(|(message, cause)| {
            let cause = cause?;
            let mut data = map(vec![
                ("type", Dv::Str(KIND.to_owned())),
                ("timestamp", message.raw.get("timestamp").clone()),
            ]);
            for key in ["event", "scheduled", "toolsLoaded", "peerMessage"] {
                if cause.get(key).is_true() {
                    data.insert(key.into(), Dv::Bool(true));
                }
            }
            if let Some(label) = cause
                .get("toolUseId")
                .as_str()
                .and_then(|id| labels.get(id))
            {
                data.insert("taskLabel".into(), Dv::Str(label.clone()));
            }
            Some(Part::new("notice", None, Some(data)))
        })
        .collect()
}

pub fn continues_prompt(message: &Presented) -> bool {
    message.parts.iter().any(|p| {
        p.kind == "notice" && p.field("type").is_str(KIND) && p.field("toolsLoaded").is_true()
    })
}

pub(super) fn is_wake(message: &Presented) -> bool {
    message
        .parts
        .iter()
        .any(|p| p.kind == "notice" && p.field("type").is_str(KIND))
}
