use super::{core::CoreFailure, handler, overview::ChatRefView};
use crate::frb_generated::StreamSink;
use flutter_rust_bridge::frb;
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
        pick: super::composer::SettingsPick,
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
        source: super::composer::ComposerSource,
        scope: super::composer::SourceScopeView,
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
        commands: Vec<super::composer::CommandRowView>,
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
    pub file_tabs: Vec<super::files::FileTabView>,
    pub has_messages: bool,
    pub model: Option<String>,
    pub execution_harness: Option<String>,
    pub provider_type: Option<String>,
    pub terminal_mode: bool,
    pub plugin_selections_revision: u64,
    pub plugin_selection_count: Option<u32>,
    pub feedback_turns: Vec<FeedbackTurnView>,
    pub feedback_seeds: Vec<FeedbackSeedView>,
    pub questions: Vec<super::composer::QuestionView>,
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

impl From<cc_core::BotColorView> for BotColorView {
    fn from(v: cc_core::BotColorView) -> Self {
        match v {
            cc_core::BotColorView::Theme { key } => Self::Theme { key },
            cc_core::BotColorView::Custom { hex } => Self::Custom { hex },
        }
    }
}

impl From<cc_core::BotGlyphView> for BotGlyphView {
    fn from(v: cc_core::BotGlyphView) -> Self {
        match v {
            cc_core::BotGlyphView::Default => Self::Default,
            cc_core::BotGlyphView::Icon { name, color } => Self::Icon {
                name,
                color: color.into(),
            },
            cc_core::BotGlyphView::Emoji { emoji, color } => Self::Emoji {
                emoji,
                color: color.into(),
            },
            cc_core::BotGlyphView::Image { media_type, data } => Self::Image { media_type, data },
            cc_core::BotGlyphView::ImageUrl { url } => Self::ImageUrl { url },
        }
    }
}

