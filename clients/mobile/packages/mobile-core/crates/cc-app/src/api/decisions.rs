use super::{CoreFailure, CoreInner};
use crate::{chats::Peer, error::Error};
use cc_domain::dart::{Dv, DvMap, parse_datetime};
use cc_protocol::{FailureKind, dto::desktop_value, rpc};
use serde_json::{Value, json};
use std::sync::Arc;

const LIST: &str = "bots:decisions:list";
const ANSWER: &str = "bots:decisions:answer";
const READ_FILE: &str = "bots:decisions:read-artifact";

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

#[derive(Clone)]
pub struct DecisionsService {
    inner: Arc<CoreInner>,
    computer: Peer,
}

impl DecisionsService {
    pub(crate) fn new(inner: Arc<CoreInner>, computer: Peer) -> Self {
        Self { inner, computer }
    }

    pub fn request_key(&self) -> String {
        crate::chats::uuid()
    }

    pub async fn list(&self, closed: bool) -> Result<DecisionsOutcome, CoreFailure> {
        let status = if closed { "closed" } else { "open" };
        let reply = self.ask(LIST, json!({"status": status})).await?;
        Ok(match reply {
            Ok(reply) => listed(&reply),
            Err(error) => DecisionsOutcome::Problem {
                problem: read_problem(&error),
            },
        })
    }

    pub async fn answer(
        &self,
        request: DecisionAnswerRequest,
    ) -> Result<DecisionAnswerOutcome, CoreFailure> {
        let reply = self
            .ask(
                ANSWER,
                json!({
                    "botId": request.bot_id,
                    "decisionId": request.decision_id,
                    "expectedRevision": request.revision,
                    "requestKey": request.request_key,
                    "answer": answer_value(&request.answer),
                }),
            )
            .await?;
        Ok(match reply {
            Ok(reply) => answered(&reply),
            Err(error) if outdated(&error) => DecisionAnswerOutcome::Outdated,
            Err(error) if error.kind == FailureKind::NotSent => DecisionAnswerOutcome::NotSent,
            Err(_) => DecisionAnswerOutcome::Unknown,
        })
    }

    pub async fn read_file(
        &self,
        bot_id: String,
        decision_id: String,
        path: String,
    ) -> Result<DecisionFileOutcome, CoreFailure> {
        let reply = self
            .ask(
                READ_FILE,
                json!({"botId": bot_id, "decisionId": decision_id, "path": path}),
            )
            .await?;
        Ok(match reply {
            Ok(reply) => file(&reply),
            Err(error) => DecisionFileOutcome::Problem {
                problem: match read_problem(&error) {
                    DecisionsProblem::Outdated => DecisionFileProblem::Outdated,
                    DecisionsProblem::Offline => DecisionFileProblem::Offline,
                    DecisionsProblem::Off | DecisionsProblem::Unavailable => {
                        DecisionFileProblem::Unavailable
                    }
                },
            },
        })
    }

    async fn ask(
        &self,
        channel: &'static str,
        arg: Value,
    ) -> Result<Result<Dv, Error>, CoreFailure> {
        let (app, computer) = (self.inner.app.clone(), self.computer.clone());
        let scope = computer.scope.clone();
        self.inner
            .run(scope.within(async move {
                let sent = match app.request(&computer, channel, vec![arg]) {
                    Ok(sent) => sent,
                    Err(_) => return Ok(Err(rpc::not_sent())),
                };
                Ok(sent
                    .await
                    .unwrap_or_else(|_| Err(rpc::ended("session_ended")))
                    .map(|reply| desktop_value(&reply)))
            }))
            .await
    }
}

fn outdated(error: &Error) -> bool {
    error.kind == FailureKind::Refused && error.code == "remote_channel_unavailable"
}

fn read_problem(error: &Error) -> DecisionsProblem {
    match error.kind {
        _ if outdated(error) => DecisionsProblem::Outdated,
        FailureKind::Refused | FailureKind::Timeout => DecisionsProblem::Unavailable,
        _ => DecisionsProblem::Offline,
    }
}

