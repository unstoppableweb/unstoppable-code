#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum CopyKey {
    OptionsFailed,
    ChoicesNotSaved,
    DraftNotSaved,
    OutsideContext,
    OpenFailed,
    ProjectsChangedCheck,
    ProjectsChangedChoose,
    CheckDelivery,
    PrepareFailed,
    CreatedUnavailable,
    ModelGone,
    StillSettingUp,
    CreationNotConfirmed,
    ChatNotOpen,
    SendFailed,
    AttachFailed,
    TryAgain,
    CreatingWorktree,
    SettingUpWorktree,
}

pub(crate) fn text(key: CopyKey) -> &'static str {
    match key {
        CopyKey::OptionsFailed => "Couldn't load chat options.",
        CopyKey::ChoicesNotSaved => "Selections could not be saved. They will reset next time.",
        CopyKey::DraftNotSaved => {
            "The draft could not be saved. It may not survive an app restart."
        }
        CopyKey::OutsideContext => "This chat is not available in the selected account context.",
        CopyKey::OpenFailed => "Could not open the chat. Check the account context and try again.",
        CopyKey::ProjectsChangedCheck => "Projects changed. Return home to check the created chat.",
        CopyKey::ProjectsChangedChoose => {
            "Projects changed. Return home and choose the destination again."
        }
        CopyKey::CheckDelivery => {
            "Check delivery of the previous message before starting another chat."
        }
        CopyKey::PrepareFailed => "Could not prepare the chat. Try again.",
        CopyKey::CreatedUnavailable => {
            "Could not load the created task. Refresh to try opening it again."
        }
        CopyKey::ModelGone => {
            "This model is no longer available. Return home and choose another model."
        }
        CopyKey::StillSettingUp => {
            "Still setting up on your computer. Try again to check the same task."
        }
        CopyKey::CreationNotConfirmed => {
            "Creation was not confirmed. Check your computer before starting another task."
        }
        CopyKey::ChatNotOpen => {
            "This chat is no longer open. Try again to send your message to it."
        }
        CopyKey::SendFailed => "Could not send the message. Check delivery before retrying.",
        CopyKey::AttachFailed => "Could not attach {filename}. {reason}",
        CopyKey::TryAgain => "Try again.",
        CopyKey::CreatingWorktree => "Creating worktree…",
        CopyKey::SettingUpWorktree => "Setting up worktree…",
    }
}
