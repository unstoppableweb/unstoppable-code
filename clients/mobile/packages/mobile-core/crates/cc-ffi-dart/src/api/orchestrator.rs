use super::{
    chats::{ChatFailure, ChatsService},
    composer::{QuestionAnswerView, QuestionView},
    core::CoreFailure,
    handler,
    overview::{CatalogView, ChatRefView},
};
use crate::frb_generated::StreamSink;
use flutter_rust_bridge::frb;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OrchestratorEntryView {
    pub id: String,
    pub title: String,
    pub chats: Vec<ChatRefView>,
    pub running: bool,
    pub unread: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OrchestratorPrimaryView {
    pub chat_id: String,
    pub title: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ToolQuestionView {
    pub chat_id: String,
    pub question: QuestionView,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OrchestratorView {
    pub revision: u64,
    pub entries: Vec<OrchestratorEntryView>,
    pub questions: Vec<ToolQuestionView>,
    pub refreshes: u64,
    pub primary: Option<OrchestratorPrimaryView>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum OrchestratorIntent {
    SetOnline {
        online: bool,
    },
    SetVisible {
        visible: bool,
    },
    ReadCatalog,
    CatalogShown,
    WatchEntries,
    Enter {
        entry_id: Option<String>,
    },
    EnterPrimary,
    Leave,
    Answer {
        chat_id: String,
        request_id: String,
        answers: Vec<QuestionAnswerView>,
    },
    Dismiss {
        chat_id: String,
        request_id: String,
    },
    Close,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum OrchestratorOutcome {
    Visible {
        refresh: bool,
    },
    Catalog {
        catalog: CatalogView,
    },
    Opened {
        chat_revision: u64,
        chat_generation: u64,
    },
    Failed {
        failure: ChatFailure,
    },
    Done,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OrchestratorSettled {
    pub revision: u64,
    pub outcome: OrchestratorOutcome,
}

impl From<cc_core::OrchestratorEntryView> for OrchestratorEntryView {
    fn from(v: cc_core::OrchestratorEntryView) -> Self {
        Self {
            id: v.id,
            title: v.title,
            chats: v.chats.into_iter().map(Into::into).collect(),
            running: v.running,
            unread: v.unread,
        }
    }
}

impl From<cc_core::ToolQuestionView> for ToolQuestionView {
    fn from(v: cc_core::ToolQuestionView) -> Self {
        Self {
            chat_id: v.chat_id,
            question: v.question.into(),
        }
    }
}

impl From<cc_core::OrchestratorView> for OrchestratorView {
    fn from(v: cc_core::OrchestratorView) -> Self {
        Self {
            revision: v.revision,
            entries: v.entries.into_iter().map(Into::into).collect(),
            questions: v.questions.into_iter().map(Into::into).collect(),
            refreshes: v.refreshes,
            primary: v.primary.map(|p| OrchestratorPrimaryView {
                chat_id: p.chat_id,
                title: p.title,
            }),
        }
    }
}

impl From<OrchestratorIntent> for cc_core::OrchestratorIntent {
    fn from(v: OrchestratorIntent) -> Self {
        use OrchestratorIntent as I;
        match v {
            I::SetOnline { online } => Self::SetOnline { online },
            I::SetVisible { visible } => Self::SetVisible { visible },
            I::ReadCatalog => Self::ReadCatalog,
            I::CatalogShown => Self::CatalogShown,
            I::WatchEntries => Self::WatchEntries,
            I::Enter { entry_id } => Self::Enter { entry_id },
            I::EnterPrimary => Self::EnterPrimary,
            I::Leave => Self::Leave,
            I::Answer {
                chat_id,
                request_id,
                answers,
            } => Self::Answer {
                chat_id,
                request_id,
                answers: answers.into_iter().map(Into::into).collect(),
            },
            I::Dismiss {
                chat_id,
                request_id,
            } => Self::Dismiss {
                chat_id,
                request_id,
            },
            I::Close => Self::Close,
        }
    }
}

impl From<cc_core::OrchestratorOutcome> for OrchestratorOutcome {
    fn from(v: cc_core::OrchestratorOutcome) -> Self {
        use cc_core::OrchestratorOutcome as O;
        match v {
            O::Visible { refresh } => Self::Visible { refresh },
            O::Catalog { catalog } => Self::Catalog {
                catalog: catalog.into(),
            },
            O::Opened {
                chat_revision,
                chat_generation,
            } => Self::Opened {
                chat_revision,
                chat_generation,
            },
            O::Failed { failure } => Self::Failed {
                failure: failure.into(),
            },
            O::Done => Self::Done,
        }
    }
}

#[frb(opaque)]
#[derive(Clone)]
pub struct OrchestratorService {
    inner: cc_core::OrchestratorService,
}

impl OrchestratorService {
    pub(crate) fn new(inner: cc_core::OrchestratorService) -> Self {
        Self { inner }
    }
    #[frb(sync)]
    pub fn chats(&self) -> ChatsService {
        ChatsService::new(self.inner.chats())
    }
    pub fn watch(&self, sink: StreamSink<OrchestratorView>) {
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
    pub fn send(&self, intent: OrchestratorIntent) {
        self.inner.send(intent.into());
    }
    #[frb(sync)]
    pub fn request(&self, intent: OrchestratorIntent) -> u64 {
        self.inner.request(intent.into())
    }
    pub async fn settled(&self, ticket: u64) -> Result<OrchestratorSettled, CoreFailure> {
        self.inner
            .settled(ticket)
            .await
            .map(|s| OrchestratorSettled {
                revision: s.revision,
                outcome: s.outcome.into(),
            })
            .map_err(Into::into)
    }
}
