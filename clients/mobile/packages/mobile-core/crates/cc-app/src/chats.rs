mod composer;
mod connection;
mod drafts;
mod sends;
mod tabs;
mod tails;
mod turns;

use crate::{
    account::{Flusher, Inbox, Scope, View, Writes},
    bridge::{APP_ADVISOR, Inner, MAIN, shutdown_failure},
    copy::chats::{self as copy, CopyKey},
    error::{Error, Result},
    failures,
    interest::{Holder, INTEREST, SCOPES},
    ports::{CachedRecord, DraftsRecord},
    push::{self, Delivery, Filter},
};
use cc_domain::{
    chat::{
        self, Applied, ChatRef, ChatState, Message, Thrown, Uids, object,
        send::PendingSend,
        suggestion::{self, Suggestions},
    },
    dart::{Dv, DvMap},
    feed::{self, Presented, Row, ToolResult},
};
use cc_protocol::dto;
pub(crate) use composer::{
    CommandRow, ComposerIntent, PickFailure, PickIntent, Shown as ComposerShown, SourceRead,
    SourceScope,
};
pub(crate) use drafts::Shown as DraftsShown;
pub(crate) use sends::{SendGate, SendIntent};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    sync::{
        Arc, Weak,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
    time::Duration,
};
use tokio::{
    runtime::Handle as Runtime,
    sync::{mpsc, oneshot, watch},
};

const STATE_CHANGED: &str = "chat:state-changed";
const INVENTORY_CHANGED: &str = "invocable-inventory:changed";
const BOTS_CHANGED: &str = "bots:changed";
const CHAT_EVENT: &str = "chat:event";
const PREFERENCES_CHANGED: &str = "preferences:changed";
const PREFERENCES_SYNCED: &str = "preferences:synced";
const OBSERVED: [&str; 6] = [
    STATE_CHANGED,
    INVENTORY_CHANGED,
    BOTS_CHANGED,
    CHAT_EVENT,
    PREFERENCES_CHANGED,
    PREFERENCES_SYNCED,
];
const RECOVERY: Duration = Duration::from_millis(150);
const BUFFER: usize = 128;
const MAX_ENTRIES: usize = 20;
const MAX_WEIGHT: usize = 8 * 1024 * 1024;
const SWITCH_RETRIES: u32 = 4;
const RECEIPT_RETRIES: u32 = 3;

