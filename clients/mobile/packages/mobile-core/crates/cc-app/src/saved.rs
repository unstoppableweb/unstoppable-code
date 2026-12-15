//! What the phone saves of each computer to show before it answers
//! (CAN-10068): the last overview (projects, worktrees, Recents) and the
//! transcript tails of the recent chats, one sealed record each per
//! account and computer ([`CachedRecord`]). A saved copy is shown only
//! until its live counterpart arrives, and never sent anywhere.
//!
//! Records are read once, synchronously, when a computer's service starts,
//! so its first view already shows them. They are written from the live
//! data, in the order the writes were taken, and only while the account
//! scope that read the live data lasts: signing out ends the scope under
//! the writers lock and then clears every record (`Inner::leave_account`),
//! so a write never lands after the clear.
//!
//! Overview record: `{"v": 1, "projects": [...], "worktrees": [...],
//! "codeProjectIds": [...], "recents": {...} | null}`.
//!
//! Transcripts record: `{"v": 1, "chats": [{"chat": {"projectId",
//! "worktreeId", "id", "title"}, "transcriptRevision", "tab", "before",
//! "totalMessages", "messages": [...]}]}`, newest first, at most
//! [`MAX_CHATS`] chats of at most [`MAX_MESSAGES`] messages each and
//! [`MAX_TAIL_BYTES`] encoded; the desktop's maps in the bridge form.
use crate::{account::Scope, bridge::Inner, error::Error, ports::CachedRecord};
use cc_domain::{
    chat::{ChatRef, ChatState, Thrown, Uids},
    dart::{Dv, DvMap, parse_millis},
    overview::{ChatStatus, ChatSummary, Project, RecentSnapshot, Worktree},
};
use cc_protocol::dto;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    cmp::Reverse,
    collections::{HashMap, HashSet},
    sync::{
        Arc, Mutex, PoisonError,
        atomic::{AtomicU64, Ordering},
    },
};

/// The records' version. The overview record is the serde form of the
/// `cc-domain` overview values: a change to their shape needs a bump, or every
/// saved overview stops decoding (and is silently not shown).
const VERSION: u64 = 1;
/// Recent chats whose tails are kept per computer.
pub(crate) const MAX_CHATS: usize = 10;
/// Newest messages kept of each chat.
pub(crate) const MAX_MESSAGES: usize = 30;
/// One chat's encoded tail; older messages go first to fit.
pub(crate) const MAX_TAIL_BYTES: usize = 128 * 1024;
/// The encoded overview. A larger one is saved without Recents; one still
/// larger is not saved (and the saved one is deleted, so it never shows an
/// older roster).
pub(crate) const MAX_OVERVIEW_BYTES: usize = 1024 * 1024;

/// `computer`'s saved record of `kind`, read in `scope`'s account while
/// auth still reports it; `None` otherwise or when there is none.
pub(crate) fn read(
    inner: &Inner,
    scope: &Scope,
    computer: &str,
    kind: CachedRecord,
) -> Option<Value> {
    let account = inner.account_in(scope).ok()?;
    if !cleared(inner) {
        return None;
    }
    inner.store.cached(&account, computer, kind).ok().flatten()
}

/// Deletes every saved copy (sign-out). A failed delete stays pending:
/// until a retry succeeds, nothing saved is read or written.
pub(crate) fn clear(inner: &Inner) {
    let failed = inner.store.clear_cached().is_err();
    inner.clear_pending.store(failed, Ordering::SeqCst);
}

/// Whether no sign-out clear is pending, retrying a pending one first.
fn cleared(inner: &Inner) -> bool {
    !inner.clear_pending.load(Ordering::SeqCst) || {
        clear(inner);
        !inner.clear_pending.load(Ordering::SeqCst)
    }
}

/// Deletes what the phone saved of a computer it forgets, under the writers
/// lock with the pin's removal ([`Writes::write`] writes only for a paired
/// computer). A failure fails the forget, so the pin stays and a later
/// forget deletes them.
pub(crate) fn forget(inner: &Inner, account: &str, computer: &str) -> crate::error::Result<()> {
    for kind in [CachedRecord::Overview, CachedRecord::Transcripts] {
        inner
            .store
            .put_cached(account, computer, kind, &Value::Null)?;
    }
    Ok(())
}

/// Writes of one record, stored in the order they were taken: a write that
/// finds a later one stored is dropped.
#[derive(Clone, Default)]
pub(crate) struct Writes {
    taken: Arc<AtomicU64>,
    stored: Arc<Mutex<u64>>,
}

