#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum CopyKey {
    Workspace,
    EntryFallback,
    LoadFailed,
    CreateFailed,
    NoLongerWaiting,
    AnswerFirst,
}

pub(crate) fn text(key: CopyKey) -> &'static str {
    match key {
        CopyKey::Workspace => "Orchestrator",
        CopyKey::EntryFallback => "New chat",
        CopyKey::LoadFailed => "Couldn't load this task.",
        CopyKey::CreateFailed => "Couldn't create this chat.",
        CopyKey::NoLongerWaiting => "This question is no longer waiting for an answer.",
        CopyKey::AnswerFirst => "Answer the question before continuing.",
    }
}
