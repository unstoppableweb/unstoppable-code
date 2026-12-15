//! Golden: Computer Connect Recents (Rust).
//!
//! The phone's Recent list from the desktop's replies: a
//! `desktop:session-snapshot` with chat summaries, and `chat-search:catalog`.
//! The snapshot carries worktree and Cowork chats; the Orchestrator's chats
//! come only from the catalog, one row per Work Entry with its latest chat.
//! Every row says which kind it is. A chat with an unanswered question or a
//! tool call waiting for approval needs the person, and those rows sort
//! first, then the rest by activity, newest first, with unknown dates last
//! and a cap per computer. Unread and running chats are not pinned (the
//! overview's attention rule pins decisions only). A break hides a kind of
//! chat from Recent or buries a chat that is waiting on the person.
//!
//! Home's composer opens the Orchestrator's Primary chat: the ID a phone's
//! `bots:list` names, while `chat:get-state` in `(app-advisor, home)` still
//! holds that tab open. A break sends every Home message to a new chat.
use cc_domain::overview::{
    Owner, RecentAttention, RecentChat, RecentKind, RecentOrderKey, interleave_recents,
    orchestrator_recents, recent_chats,
};
use cc_protocol::desktop::{self, Fallbacks};
use serde_json::{Value, json};

const ORCHESTRATOR: &str = "app-advisor";

fn fallbacks() -> Fallbacks {
    Fallbacks {
        worktree: "Worktree".into(),
        chat: "Chat".into(),
        untitled_chat: "Untitled chat".into(),
        detached: "Detached worktree".into(),
    }
}

/// A Personal code project with one worktree and a Cowork project.
fn snapshot() -> Value {
    json!({
        "workspaces": [
            {"localId": "canopy", "owner": null, "type": "single-repo"},
            {"localId": "ops", "owner": null, "type": "cowork"}
        ],
        "worktrees": [
            {"localId": "wt", "workspaceLocalId": "canopy", "branch": "qrtp/recent",
             "label": "Recent list"}
        ],
        "chatSummaries": [
            {"chatId": "fresh", "scope": "worktree", "title": "Newest",
             "workspaceLocalId": "canopy", "worktreeLocalId": "wt",
             "lastMessageAt": "2026-12-12T10:00:00.000Z", "hasUnread": true},
            {"chatId": "approve", "scope": "worktree", "title": "Waiting on approval",
             "workspaceLocalId": "canopy", "worktreeLocalId": "wt",
             "lastMessageAt": "2026-12-12T08:00:00.000Z", "awaitingApproval": true},
            {"chatId": "ask", "scope": "worktree", "title": "Asking",
             "workspaceLocalId": "canopy", "worktreeLocalId": "wt",
             "lastMessageAt": "2026-12-12T07:00:00.000Z",
             "pendingQuestions": [{"requestId": "q", "questions": [], "answered": false}]},
            {"chatId": "answered", "scope": "worktree", "title": "Answered",
             "workspaceLocalId": "canopy", "worktreeLocalId": "wt",
             "lastMessageAt": "2026-12-12T06:00:00.000Z",
             "pendingQuestions": [{"requestId": "q", "questions": [], "answered": true}],
             "awaitingApproval": false}
        ],
        "standaloneChats": [
            {"localId": "triage", "projectLocalId": "ops", "workEntryId": "entry",
             "workEntryTitle": "Feedback triage", "lastMessageAt": "2026-12-12T09:00:00.000Z"},
            {"localId": "gate", "projectLocalId": "ops", "workEntryId": "gate-entry",
             "title": "Gate", "lastMessageAt": "2026-12-12T05:00:00.000Z",
             "awaitingApproval": true}
        ]
    })
}

/// The search catalog: two Orchestrator Work Entries (one with two chats),
/// an archived Orchestrator chat, and a worktree chat.
fn catalog() -> Value {
    json!({"entries": [
        {"projectId": ORCHESTRATOR, "worktreeId": "w1", "chatId": "a", "source": "live",
         "documentKind": "chat", "title": "Find agent-ready tasks", "updatedAt": 1_797_000_000_000_i64,
         "messageCount": 4},
        {"projectId": ORCHESTRATOR, "worktreeId": "w1", "chatId": "b", "source": "live",
         "documentKind": "chat", "title": "Follow-up", "updatedAt": 1_797_000_500_000_i64,
         "messageCount": 2},
        {"projectId": ORCHESTRATOR, "worktreeId": "w2", "chatId": "c", "source": "live",
         "title": "Weekly update", "messageCount": 1},
        {"projectId": ORCHESTRATOR, "worktreeId": "w3", "chatId": "d", "source": "live",
         "title": "Gone", "updatedAt": 1_797_000_900_000_i64, "archivedAt": 1_797_000_900_000_i64,
         "messageCount": 1},
        {"projectId": "canopy", "worktreeId": "wt", "chatId": "fresh", "source": "live",
         "title": "Newest", "updatedAt": 1_797_000_100_000_i64, "messageCount": 9}
    ]})
}

fn rows() -> Vec<RecentChat> {
    let snapshot = desktop::recent_snapshot(&snapshot(), &fallbacks()).unwrap();
    recent_chats(&Owner::Personal, Some(&snapshot), &[], &[])
}

