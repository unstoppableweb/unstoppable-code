use super::core::CoreFailure;
use flutter_rust_bridge::frb;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DecisionsSupport {
    Unknown,
    Outdated,
    Off,
    On,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DecisionState {
    Open,
    Held,
    Answered,
    Withdrawn,
    Replaced,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DecisionOptionView {
    pub option_id: String,
    pub label: String,
    pub detail: Option<String>,
    pub recommended: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DecisionQuestionView {
    pub question_id: String,
    pub prompt: String,
    pub options: Vec<DecisionOptionView>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DecisionArtifactView {
    File { path: String, label: Option<String> },
    PullRequest { url: String, label: Option<String> },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DecisionTicketView {
    pub url: String,
    pub label: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DecisionPickView {
    pub question_id: String,
    pub option_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DecisionAnswerView {
    ApproveRecommended {
        note: Option<String>,
    },
    ApproveWithChanges {
        picks: Vec<DecisionPickView>,
        note: Option<String>,
    },
    Hold {
        note: Option<String>,
    },
    Snooze {
        until_ms: i64,
        note: Option<String>,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DecisionDelivery {
    Pending,
    Delivered,
    Undeliverable,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DecisionAnswerEntryView {
    pub answer: DecisionAnswerView,
    pub answered_at_ms: i64,
    pub revision: u32,
    pub delivery: DecisionDelivery,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DecisionView {
    pub decision_id: String,
    pub bot_id: String,
    pub state: DecisionState,
    pub revision: u32,
    pub title: String,
    pub summary: String,
    pub blocks: String,
    pub context: String,
    pub recommendation: String,
    pub questions: Vec<DecisionQuestionView>,
    pub artifacts: Vec<DecisionArtifactView>,
    pub ticket: Option<DecisionTicketView>,
    pub opened_at_ms: i64,
    pub closed_at_ms: Option<i64>,
    pub snoozed_until_ms: Option<i64>,
    pub replaced_by: Option<String>,
    pub withdraw_reason: Option<String>,
    pub answers: Vec<DecisionAnswerEntryView>,
    pub waited_ms: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DecisionsProblem {
    Off,
    Outdated,
    Offline,
    Unavailable,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DecisionsOutcome {
    Listed {
        decisions: Vec<DecisionView>,
        unreadable: u32,
    },
    Problem {
        problem: DecisionsProblem,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DecisionRefusal {
    Changed,
    NotFound,
    NotOpen,
    InvalidAnswer,
    KeyReused,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DecisionAnswerOutcome {
    Answered {
        decision: DecisionView,
        delivery: DecisionDelivery,
    },
    Refused {
        reason: DecisionRefusal,
        decision: Option<DecisionView>,
    },
    Off,
    Outdated,
    NotSent,
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DecisionFileFormat {
    Html,
    Markdown,
    Text,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DecisionFileProblem {
    NotFound,
    TooLarge,
    Unsupported,
    Outdated,
    Offline,
    Unavailable,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DecisionFileOutcome {
    Document {
        format: DecisionFileFormat,
        content: String,
    },
    Problem {
        problem: DecisionFileProblem,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DecisionAnswerRequest {
    pub bot_id: String,
    pub decision_id: String,
    pub revision: u32,
    pub request_key: String,
    pub answer: DecisionAnswerView,
}

impl From<cc_core::DecisionsSupport> for DecisionsSupport {
    fn from(v: cc_core::DecisionsSupport) -> Self {
        match v {
            cc_core::DecisionsSupport::Unknown => Self::Unknown,
            cc_core::DecisionsSupport::Outdated => Self::Outdated,
            cc_core::DecisionsSupport::Off => Self::Off,
            cc_core::DecisionsSupport::On => Self::On,
        }
    }
}

impl From<cc_core::DecisionState> for DecisionState {
    fn from(v: cc_core::DecisionState) -> Self {
        match v {
            cc_core::DecisionState::Open => Self::Open,
            cc_core::DecisionState::Held => Self::Held,
            cc_core::DecisionState::Answered => Self::Answered,
            cc_core::DecisionState::Withdrawn => Self::Withdrawn,
            cc_core::DecisionState::Replaced => Self::Replaced,
        }
    }
}

impl From<cc_core::DecisionOptionView> for DecisionOptionView {
    fn from(v: cc_core::DecisionOptionView) -> Self {
        Self {
            option_id: v.option_id,
            label: v.label,
            detail: v.detail,
            recommended: v.recommended,
        }
    }
}

impl From<cc_core::DecisionQuestionView> for DecisionQuestionView {
    fn from(v: cc_core::DecisionQuestionView) -> Self {
        Self {
            question_id: v.question_id,
            prompt: v.prompt,
            options: v.options.into_iter().map(Into::into).collect(),
        }
    }
}

impl From<cc_core::DecisionArtifactView> for DecisionArtifactView {
    fn from(v: cc_core::DecisionArtifactView) -> Self {
        match v {
            cc_core::DecisionArtifactView::File { path, label } => Self::File { path, label },
            cc_core::DecisionArtifactView::PullRequest { url, label } => {
                Self::PullRequest { url, label }
            }
        }
    }
}

impl From<cc_core::DecisionTicketView> for DecisionTicketView {
    fn from(v: cc_core::DecisionTicketView) -> Self {
        Self {
            url: v.url,
            label: v.label,
        }
    }
}

impl From<cc_core::DecisionPickView> for DecisionPickView {
    fn from(v: cc_core::DecisionPickView) -> Self {
        Self {
            question_id: v.question_id,
            option_id: v.option_id,
        }
    }
}

impl From<DecisionPickView> for cc_core::DecisionPickView {
    fn from(v: DecisionPickView) -> Self {
        Self {
            question_id: v.question_id,
            option_id: v.option_id,
        }
    }
}

impl From<cc_core::DecisionAnswerView> for DecisionAnswerView {
    fn from(v: cc_core::DecisionAnswerView) -> Self {
        match v {
            cc_core::DecisionAnswerView::ApproveRecommended { note } => {
                Self::ApproveRecommended { note }
            }
            cc_core::DecisionAnswerView::ApproveWithChanges { picks, note } => {
                Self::ApproveWithChanges {
                    picks: picks.into_iter().map(Into::into).collect(),
                    note,
                }
            }
            cc_core::DecisionAnswerView::Hold { note } => Self::Hold { note },
            cc_core::DecisionAnswerView::Snooze { until_ms, note } => {
                Self::Snooze { until_ms, note }
            }
        }
    }
}

impl From<DecisionAnswerView> for cc_core::DecisionAnswerView {
    fn from(v: DecisionAnswerView) -> Self {
        match v {
            DecisionAnswerView::ApproveRecommended { note } => Self::ApproveRecommended { note },
            DecisionAnswerView::ApproveWithChanges { picks, note } => Self::ApproveWithChanges {
                picks: picks.into_iter().map(Into::into).collect(),
                note,
            },
            DecisionAnswerView::Hold { note } => Self::Hold { note },
            DecisionAnswerView::Snooze { until_ms, note } => Self::Snooze { until_ms, note },
        }
    }
}

impl From<cc_core::DecisionDelivery> for DecisionDelivery {
    fn from(v: cc_core::DecisionDelivery) -> Self {
        match v {
            cc_core::DecisionDelivery::Pending => Self::Pending,
            cc_core::DecisionDelivery::Delivered => Self::Delivered,
            cc_core::DecisionDelivery::Undeliverable => Self::Undeliverable,
        }
    }
}

impl From<cc_core::DecisionAnswerEntryView> for DecisionAnswerEntryView {
    fn from(v: cc_core::DecisionAnswerEntryView) -> Self {
        Self {
            answer: v.answer.into(),
            answered_at_ms: v.answered_at_ms,
            revision: v.revision,
            delivery: v.delivery.into(),
        }
    }
}

impl From<cc_core::DecisionView> for DecisionView {
    fn from(v: cc_core::DecisionView) -> Self {
        Self {
            decision_id: v.decision_id,
            bot_id: v.bot_id,
            state: v.state.into(),
            revision: v.revision,
            title: v.title,
            summary: v.summary,
            blocks: v.blocks,
            context: v.context,
            recommendation: v.recommendation,
            questions: v.questions.into_iter().map(Into::into).collect(),
            artifacts: v.artifacts.into_iter().map(Into::into).collect(),
            ticket: v.ticket.map(Into::into),
            opened_at_ms: v.opened_at_ms,
            closed_at_ms: v.closed_at_ms,
            snoozed_until_ms: v.snoozed_until_ms,
            replaced_by: v.replaced_by,
            withdraw_reason: v.withdraw_reason,
            answers: v.answers.into_iter().map(Into::into).collect(),
            waited_ms: v.waited_ms,
        }
    }
}

impl From<cc_core::DecisionsProblem> for DecisionsProblem {
    fn from(v: cc_core::DecisionsProblem) -> Self {
        match v {
            cc_core::DecisionsProblem::Off => Self::Off,
            cc_core::DecisionsProblem::Outdated => Self::Outdated,
            cc_core::DecisionsProblem::Offline => Self::Offline,
            cc_core::DecisionsProblem::Unavailable => Self::Unavailable,
        }
    }
}

impl From<cc_core::DecisionsOutcome> for DecisionsOutcome {
    fn from(v: cc_core::DecisionsOutcome) -> Self {
        match v {
            cc_core::DecisionsOutcome::Listed {
                decisions,
                unreadable,
            } => Self::Listed {
                unreadable,
                decisions: decisions.into_iter().map(Into::into).collect(),
            },
            cc_core::DecisionsOutcome::Problem { problem } => Self::Problem {
                problem: problem.into(),
            },
        }
    }
}

impl From<cc_core::DecisionRefusal> for DecisionRefusal {
    fn from(v: cc_core::DecisionRefusal) -> Self {
        match v {
            cc_core::DecisionRefusal::Changed => Self::Changed,
            cc_core::DecisionRefusal::NotFound => Self::NotFound,
            cc_core::DecisionRefusal::NotOpen => Self::NotOpen,
            cc_core::DecisionRefusal::InvalidAnswer => Self::InvalidAnswer,
            cc_core::DecisionRefusal::KeyReused => Self::KeyReused,
        }
    }
}

impl From<cc_core::DecisionAnswerOutcome> for DecisionAnswerOutcome {
    fn from(v: cc_core::DecisionAnswerOutcome) -> Self {
        match v {
            cc_core::DecisionAnswerOutcome::Answered { decision, delivery } => Self::Answered {
                decision: decision.into(),
                delivery: delivery.into(),
            },
            cc_core::DecisionAnswerOutcome::Refused { reason, decision } => Self::Refused {
                reason: reason.into(),
                decision: decision.map(Into::into),
            },
            cc_core::DecisionAnswerOutcome::Off => Self::Off,
            cc_core::DecisionAnswerOutcome::Outdated => Self::Outdated,
            cc_core::DecisionAnswerOutcome::NotSent => Self::NotSent,
            cc_core::DecisionAnswerOutcome::Unknown => Self::Unknown,
        }
    }
}

impl From<cc_core::DecisionFileFormat> for DecisionFileFormat {
    fn from(v: cc_core::DecisionFileFormat) -> Self {
        match v {
            cc_core::DecisionFileFormat::Html => Self::Html,
            cc_core::DecisionFileFormat::Markdown => Self::Markdown,
            cc_core::DecisionFileFormat::Text => Self::Text,
        }
    }
}

impl From<cc_core::DecisionFileProblem> for DecisionFileProblem {
    fn from(v: cc_core::DecisionFileProblem) -> Self {
        match v {
            cc_core::DecisionFileProblem::NotFound => Self::NotFound,
            cc_core::DecisionFileProblem::TooLarge => Self::TooLarge,
            cc_core::DecisionFileProblem::Unsupported => Self::Unsupported,
            cc_core::DecisionFileProblem::Outdated => Self::Outdated,
            cc_core::DecisionFileProblem::Offline => Self::Offline,
            cc_core::DecisionFileProblem::Unavailable => Self::Unavailable,
        }
    }
}

impl From<cc_core::DecisionFileOutcome> for DecisionFileOutcome {
    fn from(v: cc_core::DecisionFileOutcome) -> Self {
        match v {
            cc_core::DecisionFileOutcome::Document { format, content } => Self::Document {
                format: format.into(),
                content,
            },
            cc_core::DecisionFileOutcome::Problem { problem } => Self::Problem {
                problem: problem.into(),
            },
        }
    }
}

impl From<DecisionAnswerRequest> for cc_core::DecisionAnswerRequest {
    fn from(v: DecisionAnswerRequest) -> Self {
        Self {
            bot_id: v.bot_id,
            decision_id: v.decision_id,
            revision: v.revision,
            request_key: v.request_key,
            answer: v.answer.into(),
        }
    }
}

#[frb(opaque)]
#[derive(Clone)]
pub struct DecisionsService {
    inner: cc_core::DecisionsService,
}

impl DecisionsService {
    pub(crate) fn new(inner: cc_core::DecisionsService) -> Self {
        Self { inner }
    }
    #[frb(sync)]
    pub fn request_key(&self) -> String {
        self.inner.request_key()
    }
    pub async fn list(&self, closed: bool) -> Result<DecisionsOutcome, CoreFailure> {
        Ok(self.inner.list(closed).await?.into())
    }
    pub async fn answer(
        &self,
        request: DecisionAnswerRequest,
    ) -> Result<DecisionAnswerOutcome, CoreFailure> {
        Ok(self.inner.answer(request.into()).await?.into())
    }
    pub async fn read_file(
        &self,
        bot_id: String,
        decision_id: String,
        path: String,
    ) -> Result<DecisionFileOutcome, CoreFailure> {
        Ok(self
            .inner
            .read_file(bot_id, decision_id, path)
            .await?
            .into())
    }
}