impl From<cc_core::BotIdentityView> for BotIdentityView {
    fn from(v: cc_core::BotIdentityView) -> Self {
        Self {
            bot_id: v.bot_id,
            name: v.name,
            glyph: v.glyph.into(),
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
    pub full_output: Option<super::content::OutputRefView>,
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
    pub full_output: Option<super::content::OutputRefView>,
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
        visual: super::visuals::VisualRefView,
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
    pub composer: Option<super::composer::ComposerView>,
}

impl From<cc_core::ChatFailure> for ChatFailure {
    fn from(v: cc_core::ChatFailure) -> Self {
        Self {
            message: v.message,
            kind: match v.kind {
                cc_core::ChatFailureKind::Link => ChatFailureKind::Link,
                cc_core::ChatFailureKind::Refused => ChatFailureKind::Refused,
                cc_core::ChatFailureKind::NotSent => ChatFailureKind::NotSent,
                cc_core::ChatFailureKind::CreationNotSent => ChatFailureKind::CreationNotSent,
                cc_core::ChatFailureKind::Other => ChatFailureKind::Other,
            },
            code: v.code,
        }
    }
}

impl From<cc_core::PendingSendView> for PendingSendView {
    fn from(v: cc_core::PendingSendView) -> Self {
        Self {
            chat: v.chat.into(),
            id: v.id,
            text: v.text,
            dictated: v.dictated,
            attachment_paths: v.attachment_paths,
        }
    }
}

impl From<cc_core::ChatOutcome> for ChatOutcome {
    fn from(v: cc_core::ChatOutcome) -> Self {
        match v {
            cc_core::ChatOutcome::Opened {
                selected,
                generation,
            } => Self::Opened {
                selected,
                generation,
            },
            cc_core::ChatOutcome::Sent { accepted } => Self::Sent { accepted },
            cc_core::ChatOutcome::Created { chat } => Self::Created { chat: chat.into() },
            cc_core::ChatOutcome::Stored {
                filename,
                path,
                size,
            } => Self::Stored {
                filename,
                path,
                size,
            },
            cc_core::ChatOutcome::Changed { applied } => Self::Changed { applied },
            cc_core::ChatOutcome::Saved { revision } => Self::Saved { revision },
            cc_core::ChatOutcome::Forked { chat } => Self::Forked { chat: chat.into() },
            cc_core::ChatOutcome::Inventory {
                commands,
                unsettled,
            } => Self::Inventory {
                commands: commands.into_iter().map(Into::into).collect(),
                unsettled,
            },
            cc_core::ChatOutcome::PluginCatalog { json } => Self::PluginCatalog { json },
            cc_core::ChatOutcome::Selections { json } => Self::Selections { json },
        }
    }
}

impl From<cc_core::DraftView> for DraftView {
    fn from(v: cc_core::DraftView) -> Self {
        Self {
            key: v.key,
            text: v.text,
        }
    }
}

impl From<cc_core::ChatSettled> for ChatSettled {
    fn from(v: cc_core::ChatSettled) -> Self {
        Self {
            revision: v.revision,
            failure: v.failure.map(|x| x.into()),
            outcome: v.outcome.map(|x| x.into()),
        }
    }
}

impl From<cc_core::ChatTabView> for ChatTabView {
    fn from(v: cc_core::ChatTabView) -> Self {
        Self {
            id: v.id,
            title: v.title,
            unread: v.unread,
            running: v.running,
            needs_input: v.needs_input,
        }
    }
}

impl From<cc_core::ChatHeaderView> for ChatHeaderView {
    fn from(v: cc_core::ChatHeaderView) -> Self {
        Self {
            revision: v.revision,
            transcript_revision: v.transcript_revision,
            title: v.title,
            closed: v.closed,
            read_only: v.read_only,
            has_unread_tabs: v.has_unread_tabs,
            running: v.running,
            awaiting_input: v.awaiting_input,
            has_pending_decision: v.has_pending_decision,
            runtime_error: v.runtime_error,
            has_older: v.has_older,
            total_messages: v.total_messages,
            tabs: v.tabs.into_iter().map(|x| x.into()).collect(),
            file_tabs: v.file_tabs.into_iter().map(Into::into).collect(),
            has_messages: v.has_messages,
            model: v.model,
            execution_harness: v.execution_harness,
            provider_type: v.provider_type,
            terminal_mode: v.terminal_mode,
            plugin_selections_revision: v.plugin_selections_revision,
            plugin_selection_count: v.plugin_selection_count,
            feedback_turns: v
                .feedback_turns
                .into_iter()
                .map(|turn| FeedbackTurnView {
                    footer: turn.footer,
                    turn: turn.turn,
                })
                .collect(),
            feedback_seeds: v
                .feedback_seeds
                .into_iter()
                .map(|seed| FeedbackSeedView {
                    turn: seed.turn,
                    rating: seed.rating,
                    sync_state: seed.sync_state,
                    feedback_id: seed.feedback_id,
                    reason: seed.reason,
                })
                .collect(),
            questions: v.questions.into_iter().map(Into::into).collect(),
            bot: v.bot.map(Into::into),
            prompt_suggestion: v.prompt_suggestion,
        }
    }
}

impl From<cc_core::WatcherEntryView> for WatcherEntryView {
    fn from(v: cc_core::WatcherEntryView) -> Self {
        Self {
            kind: v.kind,
            text: v.text,
        }
    }
}

impl From<cc_core::WatcherFiredView> for WatcherFiredView {
    fn from(v: cc_core::WatcherFiredView) -> Self {
        Self {
            kind: v.kind,
            combined: v
                .combined
                .map(|x| x.into_iter().map(|x| x.into()).collect()),
        }
    }
}

impl From<cc_core::AttachmentView> for AttachmentView {
    fn from(v: cc_core::AttachmentView) -> Self {
        Self {
            id: v.id,
            filename: v.filename,
            media_type: v.media_type,
        }
    }
}

impl From<cc_core::PartView> for PartView {
    fn from(v: cc_core::PartView) -> Self {
        Self {
            kind: v.kind,
            tool_family: v.tool_family,
            data_json: v.data_json,
            full_output: v.full_output.map(Into::into),
        }
    }
}

impl From<cc_core::MessageView> for MessageView {
    fn from(v: cc_core::MessageView) -> Self {
        Self {
            uid: v.uid,
            id: v.id,
            role: v.role.map(|x| x.into()),
            status: v.status.into(),
            text: v.text,
            watcher_fired: v.watcher_fired.map(|x| x.into()),
            attachments: v.attachments.into_iter().map(|x| x.into()).collect(),
            occurred_at_ms: v.occurred_at_ms,
            continues_turn: v.continues_turn,
            parts: v.parts.into_iter().map(|x| x.into()).collect(),
        }
    }
}

impl From<cc_core::MessageRef> for MessageRef {
    fn from(v: cc_core::MessageRef) -> Self {
        Self {
            uid: v.uid,
            id: v.id,
            role: v.role.map(|x| x.into()),
            continues_turn: v.continues_turn,
            renderable: v.renderable,
        }
    }
}

impl From<cc_core::ToolResultView> for ToolResultView {
    fn from(v: cc_core::ToolResultView) -> Self {
        Self {
            tool_use_id: v.tool_use_id,
            content: v.content,
            is_error: v.is_error,
            full_output: v.full_output.map(Into::into),
        }
    }
}

impl From<cc_core::ToolResultsView> for ToolResultsView {
    fn from(v: cc_core::ToolResultsView) -> Self {
        Self {
            turn: v.turn,
            rev: v.rev,
            results: v.results.into_iter().map(|x| x.into()).collect(),
        }
    }
}

impl From<cc_core::ResultsRef> for ResultsRef {
    fn from(v: cc_core::ResultsRef) -> Self {
        Self {
            turn: v.turn,
            rev: v.rev,
        }
    }
}

impl From<cc_core::TimerView> for TimerView {
    fn from(v: cc_core::TimerView) -> Self {
        Self {
            started_at: v.started_at,
            paused_at: v.paused_at,
            resumed_at: v.resumed_at,
            accumulated_paused_duration_ms: v.accumulated_paused_duration_ms,
            completed_at: v.completed_at,
            end_reason: v.end_reason,
        }
    }
}

impl From<cc_core::StepCountView> for StepCountView {
    fn from(v: cc_core::StepCountView) -> Self {
        Self {
            category: v.category.into(),
            count: v.count,
        }
    }
}

impl From<cc_core::StepRef> for StepRef {
    fn from(v: cc_core::StepRef) -> Self {
        Self {
            uid: v.uid,
            index: v.index,
        }
    }
}

impl From<cc_core::FeedItem> for FeedItem {
    fn from(v: cc_core::FeedItem) -> Self {
        Self {
            key: v.key,
            keyed: v.keyed,
            row: v.row.into(),
        }
    }
}

impl From<cc_core::FeedFrame> for FeedFrame {
    fn from(v: cc_core::FeedFrame) -> Self {
        Self {
            reset: v.reset,
            messages: v.messages.into_iter().map(|x| x.into()).collect(),
            order: v.order.map(|x| x.into_iter().map(|x| x.into()).collect()),
            results: v.results.into_iter().map(|x| x.into()).collect(),
            ops: v.ops.into_iter().map(|x| x.into()).collect(),
        }
    }
}

impl From<cc_core::SelectionFrame> for SelectionFrame {
    fn from(v: cc_core::SelectionFrame) -> Self {
        Self {
            chat: v.chat.into(),
            reset: v.reset,
            header: v.header.into(),
            feed: v.feed.into(),
        }
    }
}

impl From<cc_core::ChatFrame> for ChatFrame {
    fn from(v: cc_core::ChatFrame) -> Self {
        Self {
            revision: v.revision,
            generation: v.generation,
            connected: v.connected,
            activity_connected: v.activity_connected,
            loading: v.loading,
            loading_older: v.loading_older,
            hydrating: v.hydrating,
            ready: v.ready,
            error: v.error,
            error_revision: v.error_revision,
            selected: v.selected.map(|x| x.into()),
            sending: v.sending,
            pending_send: v.pending_send.map(|x| x.into()),
            confirmed_send: v.confirmed_send.map(|x| x.into()),
            successful_turns: v.successful_turns,
            drafts: v.drafts.into_iter().map(|x| x.into()).collect(),
            draft_seq: v.draft_seq,
            composer: v.composer.map(Into::into),
        }
    }
}

impl From<ChatIntent> for cc_core::ChatIntent {
    fn from(v: ChatIntent) -> Self {
        match v {
            ChatIntent::SetConnected {
                connected,
                generation,
            } => Self::SetConnected {
                connected,
                generation,
            },
            ChatIntent::Open { chat, generation } => Self::Open {
                chat: chat.into(),
                generation,
            },
            ChatIntent::LoadOlder => Self::LoadOlder,
            ChatIntent::Leave {
                expected,
                generation,
            } => Self::Leave {
                expected,
                generation,
            },
            ChatIntent::ToggleTurn { key } => Self::ToggleTurn { key },
            ChatIntent::SetFooterTurns { keys } => Self::SetFooterTurns { keys },
            ChatIntent::SetReadReceipts { enabled } => Self::SetReadReceipts { enabled },
            ChatIntent::InvalidateReadReceipts => Self::InvalidateReadReceipts,
            ChatIntent::RetryReadReceipts => Self::RetryReadReceipts,
            ChatIntent::CloseTab { id } => Self::CloseTab { id },
            ChatIntent::Refresh { chat, generation } => Self::Refresh {
                chat: chat.into(),
                generation,
            },
            ChatIntent::RestoreConnection { catalog_loaded } => {
                Self::RestoreConnection { catalog_loaded }
            }
            ChatIntent::TrackTurns { enabled } => Self::TrackTurns { enabled },
            ChatIntent::Close => Self::Close,
            ChatIntent::Send {
                chat,
                text,
                retry,
                dictated,
                attachment_paths,
            } => Self::Send {
                chat: chat.map(Into::into),
                text,
                retry,
                dictated,
                attachment_paths,
            },
            ChatIntent::Stop { chat } => Self::Stop { chat: chat.into() },
            ChatIntent::CreateChat {
                workspace_id,
                title,
            } => Self::CreateChat {
                workspace_id,
                title,
            },
            ChatIntent::CreateTab {
                project_id,
                worktree_id,
            } => Self::CreateTab {
                project_id,
                worktree_id,
            },
            ChatIntent::SetWorkspaces { ids } => Self::SetWorkspaces { ids },
            ChatIntent::SetDraft { chat, text, seq } => Self::SetDraft {
                chat: chat.into(),
                text,
                seq,
            },
            ChatIntent::ClearSentDraft { chat, text } => Self::ClearSentDraft {
                chat: chat.into(),
                text,
            },
            ChatIntent::ImportAttachment {
                scope,
                filename,
                bytes,
            } => Self::ImportAttachment {
                scope: scope.into(),
                filename,
                bytes,
            },
            ChatIntent::DeleteAttachment { scope, filename } => Self::DeleteAttachment {
                scope: scope.into(),
                filename,
            },
            ChatIntent::EnableComposer => Self::EnableComposer,
            ChatIntent::LoadSettings { report } => Self::LoadSettings { report },
            ChatIntent::SyncSettings {
                chat,
                model_json,
                harness_json,
                running,
            } => Self::SyncSettings {
                chat: chat.into(),
                model_json,
                harness_json,
                running,
            },
            ChatIntent::InvalidateSettings => Self::InvalidateSettings,
            ChatIntent::ChangeSetting { chat, pick } => Self::ChangeSetting {
                chat: chat.into(),
                pick: pick.into(),
            },
            ChatIntent::InvalidatePicks => Self::InvalidatePicks,
            ChatIntent::SelectModel {
                chat,
                id,
                provider,
                harness,
            } => Self::SelectModel {
                chat: chat.into(),
                id,
                provider,
                harness,
            },
            ChatIntent::PatchSettings { chat, patch_json } => Self::PatchSettings {
                chat: chat.into(),
                patch_json,
            },
            ChatIntent::Answer {
                chat,
                request_id,
                answers_json,
            } => Self::Answer {
                chat: chat.into(),
                request_id,
                answers_json,
            },
            ChatIntent::DismissQuestion { chat, request_id } => Self::DismissQuestion {
                chat: chat.into(),
                request_id,
            },
            ChatIntent::Fork {
                chat,
                at_message_id,
            } => Self::Fork {
                chat: chat.into(),
                at_message_id,
            },
            ChatIntent::ForkOpened {
                chat,
                at_message_id,
            } => Self::ForkOpened {
                chat: chat.into(),
                at_message_id,
            },
            ChatIntent::LoadComposerSource { source, scope } => Self::LoadComposerSource {
                source: source.into(),
                scope: scope.into(),
            },
        }
    }
}

impl From<cc_core::ChatRole> for ChatRole {
    fn from(v: cc_core::ChatRole) -> Self {
        match v {
            cc_core::ChatRole::User => Self::User,
            cc_core::ChatRole::Assistant => Self::Assistant,
            cc_core::ChatRole::System => Self::System,
        }
    }
}

impl From<cc_core::MessageStatus> for MessageStatus {
    fn from(v: cc_core::MessageStatus) -> Self {
        match v {
            cc_core::MessageStatus::Streaming => Self::Streaming,
            cc_core::MessageStatus::Complete => Self::Complete,
            cc_core::MessageStatus::Failed => Self::Failed,
            cc_core::MessageStatus::Cancelled => Self::Cancelled,
        }
    }
}

impl From<cc_core::StepCategoryView> for StepCategoryView {
    fn from(v: cc_core::StepCategoryView) -> Self {
        match v {
            cc_core::StepCategoryView::Messages => Self::Messages,
            cc_core::StepCategoryView::Thinking => Self::Thinking,
            cc_core::StepCategoryView::Bash => Self::Bash,
            cc_core::StepCategoryView::Read => Self::Read,
            cc_core::StepCategoryView::ReadLines => Self::ReadLines,
            cc_core::StepCategoryView::WriteEdit => Self::WriteEdit,
            cc_core::StepCategoryView::Plan => Self::Plan,
            cc_core::StepCategoryView::Search => Self::Search,
            cc_core::StepCategoryView::Grep => Self::Grep,
            cc_core::StepCategoryView::Web => Self::Web,
            cc_core::StepCategoryView::Agent => Self::Agent,
            cc_core::StepCategoryView::Workflow => Self::Workflow,
            cc_core::StepCategoryView::Tasks => Self::Tasks,
            cc_core::StepCategoryView::TaskStop => Self::TaskStop,
            cc_core::StepCategoryView::Skills => Self::Skills,
            cc_core::StepCategoryView::Monitor => Self::Monitor,
            cc_core::StepCategoryView::Claude => Self::Claude,
            cc_core::StepCategoryView::ScheduleWakeup => Self::ScheduleWakeup,
            cc_core::StepCategoryView::AskUser => Self::AskUser,
            cc_core::StepCategoryView::ScriptOutput => Self::ScriptOutput,
            cc_core::StepCategoryView::Watcher => Self::Watcher,
            cc_core::StepCategoryView::Canopy => Self::Canopy,
            cc_core::StepCategoryView::AppAdvisor => Self::AppAdvisor,
            cc_core::StepCategoryView::PipelineEditor => Self::PipelineEditor,
            cc_core::StepCategoryView::ComputerUse => Self::ComputerUse,
            cc_core::StepCategoryView::Mcp => Self::Mcp,
            cc_core::StepCategoryView::Other => Self::Other,
        }
    }
}

impl From<cc_core::FeedRow> for FeedRow {
    fn from(v: cc_core::FeedRow) -> Self {
        match v {
            cc_core::FeedRow::Message {
                uid,
                results,
                streaming_spinner,
                parts,
                words,
            } => Self::Message {
                uid,
                results: results.map(|x| x.into()),
                streaming_spinner,
                parts,
                words,
            },
            cc_core::FeedRow::Run {
                run_key,
                steps,
                shown_from,
                expanded,
                results,
                anchor_message_id,
            } => Self::Run {
                run_key,
                steps: steps.into_iter().map(|x| x.into()).collect(),
                shown_from,
                expanded,
                results: results.into(),
                anchor_message_id,
            },
            cc_core::FeedRow::Steps {
                turn_key,
                counts,
                expanded,
                timer,
            } => Self::Steps {
                turn_key,
                counts: counts.into_iter().map(|x| x.into()).collect(),
                expanded,
                timer: timer.map(|x| x.into()),
            },
            cc_core::FeedRow::Timer { turn_key, timer } => Self::Timer {
                turn_key,
                timer: timer.map(|x| x.into()),
            },
            cc_core::FeedRow::TurnFooter { turn_key } => Self::TurnFooter { turn_key },
            cc_core::FeedRow::ResponseActions {
                uid,
                turn_key,
                at_message_id,
            } => Self::ResponseActions {
                uid,
                turn_key,
                at_message_id,
            },
            cc_core::FeedRow::Visual {
                message_id,
                tool_use_id,
                visual,
            } => Self::Visual {
                message_id,
                tool_use_id,
                visual: visual.into(),
            },
        }
    }
}

impl From<cc_core::FeedOp> for FeedOp {
    fn from(v: cc_core::FeedOp) -> Self {
        match v {
            cc_core::FeedOp::Upsert { after, item } => Self::Upsert {
                after,
                item: item.into(),
            },
            cc_core::FeedOp::Remove { key } => Self::Remove { key },
        }
    }
}

impl From<ChatRefView> for cc_core::ChatRefView {
    fn from(v: ChatRefView) -> Self {
        Self {
            project_id: v.project_id,
            worktree_id: v.worktree_id,
            id: v.id,
            title: v.title,
        }
    }
}
#[derive(Debug, Clone, PartialEq)]
pub struct SavedTranscriptView {
    pub chat: ChatRefView,
    pub feed: FeedFrame,
}
#[frb(opaque)]
#[derive(Clone)]
pub struct ChatsService {
    pub(crate) inner: cc_core::ChatsService,
}

impl ChatsService {
    pub(crate) fn new(inner: cc_core::ChatsService) -> Self {
        Self { inner }
    }
    #[frb(sync)]
    pub fn activity(&self) -> super::activity::ActivityService {
        super::activity::ActivityService::new(self.inner.activity())
    }
    #[frb(sync)]
    pub fn pipelines(&self) -> super::pipelines::PipelinesService {
        super::pipelines::PipelinesService::new(self.inner.pipelines())
    }
    #[frb(sync)]
    pub fn files(&self) -> super::files::FilesService {
        super::files::FilesService::new(self.inner.files())
    }
    #[frb(sync)]
    pub fn show_visuals(&self, shown: bool) {
        self.inner.show_visuals(shown);
    }
    #[frb(sync)]
    pub fn visuals(&self) -> super::visuals::VisualsService {
        super::visuals::VisualsService::new(self.inner.visuals())
    }
    #[frb(sync)]
    pub fn content(&self) -> super::content::ChatContentService {
        super::content::ChatContentService::new(self.inner.content())
    }
    #[frb(sync)]
    pub fn agent_steps(&self, chat_key: String, agent_id: String) -> Vec<PartView> {
        self.inner
            .agent_steps(chat_key, agent_id)
            .into_iter()
            .map(Into::into)
            .collect()
    }
    #[frb(sync)]
    pub fn saved_transcript(&self, chat_key: String, visuals: bool) -> Option<SavedTranscriptView> {
        self.inner
            .saved_transcript(chat_key, visuals)
            .map(|saved| SavedTranscriptView {
                chat: saved.chat.into(),
                feed: saved.feed.into(),
            })
    }
    pub fn watch(&self, sink: StreamSink<ChatFrame>) {
        let mut frames = self.inner.watch();
        handler::runtime().spawn(async move {
            while let Some(frame) = frames.next().await {
                if sink.add(frame.into()).is_err() {
                    break;
                }
            }
        });
    }
    #[frb(sync)]
    pub fn send(&self, intent: ChatIntent) {
        self.inner.send(intent.into());
    }
    #[frb(sync)]
    pub fn request(&self, intent: ChatIntent) -> u64 {
        self.inner.request(intent.into())
    }
    pub async fn settled(&self, ticket: u64) -> Result<ChatSettled, CoreFailure> {
        self.inner
            .settled(ticket)
            .await
            .map(Into::into)
            .map_err(Into::into)
    }
}