fn row<'a>(rows: &'a [RecentChat], id: &str) -> &'a RecentChat {
    rows.iter().find(|r| r.chat.id == id).unwrap()
}

#[test]
fn snapshot_rows_carry_their_kind() {
    let rows = rows();
    let fresh = row(&rows, "fresh");
    assert_eq!(fresh.kind, RecentKind::Worktree);
    assert_eq!(fresh.worktree_name.as_deref(), Some("Recent list"));
    let triage = row(&rows, "triage");
    assert_eq!(triage.kind, RecentKind::Cowork);
    assert_eq!(triage.worktree_name, None);
    assert_eq!(triage.chat.title, "Feedback triage");
    assert_eq!(triage.chat.worktree_id, "entry");
}

#[test]
fn questions_and_approvals_need_you() {
    let rows = rows();
    let attention = |id| row(&rows, id).attention;
    assert_eq!(attention("approve"), RecentAttention::AwaitingAnswer);
    assert_eq!(attention("ask"), RecentAttention::AwaitingAnswer);
    assert_eq!(attention("gate"), RecentAttention::AwaitingAnswer);
    assert_eq!(attention("fresh"), RecentAttention::Unread);
    assert_eq!(attention("answered"), RecentAttention::None);
    assert_eq!(attention("triage"), RecentAttention::None);
}

#[test]
fn orchestrator_rows_come_from_the_catalog() {
    let reply = json!({"projects": []});
    let catalog = desktop::catalog(&catalog(), &reply, &fallbacks()).unwrap();
    let rows = orchestrator_recents(&catalog, ORCHESTRATOR);
    let summary: Vec<_> = rows
        .iter()
        .map(|r| {
            (
                r.kind,
                r.chat.worktree_id.as_str(),
                r.chat.id.as_str(),
                r.chat.title.as_str(),
                r.activity_at_ms,
                r.attention,
                r.worktree_name.as_deref(),
            )
        })
        .collect();
    assert_eq!(
        summary,
        [
            (
                RecentKind::Orchestrator,
                "w1",
                "b",
                "Follow-up",
                Some(1_797_000_500_000),
                RecentAttention::None,
                None
            ),
            (
                RecentKind::Orchestrator,
                "w2",
                "c",
                "Weekly update",
                None,
                RecentAttention::None,
                None
            ),
        ]
    );
}

fn key(at: Option<i64>, needs_you: bool) -> RecentOrderKey {
    RecentOrderKey {
        activity_at_ms: at,
        needs_you,
    }
}

#[test]
fn rows_that_need_you_come_first() {
    let rows = rows();
    let keys = rows
        .iter()
        .map(|r| {
            key(
                r.activity_at_ms,
                r.attention == RecentAttention::AwaitingAnswer,
            )
        })
        .collect();
    let order: Vec<_> = interleave_recents(vec![keys], 30)
        .into_iter()
        .map(|index| rows[index].chat.id.as_str())
        .collect();
    assert_eq!(
        order,
        ["approve", "ask", "gate", "fresh", "triage", "answered"]
    );
}

#[test]
fn ordering_across_computers_keeps_the_cap() {
    // Computer A: an old chat that needs you, then two newer ones; B: one
    // newest chat and one with no date.
    let a = vec![
        key(Some(1), true),
        key(Some(30), false),
        key(Some(20), false),
    ];
    let b = vec![key(Some(40), false), key(None, false)];
    assert_eq!(
        interleave_recents(vec![a.clone(), b.clone()], 30),
        [0, 3, 1, 2, 4]
    );
    // A cap of two per computer keeps the row that needs you and A's newest.
    assert_eq!(interleave_recents(vec![a, b], 2), [0, 3, 1, 4]);
}

#[test]
fn home_opens_the_orchestrator_primary() {
    // A phone's `bots:list`: the Orchestrator alone, null while Bots is off.
    let named = json!({"bots": [{"botId": "app_advisor", "primaryChatId": "p1"}]});
    assert_eq!(
        desktop::orchestrator_primary_chat_id(&named).unwrap(),
        Some("p1".into())
    );
    let off = json!({"bots": [{"botId": "app_advisor", "primaryChatId": null}]});
    assert_eq!(desktop::orchestrator_primary_chat_id(&off).unwrap(), None);
    assert!(desktop::orchestrator_primary_chat_id(&json!({})).is_err());

    // The Primary, not the scope's active tab; never an archived one.
    let home = json!({"tabsFile": {"activeTabId": "beside", "tabs": [
        {"id": "beside", "title": "Beside"},
        {"id": "p1", "title": "Orchestrator", "role": "primary"},
        {"id": "old", "title": "Old", "archivedAt": 5}
    ]}});
    assert_eq!(
        desktop::open_tab(&home, "p1", &fallbacks()).unwrap(),
        Some(("p1".into(), "Orchestrator".into()))
    );
    assert_eq!(desktop::open_tab(&home, "old", &fallbacks()).unwrap(), None);
    assert_eq!(
        desktop::open_tab(&home, "gone", &fallbacks()).unwrap(),
        None
    );
}