impl Writes {
    /// Stores `record` (JSON `null` deletes it) as `computer`'s `kind` in
    /// `scope`'s account, off the caller's task, then calls `done` with
    /// whether the store holds it (false after a store failure). Nothing is
    /// written once the scope ended, auth reports another account or the
    /// computer was forgotten; those count as done.
    pub(crate) fn write(
        &self,
        inner: &Arc<Inner>,
        scope: &Scope,
        computer: &str,
        kind: CachedRecord,
        record: Value,
        done: impl FnOnce(bool) + Send + 'static,
    ) {
        let number = self.taken.fetch_add(1, Ordering::SeqCst) + 1;
        let (inner, scope, computer, stored) = (
            inner.clone(),
            scope.clone(),
            computer.to_owned(),
            self.stored.clone(),
        );
        tokio::task::spawn_blocking(move || {
            let mut stored = stored.lock().unwrap_or_else(PoisonError::into_inner);
            if *stored > number {
                return done(true);
            }
            // Under the writers lock, as forgetting a computer is: a write
            // taken before the forget lands first and is deleted with it, and
            // one after it finds the computer unpaired and writes nothing.
            let written = inner.in_scope(&scope, || {
                let account = inner.account_in(&scope)?;
                if !cleared(&inner) {
                    return Err(Error::new("storage_write"));
                }
                if inner.store.pin(&computer)?.is_none() {
                    return Ok(());
                }
                inner.store.put_cached(&account, &computer, kind, &record)
            });
            match written {
                Ok(()) => {
                    *stored = number;
                    done(true);
                }
                // The scope ended: nothing of it is stored any more.
                Err(error) if error.code == "account_changed" => done(true),
                Err(_) => done(false),
            }
        });
    }
}

/// The overview as saved.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Overview {
    pub(crate) projects: Vec<Project>,
    pub(crate) worktrees: Vec<Worktree>,
    pub(crate) code_project_ids: Vec<String>,
    pub(crate) recents: Option<RecentSnapshot>,
}

impl Overview {
    /// The record to store. A saved worktree names no roster read and
    /// keeps nothing of what was running ([`at_rest`]), and Recents keep
    /// only the Cowork chats Home can show ([`keep_shown_cowork`]). Over
    /// [`MAX_OVERVIEW_BYTES`] it is saved without Recents, so the roster
    /// still shows; `null` (delete) when even that is over.
    pub(crate) fn encode(&self) -> Value {
        let mut saved = self.clone();
        for worktree in &mut saved.worktrees {
            at_rest(worktree);
        }
        if let Some(recents) = &mut saved.recents {
            keep_shown_cowork(recents);
        }
        if let Some(record) = record(&saved) {
            return record;
        }
        saved.recents = None;
        record(&saved).unwrap_or(Value::Null)
    }
    /// The saved overview; `None` for another version or an unreadable
    /// record.
    pub(crate) fn decode(record: &Value) -> Option<Self> {
        if record.get("v").and_then(Value::as_u64) != Some(VERSION) {
            return None;
        }
        serde_json::from_value(record.clone()).ok()
    }
}

/// `overview` as a versioned record, unless it is over
/// [`MAX_OVERVIEW_BYTES`].
fn record(overview: &Overview) -> Option<Value> {
    let Ok(Value::Object(mut record)) = serde_json::to_value(overview) else {
        return None;
    };
    record.insert("v".into(), json!(VERSION));
    let record = Value::Object(record);
    (record.to_string().len() <= MAX_OVERVIEW_BYTES).then_some(record)
}

/// Newest Cowork chats kept per project: Home lists at most this many
/// recent chats per context (`recentChatsLimit` in the app), and a
/// context's are its projects', so its newest are among them.
const KEPT_COWORK_CHATS_PER_PROJECT: usize = 30;

/// A chat id keyed newest first, with unknown dates last.
type Newest<'a> = (Reverse<Option<i64>>, &'a str);

