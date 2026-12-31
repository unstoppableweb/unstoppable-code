use cc_domain::feed::FeedText;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum CopyKey {
    ReconnectFirst,
    ReadFailed,
    InvalidMessage,
    HistoryChanged,
    CommandRefused,
    ToolError,
    AdditionalContent,
    ChatFallback,
    SendNotReady,
    SendTooLong,
    PreviousUnconfirmed,
    OpenOriginalToRetry,
    ChatChanged,
    ProviderSignInRequired,
    RefusedCheckDelivery,
    MayHaveReached,
    OriginalClosed,
    ChooseWorkspace,
    CouldNotCreate,
    FindNewChat,
    NewChat,
    FileNotStored,
}

pub(crate) fn text(key: CopyKey) -> &'static str {
    match key {
        CopyKey::ReconnectFirst => "Reconnect to your computer first.",
        CopyKey::ReadFailed => "Could not read the chat from your computer. Try again.",
        CopyKey::InvalidMessage => "The peer sent an invalid message.",
        CopyKey::HistoryChanged => "The history changed. Load older messages again.",
        CopyKey::CommandRefused => {
            "The computer could not complete this action. Refresh and try again."
        }
        CopyKey::ToolError => "Error",
        CopyKey::AdditionalContent => "Additional content is available on your computer.",
        CopyKey::ChatFallback => "Chat",
        CopyKey::SendNotReady => "Wait for this chat to be ready.",
        CopyKey::SendTooLong => "Enter a message shorter than 32,000 characters.",
        CopyKey::PreviousUnconfirmed => "Check the previous message before sending another.",
        CopyKey::OpenOriginalToRetry => "Open the original chat to retry this message.",
        CopyKey::ChatChanged => {
            "This chat is no longer open. Try again to send your message to it."
        }
        CopyKey::ProviderSignInRequired => {
            "Sign in to the required provider on your computer, then try again."
        }
        CopyKey::RefusedCheckDelivery => "{reason} Check delivery before retrying this message.",
        CopyKey::MayHaveReached => {
            "The message may have reached your computer. Check delivery or retry the same message."
        }
        CopyKey::OriginalClosed => "The original chat is closed. Your draft is kept.",
        CopyKey::ChooseWorkspace => "Choose an available workspace first.",
        CopyKey::CouldNotCreate => "The computer could not create this chat.",
        CopyKey::FindNewChat => "Reconnect and refresh the chat list to find the new chat.",
        CopyKey::NewChat => "New chat",
        CopyKey::FileNotStored => "Your computer did not store the file.",
    }
}

pub(crate) fn render(key: CopyKey, reason: &str) -> String {
    text(key).replace("{reason}", reason)
}

pub(crate) fn feed_text() -> FeedText {
    FeedText {
        additional: text(CopyKey::AdditionalContent).into(),
    }
}
