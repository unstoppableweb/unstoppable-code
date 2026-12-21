//! Next prompt suggestions: after a completed turn, the provider's
//! prediction of the person's next message. The desktop sends it once, as a
//! transient `canopy_prompt_suggestion` `chat:event` the phone hears only for
//! the chat it has open; it is never persisted. The composer offers it with
//! the desktop's rule (`packages/ui-shared/src/lib/prompt-suggestion.ts`):
//! only while it follows the chat's newest user message and the composer
//! would show its default placeholder.
use super::{ChatState, trim};
use crate::dart::DvMap;
use std::collections::VecDeque;

/// The `data.type` of a suggestion's `chat:event`.
const EVENT_TYPE: &str = "canopy_prompt_suggestion";
/// Suggestions kept, most recently updated first out, as many as the chat
/// cache holds.
const MAX: usize = 20;

/// One suggestion, the user message of the turn it follows, and the newest
/// message of the page it arrived on ([`anchor`]).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PromptSuggestion {
    pub text: String,
    pub turn_user_message_id: String,
    pub anchor: Option<String>,
}

/// `suggestion` as it arrives on `state`: anchored to the page's newest
/// message. A newest page is a run of the chat's newest messages, so a page
/// that still holds the anchor also holds any user message sent since.
pub fn anchor(mut suggestion: PromptSuggestion, state: &ChatState) -> PromptSuggestion {
    suggestion.anchor = state
        .messages
        .last()
        .and_then(|m| m.id().ok())
        .map(str::to_owned);
    suggestion
}

/// The newest user message (of any author) in `state`'s page.
fn newest_user(state: &ChatState) -> Option<&str> {
    state
        .messages
        .iter()
        .rev()
        .find(|m| m.raw.get("role").is_str("user"))
        .and_then(|m| m.id().ok())
}

/// Whether a page read after `suggestion` arrived confirms it: the chat is
/// idle and the page's newest user message is the one it follows. A page
/// without one (trimmed, or a long agent turn) confirms nothing.
pub fn confirmed(suggestion: &PromptSuggestion, state: &ChatState) -> bool {
    !state.running() && newest_user(state) == Some(suggestion.turn_user_message_id.as_str())
}

/// Whether a newer user message than the one `suggestion` follows was seen,
/// which makes it stale for good.
pub fn superseded(suggestion: &PromptSuggestion, state: &ChatState) -> bool {
    newest_user(state).is_some_and(|id| id != suggestion.turn_user_message_id)
}

/// The chat key (`ChatRef::key`) and suggestion a `chat:event` payload
/// carries, or `None` for any other event.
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

/// Each chat's latest suggestion, and one that arrived while its chat's
/// page was still being read, held until the page is in step.
#[derive(Debug, Default)]
pub struct Suggestions {
    held: VecDeque<(String, PromptSuggestion)>,
    pending: Option<(String, PromptSuggestion)>,
}

impl Suggestions {
    /// Replaces the chat's suggestion; past [`MAX`], the least recently
    /// updated chat's goes.
    pub fn set(&mut self, key: String, suggestion: PromptSuggestion) {
        self.held.retain(|(held, _)| *held != key);
        self.held.push_back((key, suggestion));
        if self.held.len() > MAX {
            self.held.pop_front();
        }
    }

    /// Holds `suggestion` until its chat's page is in step; a later one
    /// replaces it.
    pub fn set_pending(&mut self, key: String, suggestion: PromptSuggestion) {
        self.pending = Some((key, suggestion));
    }

    /// The pending suggestion of `key`, left in place.
    pub fn pending(&self, key: &str) -> Option<&PromptSuggestion> {
        match &self.pending {
            Some((held, suggestion)) if held == key => Some(suggestion),
            _ => None,
        }
    }

    /// The pending suggestion of `key`, taken.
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

/// The text the composer offers for `state`: the chat is open, writable,
/// idle, not waiting on a question or approval, and not in terminal mode,
/// and its page confirms the suggestion is current: the page's newest user
/// message (of any author) is the one it follows, or, with none in the page
/// (a long agent turn), the page still holds its [`anchor`]. A page read
/// again over another window of the transcript confirms nothing. The draft
/// check stays with the composer.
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