/// `recents` with only the Cowork chats Home's Recent can show: none
/// archived, each project's newest [`KEPT_COWORK_CHATS_PER_PROJECT`] (by the
/// later of the chat's and its summary's last message, as Recents orders
/// them), and every chat waiting for an answer or approval, which Recents
/// lists first. Summaries of the chats left out go with them. An account
/// with thousands of Cowork chats otherwise saved none of its overview.
fn keep_shown_cowork(recents: &mut RecentSnapshot) {
    let summaries: HashMap<&str, &ChatSummary> = recents
        .chat_summaries
        .iter()
        .filter(|s| s.scope.as_deref() == Some("standalone"))
        .map(|s| (s.chat_id.as_str(), s))
        .collect();
    let mut by_project: HashMap<&str, Vec<Newest<'_>>> = HashMap::new();
    let mut kept = HashSet::new();
    for chat in &recents.standalone_chats {
        // Recent never lists an archived chat, even one waiting on the person.
        if chat.archived == Some(true) {
            continue;
        }
        let summary = summaries.get(chat.local_id.as_str());
        let waiting = chat.awaiting_approval == Some(true)
            || summary.is_some_and(|s| {
                s.open_question == Some(true) || s.awaiting_approval == Some(true)
            });
        if waiting {
            kept.insert(chat.local_id.as_str());
        }
        let millis = |at: Option<&String>| at.and_then(|at| parse_millis(at));
        let activity = millis(chat.last_message_at.as_ref())
            .max(summary.and_then(|s| millis(s.last_message_at.as_ref())));
        by_project
            .entry(chat.project_local_id.as_str())
            .or_default()
            .push((Reverse(activity), chat.local_id.as_str()));
    }
    for chats in by_project.values_mut() {
        // Stable, so equal dates keep the snapshot's order, as in Recent.
        chats.sort_by_key(|(activity, _)| *activity);
        kept.extend(
            chats
                .iter()
                .take(KEPT_COWORK_CHATS_PER_PROJECT)
                .map(|(_, id)| *id),
        );
    }
    let kept: HashSet<String> = kept.into_iter().map(str::to_owned).collect();
    recents
        .standalone_chats
        .retain(|chat| kept.contains(&chat.local_id));
    recents.chat_summaries.retain(|summary| {
        summary.scope.as_deref() != Some("standalone") || kept.contains(&summary.chat_id)
    });
}

/// `worktree` without its live activity: nothing working, streaming, waiting
/// for an answer or approval, or running a pipeline or merge. A saved copy
/// shows while the computer may be unreachable, so it never claims activity
/// that nobody can confirm or clear.
fn at_rest(worktree: &mut Worktree) {
    worktree.instance = 0;
    if worktree.pipeline_status.as_deref() == Some("running") {
        worktree.pipeline_status = None;
    }
    let chats = &mut worktree.chats;
    if matches!(chats.status, ChatStatus::Working | ChatStatus::NeedsInput) {
        chats.status = ChatStatus::Idle;
    }
    chats.is_streaming = false;
    chats.pending_question = false;
    chats.pending_approval = false;
    chats.working_chats.clear();
    let row = &mut worktree.base_row;
    row.busy = None;
    row.is_streaming = None;
    row.awaiting_approval = None;
    row.background_tasks = None;
    row.merging_pr = false;
    row.merge_pr_phase = None;
    if row.pipeline_status.as_deref() == Some("running") {
        row.pipeline_status = None;
    }
}

/// The transcript tails as saved: each chat's encoded entry by key, newest
/// first.
#[derive(Debug, Default, Clone, PartialEq)]
pub(crate) struct Tails {
    entries: Vec<(String, Value)>,
}

impl Tails {
    /// The saved tails; unreadable entries and those past the bounds are
    /// left out.
    pub(crate) fn decode(record: Option<&Value>) -> Self {
        let mut tails = Self::default();
        let Some(record) = record.filter(|r| r.get("v").and_then(Value::as_u64) == Some(VERSION))
        else {
            return tails;
        };
        for entry in record
            .get("chats")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
        {
            if tails.entries.len() == MAX_CHATS {
                break;
            }
            if let Some(chat) = chat_ref(entry.get("chat"))
                && !tails.entries.iter().any(|(k, _)| *k == chat.key())
            {
                tails.entries.push((chat.key(), entry.clone()));
            }
        }
        tails
    }

    pub(crate) fn encode(&self) -> Value {
        json!({
            "v": VERSION,
            "chats": self.entries.iter().map(|(_, e)| e.clone()).collect::<Vec<_>>(),
        })
    }

