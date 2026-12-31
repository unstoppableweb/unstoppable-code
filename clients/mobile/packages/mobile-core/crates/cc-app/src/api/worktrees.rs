use super::CoreFailure;
use crate::{
    account::View,
    api::CoreInner,
    worktrees::{self, FailKind, Handle, Intent},
};
use std::{
    collections::HashMap,
    sync::{
        Arc, Mutex,
        atomic::{AtomicU64, Ordering},
    },
};
use tokio::sync::oneshot;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AttemptView {
    pub id: u64,
    pub project_id: String,
    pub worktree_id: Option<String>,
    pub name: Option<String>,
    pub mutation_sent: bool,
    pub ready: bool,
    pub can_retry: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorktreesView {
    pub revision: u64,
    pub attempts: Vec<AttemptView>,
    pub archiving: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CreatedWorktreeView {
    pub project_id: String,
    pub id: String,
    pub name: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WriteFailureKind {
    Link,
    Refused,
    NotSent,
    Other,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WriteFailure {
    pub message: String,
    pub kind: WriteFailureKind,
    pub code: Option<String>,
}

impl From<worktrees::Failure> for WriteFailure {
    fn from(f: worktrees::Failure) -> Self {
        Self {
            message: f.message,
            kind: match f.kind {
                FailKind::Link => WriteFailureKind::Link,
                FailKind::Refused => WriteFailureKind::Refused,
                FailKind::NotSent => WriteFailureKind::NotSent,
                FailKind::Other => WriteFailureKind::Other,
            },
            code: f.code,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WorktreesIntent {
    Create {
        attempt: u64,
    },
    Release {
        attempt: u64,
    },
    Archive {
        project_id: String,
        worktree_id: String,
    },
    Close,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorktreesSettled {
    pub revision: u64,
    pub failure: Option<WriteFailure>,
    pub created: Option<CreatedWorktreeView>,
    pub attempt: Option<AttemptView>,
}

type Tickets = (u64, HashMap<u64, oneshot::Receiver<worktrees::Settled>>);

#[derive(Clone)]
pub struct WorktreesService {
    inner: Arc<CoreInner>,
    handle: Handle,
    attempts: Arc<AtomicU64>,
    tickets: Arc<Mutex<Tickets>>,
}

impl WorktreesService {
    pub(crate) fn new(inner: Arc<CoreInner>, handle: Handle) -> Self {
        Self {
            inner,
            handle,
            attempts: Arc::default(),
            tickets: Arc::default(),
        }
    }
    pub fn watch(&self) -> WorktreesViews {
        WorktreesViews {
            view: self.handle.view(),
            first: true,
        }
    }
    pub fn begin(&self, project_id: String, base_branch: Option<String>) -> u64 {
        let attempt = self.attempts.fetch_add(1, Ordering::SeqCst) + 1;
        let _ = self.handle.send(
            Intent::Begin {
                attempt,
                project_id,
                base_branch,
            },
            None,
        );
        attempt
    }
    pub(crate) fn begin_attempt(&self, project_id: String, base_branch: Option<String>) -> u64 {
        self.begin(project_id, base_branch)
    }
    pub(crate) fn handle(&self) -> &Handle {
        &self.handle
    }
    pub(crate) fn view(&self) -> View<WorktreesView> {
        self.handle.view()
    }
    pub fn send(&self, intent: WorktreesIntent) {
        let _ = self.handle.send(self::intent(intent), None);
    }
    pub fn request(&self, intent: WorktreesIntent) -> u64 {
        let (tx, rx) = oneshot::channel();
        let mut tickets = self.tickets.lock().unwrap_or_else(|p| p.into_inner());
        tickets.0 += 1;
        let ticket = tickets.0;
        if self.handle.send(self::intent(intent), Some(tx)).is_ok() {
            tickets.1.insert(ticket, rx);
        }
        ticket
    }
    pub async fn settled(&self, ticket: u64) -> Result<WorktreesSettled, CoreFailure> {
        let rx = self
            .tickets
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .1
            .remove(&ticket);
        let settled = self.inner.ticket(self.handle.scope(), rx).await?;
        Ok(WorktreesSettled {
            revision: settled.revision,
            failure: settled.failure.map(Into::into),
            created: settled.created,
            attempt: settled.attempt,
        })
    }
}

fn intent(intent: WorktreesIntent) -> Intent {
    match intent {
        WorktreesIntent::Create { attempt } => Intent::Create { attempt },
        WorktreesIntent::Release { attempt } => Intent::Release { attempt },
        WorktreesIntent::Archive {
            project_id,
            worktree_id,
        } => Intent::Archive {
            project_id,
            worktree_id,
        },
        WorktreesIntent::Close => Intent::Close,
    }
}

pub struct WorktreesViews {
    view: View<WorktreesView>,
    first: bool,
}

impl WorktreesViews {
    pub async fn next(&mut self) -> Option<WorktreesView> {
        if !self.first {
            self.view.changed().await.ok()?;
        }
        self.first = false;
        Some(self.view.latest()?.as_ref().clone())
    }
}
