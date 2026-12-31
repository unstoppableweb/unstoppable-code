use super::{ChatState, trim};
use crate::dart::DvMap;
use std::collections::VecDeque;

const EVENT_TYPE: &str = "canopy_prompt_suggestion";
const MAX: usize = 20;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PromptSuggestion {
    pub text: String,
    pub turn_user_message_id: String,
    pub anchor: Option<String>,
}

pub fn anchor(mut suggestion: PromptSuggestion, state: &ChatState) -> PromptSuggestion {
    suggestion.anchor = state
        .messages
        .last()
        .and_then(|m| m.id().ok())
        .map(str::to_owned);
    suggestion
}

fn newest_user(state: &ChatState) -> Option<&str> {
    state
        .messages
        .iter()
        .rev()
        .find(|m| m.raw.get("role").is_str("user"))
        .and_then(|m| m.id().ok())
}

pub fn confirmed(suggestion: &PromptSuggestion, state: &ChatState) -> bool {
    !state.running() && newest_user(state) == Some(suggestion.turn_user_message_id.as_str())
}

pub fn superseded(suggestion: &PromptSuggestion, state: &ChatState) -> bool {
    newest_user(state).is_some_and(|id| id != suggestion.turn_user_message_id)
}

pub fn from_event(event: &DvMap) -> Option<(String, PromptSuggestion)> {
    let data = event.get("data");
    if !data.get("type").is_str(EVENT_TYPE) {
        return None;
    }
    let text = trim(data.get("text").as_str()?);
    let turn = data.get("turnUserMessageId").as_str()?;
    if text.is_empty() || turn.is_empty() {
        return None;
    }
    let key = format!(
        "{}/{}/{}",
        event.get("projectId").as_str()?,
        event.get("worktreeId").as_str()?,
        event.get("chatId").as_str()?,
    );
    Some((
        key,
        PromptSuggestion {
            text: text.to_owned(),
            turn_user_message_id: turn.to_owned(),
            anchor: None,
        },
    ))
}

#[derive(Debug, Default)]
pub struct Suggestions {
    held: VecDeque<(String, PromptSuggestion)>,
    pending: Option<(String, PromptSuggestion)>,
}

impl Suggestions {
    pub fn set(&mut self, key: String, suggestion: PromptSuggestion) {
        self.held.retain(|(held, _)| *held != key);
        self.held.push_back((key, suggestion));
        if self.held.len() > MAX {
            self.held.pop_front();
        }
    }

    pub fn set_pending(&mut self, key: String, suggestion: PromptSuggestion) {
        self.pending = Some((key, suggestion));
    }

    pub fn pending(&self, key: &str) -> Option<&PromptSuggestion> {
        match &self.pending {
            Some((held, suggestion)) if held == key => Some(suggestion),
            _ => None,
        }
    }

    pub fn take_pending(&mut self, key: &str) -> Option<PromptSuggestion> {
        match self.pending.take() {
            Some((held, suggestion)) if held == key => Some(suggestion),
            other => {
                self.pending = other;
                None
            }
        }
    }

    pub fn clear(&mut self) {
        self.held.clear();
        self.pending = None;
    }

    pub fn remove(&mut self, key: &str) {
        self.held.retain(|(held, _)| held != key);
    }

    pub fn get(&self, key: &str) -> Option<&PromptSuggestion> {
        self.held
            .iter()
            .find(|(held, _)| held == key)
            .map(|(_, suggestion)| suggestion)
    }
}

pub fn offered<'a>(suggestion: Option<&'a PromptSuggestion>, state: &ChatState) -> Option<&'a str> {
    let suggestion = suggestion?;
    if state.closed
        || state.read_only()
        || state.running()
        || state.awaiting_input()
        || state.tab.get("interfaceMode").is_str("claude-code")
    {
        return None;
    }
    let current = match newest_user(state) {
        Some(id) => id == suggestion.turn_user_message_id,
        None => suggestion
            .anchor
            .as_deref()
            .is_some_and(|anchor| state.messages.iter().any(|m| m.id().ok() == Some(anchor))),
    };
    current.then_some(suggestion.text.as_str())
}