    /// Keeps `state`'s newest messages as the newest tail; whether the
    /// record changed. A chat with nothing to show, or whose newest
    /// message alone is over [`MAX_TAIL_BYTES`], is dropped instead.
    pub(crate) fn capture(&mut self, state: &ChatState) -> bool {
        let key = state.chat.key();
        let entry = tail(state);
        if let (Some((newest, saved)), Some(entry)) = (self.entries.first(), &entry)
            && *newest == key
            && saved == entry
        {
            return false;
        }
        let had = self.entries.len();
        self.entries.retain(|(k, _)| *k != key);
        let removed = self.entries.len() != had;
        let Some(entry) = entry else {
            return removed;
        };
        self.entries.insert(0, (key, entry));
        self.entries.truncate(MAX_CHATS);
        true
    }

    /// The saved state of chat `key`, its messages numbered from `uids`;
    /// `None` when none is saved or the chat state cannot read it.
    pub(crate) fn state(&self, key: &str, uids: &mut Uids) -> Option<ChatState> {
        let (_, entry) = self.entries.iter().find(|(k, _)| k == key)?;
        restore(entry, uids).ok().flatten()
    }
}

fn chat_ref(value: Option<&Value>) -> Option<ChatRef> {
    let text = |key: &str| value?.get(key)?.as_str().map(str::to_owned);
    Some(ChatRef {
        project_id: text("projectId")?,
        worktree_id: text("worktreeId")?,
        id: text("id")?,
        title: text("title")?,
    })
}

/// `state`'s entry: its newest messages that fit [`MAX_TAIL_BYTES`].
fn tail(state: &ChatState) -> Option<Value> {
    let chat = &state.chat;
    let messages: Vec<Value> = state
        .messages
        .iter()
        .rev()
        .take(MAX_MESSAGES)
        .map(|m| at_rest_message(dto::bridge_map(&m.raw)))
        .collect();
    let mut entry = json!({
        "chat": {
            "projectId": chat.project_id,
            "worktreeId": chat.worktree_id,
            "id": chat.id,
            "title": chat.title,
        },
        "transcriptRevision": state.transcript_revision,
        "tab": dto::bridge_map(&state.tab),
        "totalMessages": state.total_messages,
        "messages": [],
    });
    let mut size = entry.to_string().len();
    let mut kept = Vec::new();
    for message in messages {
        size += message.to_string().len() + 1;
        if size > MAX_TAIL_BYTES {
            break;
        }
        kept.push(message);
    }
    if kept.is_empty() {
        return None;
    }
    let dropped = state.messages.len() > kept.len();
    kept.reverse();
    entry["messages"] = Value::Array(kept);
    // Older messages are on the computer; the tail never reads them.
    entry["before"] = if dropped || state.before.is_some() {
        json!(0)
    } else {
        Value::Null
    };
    Some(entry)
}

/// A saved message never shows as still streaming: one captured mid-reply
/// shows as it stood.
fn at_rest_message(mut message: Value) -> Value {
    if let Some(map) = message.as_object_mut() {
        if map.get("isStreaming") == Some(&Value::Bool(true)) {
            map.insert("isStreaming".into(), Value::Bool(false));
        }
        if map.get("status").and_then(Value::as_str) == Some("streaming") {
            map.insert("status".into(), json!("complete"));
        }
    }
    message
}

/// The chat state of `entry`, through the desktop reply shapes
/// [`ChatState::hydrate`] reads: no runtime, so nothing shows as running.
fn restore(entry: &Value, uids: &mut Uids) -> Result<Option<ChatState>, Thrown> {
    let Some(chat) = chat_ref(entry.get("chat")) else {
        return Ok(None);
    };
    let tab = match dto::desktop_value(entry.get("tab").unwrap_or(&Value::Null)) {
        Dv::Map(tab) => tab,
        _ => DvMap::new(),
    };
    let mut tabs_file = DvMap::new();
    tabs_file.insert("tabs".into(), Dv::List(vec![Dv::Map(tab)]));
    let mut snapshot = DvMap::new();
    snapshot.insert("revision".into(), Dv::Int(0));
    snapshot.insert("tabsFile".into(), Dv::Map(tabs_file));
    snapshot.insert("runtimeByChatId".into(), Dv::Map(DvMap::new()));
    let Dv::Map(mut page) = dto::desktop_value(&json!({
        "transcriptRevision": entry.get("transcriptRevision"),
        "before": entry.get("before"),
        "totalMessages": entry.get("totalMessages"),
    })) else {
        return Ok(None);
    };
    page.insert(
        "messages".into(),
        dto::desktop_value(entry.get("messages").unwrap_or(&Value::Null)),
    );
    let mut state = ChatState::new(chat);
    state.hydrate(&snapshot, &page, uids)?;
    Ok(Some(state))
}
