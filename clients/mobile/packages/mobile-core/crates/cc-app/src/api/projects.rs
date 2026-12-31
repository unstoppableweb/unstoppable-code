use super::CoreFailure;
use crate::{
    account::View,
    api::CoreInner,
    projects::{Handle, Intent, Outcome},
};
use cc_domain::clones::ClonePhase;
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
};
use tokio::sync::oneshot;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ClonePhaseView {
    Cloning,
    AwaitingProject,
    Failed,
    Unknown,
}

impl From<ClonePhase> for ClonePhaseView {
    fn from(p: ClonePhase) -> Self {
        match p {
            ClonePhase::Cloning => Self::Cloning,
            ClonePhase::AwaitingProject => Self::AwaitingProject,
            ClonePhase::Failed => Self::Failed,
            ClonePhase::Unknown => Self::Unknown,
        }
    }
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

type Tickets = (
    u64,
    HashMap<u64, oneshot::Receiver<crate::projects::Settled>>,
);

#[derive(Clone)]
pub struct ProjectsService {
    inner: Arc<CoreInner>,
    handle: Handle,
    tickets: Arc<Mutex<Tickets>>,
}

impl ProjectsService {
    pub(crate) fn new(inner: Arc<CoreInner>, handle: Handle) -> Self {
        Self {
            inner,
            handle,
            tickets: Arc::default(),
        }
    }
    pub fn watch(&self) -> ClonesViews {
        ClonesViews {
            view: self.handle.view(),
            first: true,
        }
    }
    pub fn send(&self, intent: ProjectsIntent) {
        let _ = self.handle.send(self::intent(intent), None);
    }
    pub fn request(&self, intent: ProjectsIntent) -> u64 {
        let (tx, rx) = oneshot::channel();
        let mut tickets = self.tickets.lock().unwrap_or_else(|p| p.into_inner());
        tickets.0 += 1;
        let ticket = tickets.0;
        if self.handle.send(self::intent(intent), Some(tx)).is_ok() {
            tickets.1.insert(ticket, rx);
        }
        ticket
    }
    pub async fn settled(&self, ticket: u64) -> Result<ProjectsSettled, CoreFailure> {
        let rx = self
            .tickets
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .1
            .remove(&ticket);
        let settled = self.inner.ticket(self.handle.scope(), rx).await?;
        Ok(ProjectsSettled {
            revision: settled.revision,
            outcome: match settled.outcome {
                Outcome::Refused(message) => ProjectsOutcome::Refused { message },
                Outcome::Discovered(discovery) => ProjectsOutcome::Discovered { discovery },
                Outcome::Started => ProjectsOutcome::Started,
                Outcome::Acknowledged(accepted) => ProjectsOutcome::Acknowledged { accepted },
                Outcome::Done => ProjectsOutcome::Done,
                Outcome::Failed => ProjectsOutcome::Failed,
            },
        })
    }
}

fn intent(intent: ProjectsIntent) -> Intent {
    match intent {
        ProjectsIntent::Discover => Intent::Discover,
        ProjectsIntent::Commit {
            discovery,
            url,
            allowed,
        } => Intent::Commit {
            discovery,
            url,
            allowed,
        },
        ProjectsIntent::ReadBack => Intent::ReadBack,
        ProjectsIntent::Acknowledge { job_id } => Intent::Acknowledge(job_id),
        ProjectsIntent::Dismiss { job_id } => Intent::Dismiss(job_id),
        ProjectsIntent::Retire { project_ids } => Intent::Retire(project_ids),
        ProjectsIntent::Close => Intent::Close,
    }
}

pub struct ClonesViews {
    view: View<ClonesView>,
    first: bool,
}

impl ClonesViews {
    pub async fn next(&mut self) -> Option<ClonesView> {
        if !self.first {
            self.view.changed().await.ok()?;
        }
        self.first = false;
        Some(self.view.latest()?.as_ref().clone())
    }
}
