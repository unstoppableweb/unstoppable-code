use serde::{Deserialize, Serialize};
use std::collections::HashMap;

#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum Owner {
    Personal,
    Organization(String),
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Project {
    pub id: String,
    pub name: String,
    pub kind: String,
    pub color: Option<String>,
    pub temporary: bool,
    pub always_show: bool,
    pub owner: Option<Owner>,
    pub order: Option<f64>,
}

impl Project {
    pub fn is_cowork(&self) -> bool {
        self.kind == "cowork"
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct MergeQueue {
    pub in_queue: bool,
    pub position: Option<i64>,
    pub phase: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PrStatus {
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
    pub merge_queue: Option<MergeQueue>,
}

#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
pub struct WorktreeRow {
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
    pub pr_statuses: Vec<PrStatus>,
    pub merging_pr: bool,
    pub merge_pr_phase: Option<String>,
    pub notification_space_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChatRef {
    pub project_id: String,
    pub worktree_id: String,
    pub id: String,
    pub title: String,
}

impl ChatRef {
    pub fn key(&self) -> String {
        format!("{}/{}/{}", self.project_id, self.worktree_id, self.id)
    }
    pub fn scope_key(&self) -> String {
        format!("{}/{}", self.project_id, self.worktree_id)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CatalogWorkspace {
    pub id: String,
    pub name: String,
}

#[derive(Debug, Clone, PartialEq, Default)]
pub struct Catalog {
    pub chats: Vec<ChatRef>,
    pub workspaces: Vec<CatalogWorkspace>,
    pub updated_at_ms: HashMap<String, i64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum ChatStatus {
    Loading,
    Unavailable,
    NeedsInput,
    Working,
    Failed,
    Done,
    Idle,
}

impl ChatStatus {
    pub fn known(self) -> bool {
        !matches!(self, Self::Loading | Self::Unavailable)
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct WorktreeChats {
    pub chats: Vec<ChatRef>,
    pub active_chat_id: Option<String>,
    pub status: ChatStatus,
    pub unread: bool,
    pub pending_question: bool,
    pub pending_approval: bool,
    pub is_streaming: bool,
    pub working_chats: Vec<String>,
}

impl Default for WorktreeChats {
    fn default() -> Self {
        Self {
            chats: Vec::new(),
            active_chat_id: None,
            status: ChatStatus::Loading,
            unread: false,
            pending_question: false,
            pending_approval: false,
            is_streaming: false,
            working_chats: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Worktree {
    pub project_id: String,
    pub project_name: String,
    pub id: String,
    pub name: String,
    pub saved_status: Option<String>,
    pub order: Option<f64>,
    pub hidden: bool,
    pub pipeline_status: Option<String>,
    pub base_row: WorktreeRow,
    pub chats: WorktreeChats,
    pub instance: u64,
}

impl Worktree {
    pub fn key(&self) -> String {
        format!("{}/{}", self.project_id, self.id)
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct ScopeTab {
    pub id: Option<String>,
    pub link_id: Option<String>,
    pub empty: bool,
    pub is_file: bool,
    pub archived: bool,
    pub unread: bool,
    pub plan_exit: bool,
    pub title: String,
}

#[derive(Debug, Clone, PartialEq)]
pub struct ScopeQuestion {
    pub open: bool,
}

#[derive(Debug, Clone, PartialEq, Default)]
pub struct ScopeSnapshot {
    pub tabs: Vec<ScopeTab>,
    pub active_tab_id: Option<String>,
    pub runtime: Vec<(String, Option<String>)>,
    pub approvals: usize,
    pub questions: Vec<ScopeQuestion>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Execution {
    pub project_id: String,
    pub worktree_id: String,
    pub id: String,
    pub status: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SnapshotWorkspace {
    pub local_id: String,
    pub owner: Option<Owner>,
    pub placeholder: bool,
    pub hidden: bool,
    pub kind: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SnapshotWorktree {
    pub local_id: String,
    pub workspace_local_id: String,
    pub branch: String,
    pub label: Option<String>,
    pub hidden: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ChatSummary {
    pub chat_id: String,
    pub scope: Option<String>,
    pub display_title: String,
    pub workspace_local_id: Option<String>,
    pub worktree_local_id: Option<String>,
    pub created_at: Option<String>,
    pub last_message_at: Option<String>,
    pub open_question: Option<bool>,
    pub awaiting_approval: Option<bool>,
    pub has_unread: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct StandaloneChat {
    pub local_id: String,
    pub project_local_id: String,
    pub display_title: String,
    pub work_entry_id: Option<String>,
    pub work_entry_notification_space_id: Option<String>,
    pub archived: Option<bool>,
    pub last_message_at: Option<String>,
    pub has_unread: Option<bool>,
    pub awaiting_approval: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
pub struct RecentSnapshot {
    pub workspaces: Vec<SnapshotWorkspace>,
    pub worktrees: Vec<SnapshotWorktree>,
    pub standalone_chats: Vec<StandaloneChat>,
    pub chat_summaries: Vec<ChatSummary>,
}