pub(crate) enum Intent {
    SetConnected {
        connected: bool,
        generation: u64,
    },
    Open {
        chat: ChatRef,
        generation: u64,
    },
    OpenCurrent {
        chat: ChatRef,
        expected: u64,
    },
    LoadOlder,
    Leave {
        expected: Option<u64>,
        generation: u64,
    },
    ToggleTurn(String),
    SetFooterTurns(Vec<String>),
    SetVisuals(bool),
    SetReadReceipts(bool),
    InvalidateReadReceipts,
    RetryReadReceipts,
    CloseTab(String),
    Refresh {
        chat: ChatRef,
        generation: u64,
    },
    RestoreConnection {
        catalog_loaded: bool,
    },
    BindActivity(crate::activity::Handle),
    BindPipelines(crate::pipelines::Handle),
    TrackTurns(bool),
    Close,
    FlushDrafts,
    Send(SendIntent),
    Stop(ChatRef),
    CreateChat {
        expected: Option<u64>,
        workspace: String,
        title: Option<String>,
    },
    CreateTab {
        expected: Option<u64>,
        project_id: String,
        worktree_id: String,
    },
    SetWorkspaces(Vec<String>),
    SetDraft {
        chat: ChatRef,
        text: String,
        seq: u64,
    },
    ClearSentDraft {
        chat: ChatRef,
        text: String,
    },
    ImportAttachment {
        scope: ChatRef,
        filename: String,
        bytes: Vec<u8>,
    },
    DeleteAttachment {
        scope: ChatRef,
        filename: String,
    },
    Composer(ComposerIntent),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum FailKind {
    Link,
    Refused,
    NotSent,
    CreationNotSent,
    Other,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Failure {
    pub(crate) message: String,
    pub(crate) kind: FailKind,
    pub(crate) code: Option<String>,
}

impl Failure {
    pub(crate) fn link(key: CopyKey) -> Self {
        Self::link_text(copy::text(key))
    }
    pub(crate) fn link_text(message: &str) -> Self {
        Self {
            message: message.into(),
            kind: FailKind::Link,
            code: None,
        }
    }
}

pub(crate) fn transport_failure(error: &Error) -> Failure {
    sends::transport(error)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Outcome {
    Opened {
        selected: bool,
        generation: u64,
    },
    Sent {
        accepted: bool,
    },
    Created(ChatRef),
    Stored {
        filename: String,
        path: String,
        size: i64,
    },
    Changed {
        applied: bool,
    },
    Saved {
        revision: i64,
    },
    Forked(ChatRef),
    Inventory {
        commands: Vec<CommandRow>,
        unsettled: bool,
    },
    Catalog(String),
    Selections(Option<String>),
}

#[derive(Debug, Clone)]
pub(crate) struct Settled {
    pub(crate) revision: u64,
    pub(crate) failure: Option<Failure>,
    pub(crate) outcome: Option<Outcome>,
}

pub(crate) type Waiter = oneshot::Sender<Settled>;
type Done = Vec<(Waiter, Option<Failure>, Option<Outcome>)>;

enum OpenError {
    Rpc(Error),
    Thrown(Thrown),
}

fn describe(error: &OpenError) -> Failure {
    match error {
        OpenError::Rpc(e) => match failures::read_failure(e) {
            Some(message) => Failure {
                message,
                kind: FailKind::Link,
                code: None,
            },
            None => Failure {
                message: copy::text(CopyKey::ReadFailed).into(),
                kind: FailKind::Other,
                code: None,
            },
        },
        OpenError::Thrown(Thrown::Invalid) => Failure {
            message: copy::text(CopyKey::InvalidMessage).into(),
            kind: FailKind::Link,
            code: None,
        },
        OpenError::Thrown(Thrown::Cast) => Failure {
            message: copy::text(CopyKey::ReadFailed).into(),
            kind: FailKind::Other,
            code: None,
        },
    }
}

pub(crate) enum CommandError {
    Rpc(Error),
    Invalid,
    Rejected(String),
    Format,
}

impl CommandError {
    pub(crate) fn link_message(&self) -> Option<String> {
        match self {
            CommandError::Rpc(e) => crate::failures::read_failure(e),
            CommandError::Invalid => Some(copy::text(CopyKey::InvalidMessage).into()),
            CommandError::Rejected(reason) => Some(reason.clone()),
            CommandError::Format => None,
        }
    }
    fn failure(&self) -> Failure {
        match self {
            CommandError::Rpc(e) => describe(&OpenError::Rpc(e.clone())),
            CommandError::Invalid => describe(&OpenError::Thrown(Thrown::Invalid)),
            CommandError::Rejected(reason) => Failure {
                message: reason.clone(),
                kind: FailKind::Link,
                code: None,
            },
            CommandError::Format => Failure {
                message: copy::text(CopyKey::ReadFailed).into(),
                kind: FailKind::Other,
                code: None,
            },
        }
    }
}

enum Msg {
    Intent(Intent, Option<Waiter>),
    Push(push::Push),
    Lagged,
    Opened {
        read: u64,
        chat: ChatRef,
        result: std::result::Result<Option<(Dv, Dv)>, OpenError>,
        waiter: Option<Waiter>,
    },
    ConnectionRestored {
        connection: u64,
        failure: Option<Failure>,
        waiter: Option<Waiter>,
    },
    Recover(u64),
    Older {
        read: u64,
        revision: i64,
        result: Result<Value>,
        waiter: Option<Waiter>,
    },
    Done {
        waiter: Option<Waiter>,
        failure: Option<Failure>,
        outcome: Option<Outcome>,
    },
    Marked {
        generation: u64,
        key: String,
        revision: i64,
        result: std::result::Result<(), CommandError>,
    },
    ReceiptRetry(u64),
    Sent {
        attempt: PendingSend,
        result: Result<Value>,
        waiter: Option<Waiter>,
    },
    Cancelled {
        epoch: u64,
        result: Result<Value>,
        waiter: Option<Waiter>,
    },
    Archived {
        chat: ChatRef,
        generation: u64,
        waiter: Option<Waiter>,
        failure: Option<Failure>,
    },
    Created {
        generation: u64,
        select: bool,
        result: std::result::Result<sends::Creation, Failure>,
        waiter: Option<Waiter>,
    },
    DraftsFlush(u64),
    DraftsWritten(bool),
    TailsFlush(u64),
    Composer(composer::Event),
    SuggestionsSwitch {
        rev: u64,
        enabled: Option<bool>,
    },
    SwitchRetry(u64),
    BotRead {
        key: String,
        bot: Option<Option<chat::bot::BotIdentity>>,
    },
}

impl Msg {
    fn saves_drafts(&self) -> bool {
        matches!(
            self,
            Self::Intent(Intent::SetDraft { .. } | Intent::ClearSentDraft { .. }, _)
                | Self::DraftsWritten(_)
        )
    }
}

#[derive(Debug, Default)]
pub(crate) struct FeedSnapshot {
    pub(crate) order: Vec<Arc<Presented>>,
    pub(crate) rows: Vec<FeedEntry>,
    pub(crate) feedback_turns: Vec<(String, String)>,
    latest_timer: Option<turns::LatestTimer>,
    pub(crate) results: HashMap<u64, (u64, Arc<Vec<ToolResult>>)>,
}

#[derive(Debug, Clone, PartialEq)]
pub(crate) struct FeedEntry {
    pub(crate) key: String,
    pub(crate) keyed: bool,
    pub(crate) row: Row,
    pub(crate) results_rev: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct TabRow {
    pub(crate) id: String,
    pub(crate) title: String,
    pub(crate) unread: bool,
    pub(crate) running: bool,
    pub(crate) needs_input: bool,
}

#[derive(Debug)]
pub(crate) struct Selected {
    pub(crate) chat: ChatRef,
    pub(crate) state: ChatState,
    pub(crate) title: String,
    pub(crate) running: bool,
    pub(crate) awaiting_input: bool,
    pub(crate) has_pending_decision: bool,
    pub(crate) runtime_error: Option<String>,
    pub(crate) tabs: Vec<TabRow>,
    pub(crate) feed: Arc<FeedSnapshot>,
    pub(crate) prompt_suggestion: Option<String>,
}

#[derive(Debug)]
pub(crate) struct Published {
    pub(crate) revision: u64,
    pub(crate) generation: u64,
    pub(crate) connected: bool,
    pub(crate) activity_connected: bool,
    pub(crate) loading: bool,
    pub(crate) loading_older: bool,
    pub(crate) hydrating: bool,
    pub(crate) ready: bool,
    pub(crate) error: Option<String>,
    pub(crate) error_revision: u64,
    pub(crate) selected: Option<Selected>,
    pub(crate) sending: bool,
    pub(crate) pending: Option<PendingSend>,
    pub(crate) confirmed: Option<PendingSend>,
    pub(crate) successful_turns: Vec<String>,
    pub(crate) drafts: Arc<DraftsShown>,
    pub(crate) drafts_rev: u64,
    pub(crate) draft_seq: u64,
    pub(crate) composer: ComposerShown,
}

#[derive(Debug, Clone)]
pub(crate) struct Peer {
    pub(crate) computer: String,
    pub(crate) surface: &'static str,
    pub(crate) scope: Scope,
}

impl Peer {
    pub(crate) fn main(computer: String, scope: Scope) -> Self {
        Self {
            computer,
            surface: MAIN,
            scope,
        }
    }
    pub(crate) fn orchestrator(computer: String, scope: Scope) -> Self {
        Self {
            computer,
            surface: APP_ADVISOR,
            scope,
        }
    }
    pub(crate) fn on(&self, surface: &'static str) -> Self {
        Self {
            surface,
            ..self.clone()
        }
    }
    fn drafts(&self) -> DraftsRecord {
        if self.surface == APP_ADVISOR {
            DraftsRecord::Orchestrator
        } else {
            DraftsRecord::Chat
        }
    }
    pub(crate) fn sees(&self, message: &Dv) -> bool {
        let Dv::Map(message) = message else {
            return true;
        };
        let Dv::Map(payload) = message.get("payload") else {
            return true;
        };
        let surface = payload.get("surface");
        surface.is_null() || surface.is_str(self.surface)
    }
}

#[derive(Clone)]
pub(crate) struct Handle {
    inbox: mpsc::UnboundedSender<Msg>,
    view: View<Published>,
    peer: Peer,
    saved: Arc<crate::saved::Tails>,
}

pub(crate) struct SavedFeed {
    pub(crate) chat: ChatRef,
    pub(crate) transcript_revision: i64,
    pub(crate) feed: Arc<FeedSnapshot>,
}

impl Handle {
    pub(crate) fn start(
        inner: &Arc<Inner>,
        runtime: &Runtime,
        computer: String,
        surface: &'static str,
    ) -> Self {
        let (scope, writes) = inner.writing_scope();
        let peer = Peer {
            computer,
            surface,
            scope: scope.clone(),
        };
        let (inbox, rx) = mpsc::unbounded_channel();
        let computer = peer.computer.clone();
        let records = format!("chats/{computer}/{}", peer.surface);
        let earlier = inner.flushed(Some(&records));
        inner.flushes(Flusher::new(records, &inbox, |tx| {
            Msg::Intent(Intent::FlushDrafts, Some(tx))
        }));
        let mut actor = Actor::new(Arc::downgrade(inner), inbox.clone(), peer.clone());
        actor.writes = Some(writes);
        let mut saved = crate::saved::Tails::default();
        if surface == MAIN {
            saved = crate::saved::Tails::decode(
                crate::saved::read(inner, &scope, &computer, CachedRecord::Transcripts).as_ref(),
            );
            actor.tails = tails::Tails::new(Some(saved.clone()));
        }
        let (publish, view) = watch::channel(Arc::new(actor.published()));
        let pushes = inbox.clone();
        actor.pushes = Some(inner.pushes.subscribe(
            Filter {
                computer: Some(computer),
                channels: &OBSERVED,
                unreadable: false,
                sessions: false,
            },
            Box::new(move |delivery| {
                pushes
                    .send(match delivery {
                        Delivery::Push(push) => Msg::Push(push),
                        Delivery::Lagged { .. } | Delivery::Opened => Msg::Lagged,
                    })
                    .is_ok()
            }),
        ));
        let settled = inner.settled(&scope);
        runtime.spawn(actor.run(
            Inbox::new(rx, scope.clone()).keeping(Msg::saves_drafts),
            publish,
            scope.clone(),
            async move {
                settled.await;
                earlier.await;
            },
        ));
        Self {
            inbox,
            view: View::new(view, scope),
            peer,
            saved: Arc::new(saved),
        }
    }
    pub(crate) fn saved(&self, key: &str, visuals: bool) -> Option<SavedFeed> {
        let mut feeds = Actor::new(Weak::new(), self.inbox.clone(), self.peer.clone());
        feeds.visuals = visuals;
        let state = self.saved.state(key, &mut feeds.uids)?;
        Some(SavedFeed {
            feed: feeds.project(&state),
            transcript_revision: state.transcript_revision,
            chat: state.chat,
        })
    }
    pub(crate) fn view(&self) -> View<Published> {
        self.view.clone()
    }
    pub(crate) fn scope(&self) -> &Scope {
        self.view.scope()
    }
    pub(crate) fn peer(&self) -> &Peer {
        &self.peer
    }
    pub(crate) fn send(&self, intent: Intent, waiter: Option<Waiter>) -> Result<()> {
        self.scope().check()?;
        self.inbox
            .send(Msg::Intent(intent, waiter))
            .map_err(|_| shutdown_failure())
    }
}

type Shown = (feed::ReplyContext, Option<feed::Part>, Vec<String>);

#[derive(Default)]
struct Shared {
    reads: AtomicU64,
    connected: AtomicBool,
}

#[derive(Default)]
struct Receipts {
    enabled: bool,
    held: bool,
    marks: HashMap<String, Mark>,
    latest: Option<(String, ChatRef, i64)>,
    attempted: Option<(String, i64)>,
    busy: bool,
    failed: bool,
    generation: u64,
    retries: u32,
    retry: Option<u64>,
    timers: u64,
}

struct Mark {
    revision: i64,
    pending: bool,
}

impl Receipts {
    fn settle(&mut self, key: &str, revision: i64, applied: bool) {
        let Some(mark) = self.marks.get_mut(key) else {
            return;
        };
        if mark.revision != revision {
            return;
        }
        if applied {
            mark.pending = false;
        } else {
            self.marks.remove(key);
        }
    }

    fn covered(&self, key: &str, revision: i64) -> bool {
        self.marks.get(key).is_some_and(|m| revision <= m.revision)
    }

    fn prune(&mut self, selected: Option<(&str, i64)>) {
        if let Some((key, revision)) = selected
            && self
                .marks
                .get(key)
                .is_some_and(|m| !m.pending && m.revision < revision)
        {
            self.marks.remove(key);
        }
        if self.marks.len() > MAX_ENTRIES {
            self.marks
                .retain(|k, m| m.pending || selected.is_some_and(|(key, _)| key == k));
        }
    }
}

#[derive(Default)]
struct Cache {
    entries: Vec<(String, ChatState, usize)>,
}

fn weigh(value: &Dv) -> usize {
    match value {
        Dv::Null => 8,
        Dv::Str(s) => 32 + s.encode_utf16().count() * 2,
        Dv::Bytes(b) => 32 + b.len(),
        Dv::Map(m) => weigh_map(m),
        Dv::List(items) => 32 + items.iter().map(|v| 8 + weigh(v)).sum::<usize>(),
        _ => 16,
    }
}

fn weigh_map(map: &DvMap) -> usize {
    64 + map
        .iter()
        .map(|(k, v)| 32 + 32 + k.encode_utf16().count() * 2 + weigh(v))
        .sum::<usize>()
}

fn weigh_state(state: &ChatState) -> usize {
    let scope = &state.scope;
    let list = |maps: &[DvMap]| 32 + maps.iter().map(|m| 8 + weigh_map(m)).sum::<usize>();
    32 + 8
        + 32
        + state.chat.key().len() * 2
        + 8
        + weigh_map(&state.tab)
        + 8
        + weigh_map(&state.runtime)
        + 8
        + list(&scope.tabs)
        + 8
        + weigh_map(&scope.runtime)
        + 8
        + list(&scope.questions)
        + 8
        + list(&scope.approvals)
        + state
            .messages
            .iter()
            .map(|m| 8 + weigh_map(&m.raw))
            .sum::<usize>()
}

impl Cache {
    fn position(&self, key: &str) -> Option<usize> {
        self.entries.iter().position(|(k, _, _)| k == key)
    }
    fn peek(&self, key: &str) -> Option<&ChatState> {
        self.position(key).map(|i| &self.entries[i].1)
    }
    fn get_mut(&mut self, key: &str) -> Option<&mut ChatState> {
        let i = self.position(key)?;
        Some(&mut self.entries[i].1)
    }
    fn read(&mut self, key: &str) -> bool {
        match self.position(key) {
            Some(i) => {
                let entry = self.entries.remove(i);
                self.entries.push(entry);
                true
            }
            None => false,
        }
    }
    fn keys(&self) -> Vec<String> {
        self.entries.iter().map(|(k, _, _)| k.clone()).collect()
    }
    fn put(&mut self, key: &str, state: Option<ChatState>, retained: Option<&str>) {
        let state = match (state, self.position(key)) {
            (Some(state), Some(i)) => {
                self.entries.remove(i);
                state
            }
            (Some(state), None) => state,
            (None, Some(i)) => self.entries.remove(i).1,
            (None, None) => return,
        };
        let weight = weigh_state(&state);
        self.entries.push((key.to_owned(), state, weight));
        self.trim(retained);
    }
    fn trim(&mut self, retained: Option<&str>) {
        let mut i = 0;
        while i < self.entries.len() {
            let total: usize = self.entries.iter().map(|(_, _, w)| w).sum();
            if self.entries.len() <= MAX_ENTRIES && total <= MAX_WEIGHT {
                break;
            }
            if Some(self.entries[i].0.as_str()) == retained {
                i += 1;
                continue;
            }
            self.entries.remove(i);
        }
    }
}

#[derive(PartialEq, Default)]
struct FeedInputs {
    key: String,
    uids: Vec<u64>,
    running: bool,
    visuals: bool,
    expanded: Vec<String>,
    footers: Vec<String>,
    end_reasons: BTreeMap<String, String>,
    bot_chat: bool,
}

struct Actor {
    inner: Weak<Inner>,
    inbox: mpsc::UnboundedSender<Msg>,
    peer: Peer,
    pushes: Option<push::Subscription>,
    bot_read: (bool, bool),
    shared: Arc<Shared>,
    uids: Uids,
    revision: u64,
    disposed: bool,
    connected: bool,
    completions: turns::Completions,
    closing_tab: Option<(u64, String)>,
    refresh_after_open: bool,
    deferred_composer_read: Option<u64>,
    restoration: connection::Restoration,
    synchronized: bool,
    loading: bool,
    loading_older: bool,
    hydrating: bool,
    overflow: bool,
    generation: u64,
    selection_epoch: u64,
    reads: u64,
    error: Option<String>,
    error_revision: u64,
    selected: Option<String>,
    cache: Cache,
    buffer: Vec<DvMap>,
    recovery: Option<u64>,
    timers: u64,
    receipts: Receipts,
    visuals: bool,
    expanded: HashSet<String>,
    footers: HashSet<String>,
    inputs: FeedInputs,
    feed: Arc<FeedSnapshot>,
    presented: HashMap<u64, (Shown, Option<Arc<Presented>>)>,
    results: HashMap<u64, (u64, Arc<Vec<ToolResult>>)>,
    results_revs: u64,
    sending: bool,
    pending: Option<PendingSend>,
    confirmed: Option<PendingSend>,
    workspaces: Vec<String>,
    drafts: drafts::Drafts,
    writes: Option<Writes>,
    composer: composer::Composer,
    tails: tails::Tails,
    suggestions: Suggestions,
    suggestions_enabled: Option<bool>,
    suggestions_rev: u64,
    switch_retries: (u64, u32),
}

impl Actor {
    fn new(inner: Weak<Inner>, inbox: mpsc::UnboundedSender<Msg>, peer: Peer) -> Self {
        Self {
            inner,
            inbox,
            peer,
            pushes: None,
            bot_read: (false, false),
            shared: Arc::default(),
            uids: Uids::default(),
            revision: 0,
            disposed: false,
            connected: false,
            completions: turns::Completions::default(),
            closing_tab: None,
            refresh_after_open: false,
            deferred_composer_read: None,
            restoration: connection::Restoration::default(),
            synchronized: false,
            loading: false,
            loading_older: false,
            hydrating: false,
            overflow: false,
            generation: 0,
            selection_epoch: 0,
            reads: 0,
            error: None,
            error_revision: 0,
            selected: None,
            cache: Cache::default(),
            buffer: Vec::new(),
            recovery: None,
            timers: 0,
            receipts: Receipts::default(),
            visuals: false,
            expanded: HashSet::new(),
            footers: HashSet::new(),
            inputs: FeedInputs::default(),
            feed: Arc::default(),
            presented: HashMap::new(),
            results: HashMap::new(),
            results_revs: 0,
            sending: false,
            pending: None,
            confirmed: None,
            workspaces: Vec::new(),
            drafts: drafts::Drafts::default(),
            writes: None,
            composer: composer::Composer::default(),
            tails: tails::Tails::default(),
            suggestions: Suggestions::default(),
            suggestions_enabled: None,
            suggestions_rev: 0,
            switch_retries: (0, 0),
        }
    }

    fn set_suggestions_enabled(&mut self, enabled: bool) {
        self.suggestions_enabled = Some(enabled);
        if !enabled {
            self.suggestions.clear();
        }
    }

    async fn run(
        mut self,
        mut rx: Inbox<Msg>,
        publish: watch::Sender<Arc<Published>>,
        scope: Scope,
        settled: impl Future<Output = ()>,
    ) {
        settled.await;
        self.load_drafts(&scope).await;
        self.revision += 1;
        publish.send_replace(Arc::new(self.published()));
        while let Some(msg) = rx.recv(|| Msg::Intent(Intent::Close, None)).await {
            let mut done = Vec::new();
            self.apply(msg, &mut done);
            self.note_tail();
            self.observe_sends();
            self.observe_composer();
            self.observe_receipts();
            self.revision += 1;
            publish.send_replace(Arc::new(self.published()));
            for (waiter, failure, outcome) in done {
                let _ = waiter.send(Settled {
                    revision: self.revision,
                    failure,
                    outcome,
                });
            }
            if self.disposed {
                break;
            }
        }
        self.pushes = None;
        if !rx.live() {
            let mut left = Actor::new(self.inner.clone(), self.inbox.clone(), self.peer.clone());
            publish.send_replace(Arc::new(left.published()));
        }
    }

    async fn load_drafts(&mut self, scope: &Scope) {
        let Some(inner) = self.inner.upgrade() else {
            return;
        };
        let Some(account) = inner.records_account(scope).await else {
            return;
        };
        let store = inner.store.clone();
        let (who, computer, record) = (
            account.clone(),
            self.peer.computer.clone(),
            self.peer.drafts(),
        );
        let record =
            tokio::task::spawn_blocking(move || store.chat_drafts(&who, &computer, record))
                .await
                .ok()
                .and_then(std::result::Result::ok)
                .flatten();
        self.drafts = drafts::Drafts::load(Some(account), record.as_ref(), drafts::now_ms());
    }

    fn ready(&self) -> bool {
        self.connected
            && self.synchronized
            && !self.loading
            && !self
                .closing_tab_key()
                .is_some_and(|key| self.selected.as_deref() == Some(key))
    }

    fn closing_tab_key(&self) -> Option<&str> {
        self.closing_tab.as_ref().map(|(_, key)| key.as_str())
    }
    fn state(&self) -> Option<&ChatState> {
        self.cache.peek(self.selected.as_deref()?)
    }
    fn set_error(&mut self, error: Option<String>) {
        self.error = error;
        self.error_revision += 1;
    }
    fn bump(&mut self, given: u64) {
        self.generation = (self.generation + 1).max(given);
        self.selection_epoch += 1;
        self.retire_reads();
    }
    fn retire_reads(&mut self) {
        self.refresh_after_open = false;
        self.reads += 1;
        self.shared.reads.store(self.reads, Ordering::SeqCst);
    }
    fn put_selected(&mut self) {
        if let Some(key) = self.selected.clone() {
            self.cache.put(&key, None, Some(&key));
        }
    }

    fn spawn<F>(&self, work: impl FnOnce(Arc<Inner>, Peer) -> F + Send + 'static)
    where
        F: std::future::Future<Output = Msg> + Send + 'static,
    {
        let (Some(inner), inbox, peer) =
            (self.inner.upgrade(), self.inbox.clone(), self.peer.clone())
        else {
            return;
        };
        tokio::spawn(async move {
            let msg = work(inner, peer).await;
            let _ = inbox.send(msg);
        });
    }

    fn apply(&mut self, msg: Msg, done: &mut Done) {
        match msg {
            Msg::Intent(intent, waiter) => self.intent(intent, waiter, done),
            Msg::Push(push) => self.push(&push.message),
            Msg::Lagged => {
                self.suggestions.clear();
                self.suggestions_enabled = None;
                self.suggestions_rev += 1;
                self.read_suggestions_switch();
                if self.connected && self.selected.is_some() && !self.hydrating {
                    self.schedule_recovery();
                }
            }
            Msg::Opened {
                read,
                chat,
                result,
                waiter,
            } => {
                let selected =
                    !self.disposed && read == self.reads && matches!(&result, Ok(Some(_)));
                let failure = self.opened(read, chat, result);
                if failure.is_none() && selected && self.recovery.is_some() {
                    self.deferred_composer_read = Some(read);
                } else {
                    let refresh = match &failure {
                        Some(failure) => composer::RefreshResult::Failed(failure),
                        None if selected && self.synchronized => composer::RefreshResult::Hydrated,
                        None => composer::RefreshResult::Incomplete,
                    };
                    self.composer_opened(read, refresh, done);
                }
                let restoring = self.restoration.read == Some(read);
                if restoring {
                    self.restoration.read = None;
                }
                let failed = failure.is_some();
                if restoring && failure.is_none() {
                    self.composer_intent(ComposerIntent::Restore, waiter, done);
                } else if let Some(waiter) = waiter {
                    let outcome = failure.is_none().then_some(Outcome::Opened {
                        selected,
                        generation: self.generation,
                    });
                    done.push((waiter, failure, outcome));
                }
                if read == self.reads
                    && std::mem::take(&mut self.refresh_after_open)
                    && self.connected
                    && !self.disposed
                    && self.recovery.is_none()
                {
                    if failed {
                        self.schedule_recovery();
                    } else if selected && self.synchronized {
                        self.refresh(None, done);
                    }
                }
            }
            Msg::ConnectionRestored {
                connection,
                failure,
                waiter,
            } => {
                self.finish_restoring(connection, failure, waiter, done);
            }
            Msg::Recover(token) => {
                if self.recovery != Some(token) {
                    return;
                }
                self.recovery = None;
                let chat = self.state().map(|s| s.chat.clone());
                if let Some(chat) = chat
                    && self.connected
                {
                    self.open(chat, None, None, done);
                }
            }
            Msg::Older {
                read,
                revision,
                result,
                waiter,
            } => {
                self.older(read, revision, result);
                if let Some(waiter) = waiter {
                    done.push((waiter, None, None));
                }
            }
            Msg::Done {
                waiter,
                failure,
                outcome,
            } => {
                if let Some(waiter) = waiter {
                    done.push((waiter, failure, outcome));
                }
            }
            Msg::Marked {
                generation,
                key,
                revision,
                result,
            } => self.marked(generation, &key, revision, result),
            Msg::Sent {
                attempt,
                result,
                waiter,
            } => self.sent(attempt, result, waiter, done),
            Msg::Cancelled {
                epoch,
                result,
                waiter,
            } => self.cancelled(epoch, result, waiter, done),
            Msg::Archived {
                chat,
                generation,
                waiter,
                failure,
            } => {
                self.archived(chat, generation, waiter, failure, done);
            }
            Msg::Created {
                generation,
                select,
                result,
                waiter,
            } => {
                self.created(generation, select, result, waiter, done);
            }
            Msg::DraftsFlush(token) => {
                if self.drafts.timer == Some(token) {
                    self.write_drafts(false);
                }
            }
            Msg::TailsFlush(token) => {
                if self.tails.timer == Some(token) {
                    self.store_tails();
                }
            }
            Msg::Composer(event) => self.composer_event(event, done),
            Msg::BotRead { key, bot } => self.bot_read(&key, bot),
            Msg::SuggestionsSwitch { rev, enabled } => match enabled {
                Some(enabled) if rev == self.suggestions_rev => {
                    self.set_suggestions_enabled(enabled);
                }
                Some(_) => {}
                None => self.retry_suggestions_switch(rev),
            },
            Msg::SwitchRetry(rev) => {
                if rev == self.suggestions_rev && self.suggestions_enabled.is_none() {
                    self.read_suggestions_switch();
                }
            }
            Msg::DraftsWritten(written) => {
                if !written {
                    self.drafts.dirty = true;
                }
            }
            Msg::ReceiptRetry(token) => {
                if self.receipts.retry == Some(token) {
                    self.receipts.retry = None;
                    self.receipts.attempted = None;
                    self.flush_receipts();
                }
            }
        }
        if let Some(read) = self.deferred_composer_read
            && (read != self.reads || self.recovery.is_none())
        {
            self.deferred_composer_read = None;
            self.composer_opened(read, composer::RefreshResult::Incomplete, done);
        }
    }

    fn intent(&mut self, intent: Intent, waiter: Option<Waiter>, done: &mut Done) {
        let mut settle = |failure: Option<Failure>, waiter: Option<Waiter>| {
            if let Some(waiter) = waiter {
                done.push((waiter, failure, None));
            }
        };
        match intent {
            Intent::SetConnected {
                connected,
                generation,
            } => {
                if self.connected != connected {
                    self.composer_connection();
                    self.restoration.connection += 1;
                }
                self.receipts.held = false;
                if !connected {
                    self.receipts.marks.retain(|_, m| m.pending);
                }
                self.connected = connected;
                self.shared.connected.store(connected, Ordering::SeqCst);
                if !connected {
                    self.suggestions.clear();
                    self.suggestions_enabled = None;
                    self.suggestions_rev += 1;
                    self.restoration.read = None;
                    self.restoration.set_activity(false, None);
                    self.synchronized = false;
                    self.bump(generation);
                    self.hydrating = false;
                    self.loading = false;
                    self.loading_older = false;
                    self.recovery = None;
                    self.buffer.clear();
                }
                settle(None, waiter);
            }
            Intent::Open { chat, generation } => {
                self.receipts.held = false;
                self.open(chat, Some(generation), waiter, done);
            }
            Intent::OpenCurrent { chat, expected } => {
                if self.generation == expected {
                    self.select_chat(chat, waiter, done);
                } else {
                    settle(None, waiter);
                }
            }
            Intent::LoadOlder => self.load_older(waiter, done),
            Intent::Leave {
                expected,
                generation,
            } => {
                self.receipts.held = false;
                self.leave(expected, generation, waiter, done);
            }
            Intent::ToggleTurn(key) => {
                if !self.expanded.remove(&key) {
                    self.expanded.insert(key);
                }
                settle(None, waiter);
            }
            Intent::SetFooterTurns(keys) => {
                self.footers = keys.into_iter().collect();
                settle(None, waiter);
            }
            Intent::SetVisuals(shown) => {
                self.visuals = shown;
                settle(None, waiter);
            }
            Intent::SetReadReceipts(enabled) => {
                if enabled && !self.receipts.enabled {
                    self.receipts.held = false;
                }
                self.receipts.enabled = enabled;
                settle(None, waiter);
            }
            Intent::InvalidateReadReceipts => {
                self.invalidate_receipts();
                settle(None, waiter);
            }
            Intent::RetryReadReceipts => {
                self.receipts.held = false;
                self.receipts.retry = None;
                self.receipts.retries = 0;
                self.receipts.attempted = None;
                self.flush_receipts();
                settle(None, waiter);
            }
            Intent::CloseTab(id) => self.close_tab(id, waiter, done),
            Intent::Refresh { chat, generation } => {
                if self.generation == generation
                    && self.selected.as_deref() == Some(chat.key().as_str())
                {
                    self.refresh(waiter, done);
                } else {
                    settle(None, waiter);
                }
            }
            Intent::RestoreConnection { catalog_loaded } => {
                self.restore_connection(catalog_loaded, waiter, done);
            }
            Intent::BindActivity(activity) => {
                self.restoration.activity = Some(activity);
                settle(None, waiter);
            }
            Intent::BindPipelines(pipelines) => {
                self.restoration.pipelines = Some(pipelines);
                settle(None, waiter);
            }
            Intent::TrackTurns(enabled) => {
                self.completions.tracking = enabled;
                self.completions.stop();
                settle(None, waiter);
            }

            Intent::Close => {
                self.store_tails();
                self.disposed = true;
                self.retire_reads();
                self.recovery = None;
                self.invalidate_receipts();
                self.store_drafts();
                settle(None, waiter);
            }
            Intent::FlushDrafts => {
                self.store_drafts();
                settle(None, waiter);
            }
            Intent::Send(send) => self.send(send, waiter, done),
            Intent::Stop(chat) => self.stop(chat, waiter, done),
            Intent::CreateChat {
                expected,
                workspace,
                title,
            } => {
                if expected.is_none_or(|generation| generation == self.generation) {
                    self.create_chat(workspace, title, waiter, done);
                } else {
                    settle(None, waiter);
                }
            }
            Intent::CreateTab {
                expected,
                project_id,
                worktree_id,
            } => {
                if expected.is_none_or(|generation| generation == self.generation) {
                    self.create_tab(project_id, worktree_id, false, waiter, done);
                } else {
                    settle(None, waiter);
                }
            }
            Intent::SetWorkspaces(ids) => {
                self.workspaces = ids;
                settle(None, waiter);
            }
            Intent::SetDraft { chat, text, seq } => {
                self.set_draft(&chat, &text, seq);
                settle(None, waiter);
            }
            Intent::ClearSentDraft { chat, text } => {
                self.clear_sent_draft(&chat, &text);
                settle(None, waiter);
            }
            Intent::ImportAttachment {
                scope,
                filename,
                bytes,
            } => self.import_attachment(scope, filename, bytes, waiter),
            Intent::DeleteAttachment { scope, filename } => {
                self.delete_attachment(scope, filename, waiter);
            }
            Intent::Composer(intent) => self.composer_intent(intent, waiter, done),
        }
    }

    fn open(&mut self, chat: ChatRef, host: Option<u64>, waiter: Option<Waiter>, done: &mut Done) {
        if !self.connected {
            if let Some(waiter) = waiter {
                done.push((waiter, Some(Failure::link(CopyKey::ReconnectFirst)), None));
            }
            return;
        }
        let key = chat.key();
        if self.selected.as_deref() != Some(key.as_str()) {
            self.store_tails();
            self.suggestions.clear();
        }
        match host {
            Some(given) => self.bump(given),
            None => {
                let same_chat = self.selected.as_deref() == Some(key.as_str());
                let previous_read = self.reads;
                if !same_chat {
                    self.selection_epoch += 1;
                }
                self.retire_reads();
                if same_chat {
                    self.replace_composer_read(previous_read);
                }
            }
        }
        let read = self.reads;
        self.recovery = None;
        self.synchronized = false;
        self.selected = Some(key.clone());
        if !self.cache.read(&key) {
            self.cache
                .put(&key, Some(ChatState::new(chat.clone())), Some(&key));
        }
        self.cache.trim(Some(&key));
        self.loading = true;
        self.loading_older = false;
        self.set_error(None);
        self.hydrating = true;
        self.overflow = false;
        self.buffer.clear();
        let shared = self.shared.clone();
        let opened = chat.clone();
        self.spawn(move |inner, peer| async move {
            let result = read_chat(&inner, &peer, &chat, || {
                shared.reads.load(Ordering::SeqCst) == read
            })
            .await;
            Msg::Opened {
                read,
                chat: opened,
                result,
                waiter,
            }
        });
    }

    fn opened(
        &mut self,
        read: u64,
        chat: ChatRef,
        result: std::result::Result<Option<(Dv, Dv)>, OpenError>,
    ) -> Option<Failure> {
        if read != self.reads || self.disposed {
            return None;
        }
        let (snapshot, page) = match result {
            Ok(Some(read)) => read,
            Ok(None) => return None,
            Err(error) => return Some(self.open_failed(&error)),
        };
        match self.hydrate(chat, &snapshot, &page) {
            Ok(recover) => {
                self.buffer.clear();
                self.hydrating = false;
                self.loading = false;
                self.synchronized = !recover;
                if recover {
                    self.schedule_recovery();
                }
                None
            }
            Err(thrown) => Some(self.open_failed(&OpenError::Thrown(thrown))),
        }
    }

    fn open_failed(&mut self, error: &OpenError) -> Failure {
        let failure = describe(error);
        self.hydrating = false;
        self.loading = false;
        self.buffer.clear();
        self.set_error(Some(failure.message.clone()));
        failure
    }

    fn hydrate(
        &mut self,
        chat: ChatRef,
        snapshot: &Dv,
        page: &Dv,
    ) -> std::result::Result<bool, Thrown> {
        let key = chat.key();
        let mut next = ChatState::new(chat);
        next.hydrate(object(snapshot)?, object(page)?, &mut self.uids)?;
        let mut recover = self.overflow;
        for event in std::mem::take(&mut self.buffer) {
            if next.apply(&event, &mut self.uids)? == Applied::Resync {
                recover = true;
                break;
            }
        }
        if let Some(previous) = self.cache.peek(&key) {
            next.retain_older(previous)?;
            reuse_unchanged(&mut next, previous);
        }
        self.cache.put(&key, Some(next), Some(&key));
        Ok(recover)
    }

    fn schedule_recovery(&mut self) {
        self.synchronized = false;
        if self.recovery.is_some() || !self.connected {
            return;
        }
        self.loading = true;
        self.timers += 1;
        let token = self.timers;
        self.recovery = Some(token);
        let inbox = self.inbox.clone();
        tokio::spawn(async move {
            tokio::time::sleep(RECOVERY).await;
            let _ = inbox.send(Msg::Recover(token));
        });
    }

    fn read_suggestions_switch(&mut self) {
        if !self.connected || self.disposed {
            return;
        }
        let rev = self.suggestions_rev;
        self.spawn(move |inner, peer| async move {
            let reply = call(&inner, &peer, "preferences:load", vec![]).await;
            Msg::SuggestionsSwitch {
                rev,
                enabled: reply.ok().map(|reply| {
                    !matches!(
                        dto::desktop_value(&reply).get("promptSuggestionsEnabled"),
                        Dv::Bool(false)
                    )
                }),
            }
        });
    }

    pub(super) fn retry_suggestions_switch(&mut self, rev: u64) {
        if rev != self.suggestions_rev
            || self.suggestions_enabled.is_some()
            || self.selected.is_none()
            || !self.connected
            || self.disposed
        {
            return;
        }
        let tried = if self.switch_retries.0 == rev {
            self.switch_retries.1
        } else {
            0
        };
        if tried >= SWITCH_RETRIES {
            return;
        }
        self.switch_retries = (rev, tried + 1);
        let delay = Duration::from_secs(1 << tried);
        let inbox = self.inbox.clone();
        tokio::spawn(async move {
            tokio::time::sleep(delay).await;
            let _ = inbox.send(Msg::SwitchRetry(rev));
        });
    }

    fn read_bot(&mut self) {
        if !self.connected || self.disposed {
            return;
        }
        if self.bot_read.0 {
            self.bot_read.1 = true;
            return;
        }
        let (Some(key), Some(state)) = (self.selected.clone(), self.state()) else {
            return;
        };
        if state.scope.bot.is_none() && !chat::bot::is_bot_project(&state.chat.project_id) {
            return;
        }
        let chat = state.chat.clone();
        self.bot_read = (true, false);
        self.spawn(move |inner, peer| async move {
            let reply = call(&inner, &peer, "chat:get-state", vec![scope_of(&chat)]).await;
            Msg::BotRead {
                key,
                bot: reply
                    .ok()
                    .map(|reply| chat::bot::bot_identity(dto::desktop_value(&reply).get("bot"))),
            }
        });
    }

    fn bot_read(&mut self, key: &str, bot: Option<Option<chat::bot::BotIdentity>>) {
        let again = std::mem::take(&mut self.bot_read.1);
        self.bot_read.0 = false;
        if let Some(bot) = bot
            && let Some(state) = self.cache.get_mut(key)
            && state.scope.bot != bot
        {
            state.scope.bot = bot;
            let selected = self.selected.clone();
            self.cache.put(key, None, selected.as_deref());
        }
        if again {
            self.read_bot();
        }
    }

    fn push(&mut self, message: &Value) {
        if self.disposed {
            return;
        }
        let message = dto::desktop_value(message);
        if !self.peer.sees(&message) {
            return;
        }
        if message.get("payload").get("channel").as_str() == Some(INVENTORY_CHANGED) {
            self.inventory_changed();
            return;
        }
        if message.get("payload").get("channel").as_str() == Some(BOTS_CHANGED) {
            self.read_bot();
            return;
        }
        if message.get("payload").get("channel").as_str() == Some(PREFERENCES_CHANGED) {
            self.suggestions.clear();
            return;
        }
        if let Some(preferences) = push_event(&message, PREFERENCES_SYNCED) {
            self.suggestions_rev += 1;
            self.set_suggestions_enabled(!matches!(
                preferences.get("promptSuggestionsEnabled"),
                Dv::Bool(false)
            ));
            return;
        }
        if !self.connected {
            return;
        }
        if let Some(event) = push_event(&message, CHAT_EVENT) {
            if let Some((key, next)) = suggestion::from_event(&event)
                && self.suggestions_enabled != Some(false)
                && self.selected.as_deref() == Some(key.as_str())
            {
                match self.cache.peek(&key) {
                    Some(state) if self.ready() && suggestion::superseded(&next, state) => {}
                    Some(state)
                        if self.ready()
                            && self.suggestions_enabled == Some(true)
                            && suggestion::confirmed(&next, state) =>
                    {
                        let next = suggestion::anchor(next, state);
                        self.suggestions.set(key, next);
                    }
                    _ => self.suggestions.set_pending(key, next),
                }
            }
            return;
        }
        let Some(event) = push_event(&message, STATE_CHANGED) else {
            return;
        };
        let selected = self.selected.clone();
        for key in self.cache.keys() {
            if Some(&key) == selected.as_ref() {
                continue;
            }
            let Some(state) = self.cache.get_mut(&key) else {
                continue;
            };
            if !state.chat.matches_scope(&event) {
                continue;
            }
            if state.apply(&event, &mut self.uids).is_ok() {
                self.cache.put(&key, None, selected.as_deref());
            }
        }
        let Some(key) = selected else { return };
        if !self
            .cache
            .peek(&key)
            .is_some_and(|s| s.chat.matches_scope(&event))
        {
            return;
        }
        if self.hydrating {
            if self.buffer.len() < BUFFER {
                self.buffer.push(event);
            } else {
                self.overflow = true;
            }
            return;
        }
        let applied = match self.cache.get_mut(&key) {
            Some(state) => state.apply(&event, &mut self.uids),
            None => return,
        };
        match applied {
            Ok(Applied::Done) => self.put_selected(),
            Ok(Applied::Resync) => {
                self.schedule_recovery();
                self.put_selected();
            }
            Err(_) => self.schedule_recovery(),
        }
    }

    fn load_older(&mut self, waiter: Option<Waiter>, done: &mut Done) {
        let ready = self.ready();
        let target = self.state().and_then(|s| {
            s.before
                .map(|before| (s.chat.clone(), before, s.transcript_revision))
        });
        let Some((chat, before, revision)) = target.filter(|_| ready && !self.loading_older) else {
            if let Some(waiter) = waiter {
                done.push((waiter, None, None));
            }
            return;
        };
        let read = self.reads;
        self.loading_older = true;
        self.spawn(move |inner, peer| async move {
            let mut args = target_of(&chat);
            args["before"] = json!(before);
            args["transcriptRevision"] = json!(revision);
            let result = call(&inner, &peer, "chat:get-transcript-page", vec![args]).await;
            Msg::Older {
                read,
                revision,
                result,
                waiter,
            }
        });
    }

    fn older(&mut self, read: u64, revision: i64, result: Result<Value>) {
        if self.disposed || read != self.reads {
            return;
        }
        let failure = match result {
            Err(error) => Some(describe(&OpenError::Rpc(error))),
            Ok(value) => self.prepend(revision, &dto::desktop_value(&value)).err(),
        };
        if let Some(failure) = failure {
            self.set_error(Some(failure.message));
        }
        self.loading_older = false;
    }

    fn prepend(&mut self, revision: i64, page: &Dv) -> std::result::Result<(), Failure> {
        let thrown = |t| describe(&OpenError::Thrown(t));
        let page = object(page).map_err(thrown)?;
        let key = self.selected.clone().unwrap_or_default();
        let Some(state) = self.cache.get_mut(&key) else {
            return Ok(());
        };
        if !state.accepts_older(page, revision) {
            return Err(Failure {
                message: copy::text(CopyKey::HistoryChanged).into(),
                kind: FailKind::Link,
                code: None,
            });
        }
        state.prepend_page(page, &mut self.uids).map_err(thrown)?;
        self.put_selected();
        Ok(())
    }

    fn leave(
        &mut self,
        expected: Option<u64>,
        generation: u64,
        waiter: Option<Waiter>,
        done: &mut Done,
    ) {
        if expected.is_some_and(|e| e != self.generation) {
            if let Some(waiter) = waiter {
                done.push((waiter, None, None));
            }
            return;
        }
        self.store_tails();
        self.bump(generation);
        let read = self.reads;
        self.synchronized = false;
        self.recovery = None;
        let previous = self.selected.take();
        self.suggestions.clear();
        if previous.is_some() {
            self.cache.trim(None);
        }
        self.loading = false;
        self.loading_older = false;
        self.buffer.clear();
        self.hydrating = false;
        self.expanded.clear();
        if !self.connected {
            if let Some(waiter) = waiter {
                done.push((waiter, None, None));
            }
            return;
        }
        let shared = self.shared.clone();
        self.spawn(move |inner, peer| async move {
            let failure = clear_interest(&inner, &peer, || {
                shared.reads.load(Ordering::SeqCst) == read
                    && shared.connected.load(Ordering::SeqCst)
            })
            .await
            .err()
            .map(|e| describe(&OpenError::Rpc(e)));
            Msg::Done {
                waiter,
                failure,
                outcome: None,
            }
        });
    }

    fn observe_receipts(&mut self) {
        let selected = self.state().map(|s| (s.chat.key(), s.revision));
        self.receipts
            .prune(selected.as_ref().map(|(k, r)| (k.as_str(), *r)));
        let next = match self.state() {
            Some(state)
                if self.receipts.enabled
                    && !self.receipts.held
                    && self.ready()
                    && !state.closed
                    && state.tab.get("unread").is_true() =>
            {
                Some((state.chat.key(), state.chat.clone(), state.revision))
            }
            _ => None,
        };
        let id = |l: &Option<(String, ChatRef, i64)>| l.as_ref().map(|(k, _, r)| (k.clone(), *r));
        if id(&self.receipts.latest) != id(&next) {
            self.receipts.retry = None;
            self.receipts.retries = 0;
            if self.receipts.failed {
                self.receipts.attempted = None;
            }
            self.receipts.failed = false;
        }
        self.receipts.latest = next;
        self.flush_receipts();
    }

    fn invalidate_receipts(&mut self) {
        let r = &mut self.receipts;
        r.generation += 1;
        r.held = true;
        r.busy = false;
        r.latest = None;
        r.attempted = None;
        r.failed = false;
        r.retry = None;
        r.retries = 0;
    }

    fn flush_receipts(&mut self) {
        let r = &mut self.receipts;
        let Some((key, chat, revision)) = r.latest.clone() else {
            return;
        };
        if self.disposed
            || r.busy
            || r.retry.is_some()
            || r.attempted.as_ref() == Some(&(key.clone(), revision))
            || r.covered(&key, revision)
        {
            return;
        }
        r.attempted = Some((key.clone(), revision));
        r.failed = false;
        r.busy = true;
        r.marks.insert(
            key.clone(),
            Mark {
                revision,
                pending: true,
            },
        );
        let generation = r.generation;
        self.spawn(move |inner, peer| async move {
            let command = json!({"type": "chat.mark_read", "chatId": chat.id});
            let result = command_call(&inner, &peer, &chat, command).await;
            Msg::Marked {
                generation,
                key,
                revision,
                result,
            }
        });
    }

    fn marked(
        &mut self,
        generation: u64,
        key: &str,
        revision: i64,
        result: std::result::Result<(), CommandError>,
    ) {
        self.receipts.settle(key, revision, result.is_ok());
        if self.disposed || generation != self.receipts.generation {
            return;
        }
        if let Err(error) = result {
            let r = &mut self.receipts;
            r.failed = true;
            let latest = r.latest.as_ref().map(|(k, _, rev)| (k.as_str(), *rev));
            if !matches!(error, CommandError::Rejected(_))
                && latest == Some((key, revision))
                && r.retries < RECEIPT_RETRIES
            {
                let delay = Duration::from_secs(1 << r.retries);
                r.retries += 1;
                r.timers += 1;
                let token = r.timers;
                r.retry = Some(token);
                let inbox = self.inbox.clone();
                tokio::spawn(async move {
                    tokio::time::sleep(delay).await;
                    let _ = inbox.send(Msg::ReceiptRetry(token));
                });
            }
        }
        self.receipts.busy = false;
        self.flush_receipts();
    }

    fn published(&mut self) -> Published {
        let selected = self.selected_view();
        if self.connected && self.completions.tracking {
            self.completions.observe(
                selected
                    .as_ref()
                    .map(|s| (&s.state, s.feed.latest_timer.as_ref())),
                self.synchronized,
            );
        } else {
            self.completions.stop();
        }
        Published {
            revision: self.revision,
            generation: self.generation,
            connected: self.connected,
            activity_connected: self.restoration.activity_connected,
            loading: self.loading,
            loading_older: self.loading_older,
            hydrating: self.hydrating,
            ready: self.ready(),
            error: self.error.clone(),
            error_revision: self.error_revision,
            selected,
            sending: self.sending,
            pending: self.pending.clone(),
            confirmed: self.confirmed.clone(),
            successful_turns: self.completions.recent.iter().cloned().collect(),
            drafts: self.drafts.shown.clone(),
            drafts_rev: self.drafts.rev,
            draft_seq: self.drafts.seq,
            composer: self.composer_shown(),
        }
    }

    fn selected_view(&mut self) -> Option<Selected> {
        let state = self.state()?.clone();
        let feed = self.project(&state);
        let tabs = state
            .open_tabs()
            .filter_map(|tab| {
                let id = tab.get("id").as_str()?.to_owned();
                Some(TabRow {
                    title: chat::chat_title(tab, copy::text(CopyKey::ChatFallback)),
                    unread: state
                        .scope
                        .tab(&id)
                        .is_some_and(|t| t.get("unread").is_true()),
                    running: state.scope.running(&id),
                    needs_input: state.scope.needs_input(&id),
                    id,
                })
            })
            .collect();
        let key = state.chat.key();
        if self.ready() && self.suggestions_enabled == Some(true) {
            let (stale, current) = self
                .suggestions
                .pending(&key)
                .map_or((false, false), |held| {
                    (
                        suggestion::superseded(held, &state),
                        suggestion::confirmed(held, &state),
                    )
                });
            if (stale || current)
                && let Some(pending) = self.suggestions.take_pending(&key)
                && current
            {
                self.suggestions
                    .set(key.clone(), suggestion::anchor(pending, &state));
            }
            if self
                .suggestions
                .get(&key)
                .is_some_and(|held| suggestion::superseded(held, &state))
            {
                self.suggestions.remove(&key);
            }
        }
        let prompt_suggestion =
            suggestion::offered(self.suggestions.get(&key), &state).map(str::to_owned);
        Some(Selected {
            chat: state.chat.clone(),
            prompt_suggestion,
            title: state.title(),
            running: state.running(),
            awaiting_input: state.awaiting_input(),
            has_pending_decision: state.has_pending_decision(),
            runtime_error: state.runtime_error(),
            tabs,
            feed,
            state,
        })
    }

    fn project(&mut self, state: &ChatState) -> Arc<FeedSnapshot> {
        let mut expanded: Vec<String> = self.expanded.iter().cloned().collect();
        expanded.sort();
        let mut footers: Vec<String> = self.footers.iter().cloned().collect();
        footers.sort();
        let inputs = FeedInputs {
            key: state.chat.key(),
            uids: state.messages.iter().map(|m| m.uid).collect(),
            running: state.running(),
            visuals: self.visuals,
            expanded,
            footers,
            end_reasons: feed::end_reasons(&state.tab),
            bot_chat: state.scope.bot.is_some()
                || chat::bot::is_bot_project(&state.chat.project_id),
        };
        if inputs == self.inputs {
            return self.feed.clone();
        }
        if inputs.end_reasons != self.inputs.end_reasons || inputs.visuals != self.inputs.visuals {
            self.presented.clear();
        }
        let end_reasons = &inputs.end_reasons;
        let contexts = feed::reply_contexts(&state.messages, inputs.bot_chat, inputs.running);
        let wakes = feed::wakes(&state.messages);
        let managed = feed::managed_calls(&state.messages);
        let presented = &mut self.presented;
        let uids = &mut self.uids;
        let order: Vec<Arc<Presented>> = state
            .messages
            .iter()
            .zip(contexts.into_iter().zip(wakes).zip(managed))
            .filter_map(|(m, ((reply, wake), managed))| {
                let context = (reply, wake, managed);
                let show = || {
                    let (reply, wake, managed) = &context;
                    let message = feed::present(m, end_reasons, *reply)?
                        .without_calls(managed)
                        .woken(wake.clone());
                    Some(if inputs.visuals {
                        message
                    } else {
                        message.without_visuals()
                    })
                };
                let (shown_in, shown) = presented
                    .entry(m.uid)
                    .or_insert_with(|| (context.clone(), show().map(Arc::new)));
                if *shown_in != context {
                    *shown_in = context.clone();
                    if let (Some(old), Some(mut new)) = (shown.as_mut(), show()) {
                        new.uid = old.uid;
                        if new != **old {
                            new.uid = uids.issue();
                            *old = Arc::new(new);
                        }
                    }
                }
                shown.clone()
            })
            .collect();
        let kept: HashSet<u64> = inputs.uids.iter().copied().collect();
        presented.retain(|uid, _| kept.contains(uid));
        let borrowed: Vec<&Presented> = order.iter().map(|m| &**m).collect();
        let projection = feed::project(&borrowed, inputs.running, &self.expanded, &self.footers);
        let mut results = HashMap::new();
        for (turn, entries) in projection.results {
            let rev = match self.results.get(&turn) {
                Some((rev, previous)) if **previous == entries => *rev,
                _ => {
                    self.results_revs += 1;
                    self.results_revs
                }
            };
            let entries = match self.results.get(&turn) {
                Some((r, previous)) if *r == rev => previous.clone(),
                _ => Arc::new(entries),
            };
            results.insert(turn, (rev, entries));
        }
        self.results = results.clone();
        let mut seen = HashMap::<String, usize>::new();
        let rows = projection
            .rows
            .into_iter()
            .map(|row| {
                let (key, keyed) = match row.key() {
                    Some(key) => (key, true),
                    None => (format!("~row-{}", synthetic(&row)), false),
                };
                let count = seen.entry(key.clone()).or_default();
                *count += 1;
                let key = if *count > 1 {
                    format!("{key}#{count}")
                } else {
                    key
                };
                let results_rev = match &row {
                    Row::Message {
                        results: Some(turn),
                        ..
                    }
                    | Row::Run { results: turn, .. } => results.get(turn).map(|(rev, _)| *rev),
                    _ => None,
                };
                FeedEntry {
                    key,
                    keyed,
                    row,
                    results_rev,
                }
            })
            .collect();
        self.inputs = inputs;
        self.feed = Arc::new(FeedSnapshot {
            feedback_turns: turns::feedback_footers(&order, state.running()),
            latest_timer: turns::latest_timer(state),
            order,
            rows,
            results,
        });
        self.feed.clone()
    }
}

fn synthetic(row: &Row) -> String {
    match row {
        Row::Steps { counts, .. } => format!("steps-{}", counts.len()),
        Row::Timer { .. } => "timer".into(),
        _ => "row".into(),
    }
}

fn reuse_unchanged(next: &mut ChatState, previous: &ChatState) {
    let by_id: HashMap<&str, &Message> = previous
        .messages
        .iter()
        .filter_map(|m| m.id().ok().map(|id| (id, m)))
        .collect();
    for message in &mut next.messages {
        let Ok(id) = message.id() else { continue };
        if let Some(old) = by_id.get(id)
            && (Arc::ptr_eq(&old.raw, &message.raw) || *old.raw == *message.raw)
        {
            *message = (*old).clone();
        }
    }
}

fn push_event(message: &Dv, channel: &str) -> Option<DvMap> {
    let Dv::Map(message) = message else {
        return None;
    };
    if !message.get("name").is_str("ipc.push") {
        return None;
    }
    let Dv::Map(payload) = message.get("payload") else {
        return None;
    };
    if !payload.get("channel").is_str(channel) {
        return None;
    }
    match payload.get("args") {
        Dv::List(args) => match args.first() {
            Some(Dv::Map(event)) => Some(event.clone()),
            _ => None,
        },
        _ => None,
    }
}

fn scope_of(chat: &ChatRef) -> Value {
    json!({"projectId": chat.project_id, "worktreeId": chat.worktree_id})
}

fn target_of(chat: &ChatRef) -> Value {
    json!({"projectId": chat.project_id, "worktreeId": chat.worktree_id, "chatId": chat.id})
}

async fn call(inner: &Inner, peer: &Peer, channel: &str, args: Vec<Value>) -> Result<Value> {
    let rx = inner.request(peer, channel, args)?;
    rx.await
        .unwrap_or_else(|_| Err(cc_protocol::rpc::ended("session_ended")))
}

async fn write(
    inner: &Inner,
    peer: &Peer,
    channel: &str,
    args: Value,
    current: impl FnOnce() -> bool,
) -> Result<Option<Value>> {
    let Some(rx) = inner.write_interest_while(peer, Holder::Chats, channel, vec![args], current)?
    else {
        return Ok(None);
    };
    rx.await
        .unwrap_or_else(|_| Err(cc_protocol::rpc::ended("session_ended")))
        .map(Some)
}

async fn read_chat(
    inner: &Inner,
    peer: &Peer,
    chat: &ChatRef,
    current: impl Fn() -> bool,
) -> std::result::Result<Option<(Dv, Dv)>, OpenError> {
    let rpc = OpenError::Rpc;
    let scope = json!({"kind": "scopes", "scopes": [scope_of(chat)]});
    let Some(scoped) = inner
        .write_interest_while(peer, Holder::Chats, SCOPES, vec![scope], &current)
        .map_err(rpc)?
    else {
        return Ok(None);
    };
    let focus = json!({"focused": [target_of(chat)], "warm": []});
    let Some(focused) = inner
        .write_interest_while(peer, Holder::Chats, INTEREST, vec![focus], &current)
        .map_err(rpc)?
    else {
        return Ok(None);
    };
    let ended = || Err(cc_protocol::rpc::ended("session_ended"));
    let (scoped, focused) = tokio::join!(scoped, focused);
    scoped.unwrap_or_else(|_| ended()).map_err(rpc)?;
    focused.unwrap_or_else(|_| ended()).map_err(rpc)?;
    if !current() {
        return Ok(None);
    }
    let snapshot = dto::desktop_value(
        &call(inner, peer, "chat:get-state", vec![scope_of(chat)])
            .await
            .map_err(rpc)?,
    );
    object(&snapshot).map_err(OpenError::Thrown)?;
    let page = dto::desktop_value(
        &call(
            inner,
            peer,
            "chat:get-transcript-page",
            vec![target_of(chat)],
        )
        .await
        .map_err(rpc)?,
    );
    object(&page).map_err(OpenError::Thrown)?;
    Ok(Some((snapshot, page)))
}

async fn clear_interest(inner: &Inner, peer: &Peer, current: impl Fn() -> bool) -> Result<()> {
    let focus = json!({"focused": [], "warm": []});
    if write(inner, peer, INTEREST, focus, &current)
        .await?
        .is_some()
    {
        let scope = json!({"kind": "scopes", "scopes": []});
        write(inner, peer, SCOPES, scope, &current).await?;
    }
    Ok(())
}

pub(crate) fn uuid() -> String {
    let mut bytes: [u8; 16] = rand::random();
    bytes[6] = (bytes[6] & 15) | 64;
    bytes[8] = (bytes[8] & 63) | 128;
    let hex: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
    format!(
        "{}-{}-{}-{}-{}",
        &hex[0..8],
        &hex[8..12],
        &hex[12..16],
        &hex[16..20],
        &hex[20..]
    )
}

pub(crate) async fn command_call(
    inner: &Inner,
    peer: &Peer,
    chat: &ChatRef,
    command: Value,
) -> std::result::Result<(), CommandError> {
    let args = json!({
        "schemaVersion": 1,
        "commandId": uuid(),
        "projectId": chat.project_id,
        "worktreeId": chat.worktree_id,
        "command": command,
    });
    let reply = call(inner, peer, "chat:command", vec![args])
        .await
        .map_err(CommandError::Rpc)?;
    let reply = dto::desktop_value(&reply);
    let response = object(&reply).map_err(|_| CommandError::Invalid)?;
    let outcome = response.get("outcome");
    if ["conflict", "not_found", "rejected"]
        .iter()
        .any(|o| outcome.is_str(o))
    {
        let reason = response
            .get("reason")
            .as_str()
            .filter(|r| !chat::trim(r).is_empty());
        return Err(CommandError::Rejected(match reason {
            Some(reason) => utf16_prefix(reason, 1000),
            None => copy::text(CopyKey::CommandRefused).into(),
        }));
    }
    if !["applied", "already_applied"]
        .iter()
        .any(|o| outcome.is_str(o))
    {
        return Err(CommandError::Format);
    }
    if !matches!(response.get("revision"), Dv::Int(_)) {
        return Err(CommandError::Format);
    }
    Ok(())
}

fn utf16_prefix(text: &str, units: usize) -> String {
    let encoded: Vec<u16> = text.encode_utf16().take(units).collect();
    String::from_utf16_lossy(&encoded)
}
