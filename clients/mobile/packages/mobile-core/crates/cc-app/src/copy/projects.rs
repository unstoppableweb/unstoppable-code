#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum CopyKey {
    ConnectFirst,
    Unsupported,
    Unreachable,
    NoDestination,
    CloneFailed,
    WaitForClone,
    Unconfirmed,
    ConnectionChanged,
    NotSent,
    Repository,
}

pub(crate) fn text(key: CopyKey) -> &'static str {
    match key {
        CopyKey::ConnectFirst => "Connect to your computer first.",
        CopyKey::Unsupported => "This computer doesn't support adding projects from your phone.",
        CopyKey::Unreachable => "Couldn't reach your computer. Try again.",
        CopyKey::NoDestination => "Your computer didn't provide a folder for new projects.",
        CopyKey::CloneFailed => {
            "Failed to clone the repository. Check the URL and access, then try again."
        }
        CopyKey::WaitForClone => "Wait for the current clone to finish.",
        CopyKey::Unconfirmed => {
            "Your computer hasn't confirmed the last clone yet. Check Projects on your computer."
        }
        CopyKey::ConnectionChanged => "The computer connection changed. Try again.",
        CopyKey::NotSent => "Couldn't send the request to your computer. Try again.",
        CopyKey::Repository => "repository",
    }
}
