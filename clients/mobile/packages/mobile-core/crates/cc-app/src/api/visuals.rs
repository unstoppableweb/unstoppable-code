use super::{CoreFailure, CoreInner};
use crate::visuals::{Owner, Problem, Reader};
use cc_domain::feed::VisualRef;
use std::sync::Arc;
use tokio::sync::Notify;

#[derive(Debug, Clone, PartialEq)]
pub struct VisualRefView {
    pub visual_id: String,
    pub byte_length: u32,
    pub sha256: String,
    pub title: String,
    pub max_height: u32,
    pub heights: Option<Vec<VisualHeightView>>,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct VisualHeightView {
    pub width: f64,
    pub height: f64,
}

#[derive(Debug, Clone, PartialEq)]
pub struct VisualOwnerView {
    pub project_id: String,
    pub worktree_id: String,
    pub chat_id: String,
    pub message_id: String,
    pub tool_use_id: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum VisualProblem {
    OutdatedHost,
    Offline,
    Unavailable,
    Damaged,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum VisualOutcome {
    Document { html: String },
    Problem { problem: VisualProblem },
    Stopped,
}

impl From<&VisualRef> for VisualRefView {
    fn from(v: &VisualRef) -> Self {
        Self {
            visual_id: v.visual_id.clone(),
            byte_length: u32::try_from(v.byte_length).unwrap_or(u32::MAX),
            sha256: v.sha256.clone(),
            title: v.title.clone(),
            max_height: v.max_height,
            heights: v.heights.as_ref().map(|hints| {
                hints
                    .iter()
                    .map(|&(width, height)| VisualHeightView { width, height })
                    .collect()
            }),
        }
    }
}

impl From<VisualRefView> for VisualRef {
    fn from(v: VisualRefView) -> Self {
        Self {
            visual_id: v.visual_id,
            byte_length: v.byte_length.into(),
            sha256: v.sha256,
            title: v.title,
            max_height: v.max_height,
            heights: v
                .heights
                .map(|hints| hints.into_iter().map(|h| (h.width, h.height)).collect()),
        }
    }
}

impl From<Problem> for VisualProblem {
    fn from(problem: Problem) -> Self {
        match problem {
            Problem::OutdatedHost => Self::OutdatedHost,
            Problem::Offline => Self::Offline,
            Problem::Unavailable => Self::Unavailable,
            Problem::Damaged => Self::Damaged,
        }
    }
}

#[derive(Clone)]
pub struct VisualsService {
    inner: Arc<CoreInner>,
    computer: crate::chats::Peer,
    reader: Arc<Reader>,
}

impl VisualsService {
    pub(crate) fn new(inner: Arc<CoreInner>, computer: crate::chats::Peer) -> Self {
        let reader = inner.app.visuals(&computer.computer);
        Self {
            inner,
            computer,
            reader,
        }
    }

    pub fn open(&self, owner: VisualOwnerView, visual: VisualRefView) -> VisualRead {
        VisualRead {
            service: self.clone(),
            owner: Arc::new(Owner {
                project: owner.project_id,
                worktree: owner.worktree_id,
                chat: owner.chat_id,
                message: owner.message_id,
                tool_use: owner.tool_use_id,
            }),
            visual: Arc::new(visual.into()),
            stopped: Arc::default(),
        }
    }
}

#[derive(Clone)]
pub struct VisualRead {
    service: VisualsService,
    owner: Arc<Owner>,
    visual: Arc<VisualRef>,
    stopped: Arc<Notify>,
}

impl VisualRead {
    pub async fn document(&self) -> Result<VisualOutcome, CoreFailure> {
        let read = self.clone();
        let scope = self.service.computer.scope.clone();
        self.service
            .inner
            .run(scope.within(async move {
                let VisualsService {
                    inner,
                    computer,
                    reader,
                } = &read.service;
                Ok(tokio::select! {
                    biased;
                    () = read.stopped.notified() => VisualOutcome::Stopped,
                    page = reader.read(&inner.app, computer, &read.owner, &read.visual) => {
                        match page {
                            Ok(html) => VisualOutcome::Document { html },
                            Err(problem) => VisualOutcome::Problem {
                                problem: problem.into(),
                            },
                        }
                    }
                })
            }))
            .await
    }

    pub fn stop(&self) {
        self.stopped.notify_one();
    }
}
