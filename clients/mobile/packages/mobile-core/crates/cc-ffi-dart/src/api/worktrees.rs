use super::{core::CoreFailure, handler};
use crate::frb_generated::StreamSink;
use flutter_rust_bridge::frb;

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

impl From<cc_core::AttemptView> for AttemptView {
    fn from(v: cc_core::AttemptView) -> Self {
        Self {
            id: v.id,
            project_id: v.project_id,
            worktree_id: v.worktree_id,
            name: v.name,
            mutation_sent: v.mutation_sent,
            ready: v.ready,
            can_retry: v.can_retry,
        }
    }
}

impl From<AttemptView> for cc_core::AttemptView {
    fn from(v: AttemptView) -> Self {
        Self {
            id: v.id,
            project_id: v.project_id,
            worktree_id: v.worktree_id,
            name: v.name,
            mutation_sent: v.mutation_sent,
            ready: v.ready,
            can_retry: v.can_retry,
        }
    }
}

impl From<cc_core::WorktreesView> for WorktreesView {
    fn from(v: cc_core::WorktreesView) -> Self {
        Self {
            revision: v.revision,
            attempts: v.attempts.into_iter().map(Into::into).collect(),
            archiving: v.archiving,
        }
    }
}

impl From<WorktreesView> for cc_core::WorktreesView {
    fn from(v: WorktreesView) -> Self {
        Self {
            revision: v.revision,
            attempts: v.attempts.into_iter().map(Into::into).collect(),
            archiving: v.archiving,
        }
    }
}

impl From<cc_core::CreatedWorktreeView> for CreatedWorktreeView {
    fn from(v: cc_core::CreatedWorktreeView) -> Self {
        Self {
            project_id: v.project_id,
            id: v.id,
            name: v.name,
        }
    }
}

impl From<CreatedWorktreeView> for cc_core::CreatedWorktreeView {
    fn from(v: CreatedWorktreeView) -> Self {
        Self {
            project_id: v.project_id,
            id: v.id,
            name: v.name,
        }
    }
}

impl From<cc_core::WriteFailureKind> for WriteFailureKind {
    fn from(v: cc_core::WriteFailureKind) -> Self {
        match v {
            cc_core::WriteFailureKind::Link => Self::Link,
            cc_core::WriteFailureKind::Refused => Self::Refused,
            cc_core::WriteFailureKind::NotSent => Self::NotSent,
            cc_core::WriteFailureKind::Other => Self::Other,
        }
    }
}

impl From<WriteFailureKind> for cc_core::WriteFailureKind {
    fn from(v: WriteFailureKind) -> Self {
        match v {
            WriteFailureKind::Link => Self::Link,
            WriteFailureKind::Refused => Self::Refused,
            WriteFailureKind::NotSent => Self::NotSent,
            WriteFailureKind::Other => Self::Other,
        }
    }
}

impl From<cc_core::WriteFailure> for WriteFailure {
    fn from(v: cc_core::WriteFailure) -> Self {
        Self {
            message: v.message,
            kind: v.kind.into(),
            code: v.code,
        }
    }
}

impl From<WriteFailure> for cc_core::WriteFailure {
    fn from(v: WriteFailure) -> Self {
        Self {
            message: v.message,
            kind: v.kind.into(),
            code: v.code,
        }
    }
}

impl From<cc_core::WorktreesIntent> for WorktreesIntent {
    fn from(v: cc_core::WorktreesIntent) -> Self {
        match v {
            cc_core::WorktreesIntent::Create { attempt } => Self::Create { attempt },
            cc_core::WorktreesIntent::Release { attempt } => Self::Release { attempt },
            cc_core::WorktreesIntent::Archive {
                project_id,
                worktree_id,
            } => Self::Archive {
                project_id,
                worktree_id,
            },
            cc_core::WorktreesIntent::Close => Self::Close,
        }
    }
}

impl From<WorktreesIntent> for cc_core::WorktreesIntent {
    fn from(v: WorktreesIntent) -> Self {
        match v {
            WorktreesIntent::Create { attempt } => Self::Create { attempt },
            WorktreesIntent::Release { attempt } => Self::Release { attempt },
            WorktreesIntent::Archive {
                project_id,
                worktree_id,
            } => Self::Archive {
                project_id,
                worktree_id,
            },
            WorktreesIntent::Close => Self::Close,
        }
    }
}

impl From<cc_core::WorktreesSettled> for WorktreesSettled {
    fn from(v: cc_core::WorktreesSettled) -> Self {
        Self {
            revision: v.revision,
            failure: v.failure.map(Into::into),
            created: v.created.map(Into::into),
            attempt: v.attempt.map(Into::into),
        }
    }
}

impl From<WorktreesSettled> for cc_core::WorktreesSettled {
    fn from(v: WorktreesSettled) -> Self {
        Self {
            revision: v.revision,
            failure: v.failure.map(Into::into),
            created: v.created.map(Into::into),
            attempt: v.attempt.map(Into::into),
        }
    }
}

#[frb(opaque)]
#[derive(Clone)]
pub struct WorktreesService {
    pub(crate) inner: cc_core::WorktreesService,
}

impl WorktreesService {
    pub(crate) fn new(inner: cc_core::WorktreesService) -> Self {
        Self { inner }
    }
    pub fn watch(&self, sink: StreamSink<WorktreesView>) {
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
    pub fn begin(&self, project_id: String, base_branch: Option<String>) -> u64 {
        self.inner.begin(project_id, base_branch)
    }
    #[frb(sync)]
    pub fn send(&self, intent: WorktreesIntent) {
        self.inner.send(intent.into());
    }
    #[frb(sync)]
    pub fn request(&self, intent: WorktreesIntent) -> u64 {
        self.inner.request(intent.into())
    }
    pub async fn settled(&self, ticket: u64) -> Result<WorktreesSettled, CoreFailure> {
        self.inner
            .settled(ticket)
            .await
            .map(Into::into)
            .map_err(Into::into)
    }
}
