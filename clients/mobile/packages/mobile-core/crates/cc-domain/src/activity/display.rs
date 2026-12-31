use super::{Check, MergeQueue, MergeQueuePhase, PrStatus};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CheckState {
    Queued,
    Running,
    Succeeded,
    Failed,
    Canceled,
    TimedOut,
    Skipped,
    ActionRequired,
    Neutral,
    Pending,
}

pub fn check_state(check: &Check) -> CheckState {
    match check.execution_state.as_deref() {
        Some("queued") => CheckState::Queued,
        Some("running") => CheckState::Running,
        Some("success") => CheckState::Succeeded,
        Some("failure") => CheckState::Failed,
        Some("cancelled") => CheckState::Canceled,
        Some("timed_out") => CheckState::TimedOut,
        Some("skipped") => CheckState::Skipped,
        Some("action_required") => CheckState::ActionRequired,
        Some("neutral") => CheckState::Neutral,
        None => match check.status.as_deref() {
            Some("success") => CheckState::Succeeded,
            Some("failure") => CheckState::Failed,
            Some("pending") => CheckState::Pending,
            _ => CheckState::Neutral,
        },
        Some(_) => CheckState::Neutral,
    }
}

pub fn checks_passed(checks: &[Check]) -> usize {
    checks
        .iter()
        .filter(|c| check_state(c) == CheckState::Succeeded)
        .count()
}

pub fn checks_expanded_by_default(check_status: Option<&str>) -> bool {
    matches!(check_status, Some("failing" | "pending"))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MergeQueuePhaseKey {
    Queued,
    AwaitingChecks,
    Mergeable,
    Locked,
    Unmergeable,
}

impl MergeQueuePhaseKey {
    pub fn of(phase: Option<MergeQueuePhase>) -> Option<Self> {
        Some(match phase? {
            MergeQueuePhase::Queued => Self::Queued,
            MergeQueuePhase::AwaitingChecks => Self::AwaitingChecks,
            MergeQueuePhase::Mergeable => Self::Mergeable,
            MergeQueuePhase::Locked => Self::Locked,
            MergeQueuePhase::Unmergeable => Self::Unmergeable,
            MergeQueuePhase::Unknown => return None,
        })
    }
}

fn same_pr(pr: &PrStatus, candidate: &PrStatus) -> bool {
    match pr.url.as_deref() {
        Some(url) if !url.is_empty() => candidate.url.as_deref() == Some(url),
        _ => pr.number.is_some() && candidate.number == pr.number,
    }
}

pub fn merge_queue_for_action_pr<'a>(
    pr: &PrStatus,
    row: impl IntoIterator<Item = &'a PrStatus>,
) -> Option<MergeQueue> {
    if pr.state != "open" {
        return None;
    }
    let found = row.into_iter().find(|r| same_pr(pr, r))?;
    if found.in_merge_queue() {
        found.merge_queue.clone()
    } else {
        None
    }
}
