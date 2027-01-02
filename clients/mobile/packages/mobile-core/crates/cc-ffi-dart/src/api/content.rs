use super::core::CoreFailure;
use flutter_rust_bridge::frb;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OutputRefView {
    pub message_id: String,
    pub byte_length: u64,
    pub sha256: String,
    pub encoding: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ContentChatView {
    pub project_id: String,
    pub worktree_id: String,
    pub chat_id: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ContentProblem {
    OutdatedHost,
    Offline,
    Unavailable,
    Damaged,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum OutputOutcome {
    Page {
        text: String,
        next_offset: Option<u64>,
    },
    Problem {
        problem: ContentProblem,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ImageOutcome {
    Image { data_url: String },
    Problem { problem: ContentProblem },
}

impl From<cc_core::OutputRefView> for OutputRefView {
    fn from(v: cc_core::OutputRefView) -> Self {
        Self {
            message_id: v.message_id,
            byte_length: v.byte_length,
            sha256: v.sha256,
            encoding: v.encoding,
        }
    }
}

impl From<OutputRefView> for cc_core::OutputRefView {
    fn from(v: OutputRefView) -> Self {
        Self {
            message_id: v.message_id,
            byte_length: v.byte_length,
            sha256: v.sha256,
            encoding: v.encoding,
        }
    }
}

impl From<ContentChatView> for cc_core::ContentChatView {
    fn from(v: ContentChatView) -> Self {
        Self {
            project_id: v.project_id,
            worktree_id: v.worktree_id,
            chat_id: v.chat_id,
        }
    }
}

impl From<cc_core::ContentProblem> for ContentProblem {
    fn from(v: cc_core::ContentProblem) -> Self {
        match v {
            cc_core::ContentProblem::OutdatedHost => Self::OutdatedHost,
            cc_core::ContentProblem::Offline => Self::Offline,
            cc_core::ContentProblem::Unavailable => Self::Unavailable,
            cc_core::ContentProblem::Damaged => Self::Damaged,
        }
    }
}

impl From<cc_core::OutputOutcome> for OutputOutcome {
    fn from(v: cc_core::OutputOutcome) -> Self {
        match v {
            cc_core::OutputOutcome::Page { text, next_offset } => Self::Page { text, next_offset },
            cc_core::OutputOutcome::Problem { problem } => Self::Problem {
                problem: problem.into(),
            },
        }
    }
}

impl From<cc_core::ImageOutcome> for ImageOutcome {
    fn from(v: cc_core::ImageOutcome) -> Self {
        match v {
            cc_core::ImageOutcome::Image { data_url } => Self::Image { data_url },
            cc_core::ImageOutcome::Problem { problem } => Self::Problem {
                problem: problem.into(),
            },
        }
    }
}

#[frb(opaque)]
#[derive(Clone)]
pub struct ChatContentService {
    inner: cc_core::ChatContentService,
}

impl ChatContentService {
    pub(crate) fn new(inner: cc_core::ChatContentService) -> Self {
        Self { inner }
    }

    pub async fn output(
        &self,
        chat: ContentChatView,
        tool_use_id: String,
        output: OutputRefView,
        offset: u64,
    ) -> Result<OutputOutcome, CoreFailure> {
        self.inner
            .output(chat.into(), tool_use_id, output.into(), offset)
            .await
            .map(Into::into)
            .map_err(Into::into)
    }

    pub async fn image(
        &self,
        chat: ContentChatView,
        message_id: String,
        ordinal: u32,
    ) -> Result<ImageOutcome, CoreFailure> {
        self.inner
            .image(chat.into(), message_id, ordinal)
            .await
            .map(Into::into)
            .map_err(Into::into)
    }
}
