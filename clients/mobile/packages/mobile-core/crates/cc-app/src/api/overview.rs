use super::{CoreFailure, CoreInner, Subscription};
use crate::overview::{Handle, Intent, LoadOutcome};
use std::sync::Arc;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OwnerView {
    pub organization_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct ProjectView {
    pub id: String,
    pub name: String,
    pub kind: String,
    pub color: Option<String>,
    pub temporary: bool,
    pub always_show: bool,
    pub owner: Option<OwnerView>,
    pub order: Option<f64>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChatRefView {
    pub project_id: String,
    pub worktree_id: String,
    pub id: String,
    pub title: String,
}

#[derive(Debug, Clone, PartialEq)]
pub struct MergeQueueView {
    pub in_queue: bool,
    pub position: Option<i64>,
    pub phase: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct PrStatusView {
    pub repo_id: Option<String>,
    pub pr_number: Option<i64>,
    pub state: String,
    pub url: Option<String>,
    pub title: Option<String>,
    pub base_ref_name: Option<String>,
    pub check_status: Option<String>,
    pub review_status: Option<String>,
    pub has_conflicts: Option<bool>,
    pub merge_ready: Option<bool>,
    pub comment_count: Option<i64>,
    pub unresolved_review_thread_count: Option<i64>,
    pub merge_queue: Option<MergeQueueView>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct WorktreeRowView {
    pub local_id: String,
    pub workspace_local_id: String,
    pub branch: String,
    pub label: Option<String>,
    pub order: Option<f64>,
    pub status: Option<String>,
    pub busy: Option<bool>,
    pub is_streaming: Option<bool>,
    pub background_tasks: Option<i64>,
    pub has_unread: Option<bool>,
    pub hidden: Option<bool>,
    pub awaiting_approval: Option<bool>,
    pub pipeline_status: Option<String>,
    pub script_status: Option<String>,
    pub hook_status: Option<String>,
    pub terminal_status: Option<String>,
    pub setup_phase: Option<String>,
    pub last_activity_at: Option<String>,
    pub created_at: Option<String>,
    pub insertions: Option<i64>,
    pub deletions: Option<i64>,
    pub pr_statuses: Vec<PrStatusView>,
    pub merging_pr: bool,
    pub merge_pr_phase: Option<String>,
    pub notification_space_id: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WorktreeStatus {
    Loading,
    Unavailable,
    NeedsInput,
    Working,
    Failed,
    Done,
    Idle,
}

#[derive(Debug, Clone, PartialEq)]
pub struct WorktreeChatsView {
    pub sequence: u64,
    pub chats: Vec<ChatRefView>,
    pub active_chat_id: Option<String>,
    pub status: WorktreeStatus,
    pub unread: bool,
    pub pending_question: bool,
    pub pending_approval: bool,
    pub is_streaming: bool,
    pub working_chats: Vec<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct WorktreeView {
    pub key: String,
    pub project_id: String,
    pub project_name: String,
    pub id: String,
    pub name: String,
    pub saved_status: Option<String>,
    pub order: Option<f64>,
    pub hidden: bool,
    pub pipeline_status: Option<String>,
    pub instance: u64,
    pub chats: WorktreeChatsView,
    pub code_graph_building: bool,
    pub row: WorktreeRowView,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AttentionEntryView {
    pub worktree_key: String,
    pub workspace_name: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AttentionView {
    pub awaiting_approval: Vec<AttentionEntryView>,
    pub unread_chats: Vec<AttentionEntryView>,
    pub in_progress: Vec<AttentionEntryView>,
    pub pipelines_running: Vec<AttentionEntryView>,
    pub pipelines_finished: Vec<AttentionEntryView>,
    pub entries: Vec<AttentionEntryView>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ContextScopeView {
    pub owner: OwnerView,
    pub project_ids: Vec<String>,
    pub worktree_keys: Vec<String>,
    pub all_worktree_keys: Vec<String>,
    pub cowork_project_ids: Vec<String>,
    pub attention: AttentionView,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CatalogWorkspaceView {
    pub id: String,
    pub name: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CoworkEntryView {
    pub project_id: String,
    pub id: String,
    pub title: String,
    pub unread: bool,
    pub working: bool,
    pub notification_space_id: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RecentAttention {
    None,
    Unread,
    AwaitingAnswer,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RecentKind {
    Worktree,
    Cowork,
    Orchestrator,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RecentOrderKey {
    pub activity_at_ms: Option<i64>,
    pub needs_you: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RecentChatView {
    pub chat: ChatRefView,
    pub kind: RecentKind,
    pub worktree_name: Option<String>,
    pub activity_at_ms: Option<i64>,
    pub attention: RecentAttention,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RecentsView {
    pub owner: OwnerView,
    pub chats: Vec<RecentChatView>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct OverviewView {
    pub revision: u64,
    pub loading: bool,
    pub scope_pending: bool,
    pub session: Option<u64>,
    pub catalog_current: bool,
    pub error: Option<String>,
    pub error_code: Option<String>,
    pub error_channel: Option<String>,
    pub has_inventory: bool,
    pub saved: bool,
    pub refreshes: u64,
    pub projects: Vec<ProjectView>,
    pub worktrees: Vec<WorktreeView>,
    pub code_project_ids: Vec<String>,
    pub has_unknown_owners: bool,
    pub scopes: Vec<ContextScopeView>,
    pub catalog_revision: u64,
    pub catalog: Vec<ChatRefView>,
    pub catalog_workspaces: Vec<CatalogWorkspaceView>,
    pub cowork_entries: Vec<CoworkEntryView>,
    pub failed_entry_reads: u32,
    pub has_recents: bool,
    pub recents: Vec<RecentsView>,
    pub skipped_worktrees: Vec<SkippedWorktreeView>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SkippedWorktreeView {
    pub project_id: String,
    pub index: u32,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CatalogView {
    pub chats: Vec<ChatRefView>,
    pub workspaces: Vec<CatalogWorkspaceView>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum WorktreeLoad {
    Loaded(WorktreeChatsView),
    Unavailable,
    Stale,
    SessionLost,
}

#[derive(Clone)]
pub struct OverviewService {
    inner: Arc<CoreInner>,
    handle: Handle,
}

impl OverviewService {
    pub fn recent_order(computers: Vec<Vec<RecentOrderKey>>, limit: usize) -> Vec<usize> {
        cc_domain::overview::interleave_recents(
            computers
                .into_iter()
                .map(|keys| {
                    keys.into_iter()
                        .map(|key| cc_domain::overview::RecentOrderKey {
                            activity_at_ms: key.activity_at_ms,
                            needs_you: key.needs_you,
                        })
                        .collect()
                })
                .collect(),
            limit,
        )
    }

    pub(crate) fn new(inner: Arc<CoreInner>, handle: Handle) -> Self {
        Self { inner, handle }
    }
    pub fn watch(&self) -> Subscription<OverviewView> {
        Subscription::view(self.handle.view())
    }
    async fn view(
        &self,
        intent: impl FnOnce(crate::overview::Waiter) -> Intent + Send + 'static,
    ) -> Result<OverviewView, CoreFailure> {
        let handle = self.handle.clone();
        let view = self
            .inner
            .run(async move { handle.request(intent).await })
            .await?;
        Ok(OverviewView::clone(&view))
    }
    pub async fn watch_overview(&self) -> Result<OverviewView, CoreFailure> {
        self.view(Intent::Watch).await
    }
    pub async fn enter_chat(&self) -> Result<OverviewView, CoreFailure> {
        self.view(Intent::EnterChat).await
    }
    pub async fn refresh(&self) -> Result<OverviewView, CoreFailure> {
        self.view(Intent::Refresh).await
    }
    pub async fn refresh_soon(&self) -> Result<OverviewView, CoreFailure> {
        self.view(Intent::RefreshSoon).await
    }
    pub async fn reload_worktrees(&self) -> Result<OverviewView, CoreFailure> {
        self.view(Intent::Reload).await
    }
    pub async fn set_locale(&self, tag: String) -> Result<OverviewView, CoreFailure> {
        self.view(move |waiter| Intent::SetLocale(tag, waiter))
            .await
    }
    pub async fn load_worktree(
        &self,
        project_id: String,
        worktree_id: String,
        saved_status: Option<String>,
        instance: u64,
    ) -> Result<WorktreeLoad, CoreFailure> {
        let handle = self.handle.clone();
        let outcome = self
            .inner
            .run(async move {
                handle
                    .load(project_id, worktree_id, saved_status, instance)
                    .await
            })
            .await?;
        Ok(match outcome {
            LoadOutcome::Loaded(chats, sequence) => {
                WorktreeLoad::Loaded(crate::overview::chats_view(&chats, sequence))
            }
            LoadOutcome::Unavailable => WorktreeLoad::Unavailable,
            LoadOutcome::Stale => WorktreeLoad::Stale,
            LoadOutcome::SessionLost => WorktreeLoad::SessionLost,
        })
    }
    pub async fn read_catalog(&self) -> Result<CatalogView, CoreFailure> {
        let handle = self.handle.clone();
        self.inner
            .run(async move { handle.read_catalog().await })
            .await
    }
    pub async fn bot_entries(
        &self,
        project_id: String,
    ) -> Result<Vec<CoworkEntryView>, CoreFailure> {
        let handle = self.handle.clone();
        self.inner
            .run(async move { handle.bot_entries(project_id).await })
            .await
    }
    pub async fn work_entry_chat(
        &self,
        project_id: String,
        entry_id: String,
    ) -> Result<Option<ChatRefView>, CoreFailure> {
        let handle = self.handle.clone();
        self.inner
            .run(async move { handle.work_entry_chat(project_id, entry_id).await })
            .await
    }
    pub async fn close(&self) -> Result<OverviewView, CoreFailure> {
        self.view(Intent::Close).await
    }
}
