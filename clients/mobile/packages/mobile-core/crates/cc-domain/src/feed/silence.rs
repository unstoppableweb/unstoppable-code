use super::{Part, Presented, blocks, continues_turn, hidden, map, message_text};
use crate::chat::{Message, trim};
use crate::dart::{Dv, DvMap};

const TOKEN: &str = "[SILENCE]";
const PART: &str = "silent_turn";

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct ReplyContext {
    pub bot_chat: bool,
    pub person_opened: bool,
    pub ends_turn: bool,
}

pub fn reply_contexts(messages: &[Message], bot_chat: bool, running: bool) -> Vec<ReplyContext> {
    let mut contexts: Vec<ReplyContext> = Vec::with_capacity(messages.len());
    let mut person_opened = false;
    let mut answer: Option<usize> = None;
    let mut opened_at: Option<i64> = None;
    let mut finished = false;
    for (at, message) in messages.iter().enumerate() {
        let raw = &*message.raw;
        if opens_turn(raw) {
            settle(&mut contexts, answer.take());
            person_opened = sent_by_person(raw);
            opened_at = millis(raw.get("timestamp"));
            finished = false;
        } else if bot_chat && answers(raw) {
            answer = Some(at);
        }
        finished |= bot_chat && completes_turn(raw, opened_at);
        contexts.push(ReplyContext {
            bot_chat,
            person_opened,
            ends_turn: false,
        });
    }
    if finished || !running {
        settle(&mut contexts, answer);
    }
    contexts
}

fn settle(contexts: &mut [ReplyContext], answer: Option<usize>) {
    if let Some(context) = answer.and_then(|at| contexts.get_mut(at)) {
        context.ends_turn = true;
    }
}

#[allow(clippy::cast_possible_truncation)]
fn millis(value: &Dv) -> Option<i64> {
    match value {
        Dv::Int(n) => Some(*n),
        Dv::Float(f) if f.is_finite() => Some(f.trunc() as i64),
        _ => None,
    }
}

fn completes_turn(raw: &DvMap, opened_at: Option<i64>) -> bool {
    blocks(raw)
        .iter()
        .filter(|b| b.get("type").is_str("turn_timer"))
        .filter_map(|b| millis(b.get("completedAt")))
        .any(|end| opened_at.is_none_or(|opened| end > opened))
}

pub(super) fn opens_turn(raw: &DvMap) -> bool {
    let nested = raw.get("parentBlockId").as_str().is_some()
        || raw.get("parentToolUseId").as_str().is_some();
    raw.get("role").is_str("user") && !nested && !continues_turn("user", &blocks(raw))
}

fn answers(raw: &DvMap) -> bool {
    let blocks = blocks(raw);
    raw.get("role").is_str("assistant")
        && !hidden(raw)
        && (!trim(&message_text(&blocks)).is_empty()
            || blocks
                .iter()
                .any(|b| b.get("type").is_str("text") && !b.get("textRef").is_null()))
}

fn sent_by_person(raw: &DvMap) -> bool {
    let source = raw.get("userMessageSource");
    !hidden(raw)
        && ["watcherFired", "agentSent", "autoResume"]
            .iter()
            .all(|key| raw.get(key).is_null())
        && (source.is_null() || source.is_str("human"))
}

fn marked(raw: &DvMap) -> bool {
    raw.get("role").is_str("assistant") && raw.get("silent").is_true()
}

pub(super) fn silences(raw: &DvMap, words: &str, context: ReplyContext) -> bool {
    marked(raw) || (context.bot_chat && raw.get("role").is_str("assistant") && trim(words) == TOKEN)
}

pub(super) fn part(raw: &DvMap, context: ReplyContext) -> Option<Part> {
    if !marked(raw) && !context.ends_turn {
        return None;
    }
    let input = match raw.get("silentInput").as_str() {
        Some(input @ ("person" | "background")) => input,
        _ if context.person_opened => "person",
        _ => "background",
    };
    Some(Part::new(
        PART,
        None,
        Some(map(vec![("input", Dv::Str(input.to_owned()))])),
    ))
}

pub(super) fn may_become_silent(raw: &DvMap, words: &str, bot_chat: bool) -> bool {
    let words = trim(words);
    bot_chat && raw.get("role").is_str("assistant") && !words.is_empty() && TOKEN.starts_with(words)
}

pub(super) fn is_silent(message: &Presented) -> bool {
    message.parts.iter().any(|p| p.kind == PART)
}

pub(super) fn held_back(messages: &[&Presented], turn_rows: &[usize]) -> Option<usize> {
    turn_rows
        .iter()
        .copied()
        .rfind(|&at| {
            let message = messages[at];
            message.has_text() || message.may_become_silent || is_silent(message)
        })
        .filter(|&at| messages[at].may_become_silent && !is_silent(messages[at]))
}