fn listed(reply: &Dv) -> DecisionsOutcome {
    let problem = match reply.get("kind").as_str() {
        Some("ok") => match reply.get("decisions").elements() {
            Some(entries) => {
                let decisions: Vec<_> =
                    entries.iter().filter_map(|entry| decision(entry)).collect();
                return DecisionsOutcome::Listed {
                    unreadable: (entries.len() - decisions.len()) as u32,
                    decisions,
                };
            }
            None => DecisionsProblem::Unavailable,
        },
        Some("off") => DecisionsProblem::Off,
        _ => DecisionsProblem::Unavailable,
    };
    DecisionsOutcome::Problem { problem }
}

fn answered(reply: &Dv) -> DecisionAnswerOutcome {
    match reply.get("kind").as_str() {
        Some("ok") => match (
            decision(reply.get("decision")),
            delivery(reply.get("delivery")),
        ) {
            (Some(decision), Some(delivery)) => {
                DecisionAnswerOutcome::Answered { decision, delivery }
            }
            _ => DecisionAnswerOutcome::Unknown,
        },
        Some("refused") => match refusal(reply.get("reason")) {
            Some(reason) => DecisionAnswerOutcome::Refused {
                reason,
                decision: decision(reply.get("decision")),
            },
            None => DecisionAnswerOutcome::Unknown,
        },
        Some("off") => DecisionAnswerOutcome::Off,
        _ => DecisionAnswerOutcome::Unknown,
    }
}

fn refusal(value: &Dv) -> Option<DecisionRefusal> {
    Some(match value.as_str()? {
        "revision_conflict" => DecisionRefusal::Changed,
        "decision_not_found" => DecisionRefusal::NotFound,
        "not_open" => DecisionRefusal::NotOpen,
        "invalid_answer" => DecisionRefusal::InvalidAnswer,
        "request_key_reused" => DecisionRefusal::KeyReused,
        _ => return None,
    })
}

fn file(reply: &Dv) -> DecisionFileOutcome {
    let format = match reply.get("format").as_str() {
        Some("html") => Some(DecisionFileFormat::Html),
        Some("markdown") => Some(DecisionFileFormat::Markdown),
        Some("text") => Some(DecisionFileFormat::Text),
        _ => None,
    };
    if let (Some("ok"), Some(format), Some(content)) = (
        reply.get("kind").as_str(),
        format,
        reply.get("content").as_str(),
    ) {
        return DecisionFileOutcome::Document {
            format,
            content: content.to_owned(),
        };
    }
    DecisionFileOutcome::Problem {
        problem: match (reply.get("kind").as_str(), reply.get("reason").as_str()) {
            (Some("unreadable"), Some("not_found")) => DecisionFileProblem::NotFound,
            (Some("unreadable"), Some("too_large")) => DecisionFileProblem::TooLarge,
            (Some("unreadable"), Some("unsupported")) => DecisionFileProblem::Unsupported,
            _ => DecisionFileProblem::Unavailable,
        },
    }
}

fn text(map: &DvMap, key: &str) -> Option<String> {
    map.get(key).as_str().map(str::to_owned)
}

fn millis(value: &Dv) -> Option<i64> {
    Some(parse_datetime(value.as_str()?)?.div_euclid(1000))
}

fn count(value: &Dv) -> Option<u32> {
    match value {
        Dv::Int(n) => u32::try_from(*n).ok(),
        _ => None,
    }
}

fn delivery(value: &Dv) -> Option<DecisionDelivery> {
    Some(match value.as_str()? {
        "pending" => DecisionDelivery::Pending,
        "delivered" => DecisionDelivery::Delivered,
        "undeliverable" => DecisionDelivery::Undeliverable,
        _ => return None,
    })
}

fn all<T>(value: &Dv, read: impl Fn(&Dv) -> Option<T>) -> Option<Vec<T>> {
    value.elements()?.into_iter().map(read).collect()
}

