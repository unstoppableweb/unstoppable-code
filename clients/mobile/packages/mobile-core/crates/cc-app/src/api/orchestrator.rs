use super::{
    CatalogView, CatalogWorkspaceView, ChatFailure, ChatRefView, ChatsService, CoreFailure,
    QuestionAnswerView, QuestionView,
};
use crate::{
    account::View,
    api::{CoreInner, chats::failure_view},
    orchestrator::{Handle, Intent, Outcome, Published},
};
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
};
use tokio::sync::oneshot;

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

type Tickets = (
    u64,
    HashMap<u64, oneshot::Receiver<crate::orchestrator::Settled>>,
);

#[derive(Clone)]
pub struct OrchestratorService {
    inner: Arc<CoreInner>,
    handle: Handle,
    chats: ChatsService,
    tickets: Arc<Mutex<Tickets>>,
}

fn chat_view(c: &cc_domain::overview::ChatRef) -> ChatRefView {
    ChatRefView {
        project_id: c.project_id.clone(),
        worktree_id: c.worktree_id.clone(),
        id: c.id.clone(),
        title: c.title.clone(),
    }
}

fn view(p: &Published) -> OrchestratorView {
    OrchestratorView {
        revision: p.revision,
        entries: p
            .entries
            .iter()
            .map(|e| OrchestratorEntryView {
                id: e.id.clone(),
                title: e.title.clone(),
                chats: e.chats.iter().map(chat_view).collect(),
                running: e.running,
                unread: e.unread,
            })
            .collect(),
        questions: p
            .questions
            .iter()
            .map(|q| ToolQuestionView {
                chat_id: q.chat.clone(),
                question: q.question.clone(),
            })
            .collect(),
        refreshes: p.refreshes,
        primary: p
            .primary
            .as_ref()
            .map(|(chat_id, title)| OrchestratorPrimaryView {
                chat_id: chat_id.clone(),
                title: title.clone(),
            }),
    }
}

impl OrchestratorService {
    pub(crate) fn new(inner: Arc<CoreInner>, handle: Handle, chats: ChatsService) -> Self {
        Self {
            inner,
            handle,
            chats,
            tickets: Arc::default(),
        }
    }
    pub fn chats(&self) -> ChatsService {
        self.chats.clone()
    }
    pub fn watch(&self) -> OrchestratorViews {
        OrchestratorViews {
            view: self.handle.view(),
            first: true,
        }
    }
    pub fn send(&self, intent: OrchestratorIntent) {
        let _ = self.handle.send(self::intent(intent), None);
    }
    pub fn request(&self, intent: OrchestratorIntent) -> u64 {
        let (tx, rx) = oneshot::channel();
        let mut tickets = self.tickets.lock().unwrap_or_else(|p| p.into_inner());
        tickets.0 += 1;
        let ticket = tickets.0;
        if self.handle.send(self::intent(intent), Some(tx)).is_ok() {
            tickets.1.insert(ticket, rx);
        }
        ticket
    }
    pub async fn settled(&self, ticket: u64) -> Result<OrchestratorSettled, CoreFailure> {
        let rx = self
            .tickets
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .1
            .remove(&ticket);
        let settled = self.inner.ticket(self.handle.scope(), rx).await?;
        Ok(OrchestratorSettled {
            revision: settled.revision,
            outcome: outcome(settled.outcome),
        })
    }
}

fn outcome(o: Outcome) -> OrchestratorOutcome {
    use OrchestratorOutcome as O;
    match o {
        Outcome::Visible { refresh } => O::Visible { refresh },
        Outcome::Catalog { chats, workspace } => O::Catalog {
            catalog: CatalogView {
                chats: chats.iter().map(chat_view).collect(),
                workspaces: vec![CatalogWorkspaceView {
                    id: workspace.0,
                    name: workspace.1,
                }],
            },
        },
        Outcome::Opened {
            revision,
            generation,
        } => O::Opened {
            chat_revision: revision,
            chat_generation: generation,
        },
        Outcome::Failed(failure) => O::Failed {
            failure: failure_view(failure),
        },
        Outcome::Done => O::Done,
    }
}

fn intent(i: OrchestratorIntent) -> Intent {
    use OrchestratorIntent as I;
    match i {
        I::SetOnline { online } => Intent::Online(online),
        I::SetVisible { visible } => Intent::Visible(visible),
        I::ReadCatalog => Intent::Read,
        I::CatalogShown => Intent::Shown,
        I::WatchEntries => Intent::Watch,
        I::Enter { entry_id } => Intent::Enter(entry_id),
        I::EnterPrimary => Intent::EnterPrimary,
        I::Leave => Intent::Leave,
        I::Answer {
            chat_id,
            request_id,
            answers,
        } => Intent::Answer {
            chat: chat_id,
            request: request_id,
            answers,
        },
        I::Dismiss {
            chat_id,
            request_id,
        } => Intent::Dismiss {
            chat: chat_id,
            request: request_id,
        },
        I::Close => Intent::Close,
    }
}

pub struct OrchestratorViews {
    view: View<Published>,
    first: bool,
}

impl OrchestratorViews {
    pub async fn next(&mut self) -> Option<OrchestratorView> {
        if !self.first {
            self.view.changed().await.ok()?;
        }
        self.first = false;
        let published = self.view.latest()?;
        Some(view(&published))
    }
}
