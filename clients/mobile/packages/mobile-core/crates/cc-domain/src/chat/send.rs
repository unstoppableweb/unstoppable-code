use super::{ChatRef, ChatState, trim};
use crate::dart::{Dv, DvMap};

pub const NOT_SENT: &str = "external.chat_message_not_sent";

pub const MAX_TEXT_UNITS: usize = 32_000;

pub const SETTINGS_KEYS: [&str; 15] = [
    "model",
    "modelSelectionMode",
    "providerType",
    "modelConfig",
    "thinkingLevel",
    "codexFastModeEnabled",
    "planMode",
    "sdkSessionId",
    "pluginSelections",
    "deferredToolsAllowed",
    "interfaceMode",
    "selectedRepoId",
    "executionHarness",
    "aiCreditsRouting",
    "subscriptionBillingOverride",
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PendingSend {
    pub chat: ChatRef,
    pub id: String,
    pub text: String,
    pub dictated: bool,
    pub attachment_paths: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SendRefusal {
    NotReady,
    TooLong,
    PreviousUnconfirmed,
    OpenOriginal,
}

#[derive(Debug, Clone, Copy)]
pub struct SendRequest<'a> {
    pub text: &'a str,
    pub retry: bool,
    pub dictated: bool,
    pub attachment_paths: &'a [String],
}

pub fn attempt(
    ready: bool,
    state: Option<&ChatState>,
    sending: bool,
    pending: Option<&PendingSend>,
    request: SendRequest<'_>,
    new_id: impl FnOnce() -> String,
) -> Result<PendingSend, SendRefusal> {
    let current = match state {
        Some(state) if ready && !state.closed && !sending => state,
        _ => return Err(SendRefusal::NotReady),
    };
    let attached = if request.retry {
        pending
            .map(|p| p.attachment_paths.as_slice())
            .unwrap_or(&[])
    } else {
        request.attachment_paths
    };
    if (trim(request.text).is_empty() && attached.is_empty())
        || request.text.encode_utf16().count() > MAX_TEXT_UNITS
    {
        return Err(SendRefusal::TooLong);
    }
    if pending.is_some() && !request.retry {
        return Err(SendRefusal::PreviousUnconfirmed);
    }
    let attempt = if request.retry {
        pending.cloned()
    } else {
        Some(PendingSend {
            chat: current.chat.clone(),
            id: new_id(),
            text: request.text.to_owned(),
            dictated: request.dictated,
            attachment_paths: request.attachment_paths.to_vec(),
        })
    };
    match attempt {
        Some(a) if a.chat.key() == current.chat.key() && a.text == request.text => Ok(a),
        _ => Err(SendRefusal::OpenOriginal),
    }
}

pub fn drop_refused(pending: &mut Option<PendingSend>, attempt: &PendingSend) -> bool {
    pending.take_if(|p| p.id == attempt.id).is_some()
}

pub fn send_settings(tab: &DvMap) -> Vec<(&'static str, Dv)> {
    SETTINGS_KEYS
        .iter()
        .filter_map(|key| {
            let value = tab.get(key);
            (!value.is_null()).then(|| (*key, value.clone()))
        })
        .collect()
}

impl ChatState {
    pub fn contains_user_message(&self, id: &str) -> bool {
        self.messages
            .iter()
            .any(|m| m.id().is_ok_and(|i| i == id) && m.raw.get("role").is_str("user"))
            || self.tab.get("lastAcceptedUserMessageId").is_str(id)
            || match self.runtime.get("queuedMessageIds") {
                Dv::List(ids) => ids.iter().any(|v| v.is_str(id)),
                _ => false,
            }
    }
}

pub fn confirms(state: Option<&ChatState>, hydrating: bool, pending: &PendingSend) -> bool {
    !hydrating
        && state.is_some_and(|s| {
            s.chat.key() == pending.chat.key() && s.contains_user_message(&pending.id)
        })
}

pub fn released(
    state: Option<&ChatState>,
    pending: &PendingSend,
    ready: bool,
    hydrating: bool,
    loading: bool,
) -> bool {
    let Some(current) = state else { return false };
    if !ready
        || hydrating
        || loading
        || current.revision == 0
        || pending.chat.project_id != current.chat.project_id
        || pending.chat.worktree_id != current.chat.worktree_id
    {
        return false;
    }
    match current.scope.tab(&pending.chat.id) {
        None => true,
        Some(tab) => {
            tab.is_empty() || !tab.get("archivedAt").is_null() || tab.get("kind").is_str("file")
        }
    }
}