fn decision(value: &Dv) -> Option<DecisionView> {
    let map = value.object();
    let content = map.get("content").object();
    let ticket = content.get("links").get("ticket").object();
    Some(DecisionView {
        decision_id: text(map, "decisionId")?,
        bot_id: text(map, "botId")?,
        state: match map.get("state").as_str()? {
            "open" => DecisionState::Open,
            "held" => DecisionState::Held,
            "answered" => DecisionState::Answered,
            "withdrawn" => DecisionState::Withdrawn,
            "replaced" => DecisionState::Replaced,
            _ => return None,
        },
        revision: count(map.get("revision"))?,
        title: text(content, "title")?,
        summary: text(content, "summary")?,
        blocks: text(content, "blocks")?,
        context: text(content, "context")?,
        recommendation: text(content, "recommendation")?,
        questions: all(content.get("questions"), question)?,
        artifacts: content
            .get("artifacts")
            .elements()
            .unwrap_or_default()
            .into_iter()
            .filter_map(artifact)
            .collect(),
        ticket: text(ticket, "url").map(|url| DecisionTicketView {
            url,
            label: text(ticket, "label"),
        }),
        opened_at_ms: millis(map.get("openedAt"))?,
        closed_at_ms: millis(map.get("closedAt")),
        snoozed_until_ms: millis(map.get("snoozedUntil")),
        replaced_by: text(map, "replacedBy"),
        withdraw_reason: text(map, "withdrawReason"),
        answers: all(map.get("answers"), entry)?,
        waited_ms: match map.get("waitedMs") {
            Dv::Int(n) => *n,
            _ => return None,
        },
    })
}

fn question(value: &Dv) -> Option<DecisionQuestionView> {
    let map = value.object();
    Some(DecisionQuestionView {
        question_id: text(map, "id")?,
        prompt: text(map, "prompt")?,
        options: all(map.get("options"), |option| {
            let map = option.object();
            Some(DecisionOptionView {
                option_id: text(map, "id")?,
                label: text(map, "label")?,
                detail: text(map, "detail"),
                recommended: map.get("recommended").is_true(),
            })
        })?,
    })
}

fn artifact(value: &Dv) -> Option<DecisionArtifactView> {
    let map = value.object();
    let label = text(map, "label");
    match map.get("kind").as_str()? {
        "file" => Some(DecisionArtifactView::File {
            path: text(map, "path")?,
            label,
        }),
        "pull_request" => Some(DecisionArtifactView::PullRequest {
            url: text(map, "url")?,
            label,
        }),
        _ => None,
    }
}

fn entry(value: &Dv) -> Option<DecisionAnswerEntryView> {
    let map = value.object();
    let answer = map.get("answer").object();
    let note = text(answer, "note");
    Some(DecisionAnswerEntryView {
        answer: match answer.get("kind").as_str()? {
            "approve_recommended" => DecisionAnswerView::ApproveRecommended { note },
            "approve_with_changes" => DecisionAnswerView::ApproveWithChanges {
                picks: all(answer.get("picks"), |pick| {
                    let map = pick.object();
                    Some(DecisionPickView {
                        question_id: text(map, "questionId")?,
                        option_id: text(map, "optionId")?,
                    })
                })?,
                note,
            },
            "hold" => DecisionAnswerView::Hold { note },
            "snooze" => DecisionAnswerView::Snooze {
                until_ms: millis(answer.get("until"))?,
                note,
            },
            _ => return None,
        },
        answered_at_ms: millis(map.get("answeredAt"))?,
        revision: count(map.get("revision"))?,
        delivery: delivery(map.get("delivery").get("state"))?,
    })
}

fn answer_value(answer: &DecisionAnswerView) -> Value {
    let (mut value, note) = match answer {
        DecisionAnswerView::ApproveRecommended { note } => {
            (json!({"kind": "approve_recommended"}), note)
        }
        DecisionAnswerView::ApproveWithChanges { picks, note } => (
            json!({
                "kind": "approve_with_changes",
                "picks": picks
                    .iter()
                    .map(|pick| json!({
                        "questionId": pick.question_id,
                        "optionId": pick.option_id,
                    }))
                    .collect::<Vec<_>>(),
            }),
            note,
        ),
        DecisionAnswerView::Hold { note } => (json!({"kind": "hold"}), note),
        DecisionAnswerView::Snooze { until_ms, note } => (
            json!({
                "kind": "snooze",
                "until": cc_domain::dart::iso8601(until_ms.saturating_mul(1000)),
            }),
            note,
        ),
    };
    if let Some(note) = note {
        value["note"] = json!(note);
    }
    value
}
