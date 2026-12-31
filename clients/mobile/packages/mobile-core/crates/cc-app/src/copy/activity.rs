pub(crate) use super::render;
use cc_domain::activity::{CheckState, Fallbacks, MergeQueuePhaseKey};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum CopyKey {
    TodosLoading,
    TodosOutdated,
    FilesFailed,
    ActivityFailed,
    ReadOutdated,
    ReadFailed,
    ScriptsFailed,
    UntitledPlan,
    HookFallback,
    WorkspaceRoot,
    RepositoryFallback,
    ConnectFirst,
    ConnectionChanged,
    RefreshHooks,
    HooksFailed,
    HookChangeFailed,
    WorktreeGone,
    InvalidMessage,
    PrsFailed,
    SelectRepository,
    PrActionRunning,
    InvalidPrState,
    DiffReconnect,
    BinaryDiffers,
    DiffTooLarge,
    DiffFailed,
    DiffStale,
    DiffPartial,
    DiffLeftBranch,
    DiffCommitted,
    ChecksHeader,
    CheckSemantics,
    CheckOpensInBrowser,
    QueueBadge,
    QueueBadgePosition,
    QueueSemantics,
    QueueSemanticsPosition,
    QueueSemanticsPhase,
    QueueDetailPosition,
}

pub(crate) fn text(key: CopyKey) -> &'static str {
    match key {
        CopyKey::TodosLoading => "Todos are loading…",
        CopyKey::TodosOutdated => "Update your computer to load todos.",
        CopyKey::FilesFailed => "Could not load changed files. Refresh to retry.",
        CopyKey::ActivityFailed => "Could not read activity from this computer. Refresh to retry.",
        CopyKey::ReadOutdated => "Update your computer to load {label}.",
        CopyKey::ReadFailed => "Could not load {label}. Refresh to retry.",
        CopyKey::ScriptsFailed => "Could not load configured scripts. Refresh to retry.",
        CopyKey::UntitledPlan => "Untitled plan",
        CopyKey::HookFallback => "Hook",
        CopyKey::WorkspaceRoot => "Workspace root",
        CopyKey::RepositoryFallback => "Repository",
        CopyKey::ConnectFirst => "Connect to a computer first.",
        CopyKey::ConnectionChanged => "The computer connection changed. Refresh to retry.",
        CopyKey::RefreshHooks => "Refresh hooks before changing this hook.",
        CopyKey::HooksFailed => "Could not load configured hooks. Refresh to retry.",
        CopyKey::HookChangeFailed => "Could not change this hook. Refresh to check its state.",
        CopyKey::WorktreeGone => "This worktree is no longer available.",
        CopyKey::InvalidMessage => "The peer sent an invalid message.",
        CopyKey::PrsFailed => "Could not load pull requests. Refresh to retry.",
        CopyKey::SelectRepository => "Refresh and select one repository before continuing.",
        CopyKey::PrActionRunning => "A PR action is already running.",
        CopyKey::InvalidPrState => "The computer sent invalid pull request state.",
        CopyKey::DiffReconnect => "Reconnect to your computer to update this diff.",
        CopyKey::BinaryDiffers => "Binary files differ",
        CopyKey::DiffTooLarge => {
            "This diff is too large to compare on this device. Open it on your computer."
        }
        CopyKey::DiffFailed => "Could not load the diff.",
        CopyKey::DiffStale => "Showing the previously loaded diff.",
        CopyKey::DiffPartial => {
            "The computer returned a partial diff. Open it on your computer to see all changes."
        }
        CopyKey::DiffLeftBranch => "These changes are no longer on this branch.",
        CopyKey::DiffCommitted => "These changes were committed or discarded on your computer.",
        CopyKey::ChecksHeader => "Checks ({passed}/{total} passed)",
        CopyKey::CheckSemantics => "{name}, {state}",
        CopyKey::CheckOpensInBrowser => "{label}, opens in browser",
        CopyKey::QueueBadge => "Queued",
        CopyKey::QueueBadgePosition => "Queued #{position}",
        CopyKey::QueueSemantics => "In merge queue",
        CopyKey::QueueSemanticsPosition => "In merge queue, position {position}",
        CopyKey::QueueSemanticsPhase => "{position}. {phase}",
        CopyKey::QueueDetailPosition => "Position #{position}",
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ReadLabel {
    ChangedFiles,
    Summary,
    Plans,
    ScriptRuns,
    HookRuns,
}

fn read_label(label: ReadLabel) -> &'static str {
    match label {
        ReadLabel::ChangedFiles => "changed files",
        ReadLabel::Summary => "summary",
        ReadLabel::Plans => "plans",
        ReadLabel::ScriptRuns => "script runs",
        ReadLabel::HookRuns => "hook runs",
    }
}

pub(crate) fn read_error(label: ReadLabel, outdated: bool) -> String {
    let key = if outdated {
        CopyKey::ReadOutdated
    } else {
        CopyKey::ReadFailed
    };
    render(text(key), &[("label", read_label(label))])
}

pub(crate) fn fallbacks() -> Fallbacks {
    Fallbacks {
        untitled_plan: text(CopyKey::UntitledPlan).into(),
        hook: text(CopyKey::HookFallback).into(),
        workspace_root: text(CopyKey::WorkspaceRoot).into(),
        repository: text(CopyKey::RepositoryFallback).into(),
    }
}

pub(crate) fn check_state(state: CheckState) -> &'static str {
    match state {
        CheckState::Queued => "Queued",
        CheckState::Running => "Running",
        CheckState::Succeeded => "Succeeded",
        CheckState::Failed => "Failed",
        CheckState::Canceled => "Canceled",
        CheckState::TimedOut => "Timed out",
        CheckState::Skipped => "Skipped",
        CheckState::ActionRequired => "Action required",
        CheckState::Neutral => "Neutral",
        CheckState::Pending => "Pending",
    }
}

pub(crate) fn queue_phase(key: MergeQueuePhaseKey) -> &'static str {
    match key {
        MergeQueuePhaseKey::Queued => "Waiting in queue",
        MergeQueuePhaseKey::AwaitingChecks => "Awaiting queue checks",
        MergeQueuePhaseKey::Mergeable => "Queue checks passed",
        MergeQueuePhaseKey::Locked => "Locked for merge",
        MergeQueuePhaseKey::Unmergeable => "Can't merge from queue",
    }
}
