use super::{
    chats::ChatsService,
    composer::ModelRowView,
    core::CoreFailure,
    handler,
    overview::ChatRefView,
    worktrees::{CreatedWorktreeView, WorktreesService, WriteFailure},
};
use crate::frb_generated::StreamSink;
use flutter_rust_bridge::frb;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct ProviderAvailabilityView {
    pub claude: Option<bool>,
    pub codex: Option<bool>,
    pub ollama: Option<bool>,
    pub cursor: Option<bool>,
    pub copilot: Option<bool>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct HomeOptionsView {
    pub branches_supported: bool,
    pub branches: Vec<String>,
    pub default_branch: Option<String>,
    pub models: Vec<ModelRowView>,
    pub default_model_id: Option<String>,
    pub default_thinking_level: Option<String>,
    pub provider_availability: ProviderAvailabilityView,
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct HomeChoicesView {
    pub project_id: Option<String>,
    pub worktree_id: Option<String>,
    pub base_branch: Option<String>,
    pub model_id: Option<String>,
    pub execution_harness: Option<String>,
    pub thinking_level: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HomeDraftView {
    pub context: String,
    pub text: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HomeProjectView {
    pub id: String,
    pub kind: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HomeWorktreeView {
    pub project_id: String,
    pub id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct HomeInventoryView {
    pub active: bool,
    pub online: bool,
    pub scope_pending: bool,
    pub loading: bool,
    pub projects: Vec<HomeProjectView>,
    pub worktrees: Vec<HomeWorktreeView>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct HomeModelView {
    pub id: u64,
    pub loading: bool,
    pub error: Option<String>,
    pub save_error: Option<String>,
    pub choices: HomeChoicesView,
    pub branches_supported: bool,
    pub branches: Vec<String>,
    pub options_revision: u64,
    pub models: Vec<ModelRowView>,
    pub provider_availability: Option<ProviderAvailabilityView>,
    pub selected_model: Option<ModelRowView>,
    pub effort_level: String,
    pub effort_levels: Vec<String>,
    pub can_start: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub struct HomeLaunchView {
    pub context: String,
    pub project_id: String,
    pub worktree_id: Option<String>,
    pub base_branch: Option<String>,
    pub model: Option<ModelRowView>,
    pub thinking_level: Option<String>,
    pub text: String,
    pub delivery: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HomeDraftClearView {
    pub seq: u64,
    pub context: String,
    pub text: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct LauncherView {
    pub busy: bool,
    pub error: Option<String>,
    pub pending: Option<ChatRefView>,
    pub draft_clear: Option<HomeDraftClearView>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NewTaskView {
    pub id: u64,
    pub revision: u64,
    pub ready: bool,
    pub sending: bool,
    pub error: Option<String>,
    pub can_retry: bool,
    pub flat: bool,
    pub created: Option<CreatedWorktreeView>,
    pub attempt_worktree_id: Option<String>,
    pub status_label: String,
    pub target: Option<ChatRefView>,
    pub confirmed: bool,
}

#[derive(Debug, Clone, PartialEq, Default)]
pub struct HomeView {
    pub revision: u64,
    pub models: Vec<HomeModelView>,
    pub launcher: LauncherView,
    pub tasks: Vec<NewTaskView>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HomeAttachmentView {
    pub local_id: String,
    pub filename: String,
    pub media_type: String,
    pub bytes: Vec<u8>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SentAttachmentView {
    pub local_id: String,
    pub path: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TaskModelView {
    pub id: String,
    pub provider: String,
    pub harness: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct NewTaskRequest {
    pub project: HomeProjectView,
    pub worktree_id: Option<String>,
    pub base_branch: Option<String>,
    pub model: Option<TaskModelView>,
    pub thinking_level: Option<String>,
    pub delivery: Option<u64>,
    pub scoped: bool,
    pub inventory: HomeInventoryView,
    pub attachments: Vec<HomeAttachmentView>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TaskStep {
    SetDraft {
        chat: Option<ChatRefView>,
    },
    SetWorkspaceKind {
        project_id: String,
        kind: String,
    },
    Sent {
        attachments: Vec<SentAttachmentView>,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TaskFailureKind {
    Link,
    CreationNotSent,
    NotSent,
    Other,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TaskFailure {
    pub kind: TaskFailureKind,
    pub message: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct TaskStepResult {
    pub failure: Option<TaskFailure>,
    pub online: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HomeIntent {
    LoadOptions {
        workspace_id: String,
    },
    Choices {
        context: String,
    },
    SaveChoices {
        context: String,
        choices: HomeChoicesView,
    },
    Drafts,
    SetDraft {
        context: String,
        text: String,
    },
    FlushDrafts,
    Close,
    Inventory {
        model: u64,
        inventory: HomeInventoryView,
    },
    Load {
        model: u64,
    },
    RefreshChoices {
        model: u64,
    },
    Select {
        model: u64,
        pick: HomePick,
    },
    Unmount {
        model: u64,
    },
    Begin {
        model: u64,
        text: String,
    },
    Resume {
        inventory: HomeInventoryView,
    },
    Resumed {
        opened: bool,
        inventory: HomeInventoryView,
    },
    Finished,
    LaunchGone,
    TaskInventory {
        task: u64,
        inventory: HomeInventoryView,
    },
    Prepare {
        task: u64,
    },
    TaskSend {
        task: u64,
        text: String,
    },
    Retry {
        task: u64,
        text: String,
    },
    StepDone {
        task: u64,
        result: TaskStepResult,
    },
    TaskDispose {
        task: u64,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HomePick {
    Project {
        id: String,
    },
    Worktree {
        id: Option<String>,
    },
    Branch {
        id: String,
    },
    Model {
        id: String,
        execution_harness: Option<String>,
    },
    Effort {
        level: String,
    },
}

#[derive(Debug, Clone, PartialEq)]
#[allow(clippy::large_enum_variant)]
pub enum HomeOutcome {
    Options {
        options: HomeOptionsView,
    },
    Choices {
        choices: HomeChoicesView,
    },
    Drafts {
        drafts: Vec<HomeDraftView>,
    },
    Saved {
        stored: bool,
    },
    Failed {
        failure: WriteFailure,
    },
    Done,
    Selected {
        accepted: bool,
    },
    Launch {
        launch: HomeLaunchView,
    },
    NotStarted,
    Open {
        chat: ChatRefView,
    },
    Resumed {
        opened: bool,
    },
    Step {
        task: u64,
        step: TaskStep,
    },
    Task {
        task: u64,
        view: Option<NewTaskView>,
    },
}

#[derive(Debug, Clone, PartialEq)]
pub struct HomeSettled {
    pub revision: u64,
    pub outcome: HomeOutcome,
}

impl From<cc_core::ProviderAvailabilityView> for ProviderAvailabilityView {
    fn from(v: cc_core::ProviderAvailabilityView) -> Self {
        Self {
            claude: v.claude,
            codex: v.codex,
            ollama: v.ollama,
            cursor: v.cursor,
            copilot: v.copilot,
        }
    }
}

impl From<ProviderAvailabilityView> for cc_core::ProviderAvailabilityView {
    fn from(v: ProviderAvailabilityView) -> Self {
        Self {
            claude: v.claude,
            codex: v.codex,
            ollama: v.ollama,
            cursor: v.cursor,
            copilot: v.copilot,
        }
    }
}

impl From<cc_core::HomeOptionsView> for HomeOptionsView {
    fn from(v: cc_core::HomeOptionsView) -> Self {
        Self {
            branches_supported: v.branches_supported,
            branches: v.branches,
            default_branch: v.default_branch,
            models: v.models.into_iter().map(Into::into).collect(),
            default_model_id: v.default_model_id,
            default_thinking_level: v.default_thinking_level,
            provider_availability: v.provider_availability.into(),
        }
    }
}

impl From<HomeOptionsView> for cc_core::HomeOptionsView {
    fn from(v: HomeOptionsView) -> Self {
        Self {
            branches_supported: v.branches_supported,
            branches: v.branches,
            default_branch: v.default_branch,
            models: v.models.into_iter().map(Into::into).collect(),
            default_model_id: v.default_model_id,
            default_thinking_level: v.default_thinking_level,
            provider_availability: v.provider_availability.into(),
        }
    }
}

impl From<cc_core::HomeChoicesView> for HomeChoicesView {
    fn from(v: cc_core::HomeChoicesView) -> Self {
        Self {
            project_id: v.project_id,
            worktree_id: v.worktree_id,
            base_branch: v.base_branch,
            model_id: v.model_id,
            execution_harness: v.execution_harness,
            thinking_level: v.thinking_level,
        }
    }
}

impl From<HomeChoicesView> for cc_core::HomeChoicesView {
    fn from(v: HomeChoicesView) -> Self {
        Self {
            project_id: v.project_id,
            worktree_id: v.worktree_id,
            base_branch: v.base_branch,
            model_id: v.model_id,
            execution_harness: v.execution_harness,
            thinking_level: v.thinking_level,
        }
    }
}

impl From<cc_core::HomeDraftView> for HomeDraftView {
    fn from(v: cc_core::HomeDraftView) -> Self {
        Self {
            context: v.context,
            text: v.text,
        }
    }
}

impl From<HomeDraftView> for cc_core::HomeDraftView {
    fn from(v: HomeDraftView) -> Self {
        Self {
            context: v.context,
            text: v.text,
        }
    }
}

impl From<cc_core::HomeProjectView> for HomeProjectView {
    fn from(v: cc_core::HomeProjectView) -> Self {
        Self {
            id: v.id,
            kind: v.kind,
        }
    }
}

impl From<HomeProjectView> for cc_core::HomeProjectView {
    fn from(v: HomeProjectView) -> Self {
        Self {
            id: v.id,
            kind: v.kind,
        }
    }
}

impl From<cc_core::HomeWorktreeView> for HomeWorktreeView {
    fn from(v: cc_core::HomeWorktreeView) -> Self {
        Self {
            project_id: v.project_id,
            id: v.id,
        }
    }
}

impl From<HomeWorktreeView> for cc_core::HomeWorktreeView {
    fn from(v: HomeWorktreeView) -> Self {
        Self {
            project_id: v.project_id,
            id: v.id,
        }
    }
}

impl From<cc_core::HomeInventoryView> for HomeInventoryView {
    fn from(v: cc_core::HomeInventoryView) -> Self {
        Self {
            active: v.active,
            online: v.online,
            scope_pending: v.scope_pending,
            loading: v.loading,
            projects: v.projects.into_iter().map(Into::into).collect(),
            worktrees: v.worktrees.into_iter().map(Into::into).collect(),
        }
    }
}

impl From<HomeInventoryView> for cc_core::HomeInventoryView {
    fn from(v: HomeInventoryView) -> Self {
        Self {
            active: v.active,
            online: v.online,
            scope_pending: v.scope_pending,
            loading: v.loading,
            projects: v.projects.into_iter().map(Into::into).collect(),
            worktrees: v.worktrees.into_iter().map(Into::into).collect(),
        }
    }
}

impl From<cc_core::HomeModelView> for HomeModelView {
    fn from(v: cc_core::HomeModelView) -> Self {
        Self {
            id: v.id,
            loading: v.loading,
            error: v.error,
            save_error: v.save_error,
            choices: v.choices.into(),
            branches_supported: v.branches_supported,
            branches: v.branches,
            options_revision: v.options_revision,
            models: v.models.into_iter().map(Into::into).collect(),
            provider_availability: v.provider_availability.map(Into::into),
            selected_model: v.selected_model.map(Into::into),
            effort_level: v.effort_level,
            effort_levels: v.effort_levels,
            can_start: v.can_start,
        }
    }
}

impl From<HomeModelView> for cc_core::HomeModelView {
    fn from(v: HomeModelView) -> Self {
        Self {
            id: v.id,
            loading: v.loading,
            error: v.error,
            save_error: v.save_error,
            choices: v.choices.into(),
            branches_supported: v.branches_supported,
            branches: v.branches,
            options_revision: v.options_revision,
            models: v.models.into_iter().map(Into::into).collect(),
            provider_availability: v.provider_availability.map(Into::into),
            selected_model: v.selected_model.map(Into::into),
            effort_level: v.effort_level,
            effort_levels: v.effort_levels,
            can_start: v.can_start,
        }
    }
}

impl From<cc_core::HomeLaunchView> for HomeLaunchView {
    fn from(v: cc_core::HomeLaunchView) -> Self {
        Self {
            context: v.context,
            project_id: v.project_id,
            worktree_id: v.worktree_id,
            base_branch: v.base_branch,
            model: v.model.map(Into::into),
            thinking_level: v.thinking_level,
            text: v.text,
            delivery: v.delivery,
        }
    }
}

impl From<HomeLaunchView> for cc_core::HomeLaunchView {
    fn from(v: HomeLaunchView) -> Self {
        Self {
            context: v.context,
            project_id: v.project_id,
            worktree_id: v.worktree_id,
            base_branch: v.base_branch,
            model: v.model.map(Into::into),
            thinking_level: v.thinking_level,
            text: v.text,
            delivery: v.delivery,
        }
    }
}

impl From<cc_core::HomeDraftClearView> for HomeDraftClearView {
    fn from(v: cc_core::HomeDraftClearView) -> Self {
        Self {
            seq: v.seq,
            context: v.context,
            text: v.text,
        }
    }
}

impl From<HomeDraftClearView> for cc_core::HomeDraftClearView {
    fn from(v: HomeDraftClearView) -> Self {
        Self {
            seq: v.seq,
            context: v.context,
            text: v.text,
        }
    }
}

impl From<cc_core::LauncherView> for LauncherView {
    fn from(v: cc_core::LauncherView) -> Self {
        Self {
            busy: v.busy,
            error: v.error,
            pending: v.pending.map(Into::into),
            draft_clear: v.draft_clear.map(Into::into),
        }
    }
}

impl From<LauncherView> for cc_core::LauncherView {
    fn from(v: LauncherView) -> Self {
        Self {
            busy: v.busy,
            error: v.error,
            pending: v.pending.map(Into::into),
            draft_clear: v.draft_clear.map(Into::into),
        }
    }
}

impl From<cc_core::NewTaskView> for NewTaskView {
    fn from(v: cc_core::NewTaskView) -> Self {
        Self {
            id: v.id,
            revision: v.revision,
            ready: v.ready,
            sending: v.sending,
            error: v.error,
            can_retry: v.can_retry,
            flat: v.flat,
            created: v.created.map(Into::into),
            attempt_worktree_id: v.attempt_worktree_id,
            status_label: v.status_label,
            target: v.target.map(Into::into),
            confirmed: v.confirmed,
        }
    }
}

impl From<NewTaskView> for cc_core::NewTaskView {
    fn from(v: NewTaskView) -> Self {
        Self {
            id: v.id,
            revision: v.revision,
            ready: v.ready,
            sending: v.sending,
            error: v.error,
            can_retry: v.can_retry,
            flat: v.flat,
            created: v.created.map(Into::into),
            attempt_worktree_id: v.attempt_worktree_id,
            status_label: v.status_label,
            target: v.target.map(Into::into),
            confirmed: v.confirmed,
        }
    }
}

impl From<cc_core::HomeView> for HomeView {
    fn from(v: cc_core::HomeView) -> Self {
        Self {
            revision: v.revision,
            models: v.models.into_iter().map(Into::into).collect(),
            launcher: v.launcher.into(),
            tasks: v.tasks.into_iter().map(Into::into).collect(),
        }
    }
}

impl From<HomeView> for cc_core::HomeView {
    fn from(v: HomeView) -> Self {
        Self {
            revision: v.revision,
            models: v.models.into_iter().map(Into::into).collect(),
            launcher: v.launcher.into(),
            tasks: v.tasks.into_iter().map(Into::into).collect(),
        }
    }
}

impl From<cc_core::HomeAttachmentView> for HomeAttachmentView {
    fn from(v: cc_core::HomeAttachmentView) -> Self {
        Self {
            local_id: v.local_id,
            filename: v.filename,
            media_type: v.media_type,
            bytes: v.bytes,
        }
    }
}

impl From<HomeAttachmentView> for cc_core::HomeAttachmentView {
    fn from(v: HomeAttachmentView) -> Self {
        Self {
            local_id: v.local_id,
            filename: v.filename,
            media_type: v.media_type,
            bytes: v.bytes,
        }
    }
}

impl From<cc_core::SentAttachmentView> for SentAttachmentView {
    fn from(v: cc_core::SentAttachmentView) -> Self {
        Self {
            local_id: v.local_id,
            path: v.path,
        }
    }
}

impl From<SentAttachmentView> for cc_core::SentAttachmentView {
    fn from(v: SentAttachmentView) -> Self {
        Self {
            local_id: v.local_id,
            path: v.path,
        }
    }
}

impl From<cc_core::TaskModelView> for TaskModelView {
    fn from(v: cc_core::TaskModelView) -> Self {
        Self {
            id: v.id,
            provider: v.provider,
            harness: v.harness,
        }
    }
}

impl From<TaskModelView> for cc_core::TaskModelView {
    fn from(v: TaskModelView) -> Self {
        Self {
            id: v.id,
            provider: v.provider,
            harness: v.harness,
        }
    }
}

impl From<cc_core::NewTaskRequest> for NewTaskRequest {
    fn from(v: cc_core::NewTaskRequest) -> Self {
        Self {
            project: v.project.into(),
            worktree_id: v.worktree_id,
            base_branch: v.base_branch,
            model: v.model.map(Into::into),
            thinking_level: v.thinking_level,
            delivery: v.delivery,
            scoped: v.scoped,
            inventory: v.inventory.into(),
            attachments: v.attachments.into_iter().map(Into::into).collect(),
        }
    }
}

impl From<NewTaskRequest> for cc_core::NewTaskRequest {
    fn from(v: NewTaskRequest) -> Self {
        Self {
            project: v.project.into(),
            worktree_id: v.worktree_id,
            base_branch: v.base_branch,
            model: v.model.map(Into::into),
            thinking_level: v.thinking_level,
            delivery: v.delivery,
            scoped: v.scoped,
            inventory: v.inventory.into(),
            attachments: v.attachments.into_iter().map(Into::into).collect(),
        }
    }
}

impl From<cc_core::TaskStep> for TaskStep {
    fn from(v: cc_core::TaskStep) -> Self {
        match v {
            cc_core::TaskStep::SetDraft { chat } => Self::SetDraft {
                chat: chat.map(Into::into),
            },
            cc_core::TaskStep::SetWorkspaceKind { project_id, kind } => {
                Self::SetWorkspaceKind { project_id, kind }
            }
            cc_core::TaskStep::Sent { attachments } => Self::Sent {
                attachments: attachments.into_iter().map(Into::into).collect(),
            },
        }
    }
}

impl From<TaskStep> for cc_core::TaskStep {
    fn from(v: TaskStep) -> Self {
        match v {
            TaskStep::SetDraft { chat } => Self::SetDraft {
                chat: chat.map(Into::into),
            },
            TaskStep::SetWorkspaceKind { project_id, kind } => {
                Self::SetWorkspaceKind { project_id, kind }
            }
            TaskStep::Sent { attachments } => Self::Sent {
                attachments: attachments.into_iter().map(Into::into).collect(),
            },
        }
    }
}

impl From<cc_core::TaskFailureKind> for TaskFailureKind {
    fn from(v: cc_core::TaskFailureKind) -> Self {
        match v {
            cc_core::TaskFailureKind::Link => Self::Link,
            cc_core::TaskFailureKind::CreationNotSent => Self::CreationNotSent,
            cc_core::TaskFailureKind::NotSent => Self::NotSent,
            cc_core::TaskFailureKind::Other => Self::Other,
        }
    }
}

impl From<TaskFailureKind> for cc_core::TaskFailureKind {
    fn from(v: TaskFailureKind) -> Self {
        match v {
            TaskFailureKind::Link => Self::Link,
            TaskFailureKind::CreationNotSent => Self::CreationNotSent,
            TaskFailureKind::NotSent => Self::NotSent,
            TaskFailureKind::Other => Self::Other,
        }
    }
}

impl From<cc_core::TaskFailure> for TaskFailure {
    fn from(v: cc_core::TaskFailure) -> Self {
        Self {
            kind: v.kind.into(),
            message: v.message,
        }
    }
}

impl From<TaskFailure> for cc_core::TaskFailure {
    fn from(v: TaskFailure) -> Self {
        Self {
            kind: v.kind.into(),
            message: v.message,
        }
    }
}

impl From<cc_core::TaskStepResult> for TaskStepResult {
    fn from(v: cc_core::TaskStepResult) -> Self {
        Self {
            failure: v.failure.map(Into::into),
            online: v.online,
        }
    }
}

impl From<TaskStepResult> for cc_core::TaskStepResult {
    fn from(v: TaskStepResult) -> Self {
        Self {
            failure: v.failure.map(Into::into),
            online: v.online,
        }
    }
}

impl From<cc_core::HomeIntent> for HomeIntent {
    fn from(v: cc_core::HomeIntent) -> Self {
        match v {
            cc_core::HomeIntent::LoadOptions { workspace_id } => Self::LoadOptions { workspace_id },
            cc_core::HomeIntent::Choices { context } => Self::Choices { context },
            cc_core::HomeIntent::SaveChoices { context, choices } => Self::SaveChoices {
                context,
                choices: choices.into(),
            },
            cc_core::HomeIntent::Drafts => Self::Drafts,
            cc_core::HomeIntent::SetDraft { context, text } => Self::SetDraft { context, text },
            cc_core::HomeIntent::FlushDrafts => Self::FlushDrafts,
            cc_core::HomeIntent::Close => Self::Close,
            cc_core::HomeIntent::Inventory { model, inventory } => Self::Inventory {
                model,
                inventory: inventory.into(),
            },
            cc_core::HomeIntent::Load { model } => Self::Load { model },
            cc_core::HomeIntent::RefreshChoices { model } => Self::RefreshChoices { model },
            cc_core::HomeIntent::Select { model, pick } => Self::Select {
                model,
                pick: pick.into(),
            },
            cc_core::HomeIntent::Unmount { model } => Self::Unmount { model },
            cc_core::HomeIntent::Begin { model, text } => Self::Begin { model, text },
            cc_core::HomeIntent::Resume { inventory } => Self::Resume {
                inventory: inventory.into(),
            },
            cc_core::HomeIntent::Resumed { opened, inventory } => Self::Resumed {
                opened,
                inventory: inventory.into(),
            },
            cc_core::HomeIntent::Finished => Self::Finished,
            cc_core::HomeIntent::LaunchGone => Self::LaunchGone,
            cc_core::HomeIntent::TaskInventory { task, inventory } => Self::TaskInventory {
                task,
                inventory: inventory.into(),
            },
            cc_core::HomeIntent::Prepare { task } => Self::Prepare { task },
            cc_core::HomeIntent::TaskSend { task, text } => Self::TaskSend { task, text },
            cc_core::HomeIntent::Retry { task, text } => Self::Retry { task, text },
            cc_core::HomeIntent::StepDone { task, result } => Self::StepDone {
                task,
                result: result.into(),
            },
            cc_core::HomeIntent::TaskDispose { task } => Self::TaskDispose { task },
        }
    }
}

impl From<HomeIntent> for cc_core::HomeIntent {
    fn from(v: HomeIntent) -> Self {
        match v {
            HomeIntent::LoadOptions { workspace_id } => Self::LoadOptions { workspace_id },
            HomeIntent::Choices { context } => Self::Choices { context },
            HomeIntent::SaveChoices { context, choices } => Self::SaveChoices {
                context,
                choices: choices.into(),
            },
            HomeIntent::Drafts => Self::Drafts,
            HomeIntent::SetDraft { context, text } => Self::SetDraft { context, text },
            HomeIntent::FlushDrafts => Self::FlushDrafts,
            HomeIntent::Close => Self::Close,
            HomeIntent::Inventory { model, inventory } => Self::Inventory {
                model,
                inventory: inventory.into(),
            },
            HomeIntent::Load { model } => Self::Load { model },
            HomeIntent::RefreshChoices { model } => Self::RefreshChoices { model },
            HomeIntent::Select { model, pick } => Self::Select {
                model,
                pick: pick.into(),
            },
            HomeIntent::Unmount { model } => Self::Unmount { model },
            HomeIntent::Begin { model, text } => Self::Begin { model, text },
            HomeIntent::Resume { inventory } => Self::Resume {
                inventory: inventory.into(),
            },
            HomeIntent::Resumed { opened, inventory } => Self::Resumed {
                opened,
                inventory: inventory.into(),
            },
            HomeIntent::Finished => Self::Finished,
            HomeIntent::LaunchGone => Self::LaunchGone,
            HomeIntent::TaskInventory { task, inventory } => Self::TaskInventory {
                task,
                inventory: inventory.into(),
            },
            HomeIntent::Prepare { task } => Self::Prepare { task },
            HomeIntent::TaskSend { task, text } => Self::TaskSend { task, text },
            HomeIntent::Retry { task, text } => Self::Retry { task, text },
            HomeIntent::StepDone { task, result } => Self::StepDone {
                task,
                result: result.into(),
            },
            HomeIntent::TaskDispose { task } => Self::TaskDispose { task },
        }
    }
}

impl From<cc_core::HomePick> for HomePick {
    fn from(v: cc_core::HomePick) -> Self {
        match v {
            cc_core::HomePick::Project { id } => Self::Project { id },
            cc_core::HomePick::Worktree { id } => Self::Worktree { id },
            cc_core::HomePick::Branch { id } => Self::Branch { id },
            cc_core::HomePick::Model {
                id,
                execution_harness,
            } => Self::Model {
                id,
                execution_harness,
            },
            cc_core::HomePick::Effort { level } => Self::Effort { level },
        }
    }
}

impl From<HomePick> for cc_core::HomePick {
    fn from(v: HomePick) -> Self {
        match v {
            HomePick::Project { id } => Self::Project { id },
            HomePick::Worktree { id } => Self::Worktree { id },
            HomePick::Branch { id } => Self::Branch { id },
            HomePick::Model {
                id,
                execution_harness,
            } => Self::Model {
                id,
                execution_harness,
            },
            HomePick::Effort { level } => Self::Effort { level },
        }
    }
}

impl From<cc_core::HomeOutcome> for HomeOutcome {
    fn from(v: cc_core::HomeOutcome) -> Self {
        match v {
            cc_core::HomeOutcome::Options { options } => Self::Options {
                options: options.into(),
            },
            cc_core::HomeOutcome::Choices { choices } => Self::Choices {
                choices: choices.into(),
            },
            cc_core::HomeOutcome::Drafts { drafts } => Self::Drafts {
                drafts: drafts.into_iter().map(Into::into).collect(),
            },
            cc_core::HomeOutcome::Saved { stored } => Self::Saved { stored },
            cc_core::HomeOutcome::Failed { failure } => Self::Failed {
                failure: failure.into(),
            },
            cc_core::HomeOutcome::Done => Self::Done,
            cc_core::HomeOutcome::Selected { accepted } => Self::Selected { accepted },
            cc_core::HomeOutcome::Launch { launch } => Self::Launch {
                launch: (*launch).into(),
            },
            cc_core::HomeOutcome::NotStarted => Self::NotStarted,
            cc_core::HomeOutcome::Open { chat } => Self::Open { chat: chat.into() },
            cc_core::HomeOutcome::Resumed { opened } => Self::Resumed { opened },
            cc_core::HomeOutcome::Step { task, step } => Self::Step {
                task,
                step: step.into(),
            },
            cc_core::HomeOutcome::Task { task, view } => Self::Task {
                task,
                view: view.map(|v| (*v).into()),
            },
        }
    }
}

impl From<HomeOutcome> for cc_core::HomeOutcome {
    fn from(v: HomeOutcome) -> Self {
        match v {
            HomeOutcome::Options { options } => Self::Options {
                options: options.into(),
            },
            HomeOutcome::Choices { choices } => Self::Choices {
                choices: choices.into(),
            },
            HomeOutcome::Drafts { drafts } => Self::Drafts {
                drafts: drafts.into_iter().map(Into::into).collect(),
            },
            HomeOutcome::Saved { stored } => Self::Saved { stored },
            HomeOutcome::Failed { failure } => Self::Failed {
                failure: failure.into(),
            },
            HomeOutcome::Done => Self::Done,
            HomeOutcome::Selected { accepted } => Self::Selected { accepted },
            HomeOutcome::Launch { launch } => Self::Launch {
                launch: Box::new(launch.into()),
            },
            HomeOutcome::NotStarted => Self::NotStarted,
            HomeOutcome::Open { chat } => Self::Open { chat: chat.into() },
            HomeOutcome::Resumed { opened } => Self::Resumed { opened },
            HomeOutcome::Step { task, step } => Self::Step {
                task,
                step: step.into(),
            },
            HomeOutcome::Task { task, view } => Self::Task {
                task,
                view: view.map(|v| Box::new(v.into())),
            },
        }
    }
}

impl From<cc_core::HomeSettled> for HomeSettled {
    fn from(v: cc_core::HomeSettled) -> Self {
        Self {
            revision: v.revision,
            outcome: v.outcome.into(),
        }
    }
}

impl From<HomeSettled> for cc_core::HomeSettled {
    fn from(v: HomeSettled) -> Self {
        Self {
            revision: v.revision,
            outcome: v.outcome.into(),
        }
    }
}

#[frb(opaque)]
#[derive(Clone)]
pub struct HomeService {
    inner: cc_core::HomeService,
}

impl HomeService {
    pub(crate) fn new(inner: cc_core::HomeService) -> Self {
        Self { inner }
    }
    #[frb(sync)]
    pub fn send(&self, intent: HomeIntent) {
        self.inner.send(intent.into());
    }
    #[frb(sync)]
    pub fn request(&self, intent: HomeIntent) -> u64 {
        self.inner.request(intent.into())
    }
    pub fn watch(&self, sink: StreamSink<HomeView>) {
        let mut views = self.inner.watch();
        handler::runtime().spawn(async move {
            while let Some(view) = views.next().await {
                if sink.add(view.into()).is_err() {
                    break;
                }
            }
        });
    }
    #[frb(sync)]
    pub fn bind_chats(&self, chats: &ChatsService) {
        self.inner.bind_chats(&chats.inner);
    }
    #[frb(sync)]
    pub fn bind_worktrees(&self, worktrees: &WorktreesService) {
        self.inner.bind_worktrees(&worktrees.inner);
    }
    #[frb(sync)]
    pub fn bind_overview(&self, overview: &super::overview::OverviewService) {
        self.inner.bind_overview(&overview.inner);
    }
    #[frb(sync)]
    pub fn model(&self, context: String, inventory: HomeInventoryView) -> u64 {
        self.inner.model(context, inventory.into())
    }
    #[frb(sync)]
    pub fn task(&self, request: NewTaskRequest) -> u64 {
        self.inner.task(request.into())
    }
    pub fn watch_task(&self, task: u64, sink: StreamSink<NewTaskView>) {
        let mut views = self.inner.watch_task(task);
        handler::runtime().spawn(async move {
            while let Some(view) = views.next().await {
                if sink.add(view.into()).is_err() {
                    break;
                }
            }
        });
    }
    pub async fn settled(&self, ticket: u64) -> Result<HomeSettled, CoreFailure> {
        self.inner
            .settled(ticket)
            .await
            .map(Into::into)
            .map_err(Into::into)
    }
}
