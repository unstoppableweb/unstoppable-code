use super::{core::CoreFailure, handler};
use crate::frb_generated::StreamSink;
use flutter_rust_bridge::frb;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ClonePhaseView {
    Cloning,
    AwaitingProject,
    Failed,
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CloneRowView {
    pub job_id: String,
    pub name: String,
    pub phase: ClonePhaseView,
    pub failure: Option<String>,
    pub dismissible: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ClonesView {
    pub revision: u64,
    pub rows: Vec<CloneRowView>,
    pub unconfirmed: Option<CloneRowView>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ProjectsIntent {
    Discover,
    Commit {
        discovery: u64,
        url: String,
        allowed: bool,
    },
    ReadBack,
    Acknowledge {
        job_id: String,
    },
    Dismiss {
        job_id: String,
    },
    Retire {
        project_ids: Vec<String>,
    },
    Close,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ProjectsOutcome {
    Refused { message: String },
    Discovered { discovery: u64 },
    Started,
    Acknowledged { accepted: bool },
    Done,
    Failed,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProjectsSettled {
    pub revision: u64,
    pub outcome: ProjectsOutcome,
}

impl From<cc_core::ClonePhaseView> for ClonePhaseView {
    fn from(v: cc_core::ClonePhaseView) -> Self {
        match v {
            cc_core::ClonePhaseView::Cloning => Self::Cloning,
            cc_core::ClonePhaseView::AwaitingProject => Self::AwaitingProject,
            cc_core::ClonePhaseView::Failed => Self::Failed,
            cc_core::ClonePhaseView::Unknown => Self::Unknown,
        }
    }
}

impl From<ClonePhaseView> for cc_core::ClonePhaseView {
    fn from(v: ClonePhaseView) -> Self {
        match v {
            ClonePhaseView::Cloning => Self::Cloning,
            ClonePhaseView::AwaitingProject => Self::AwaitingProject,
            ClonePhaseView::Failed => Self::Failed,
            ClonePhaseView::Unknown => Self::Unknown,
        }
    }
}

impl From<cc_core::CloneRowView> for CloneRowView {
    fn from(v: cc_core::CloneRowView) -> Self {
        Self {
            job_id: v.job_id,
            name: v.name,
            phase: v.phase.into(),
            failure: v.failure,
            dismissible: v.dismissible,
        }
    }
}

impl From<CloneRowView> for cc_core::CloneRowView {
    fn from(v: CloneRowView) -> Self {
        Self {
            job_id: v.job_id,
            name: v.name,
            phase: v.phase.into(),
            failure: v.failure,
            dismissible: v.dismissible,
        }
    }
}

impl From<cc_core::ClonesView> for ClonesView {
    fn from(v: cc_core::ClonesView) -> Self {
        Self {
            revision: v.revision,
            rows: v.rows.into_iter().map(Into::into).collect(),
            unconfirmed: v.unconfirmed.map(Into::into),
        }
    }
}

impl From<ClonesView> for cc_core::ClonesView {
    fn from(v: ClonesView) -> Self {
        Self {
            revision: v.revision,
            rows: v.rows.into_iter().map(Into::into).collect(),
            unconfirmed: v.unconfirmed.map(Into::into),
        }
    }
}

impl From<cc_core::ProjectsIntent> for ProjectsIntent {
    fn from(v: cc_core::ProjectsIntent) -> Self {
        match v {
            cc_core::ProjectsIntent::Discover => Self::Discover,
            cc_core::ProjectsIntent::Commit {
                discovery,
                url,
                allowed,
            } => Self::Commit {
                discovery,
                url,
                allowed,
            },
            cc_core::ProjectsIntent::ReadBack => Self::ReadBack,
            cc_core::ProjectsIntent::Acknowledge { job_id } => Self::Acknowledge { job_id },
            cc_core::ProjectsIntent::Dismiss { job_id } => Self::Dismiss { job_id },
            cc_core::ProjectsIntent::Retire { project_ids } => Self::Retire { project_ids },
            cc_core::ProjectsIntent::Close => Self::Close,
        }
    }
}

impl From<ProjectsIntent> for cc_core::ProjectsIntent {
    fn from(v: ProjectsIntent) -> Self {
        match v {
            ProjectsIntent::Discover => Self::Discover,
            ProjectsIntent::Commit {
                discovery,
                url,
                allowed,
            } => Self::Commit {
                discovery,
                url,
                allowed,
            },
            ProjectsIntent::ReadBack => Self::ReadBack,
            ProjectsIntent::Acknowledge { job_id } => Self::Acknowledge { job_id },
            ProjectsIntent::Dismiss { job_id } => Self::Dismiss { job_id },
            ProjectsIntent::Retire { project_ids } => Self::Retire { project_ids },
            ProjectsIntent::Close => Self::Close,
        }
    }
}

impl From<cc_core::ProjectsOutcome> for ProjectsOutcome {
    fn from(v: cc_core::ProjectsOutcome) -> Self {
        match v {
            cc_core::ProjectsOutcome::Refused { message } => Self::Refused { message },
            cc_core::ProjectsOutcome::Discovered { discovery } => Self::Discovered { discovery },
            cc_core::ProjectsOutcome::Started => Self::Started,
            cc_core::ProjectsOutcome::Acknowledged { accepted } => Self::Acknowledged { accepted },
            cc_core::ProjectsOutcome::Done => Self::Done,
            cc_core::ProjectsOutcome::Failed => Self::Failed,
        }
    }
}

impl From<ProjectsOutcome> for cc_core::ProjectsOutcome {
    fn from(v: ProjectsOutcome) -> Self {
        match v {
            ProjectsOutcome::Refused { message } => Self::Refused { message },
            ProjectsOutcome::Discovered { discovery } => Self::Discovered { discovery },
            ProjectsOutcome::Started => Self::Started,
            ProjectsOutcome::Acknowledged { accepted } => Self::Acknowledged { accepted },
            ProjectsOutcome::Done => Self::Done,
            ProjectsOutcome::Failed => Self::Failed,
        }
    }
}

impl From<cc_core::ProjectsSettled> for ProjectsSettled {
    fn from(v: cc_core::ProjectsSettled) -> Self {
        Self {
            revision: v.revision,
            outcome: v.outcome.into(),
        }
    }
}

impl From<ProjectsSettled> for cc_core::ProjectsSettled {
    fn from(v: ProjectsSettled) -> Self {
        Self {
            revision: v.revision,
            outcome: v.outcome.into(),
        }
    }
}

#[frb(opaque)]
#[derive(Clone)]
pub struct ProjectsService {
    inner: cc_core::ProjectsService,
}

impl ProjectsService {
    pub(crate) fn new(inner: cc_core::ProjectsService) -> Self {
        Self { inner }
    }
    pub fn watch(&self, sink: StreamSink<ClonesView>) {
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
    pub fn send(&self, intent: ProjectsIntent) {
        self.inner.send(intent.into());
    }
    #[frb(sync)]
    pub fn request(&self, intent: ProjectsIntent) -> u64 {
        self.inner.request(intent.into())
    }
    pub async fn settled(&self, ticket: u64) -> Result<ProjectsSettled, CoreFailure> {
        self.inner
            .settled(ticket)
            .await
            .map(Into::into)
            .map_err(Into::into)
    }
}
