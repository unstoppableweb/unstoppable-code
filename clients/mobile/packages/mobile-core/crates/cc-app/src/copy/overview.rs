use cc_protocol::desktop::Fallbacks;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum CopyKey {
    ReadFailed,
}

pub(crate) fn text(key: CopyKey) -> &'static str {
    match key {
        CopyKey::ReadFailed => "Could not read your computer. Try again.",
    }
}

pub(crate) fn fallbacks() -> Fallbacks {
    Fallbacks {
        worktree: "Worktree".into(),
        chat: "Chat".into(),
        untitled_chat: "Untitled chat".into(),
        detached: "Detached worktree".into(),
    }
}
