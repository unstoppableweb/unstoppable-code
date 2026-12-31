use super::core::CoreFailure;
use flutter_rust_bridge::frb;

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

impl From<cc_core::VisualRefView> for VisualRefView {
    fn from(v: cc_core::VisualRefView) -> Self {
        Self {
            visual_id: v.visual_id,
            byte_length: v.byte_length,
            sha256: v.sha256,
            title: v.title,
            max_height: v.max_height,
            heights: v
                .heights
                .map(|hints| hints.into_iter().map(Into::into).collect()),
        }
    }
}

impl From<VisualRefView> for cc_core::VisualRefView {
    fn from(v: VisualRefView) -> Self {
        Self {
            visual_id: v.visual_id,
            byte_length: v.byte_length,
            sha256: v.sha256,
            title: v.title,
            max_height: v.max_height,
            heights: v
                .heights
                .map(|hints| hints.into_iter().map(Into::into).collect()),
        }
    }
}

impl From<cc_core::VisualHeightView> for VisualHeightView {
    fn from(v: cc_core::VisualHeightView) -> Self {
        Self {
            width: v.width,
            height: v.height,
        }
    }
}

impl From<VisualHeightView> for cc_core::VisualHeightView {
    fn from(v: VisualHeightView) -> Self {
        Self {
            width: v.width,
            height: v.height,
        }
    }
}

impl From<VisualOwnerView> for cc_core::VisualOwnerView {
    fn from(v: VisualOwnerView) -> Self {
        Self {
            project_id: v.project_id,
            worktree_id: v.worktree_id,
            chat_id: v.chat_id,
            message_id: v.message_id,
            tool_use_id: v.tool_use_id,
        }
    }
}

impl From<cc_core::VisualOutcome> for VisualOutcome {
    fn from(v: cc_core::VisualOutcome) -> Self {
        match v {
            cc_core::VisualOutcome::Document { html } => Self::Document { html },
            cc_core::VisualOutcome::Stopped => Self::Stopped,
            cc_core::VisualOutcome::Problem { problem } => Self::Problem {
                problem: match problem {
                    cc_core::VisualProblem::OutdatedHost => VisualProblem::OutdatedHost,
                    cc_core::VisualProblem::Offline => VisualProblem::Offline,
                    cc_core::VisualProblem::Unavailable => VisualProblem::Unavailable,
                    cc_core::VisualProblem::Damaged => VisualProblem::Damaged,
                },
            },
        }
    }
}

#[frb(opaque)]
#[derive(Clone)]
pub struct VisualsService {
    inner: cc_core::VisualsService,
}

impl VisualsService {
    pub(crate) fn new(inner: cc_core::VisualsService) -> Self {
        Self { inner }
    }
    #[frb(sync)]
    pub fn open(&self, owner: VisualOwnerView, visual: VisualRefView) -> VisualRead {
        VisualRead {
            inner: self.inner.open(owner.into(), visual.into()),
        }
    }
}

#[frb(opaque)]
#[derive(Clone)]
pub struct VisualRead {
    inner: cc_core::VisualRead,
}

impl VisualRead {
    pub async fn document(&self) -> Result<VisualOutcome, CoreFailure> {
        self.inner
            .document()
            .await
            .map(Into::into)
            .map_err(Into::into)
    }
    #[frb(sync)]
    pub fn stop(&self) {
        self.inner.stop();
    }
}
