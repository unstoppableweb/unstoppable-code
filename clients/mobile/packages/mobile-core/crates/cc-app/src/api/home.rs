use super::{
    ChatRefView, ChatsService, CoreFailure, CreatedWorktreeView, ModelRowView, WorktreesService,
    WriteFailure,
};
use crate::{
    account::View,
    api::CoreInner,
    chats::SendGate,
    home::{Handle, Intent, Outcome},
};
use std::{
    collections::HashMap,
    sync::{
        Arc, Mutex,
        atomic::{AtomicU64, Ordering},
    },
};
use tokio::sync::oneshot;
use tokio::sync::watch;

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
        launch: Box<HomeLaunchView>,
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
        view: Option<Box<NewTaskView>>,
    },
}

type Tickets = (u64, HashMap<u64, oneshot::Receiver<Outcome>>);
type Tasks = Mutex<HashMap<u64, TaskRegistration>>;

struct TaskRegistration {
    view: View<NewTaskView>,
    send_gate: SendGate,
}

#[derive(Clone)]
pub struct HomeService {
    inner: Arc<CoreInner>,
    handle: Handle,
    tickets: Arc<Mutex<Tickets>>,
    ids: Arc<AtomicU64>,
    tasks: Arc<Tasks>,
}

impl HomeService {
    pub(crate) fn new(inner: Arc<CoreInner>, handle: Handle) -> Self {
        Self {
            inner,
            handle,
            tickets: Arc::default(),
            ids: Arc::default(),
            tasks: Arc::default(),
        }
    }
    pub fn watch(&self) -> HomeViews {
        HomeViews {
            view: self.handle.view(),
            first: true,
        }
    }
    pub fn bind_chats(&self, chats: &ChatsService) {
        let _ = self
            .handle
            .send(Intent::BindChats(chats.handle().clone()), None);
    }
    pub fn bind_worktrees(&self, worktrees: &WorktreesService) {
        let _ = self
            .handle
            .send(Intent::BindWorktrees(worktrees.clone()), None);
    }
    pub fn bind_overview(&self, overview: &super::OverviewService) {
        let _ = self
            .handle
            .send(Intent::BindOverview(overview.clone()), None);
    }
    pub fn model(&self, context: String, inventory: HomeInventoryView) -> u64 {
        let model = self.ids.fetch_add(1, Ordering::SeqCst) + 1;
        let _ = self.handle.send(
            Intent::Mount {
                model,
                context,
                inventory: crate::home::inventory(inventory),
            },
            None,
        );
        model
    }
    pub fn task(&self, request: NewTaskRequest) -> u64 {
        let task = self.ids.fetch_add(1, Ordering::SeqCst) + 1;
        let (publish, view) = watch::channel(Arc::new(NewTaskView {
            id: task,
            revision: 0,
            ready: false,
            sending: false,
            error: None,
            can_retry: false,
            flat: request.project.kind == "cowork",
            created: None,
            attempt_worktree_id: None,
            status_label: crate::copy::home::text(crate::copy::home::CopyKey::CreatingWorktree)
                .into(),
            target: None,
            confirmed: false,
        }));
        let view = View::new(view, self.handle.scope().clone());
        let send_gate = SendGate::default();
        self.tasks.lock().unwrap_or_else(|p| p.into_inner()).insert(
            task,
            TaskRegistration {
                view: view.clone(),
                send_gate: send_gate.clone(),
            },
        );
        let tasks = Arc::downgrade(&self.tasks);
        let mut ended = view;
        self.inner.handle().spawn(async move {
            while ended.changed().await.is_ok() {}
            if let Some(tasks) = tasks.upgrade() {
                tasks
                    .lock()
                    .unwrap_or_else(|p| p.into_inner())
                    .remove(&task);
            }
        });
        let _ = self.handle.send(
            Intent::StartTask {
                task,
                request: Box::new(request),
                publish,
                send_gate,
            },
            None,
        );
        task
    }
    pub fn watch_task(&self, task: u64) -> NewTaskViews {
        let view = self
            .tasks
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .get(&task)
            .map(|entry| entry.view.clone());
        NewTaskViews { view, first: true }
    }
    pub fn send(&self, intent: HomeIntent) {
        let _ = self.handle.send(self::intent(intent, &self.tasks), None);
    }
    pub fn request(&self, intent: HomeIntent) -> u64 {
        let (tx, rx) = oneshot::channel();
        let mut tickets = self.tickets.lock().unwrap_or_else(|p| p.into_inner());
        tickets.0 += 1;
        let ticket = tickets.0;
        if self
            .handle
            .send(self::intent(intent, &self.tasks), Some(tx))
            .is_ok()
        {
            tickets.1.insert(ticket, rx);
        }
        ticket
    }
    pub async fn settled(&self, ticket: u64) -> Result<HomeSettled, CoreFailure> {
        let rx = self
            .tickets
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .1
            .remove(&ticket);
        let outcome = self.inner.ticket(self.handle.scope(), rx).await?;
        let outcome = match outcome {
            Outcome::Options(options) => HomeOutcome::Options { options: *options },
            Outcome::Choices(choices) => HomeOutcome::Choices { choices },
            Outcome::Drafts(drafts) => HomeOutcome::Drafts {
                drafts: drafts
                    .into_iter()
                    .map(|(context, text)| HomeDraftView { context, text })
                    .collect(),
            },
            Outcome::Saved(stored) => HomeOutcome::Saved { stored },
            Outcome::Failed(failure) => HomeOutcome::Failed {
                failure: failure.into(),
            },
            Outcome::Done => HomeOutcome::Done,
            Outcome::Flow(outcome, revision) => {
                return Ok(HomeSettled {
                    revision,
                    outcome: *outcome,
                });
            }
        };
        Ok(HomeSettled {
            revision: 0,
            outcome,
        })
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct HomeSettled {
    pub revision: u64,
    pub outcome: HomeOutcome,
}

pub struct HomeViews {
    view: View<HomeView>,
    first: bool,
}

impl HomeViews {
    pub async fn next(&mut self) -> Option<HomeView> {
        if !self.first {
            self.view.changed().await.ok()?;
        }
        self.first = false;
        Some(self.view.latest()?.as_ref().clone())
    }
}

pub struct NewTaskViews {
    view: Option<View<NewTaskView>>,
    first: bool,
}

impl NewTaskViews {
    pub async fn next(&mut self) -> Option<NewTaskView> {
        let view = self.view.as_mut()?;
        if !self.first {
            view.changed().await.ok()?;
        }
        self.first = false;
        Some(view.latest()?.as_ref().clone())
    }
}

fn intent(intent: HomeIntent, tasks: &Tasks) -> Intent {
    match intent {
        HomeIntent::LoadOptions { workspace_id } => Intent::Options { workspace_id },
        HomeIntent::Choices { context } => Intent::Choices { context },
        HomeIntent::SaveChoices { context, choices } => Intent::SaveChoices { context, choices },
        HomeIntent::Drafts => Intent::Drafts,
        HomeIntent::SetDraft { context, text } => Intent::SetDraft { context, text },
        HomeIntent::FlushDrafts => Intent::FlushDrafts,
        HomeIntent::Close => {
            for entry in tasks.lock().unwrap_or_else(|p| p.into_inner()).values() {
                entry.send_gate.cancel();
            }
            Intent::Close
        }
        HomeIntent::TaskDispose { task } => {
            if let Some(entry) = tasks.lock().unwrap_or_else(|p| p.into_inner()).get(&task) {
                entry.send_gate.cancel();
            }
            Intent::Flow(Box::new(HomeIntent::TaskDispose { task }))
        }
        other => Intent::Flow(Box::new(other)),
    }
}
