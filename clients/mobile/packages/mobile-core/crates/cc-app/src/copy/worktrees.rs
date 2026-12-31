#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum CopyKey {
    ConnectFirst,
    CreationNotConfirmed,
    AlreadyCreating,
    ProjectGone,
    ChooseCodeProject,
    ConnectionChanged,
    SetupNeedsAttention,
    SetupFailed,
    ReconnectToCheck,
    NewTask,
    WorktreeGone,
    ArchiveFailed,
    InvalidMessage,
}

pub(crate) fn text(key: CopyKey) -> &'static str {
    match key {
        CopyKey::ConnectFirst => "Connect to a computer first.",
        CopyKey::CreationNotConfirmed => {
            "Creation was not confirmed. Check your computer before starting another task."
        }
        CopyKey::AlreadyCreating => "A task is already being created in this project.",
        CopyKey::ProjectGone => "This project is no longer available.",
        CopyKey::ChooseCodeProject => "Choose a code project to create a worktree.",
        CopyKey::ConnectionChanged => "The computer connection changed. Refresh before continuing.",
        CopyKey::SetupNeedsAttention => "Worktree setup needs attention on your computer.",
        CopyKey::SetupFailed => "Worktree setup failed. Check your computer before retrying.",
        CopyKey::ReconnectToCheck => "Reconnect to check the created worktree.",
        CopyKey::NewTask => "New task",
        CopyKey::WorktreeGone => "This worktree is no longer available.",
        CopyKey::ArchiveFailed => "Your computer could not archive the worktree.",
        CopyKey::InvalidMessage => "The peer sent an invalid message.",
    }
}
