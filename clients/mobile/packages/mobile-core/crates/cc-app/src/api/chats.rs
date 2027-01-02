use super::{ChatRefView, CoreFailure, CoreInner};
use crate::account::View;
use crate::chats::{self, FeedEntry, FeedSnapshot, Handle, Published};
use crate::copy::chats::{self as copy, CopyKey};
use cc_domain::{
    chat::{ChatRef, send::PendingSend},
    feed::{self, Part, Presented, Row, StepCategory, ToolResult, TurnTimer},
};
use cc_protocol::dto;
use std::{
    collections::{HashMap, HashSet},
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::sync::oneshot;
const FRAME: Duration = Duration::from_millis(33);
const MAX_OPS: usize = 256;
#[derive(Debug, Clone)]
pub enum ChatIntent {
    SetConnected {
        connected: bool,
        generation: u64,
    },
    Open {
        chat: ChatRefView,
        generation: u64,
    },
    LoadOlder,
    Leave {
        expected: Option<u64>,
        generation: u64,
    },
    ToggleTurn {
        key: String,
    },
    SetFooterTurns {
        keys: Vec<String>,
    },
    SetReadReceipts {
        enabled: bool,
    },
    InvalidateReadReceipts,
    RetryReadReceipts,
    CloseTab {
        id: String,
    },
    Refresh {
        chat: ChatRefView,
        generation: u64,
    },
    RestoreConnection {
        catalog_loaded: bool,
    },
    TrackTurns {
        enabled: bool,
    },
    Close,
    Send {
        chat: Option<ChatRefView>,
        text: String,
        retry: bool,
        dictated: bool,
        attachment_paths: Vec<String>,
    },
    Stop {
        chat: ChatRefView,
    },
    CreateChat {
        workspace_id: String,
        title: Option<String>,
    },
    CreateTab {
        project_id: String,
        worktree_id: String,
    },
    SetWorkspaces {
        ids: Vec<String>,
    },
    SetDraft {
        chat: ChatRefView,
        text: String,
        seq: u64,
    },
    ClearSentDraft {
        chat: ChatRefView,
        text: String,
    },
    ImportAttachment {
        scope: ChatRefView,
        filename: String,
        bytes: Vec<u8>,
    },
    DeleteAttachment {
        scope: ChatRefView,
        filename: String,
    },
    EnableComposer,
    LoadSettings {
        report: bool,
    },
    SyncSettings {
        chat: ChatRefView,
        model_json: String,
        harness_json: String,
        running: bool,
    },
    InvalidateSettings,
    ChangeSetting {
        chat: ChatRefView,
        pick: super::SettingsPick,
    },
    InvalidatePicks,
    SelectModel {
        chat: ChatRefView,
        id: String,
        provider: String,
        harness: Option<String>,
    },
    PatchSettings {
        chat: ChatRefView,
        patch_json: String,
    },
    Answer {
        chat: ChatRefView,
        request_id: String,
        answers_json: String,
    },
    DismissQuestion {
        chat: ChatRefView,
        request_id: String,
    },
    Fork {
        chat: ChatRefView,
        at_message_id: String,
    },
    ForkOpened {
        chat: ChatRefView,
        at_message_id: String,
    },
    LoadComposerSource {
        source: super::ComposerSource,
        scope: super::SourceScopeView,
    },
}
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ChatFailureKind {
    Link,
    Refused,
    NotSent,
    CreationNotSent,
    Other,
}
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PendingSendView {
    pub chat: ChatRefView,
    pub id: String,
    pub text: String,
    pub dictated: bool,
    pub attachment_paths: Vec<String>,
}
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ChatOutcome {
    Opened {
        selected: bool,
        generation: u64,
    },
    Sent {
        accepted: bool,
    },
    Created {
        chat: ChatRefView,
    },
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
    Forked {
        chat: ChatRefView,
    },
    Inventory {
        commands: Vec<super::CommandRowView>,
        unsettled: bool,
    },
    PluginCatalog {
        json: String,
    },
    Selections {
        json: Option<String>,
    },
}
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DraftView {
    pub key: String,
    pub text: String,
}
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChatFailure {
    pub message: String,
    pub kind: ChatFailureKind,
    pub code: Option<String>,
}
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChatSettled {
    pub revision: u64,
    pub failure: Option<ChatFailure>,
    pub outcome: Option<ChatOutcome>,
}
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChatTabView {
    pub id: String,
    pub title: String,
    pub unread: bool,
    pub running: bool,
    pub needs_input: bool,
}
#[derive(Debug, Clone, PartialEq)]
pub struct ChatHeaderView {
    pub revision: i64,
    pub transcript_revision: i64,
    pub title: String,
    pub closed: bool,
    pub read_only: bool,
    pub has_unread_tabs: bool,
    pub running: bool,
    pub awaiting_input: bool,
    pub has_pending_decision: bool,
    pub runtime_error: Option<String>,
    pub has_older: bool,
    pub total_messages: i64,
    pub tabs: Vec<ChatTabView>,
    pub file_tabs: Vec<super::FileTabView>,
    pub has_messages: bool,
    pub model: Option<String>,
    pub execution_harness: Option<String>,
    pub provider_type: Option<String>,
    pub terminal_mode: bool,
    pub plugin_selections_revision: u64,
    pub plugin_selection_count: Option<u32>,
    pub feedback_turns: Vec<FeedbackTurnView>,
    pub feedback_seeds: Vec<FeedbackSeedView>,
    pub questions: Vec<super::QuestionView>,
    pub bot: Option<BotIdentityView>,
    pub prompt_suggestion: Option<String>,
}
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BotColorView {
    Theme { key: String },
    Custom { hex: String },
}
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BotGlyphView {
    Default,
    Icon { name: String, color: BotColorView },
    Emoji { emoji: String, color: BotColorView },
    Image { media_type: String, data: String },
    ImageUrl { url: String },
}
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BotIdentityView {
    pub bot_id: String,
    pub name: String,
    pub glyph: BotGlyphView,
}

impl From<&cc_domain::chat::bot::BotColor> for BotColorView {
    fn from(color: &cc_domain::chat::bot::BotColor) -> Self {
        use cc_domain::chat::bot::BotColor;
        match color {
            BotColor::Theme(key) => Self::Theme { key: key.clone() },
            BotColor::Custom(hex) => Self::Custom { hex: hex.clone() },
        }
    }
}

impl From<&cc_domain::chat::bot::BotGlyph> for BotGlyphView {
    fn from(glyph: &cc_domain::chat::bot::BotGlyph) -> Self {
        use cc_domain::chat::bot::BotGlyph;
        match glyph {
            BotGlyph::Default => Self::Default,
            BotGlyph::Icon { name, color } => Self::Icon {
                name: name.clone(),
                color: color.into(),
            },
            BotGlyph::Emoji { emoji, color } => Self::Emoji {
                emoji: emoji.clone(),
                color: color.into(),
            },
            BotGlyph::Image { media_type, data } => Self::Image {
                media_type: media_type.clone(),
                data: data.clone(),
            },
            BotGlyph::ImageUrl { url } => Self::ImageUrl { url: url.clone() },
        }
    }
}

impl From<&cc_domain::chat::bot::BotIdentity> for BotIdentityView {
    fn from(bot: &cc_domain::chat::bot::BotIdentity) -> Self {
        Self {
            bot_id: bot.bot_id.clone(),
            name: bot.name.clone(),
            glyph: (&bot.glyph).into(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FeedbackTurnView {
    pub footer: String,
    pub turn: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FeedbackSeedView {
    pub turn: String,
    pub rating: String,
    pub sync_state: Option<String>,
    pub feedback_id: Option<String>,
    pub reason: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ChatRole {
    User,
    Assistant,
    System,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MessageStatus {
    Streaming,
    Complete,
    Failed,
    Cancelled,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WatcherEntryView {
    pub kind: String,
    pub text: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WatcherFiredView {
    pub kind: String,
    pub combined: Option<Vec<WatcherEntryView>>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AttachmentView {
    pub id: String,
    pub filename: String,
    pub media_type: String,
}
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PartView {
    pub kind: String,
    pub tool_family: Option<String>,
    pub data_json: Option<String>,
    pub full_output: Option<super::OutputRefView>,
}
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MessageView {
    pub uid: u64,
    pub id: String,
    pub role: Option<ChatRole>,
    pub status: MessageStatus,
    pub text: String,
    pub watcher_fired: Option<WatcherFiredView>,
    pub attachments: Vec<AttachmentView>,
    pub occurred_at_ms: Option<i64>,
    pub continues_turn: bool,
    pub parts: Vec<PartView>,
}
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MessageRef {
    pub uid: u64,
    pub id: String,
    pub role: Option<ChatRole>,
    pub continues_turn: bool,
    pub renderable: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ToolResultView {
    pub tool_use_id: String,
    pub content: String,
    pub is_error: bool,
    pub full_output: Option<super::OutputRefView>,
}
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ToolResultsView {
    pub turn: u64,
    pub rev: u64,
    pub results: Vec<ToolResultView>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ResultsRef {
    pub turn: u64,
    pub rev: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TimerView {
    pub started_at: Option<i64>,
    pub paused_at: Option<i64>,
    pub resumed_at: Option<i64>,
    pub accumulated_paused_duration_ms: Option<i64>,
    pub completed_at: Option<i64>,
    pub end_reason: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StepCategoryView {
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

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct StepCountView {
    pub category: StepCategoryView,
    pub count: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct StepRef {
    pub uid: u64,
    pub index: u32,
}
#[derive(Debug, Clone, PartialEq)]
pub enum FeedRow {
    Message {
        uid: u64,
        results: Option<ResultsRef>,
        streaming_spinner: bool,
        parts: bool,
        words: bool,
    },
    Run {
        run_key: String,
        steps: Vec<StepRef>,
        shown_from: u32,
        expanded: bool,
        results: ResultsRef,
        anchor_message_id: Option<String>,
    },
    Steps {
        turn_key: String,
        counts: Vec<StepCountView>,
        expanded: bool,
        timer: Option<TimerView>,
    },
    Timer {
        turn_key: Option<String>,
        timer: Option<TimerView>,
    },
    TurnFooter {
        turn_key: String,
    },
    ResponseActions {
        uid: u64,
        turn_key: String,
        at_message_id: String,
    },
    Visual {
        message_id: String,
        tool_use_id: String,
        visual: super::VisualRefView,
    },
}
#[derive(Debug, Clone, PartialEq)]
pub struct FeedItem {
    pub key: String,
    pub keyed: bool,
    pub row: FeedRow,
}

#[derive(Debug, Clone, PartialEq)]
pub enum FeedOp {
    Upsert {
        after: Option<String>,
        item: FeedItem,
    },
    Remove {
        key: String,
    },
}
#[derive(Debug, Clone, PartialEq)]
pub struct FeedFrame {
    pub reset: bool,
    pub messages: Vec<MessageView>,
    pub order: Option<Vec<MessageRef>>,
    pub results: Vec<ToolResultsView>,
    pub ops: Vec<FeedOp>,
}
#[derive(Debug, Clone, PartialEq)]
pub struct SelectionFrame {
    pub chat: ChatRefView,
    pub reset: bool,
    pub header: ChatHeaderView,
    pub feed: FeedFrame,
}
#[derive(Debug, Clone, PartialEq)]
pub struct ChatFrame {
    pub revision: u64,
    pub generation: u64,
    pub connected: bool,
    pub activity_connected: bool,
    pub loading: bool,
    pub loading_older: bool,
    pub hydrating: bool,
    pub ready: bool,
    pub error: Option<String>,
    pub error_revision: u64,
    pub selected: Option<SelectionFrame>,
    pub sending: bool,
    pub pending_send: Option<PendingSendView>,
    pub confirmed_send: Option<PendingSendView>,
    pub successful_turns: Vec<String>,
    pub drafts: Vec<DraftView>,
    pub draft_seq: u64,
    pub composer: Option<super::ComposerView>,
}
#[derive(Debug, Clone, PartialEq)]
pub struct SavedTranscriptView {
    pub chat: ChatRefView,
    pub feed: FeedFrame,
}
#[derive(Clone)]
pub struct ChatsService {
    inner: Arc<CoreInner>,
    handle: Handle,
    tickets: Arc<Mutex<Tickets>>,
}
type Tickets = (u64, HashMap<u64, oneshot::Receiver<chats::Settled>>);

fn chat_ref(v: ChatRefView) -> ChatRef {
    ChatRef {
        project_id: v.project_id,
        worktree_id: v.worktree_id,
        id: v.id,
        title: v.title,
    }
}

fn intent(i: ChatIntent) -> chats::Intent {
    use chats::{ComposerIntent as C, Intent as I, PickIntent as P};
    match i {
        ChatIntent::SetConnected {
            connected,
            generation,
        } => I::SetConnected {
            connected,
            generation,
        },
        ChatIntent::Open { chat, generation } => I::Open {
            chat: chat_ref(chat),
            generation,
        },
        ChatIntent::LoadOlder => I::LoadOlder,
        ChatIntent::Leave {
            expected,
            generation,
        } => I::Leave {
            expected,
            generation,
        },
        ChatIntent::ToggleTurn { key } => I::ToggleTurn(key),
        ChatIntent::SetFooterTurns { keys } => I::SetFooterTurns(keys),
        ChatIntent::SetReadReceipts { enabled } => I::SetReadReceipts(enabled),
        ChatIntent::InvalidateReadReceipts => I::InvalidateReadReceipts,
        ChatIntent::RetryReadReceipts => I::RetryReadReceipts,
        ChatIntent::CloseTab { id } => I::CloseTab(id),
        ChatIntent::Refresh { chat, generation } => I::Refresh {
            chat: chat_ref(chat),
            generation,
        },
        ChatIntent::RestoreConnection { catalog_loaded } => I::RestoreConnection { catalog_loaded },
        ChatIntent::TrackTurns { enabled } => I::TrackTurns(enabled),
        ChatIntent::Close => I::Close,
        ChatIntent::Send {
            chat,
            text,
            retry,
            dictated,
            attachment_paths,
        } => I::Send(chats::SendIntent {
            generation: None,
            gate: None,
            chat: chat.map(chat_ref),
            text,
            retry,
            dictated,
            attachment_paths,
        }),
        ChatIntent::Stop { chat } => I::Stop(chat_ref(chat)),
        ChatIntent::CreateChat {
            workspace_id,
            title,
        } => I::CreateChat {
            expected: None,
            workspace: workspace_id,
            title,
        },
        ChatIntent::CreateTab {
            project_id,
            worktree_id,
        } => I::CreateTab {
            expected: None,
            project_id,
            worktree_id,
        },
        ChatIntent::SetWorkspaces { ids } => I::SetWorkspaces(ids),
        ChatIntent::SetDraft { chat, text, seq } => I::SetDraft {
            chat: chat_ref(chat),
            text,
            seq,
        },
        ChatIntent::ClearSentDraft { chat, text } => I::ClearSentDraft {
            chat: chat_ref(chat),
            text,
        },
        ChatIntent::ImportAttachment {
            scope,
            filename,
            bytes,
        } => I::ImportAttachment {
            scope: chat_ref(scope),
            filename,
            bytes,
        },
        ChatIntent::DeleteAttachment { scope, filename } => I::DeleteAttachment {
            scope: chat_ref(scope),
            filename,
        },
        ChatIntent::EnableComposer => I::Composer(C::Enable),
        ChatIntent::LoadSettings { report } => I::Composer(C::LoadSettings { report }),
        ChatIntent::SyncSettings {
            chat,
            model_json,
            harness_json,
            running,
        } => I::Composer(C::Sync {
            chat: chat_ref(chat),
            model: super::composer::host_value(&model_json),
            harness: super::composer::host_value(&harness_json),
            running,
        }),
        ChatIntent::InvalidateSettings => I::Composer(C::InvalidateSettings),
        ChatIntent::ChangeSetting { chat, pick } => I::Composer(C::Change {
            chat: chat_ref(chat),
            pick: match pick {
                super::SettingsPick::Effort { level } => P::Effort(level),
                super::SettingsPick::Auto => P::Auto,
                super::SettingsPick::PlanMode { enabled } => P::PlanMode(enabled),
                super::SettingsPick::Model {
                    id,
                    execution_harness,
                } => P::Model {
                    id,
                    execution_harness,
                },
                super::SettingsPick::Fast { fast } => P::Fast(fast),
            },
        }),
        ChatIntent::InvalidatePicks => I::Composer(C::InvalidatePicks),
        ChatIntent::SelectModel {
            chat,
            id,
            provider,
            harness,
        } => I::Composer(C::SelectModel {
            chat: chat_ref(chat),
            id,
            provider,
            harness,
        }),
        ChatIntent::PatchSettings { chat, patch_json } => I::Composer(C::Patch {
            chat: chat_ref(chat),
            patch: match super::composer::host_value(&patch_json) {
                cc_domain::dart::Dv::Map(map) => map,
                _ => cc_domain::dart::DvMap::new(),
            },
        }),
        ChatIntent::Answer {
            chat,
            request_id,
            answers_json,
        } => I::Composer(C::Decide {
            chat: chat_ref(chat),
            request_id,
            answers: Some(serde_json::from_str(&answers_json).unwrap_or(serde_json::Value::Null)),
        }),
        ChatIntent::DismissQuestion { chat, request_id } => I::Composer(C::Decide {
            chat: chat_ref(chat),
            request_id,
            answers: None,
        }),
        ChatIntent::Fork {
            chat,
            at_message_id,
        } => I::Composer(C::Fork {
            chat: chat_ref(chat),
            at: at_message_id,
        }),
        ChatIntent::ForkOpened {
            chat,
            at_message_id,
        } => I::Composer(C::ForkOpened {
            chat: chat_ref(chat),
            at: at_message_id,
        }),
        ChatIntent::LoadComposerSource { source, scope } => I::Composer(C::Source {
            read: match source {
                super::ComposerSource::Inventory => chats::SourceRead::Inventory,
                super::ComposerSource::PluginCatalog => chats::SourceRead::PluginCatalog,
                super::ComposerSource::Selections => chats::SourceRead::Selections,
            },
            scope: chats::SourceScope {
                model: super::composer::host_value(&scope.model_json),
                tab_harness: super::composer::host_value(&scope.harness_json),
                chat: chat_ref(scope.chat),
                generation: scope.generation,
            },
        }),
    }
}

fn feedback_seeds(value: &cc_domain::dart::Dv) -> Vec<FeedbackSeedView> {
    let cc_domain::dart::Dv::Map(seeds) = value else {
        return Vec::new();
    };
    seeds
        .iter()
        .filter_map(|(turn, seed)| {
            let text = |name| seed.get(name).as_str().map(str::to_owned);
            let rating @ ("up" | "down") = seed.get("rating").as_str()? else {
                return None;
            };
            Some(FeedbackSeedView {
                turn: turn.to_owned(),
                rating: rating.to_owned(),
                sync_state: text("syncState"),
                feedback_id: text("feedbackId").filter(|id| !id.is_empty()),
                reason: text("reason"),
            })
        })
        .collect()
}

fn plugin_selection_count(selections: &cc_domain::dart::Dv) -> Option<u32> {
    use cc_domain::dart::Dv;
    let map = match selections {
        Dv::Null => return Some(0),
        Dv::Map(map) => map,
        _ => return None,
    };
    let list = |key| match map.get(key) {
        Dv::Null => Some(Vec::new()),
        Dv::List(values) => Some(values.clone()),
        Dv::Bytes(values) => Some(values.iter().map(|&v| Dv::Int(i64::from(v))).collect()),
        _ => None,
    };
    let mut collections = Vec::<Dv>::new();
    for value in list("collectionIds")?.into_iter().chain(list("bundleIds")?) {
        if value.is_map()
            || matches!(value, Dv::List(_) | Dv::Bytes(_))
            || !collections.contains(&value)
        {
            collections.push(value);
        }
    }
    let count = collections.len()
        + list("skillRefs")?.len()
        + list("pluginRefs")?.len()
        + list("mcpServerRefs")?.len();
    u32::try_from(count).ok()
}

fn ref_view(c: &ChatRef) -> ChatRefView {
    ChatRefView {
        project_id: c.project_id.clone(),
        worktree_id: c.worktree_id.clone(),
        id: c.id.clone(),
        title: c.title.clone(),
    }
}

fn pending_view(p: &PendingSend) -> PendingSendView {
    PendingSendView {
        chat: ref_view(&p.chat),
        id: p.id.clone(),
        text: p.text.clone(),
        dictated: p.dictated,
        attachment_paths: p.attachment_paths.clone(),
    }
}

pub(crate) fn failure_view(f: chats::Failure) -> ChatFailure {
    use chats::FailKind as K;
    ChatFailure {
        message: f.message,
        kind: match f.kind {
            K::Link => ChatFailureKind::Link,
            K::Refused => ChatFailureKind::Refused,
            K::NotSent => ChatFailureKind::NotSent,
            K::CreationNotSent => ChatFailureKind::CreationNotSent,
            K::Other => ChatFailureKind::Other,
        },
        code: f.code,
    }
}

fn outcome_view(o: chats::Outcome) -> ChatOutcome {
    use chats::Outcome as O;
    match o {
        O::Opened {
            selected,
            generation,
        } => ChatOutcome::Opened {
            selected,
            generation,
        },
        O::Sent { accepted } => ChatOutcome::Sent { accepted },
        O::Created(chat) => ChatOutcome::Created {
            chat: ref_view(&chat),
        },
        O::Stored {
            filename,
            path,
            size,
        } => ChatOutcome::Stored {
            filename,
            path,
            size,
        },
        O::Changed { applied } => ChatOutcome::Changed { applied },
        O::Saved { revision } => ChatOutcome::Saved { revision },
        O::Forked(chat) => ChatOutcome::Forked {
            chat: ref_view(&chat),
        },
        O::Inventory {
            commands,
            unsettled,
        } => ChatOutcome::Inventory {
            commands: commands
                .into_iter()
                .map(super::composer::command_row)
                .collect(),
            unsettled,
        },
        O::Catalog(json) => ChatOutcome::PluginCatalog { json },
        O::Selections(json) => ChatOutcome::Selections { json },
    }
}

impl ChatsService {
    pub(crate) fn new(inner: Arc<CoreInner>, handle: Handle) -> Self {
        Self {
            inner,
            handle,
            tickets: Arc::default(),
        }
    }
    pub fn activity(&self) -> super::ActivityService {
        let handle = crate::activity::Handle::start(
            &self.inner.app,
            self.inner.handle(),
            self.handle.peer().clone(),
            self.handle.view(),
        );
        let _ = self
            .handle
            .send(chats::Intent::BindActivity(handle.clone()), None);
        super::ActivityService::new(self.inner.clone(), handle)
    }
    pub fn pipelines(&self) -> super::PipelinesService {
        let handle = crate::pipelines::Handle::start(
            &self.inner.app,
            self.inner.handle(),
            self.handle.peer().clone(),
            self.handle.view(),
        );
        let _ = self
            .handle
            .send(chats::Intent::BindPipelines(handle.clone()), None);
        super::PipelinesService::new(self.inner.clone(), handle)
    }
    pub(crate) fn handle(&self) -> &Handle {
        &self.handle
    }
    pub fn files(&self) -> super::FilesService {
        super::FilesService::new(self.inner.clone(), self.handle.peer().clone())
    }
    pub fn show_visuals(&self, shown: bool) {
        let _ = self.handle.send(chats::Intent::SetVisuals(shown), None);
    }
    pub fn visuals(&self) -> super::VisualsService {
        super::VisualsService::new(self.inner.clone(), self.handle.peer().clone())
    }
    pub fn content(&self) -> super::ChatContentService {
        super::ChatContentService::new(self.inner.clone(), self.handle.peer().clone())
    }
    pub fn agent_steps(&self, chat_key: String, agent_id: String) -> Vec<PartView> {
        let shown = self.handle.view().current();
        let steps = shown
            .as_ref()
            .and_then(|shown| shown.selected.as_ref())
            .filter(|selected| selected.chat.key() == chat_key)
            .map(|selected| feed::agent_steps(&selected.state.messages, &agent_id))
            .unwrap_or_default();
        steps.iter().map(part_view).collect()
    }
    pub fn saved_transcript(&self, chat_key: String, visuals: bool) -> Option<SavedTranscriptView> {
        let saved = self.handle.saved(&chat_key, visuals)?;
        let mut frames = self.watch();
        frames.sent = Some(Sent::new(saved.chat.key(), saved.transcript_revision));
        Some(SavedTranscriptView {
            chat: ref_view(&saved.chat),
            feed: frames.feed_frame(&saved.feed, saved.transcript_revision),
        })
    }
    pub fn watch(&self) -> ChatFrames {
        ChatFrames {
            view: self.handle.view(),
            sent: None,
            drafts_rev: 0,
            first: true,
            last: None,
            composer: None,
        }
    }
    pub fn send(&self, intent: ChatIntent) {
        let _ = self.handle.send(self::intent(intent), None);
    }
    pub fn request(&self, intent: ChatIntent) -> u64 {
        let (tx, rx) = oneshot::channel();
        let mut tickets = self.tickets.lock().unwrap_or_else(|p| p.into_inner());
        tickets.0 += 1;
        let ticket = tickets.0;
        if self.handle.send(self::intent(intent), Some(tx)).is_ok() {
            tickets.1.insert(ticket, rx);
        }
        ticket
    }
    pub async fn settled(&self, ticket: u64) -> Result<ChatSettled, CoreFailure> {
        let rx = self
            .tickets
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .1
            .remove(&ticket);
        let settled = self.inner.ticket(self.handle.scope(), rx).await?;
        Ok(ChatSettled {
            revision: settled.revision,
            failure: settled.failure.map(failure_view),
            outcome: settled.outcome.map(outcome_view),
        })
    }
}
struct Sent {
    key: String,
    transcript_revision: i64,
    plugin_selections: cc_domain::dart::Dv,
    plugin_selections_revision: u64,
    plugin_selection_count: Option<u32>,
    feed: Arc<FeedSnapshot>,
    messages: HashSet<u64>,
    results: HashMap<u64, u64>,
}

impl Sent {
    fn new(key: String, transcript_revision: i64) -> Self {
        Self {
            key,
            transcript_revision,
            plugin_selections: cc_domain::dart::Dv::Null,
            plugin_selections_revision: 0,
            plugin_selection_count: Some(0),
            feed: Arc::default(),
            messages: HashSet::new(),
            results: HashMap::new(),
        }
    }
}
type ComposerSent = (
    chats::ComposerShown,
    Option<(String, bool, bool)>,
    super::ComposerView,
);
pub struct ChatFrames {
    view: View<Published>,
    sent: Option<Sent>,
    drafts_rev: u64,
    first: bool,
    last: Option<tokio::time::Instant>,
    composer: Option<ComposerSent>,
}

impl ChatFrames {
    pub async fn next(&mut self) -> Option<ChatFrame> {
        if !self.first {
            self.view.changed().await.ok()?;
            if let Some(last) = self.last {
                tokio::time::sleep_until(last + FRAME).await;
            }
        }
        self.first = false;
        self.last = Some(tokio::time::Instant::now());
        let published = self.view.latest()?;
        Some(self.frame(&published))
    }

    fn frame(&mut self, p: &Published) -> ChatFrame {
        let selected = match &p.selected {
            None => {
                self.sent = None;
                None
            }
            Some(s) => Some(self.selection(s)),
        };
        let drafts = p
            .drafts
            .iter()
            .filter(|(_, (_, rev))| *rev > self.drafts_rev)
            .map(|(key, (text, _))| DraftView {
                key: key.clone(),
                text: text.clone(),
            })
            .collect();
        self.drafts_rev = p.drafts_rev;
        let composer = self.composer_frame(p);
        ChatFrame {
            revision: p.revision,
            generation: p.generation,
            connected: p.connected,
            activity_connected: p.activity_connected,
            loading: p.loading,
            loading_older: p.loading_older,
            hydrating: p.hydrating,
            ready: p.ready,
            error: p.error.clone(),
            error_revision: p.error_revision,
            selected,
            sending: p.sending,
            pending_send: p.pending.as_ref().map(pending_view),
            confirmed_send: p.confirmed.as_ref().map(pending_view),
            successful_turns: p.successful_turns.clone(),
            drafts,
            draft_seq: p.draft_seq,
            composer,
        }
    }
    fn composer_frame(&mut self, p: &Published) -> Option<super::ComposerView> {
        let state = p.selected.as_ref().map(|s| &s.state);
        let inputs = state.map(|s| (s.chat.key(), s.running(), s.closed));
        if let Some((shown, last_inputs, _)) = &self.composer
            && *shown == p.composer
            && *last_inputs == inputs
        {
            return None;
        }
        let view = super::composer::composer_view(&p.composer, state);
        let changed = self
            .composer
            .as_ref()
            .is_none_or(|(_, _, sent)| *sent != view);
        self.composer = Some((p.composer.clone(), inputs, view.clone()));
        changed.then_some(view)
    }

    fn selection(&mut self, s: &chats::Selected) -> SelectionFrame {
        let state = &s.state;
        let key = s.chat.key();
        let reset = self.sent.as_ref().is_none_or(|sent| sent.key != key);
        if reset {
            self.sent = None;
        }
        let plugin_selections = state.tab.get("pluginSelections");
        let sent = self
            .sent
            .get_or_insert_with(|| Sent::new(key, state.transcript_revision));
        if &sent.plugin_selections != plugin_selections {
            sent.plugin_selections = plugin_selections.clone();
            sent.plugin_selections_revision += 1;
            sent.plugin_selection_count = plugin_selection_count(plugin_selections);
        }
        let text = |name: &str| state.tab.get(name).as_str().map(str::to_owned);
        let header = ChatHeaderView {
            revision: state.revision,
            transcript_revision: state.transcript_revision,
            title: s.title.clone(),
            closed: state.closed,
            read_only: state.read_only(),
            has_unread_tabs: state
                .scope
                .tabs
                .iter()
                .any(|tab| tab.get("unread").is_true()),
            running: s.running,
            awaiting_input: s.awaiting_input,
            has_pending_decision: s.has_pending_decision,
            runtime_error: s.runtime_error.clone(),
            has_older: state.before.is_some(),
            total_messages: state.total_messages,
            tabs: s
                .tabs
                .iter()
                .map(|t| ChatTabView {
                    id: t.id.clone(),
                    title: t.title.clone(),
                    unread: t.unread,
                    running: t.running,
                    needs_input: t.needs_input,
                })
                .collect(),
            file_tabs: cc_domain::files::file_tabs(&state.scope.tabs)
                .into_iter()
                .map(|t| super::FileTabView {
                    project_id: s.chat.project_id.clone(),
                    worktree_id: s.chat.worktree_id.clone(),
                    id: t.id,
                    path: t.path,
                    title: t.title,
                    folder: t.folder,
                })
                .collect(),
            has_messages: !state.messages.is_empty(),
            model: text("model"),
            execution_harness: text("executionHarness"),
            provider_type: text("providerType"),
            terminal_mode: state.tab.get("interfaceMode").is_str("claude-code"),
            plugin_selections_revision: sent.plugin_selections_revision,
            plugin_selection_count: sent.plugin_selection_count,
            feedback_turns: s
                .feed
                .feedback_turns
                .iter()
                .map(|(footer, turn)| FeedbackTurnView {
                    footer: footer.clone(),
                    turn: turn.clone(),
                })
                .collect(),
            feedback_seeds: feedback_seeds(state.tab.get("turnFeedback")),
            questions: super::composer::pending_questions(state),
            bot: state.scope.bot.as_ref().map(BotIdentityView::from),
            prompt_suggestion: s.prompt_suggestion.clone(),
        };
        let feed = self.feed_frame(&s.feed, state.transcript_revision);
        SelectionFrame {
            chat: ChatRefView {
                project_id: s.chat.project_id.clone(),
                worktree_id: s.chat.worktree_id.clone(),
                id: s.chat.id.clone(),
                title: s.chat.title.clone(),
            },
            reset,
            header,
            feed,
        }
    }

    fn feed_frame(&mut self, feed: &Arc<FeedSnapshot>, transcript_revision: i64) -> FeedFrame {
        let sent = self.sent.as_mut().expect("selection initialized the feed");
        let prepended = sent
            .feed
            .order
            .first()
            .zip(feed.order.first())
            .is_some_and(|(a, b)| a.uid != b.uid && feed.order.len() > sent.feed.order.len());
        let fresh = sent.messages.is_empty() && sent.feed.rows.is_empty();
        let mut reset = fresh || sent.transcript_revision != transcript_revision || prepended;
        sent.transcript_revision = transcript_revision;
        if Arc::ptr_eq(&sent.feed, feed) && !reset {
            return FeedFrame {
                reset: false,
                messages: Vec::new(),
                order: None,
                results: Vec::new(),
                ops: Vec::new(),
            };
        }
        let ops = if reset {
            None
        } else {
            diff(&sent.feed.rows, &feed.rows)
        };
        let ops = match ops {
            Some(ops) if ops.len() <= MAX_OPS => ops,
            _ => {
                reset = true;
                Vec::new()
            }
        };
        if reset {
            sent.messages.clear();
            sent.results.clear();
        }
        let ops = if reset {
            let mut after = None;
            feed.rows
                .iter()
                .map(|e| {
                    let op = FeedOp::Upsert {
                        after: after.clone(),
                        item: item(e),
                    };
                    after = Some(e.key.clone());
                    op
                })
                .collect()
        } else {
            ops
        };
        let by_uid: HashMap<u64, &Arc<Presented>> = feed.order.iter().map(|m| (m.uid, m)).collect();
        let mut messages = Vec::new();
        let mut name = |uid: u64, messages: &mut Vec<MessageView>| {
            if sent.messages.insert(uid)
                && let Some(m) = by_uid.get(&uid)
            {
                messages.push(message_view(m));
            }
        };
        for entry in &feed.rows {
            match &entry.row {
                Row::Message { uid, .. } | Row::ResponseActions { uid, .. } => {
                    name(*uid, &mut messages);
                }
                Row::Run { steps, .. } => {
                    for (uid, _) in steps {
                        name(*uid, &mut messages);
                    }
                }
                _ => {}
            }
        }
        sent.messages.retain(|uid| by_uid.contains_key(uid));
        let mut results = Vec::new();
        for (turn, (rev, entries)) in &feed.results {
            if sent.results.get(turn) != Some(rev) {
                sent.results.insert(*turn, *rev);
                results.push(ToolResultsView {
                    turn: *turn,
                    rev: *rev,
                    results: entries.iter().map(result_view).collect(),
                });
            }
        }
        sent.results
            .retain(|turn, _| feed.results.contains_key(turn));
        let order_changed = reset
            || sent.feed.order.len() != feed.order.len()
            || sent
                .feed
                .order
                .iter()
                .zip(&feed.order)
                .any(|(a, b)| a.uid != b.uid);
        let order = order_changed.then(|| {
            feed.order
                .iter()
                .map(|m| MessageRef {
                    uid: m.uid,
                    id: m.id.clone(),
                    role: m.role.map(role_view),
                    continues_turn: m.continues_turn,
                    renderable: feed::turns::renderable(m),
                })
                .collect()
        });
        sent.feed = feed.clone();
        FeedFrame {
            reset,
            messages,
            order,
            results,
            ops,
        }
    }
}
fn diff(old: &[FeedEntry], new: &[FeedEntry]) -> Option<Vec<FeedOp>> {
    let before: HashMap<&str, (usize, &FeedEntry)> = old
        .iter()
        .enumerate()
        .map(|(i, e)| (e.key.as_str(), (i, e)))
        .collect();
    let keys: HashSet<&str> = new.iter().map(|e| e.key.as_str()).collect();
    let mut ops: Vec<FeedOp> = old
        .iter()
        .filter(|e| !keys.contains(e.key.as_str()))
        .map(|e| FeedOp::Remove { key: e.key.clone() })
        .collect();
    let mut last_kept = None;
    let mut after: Option<String> = None;
    for entry in new {
        match before.get(entry.key.as_str()) {
            Some((index, previous)) => {
                if last_kept.is_some_and(|l| *index < l) {
                    return None;
                }
                last_kept = Some(*index);
                if *previous != entry {
                    ops.push(FeedOp::Upsert {
                        after: after.clone(),
                        item: item(entry),
                    });
                }
            }
            None => ops.push(FeedOp::Upsert {
                after: after.clone(),
                item: item(entry),
            }),
        }
        after = Some(entry.key.clone());
    }
    Some(ops)
}

fn timer_view(t: &TurnTimer) -> TimerView {
    TimerView {
        started_at: t.started_at,
        paused_at: t.paused_at,
        resumed_at: t.resumed_at,
        accumulated_paused_duration_ms: t.accumulated_paused_duration_ms,
        completed_at: t.completed_at,
        end_reason: t.end_reason.clone(),
    }
}

fn category(c: StepCategory) -> StepCategoryView {
    use StepCategory as C;
    use StepCategoryView as V;
    match c {
        C::Messages => V::Messages,
        C::Thinking => V::Thinking,
        C::Bash => V::Bash,
        C::Read => V::Read,
        C::ReadLines => V::ReadLines,
        C::WriteEdit => V::WriteEdit,
        C::Plan => V::Plan,
        C::Search => V::Search,
        C::Grep => V::Grep,
        C::Web => V::Web,
        C::Agent => V::Agent,
        C::Workflow => V::Workflow,
        C::Tasks => V::Tasks,
        C::TaskStop => V::TaskStop,
        C::Skills => V::Skills,
        C::Monitor => V::Monitor,
        C::Claude => V::Claude,
        C::ScheduleWakeup => V::ScheduleWakeup,
        C::AskUser => V::AskUser,
        C::ScriptOutput => V::ScriptOutput,
        C::Watcher => V::Watcher,
        C::Canopy => V::Canopy,
        C::AppAdvisor => V::AppAdvisor,
        C::PipelineEditor => V::PipelineEditor,
        C::ComputerUse => V::ComputerUse,
        C::Mcp => V::Mcp,
        C::Other => V::Other,
    }
}

fn results_ref(turn: u64, rev: Option<u64>) -> ResultsRef {
    ResultsRef {
        turn,
        rev: rev.unwrap_or(0),
    }
}

#[allow(clippy::cast_possible_truncation)]
fn item(e: &FeedEntry) -> FeedItem {
    let row = match &e.row {
        Row::Message {
            uid,
            results,
            streaming_spinner,
            parts,
            words,
            ..
        } => FeedRow::Message {
            uid: *uid,
            results: results.map(|t| results_ref(t, e.results_rev)),
            streaming_spinner: *streaming_spinner,
            parts: *parts,
            words: *words,
        },
        Row::Run {
            key,
            steps,
            shown_from,
            expanded,
            results,
            anchor_message_id,
        } => FeedRow::Run {
            run_key: key.clone(),
            steps: steps
                .iter()
                .map(|(uid, index)| StepRef {
                    uid: *uid,
                    index: *index as u32,
                })
                .collect(),
            shown_from: *shown_from as u32,
            expanded: *expanded,
            results: results_ref(*results, e.results_rev),
            anchor_message_id: anchor_message_id.clone(),
        },
        Row::Steps {
            turn_key,
            counts,
            expanded,
            timer,
        } => FeedRow::Steps {
            turn_key: turn_key.clone(),
            counts: counts
                .iter()
                .map(|(c, n)| StepCountView {
                    category: category(*c),
                    count: *n,
                })
                .collect(),
            expanded: *expanded,
            timer: timer.as_ref().map(timer_view),
        },
        Row::Timer { turn_key, timer } => FeedRow::Timer {
            turn_key: turn_key.clone(),
            timer: timer.as_ref().map(timer_view),
        },
        Row::TurnFooter { turn_key } => FeedRow::TurnFooter {
            turn_key: turn_key.clone(),
        },
        Row::ResponseActions {
            uid,
            turn_key,
            at_message_id,
        } => FeedRow::ResponseActions {
            uid: *uid,
            turn_key: turn_key.clone(),
            at_message_id: at_message_id.clone(),
        },
        Row::Visual {
            message_id,
            tool_use_id,
            visual,
        } => FeedRow::Visual {
            message_id: message_id.clone(),
            tool_use_id: tool_use_id.clone(),
            visual: visual.into(),
        },
    };
    FeedItem {
        key: e.key.clone(),
        keyed: e.keyed,
        row,
    }
}

fn result_view(r: &ToolResult) -> ToolResultView {
    ToolResultView {
        tool_use_id: r.tool_use_id.clone(),
        content: r
            .content
            .clone()
            .unwrap_or_else(|| copy::text(CopyKey::ToolError).into()),
        is_error: r.is_error,
        full_output: r.full_output.as_ref().map(Into::into),
    }
}

fn role_view(role: feed::Role) -> ChatRole {
    match role {
        feed::Role::User => ChatRole::User,
        feed::Role::Assistant => ChatRole::Assistant,
        feed::Role::System => ChatRole::System,
    }
}

fn message_view(m: &Presented) -> MessageView {
    MessageView {
        uid: m.uid,
        id: m.id.clone(),
        role: m.role.map(role_view),
        status: match m.status {
            feed::Status::Streaming => MessageStatus::Streaming,
            feed::Status::Complete => MessageStatus::Complete,
            feed::Status::Failed => MessageStatus::Failed,
            feed::Status::Cancelled => MessageStatus::Cancelled,
        },
        text: m.text.clone(),
        watcher_fired: m.watcher_fired.as_ref().map(|w| WatcherFiredView {
            kind: w.kind.clone(),
            combined: w.combined.as_ref().map(|c| {
                c.iter()
                    .map(|(kind, text)| WatcherEntryView {
                        kind: kind.clone(),
                        text: text.clone(),
                    })
                    .collect()
            }),
        }),
        attachments: m
            .attachments
            .iter()
            .map(|a| AttachmentView {
                id: a.id.clone(),
                filename: a.filename.clone(),
                media_type: a.media_type.clone(),
            })
            .collect(),
        occurred_at_ms: m.occurred_at_ms,
        continues_turn: m.continues_turn,
        parts: m.parts.iter().map(part_view).collect(),
    }
}

fn part_view(p: &Part) -> PartView {
    PartView {
        kind: p.kind.clone(),
        tool_family: p.tool_family.clone(),
        data_json: p.data.as_ref().map(|d| dto::bridge_map(d).to_string()),
        full_output: p.full_output.as_ref().map(Into::into),
    }
}
