use super::{CoreFailure, CoreInner};
use crate::{
    content::{Chat, Reader},
    visuals::Problem,
};
use cc_domain::feed::OutputRef;
use std::sync::Arc;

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

impl From<&OutputRef> for OutputRefView {
    fn from(v: &OutputRef) -> Self {
        Self {
            message_id: v.message_id.clone(),
            byte_length: v.byte_length,
            sha256: v.sha256.clone(),
            encoding: v.encoding.clone(),
        }
    }
}

impl From<OutputRefView> for OutputRef {
    fn from(v: OutputRefView) -> Self {
        Self {
            message_id: v.message_id,
            byte_length: v.byte_length,
            sha256: v.sha256,
            encoding: v.encoding,
        }
    }
}

impl From<ContentChatView> for Chat {
    fn from(v: ContentChatView) -> Self {
        Self {
            project: v.project_id,
            worktree: v.worktree_id,
            chat: v.chat_id,
        }
    }
}

impl From<Problem> for ContentProblem {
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
pub struct ChatContentService {
    inner: Arc<CoreInner>,
    computer: crate::chats::Peer,
    reader: Arc<Reader>,
}

impl ChatContentService {
    pub(crate) fn new(inner: Arc<CoreInner>, computer: crate::chats::Peer) -> Self {
        Self {
            inner,
            computer,
            reader: Arc::default(),
        }
    }

    pub async fn output(
        &self,
        chat: ContentChatView,
        tool_use_id: String,
        output: OutputRefView,
        offset: u64,
    ) -> Result<OutputOutcome, CoreFailure> {
        let service = self.clone();
        let scope = self.computer.scope.clone();
        let (chat, output) = (Chat::from(chat), OutputRef::from(output));
        self.inner
            .run(scope.within(async move {
                let Self {
                    inner,
                    computer,
                    reader,
                } = &service;
                let page = reader
                    .output(&inner.app, computer, &chat, &tool_use_id, &output, offset)
                    .await;
                Ok(match page {
                    Ok(page) => OutputOutcome::Page {
                        text: page.text,
                        next_offset: page.next_offset,
                    },
                    Err(problem) => OutputOutcome::Problem {
                        problem: problem.into(),
                    },
                })
            }))
            .await
    }

    pub async fn image(
        &self,
        chat: ContentChatView,
        message_id: String,
        ordinal: u32,
    ) -> Result<ImageOutcome, CoreFailure> {
        let service = self.clone();
        let scope = self.computer.scope.clone();
        let chat = Chat::from(chat);
        self.inner
            .run(scope.within(async move {
                let Self {
                    inner,
                    computer,
                    reader,
                } = &service;
                let image = reader
                    .image(&inner.app, computer, &chat, &message_id, ordinal)
                    .await;
                Ok(match image {
                    Ok(data_url) => ImageOutcome::Image { data_url },
                    Err(problem) => ImageOutcome::Problem {
                        problem: problem.into(),
                    },
                })
            }))
            .await
    }
}
