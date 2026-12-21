//! Golden: Computer Connect desktop worktree rows (Rust).
//!
//! `projects:load` worktree rows as both released desktop shapes send them:
//! remote protocol 29 lists `uuid` and `displayName` with no `id`; an older
//! desktop lists only `id`, the worktree's name. The phone builds its
//! project roster from either, joins the session projection and pipeline
//! executions by the worktree's ID, and addresses the desktop as it expects:
//! names to avoid on create, IDs in archive's remaining order. A protocol-29
//! row once failed the whole roster with "The peer sent an invalid message."
//!
//! A row the phone cannot read, or one without a usable ID, is left out
//! and reported; the rest of the roster still loads. A reply that cannot
//! be read from a desktop newer than the core was checked against asks the
//! person to update the phone's app; from any other desktop it says the
//! reply was unreadable. The checked version follows the desktop's
//! recorded remote-control contract, so a desktop protocol bump fails here
//! until the mobile core is checked against it.
//!
//! A Cowork project's Chats rows are its `work-entries:list` Work Entries as
//! the desktop sidebar lists them: one row per entry with its title, never a
//! never-sent empty entry, pinned ones first, then the list's (manual) order,
//! or newest first by parsed time when `projects:load` names the project's
//! `itemSortMode` `last-updated`; an entry without a time keeps its slot,
//! and a row the phone cannot read is left out.
use cc_domain::{activity, worktrees};
use cc_protocol::desktop::{self, Fallbacks, SkippedRow, Unreadable};
use cc_protocol::dto::desktop_value;
use cc_protocol::rpc::{ReplyFailure, TESTED_PROTOCOL};
use serde_json::{Value, json};
use std::collections::HashMap;

const SPIDER: &str = "0c95037c-8aa2-4f65-b2b9-6f91444cd6de";
const WASP: &str = "7a3e1f20-1111-4222-8333-944455556666";

fn fallbacks() -> Fallbacks {
    Fallbacks {
        worktree: "Worktree".into(),
        chat: "Chat".into(),
        untitled_chat: "Untitled chat".into(),
        detached: "Detached worktree".into(),
    }
}

/// A protocol-29 desktop's reply: two worktrees with no `id`.
fn protocol_29() -> Value {
    json!({"items": [{
        "id": "canopy",
        "name": "canopy",
        "type": "single-repo",
        "repoPath": "/repos/canopy",
        "worktrees": [
            {"uuid": SPIDER, "displayName": "spider", "branchName": "fix/roster",
             "createdAt": "2026-12-02T04:11:19.811Z", "setupPhase": "git-ready",
             "seenPipelineExecutionIds": ["run-seen"]},
            {"uuid": WASP, "displayName": "wasp", "branchName": "feat/other",
             "createdAt": "2026-12-01T00:00:00.000Z", "setupPhase": "git-pending"}
        ]
    }]})
}

/// An older desktop's reply: the same worktrees addressed by name.
fn older() -> Value {
    json!({"items": [{
        "id": "canopy",
        "name": "canopy",
        "type": "single-repo",
        "repoPath": "/repos/canopy",
        "worktrees": [
            {"id": "spider", "branchName": "fix/roster",
             "createdAt": "2026-12-02T04:11:19.811Z", "setupPhase": "git-ready",
             "seenPipelineExecutionIds": ["run-seen"]},
            {"id": "wasp", "branchName": "feat/other",
             "createdAt": "2026-12-01T00:00:00.000Z", "setupPhase": "git-pending"}
        ]
    }]})
}

/// Each row's id, name and pipeline status. Both worktrees have a failed
/// run; only the first worktree has seen its run.
fn roster(reply: &Value, first: &str, second: &str) -> Vec<(String, String, Option<String>)> {
    let snapshot = json!({"worktrees": [
        {"workspaceLocalId": "canopy", "localId": first, "label": "Roster fix"}
    ]});
    let executions = json!({"success": true, "data": [
        {"project_id": "canopy", "worktree_id": first, "id": "run-seen", "status": "failure"},
        {"project_id": "canopy", "worktree_id": second, "id": "run-new", "status": "failure"}
    ]});
    desktop::inventory(
        reply,
        Some(&snapshot),
        Some(&executions),
        &HashMap::new(),
        1,
        &fallbacks(),
    )
    .expect("the roster reads")
    .worktrees
    .into_iter()
    .map(|w| (w.id, w.name, w.pipeline_status))
    .collect()
}

#[test]
fn the_roster_reads_both_desktop_row_shapes() {
    let unseen = Some("unseen-failure".to_owned());
    assert_eq!(
        roster(&protocol_29(), SPIDER, WASP),
        vec![
            (SPIDER.to_owned(), "Roster fix".to_owned(), None),
            (WASP.to_owned(), "feat/other".to_owned(), unseen.clone()),
        ]
    );
    assert_eq!(
        roster(&older(), "spider", "wasp"),
        vec![
            ("spider".to_owned(), "Roster fix".to_owned(), None),
            ("wasp".to_owned(), "feat/other".to_owned(), unseen),
        ]
    );
}

#[test]
fn worktree_requests_address_the_desktop_as_it_expects() {
    for (reply, spider, wasp) in [(protocol_29(), SPIDER, WASP), (older(), "spider", "wasp")] {
        let reply = desktop_value(&reply);
        let project = worktrees::live_project(&reply, "canopy").expect("listed");
        // The desktop avoids these names when it names a new worktree.
        let create = worktrees::create_request(project).expect("create request");
        assert_eq!(create.existing, vec!["spider", "wasp"]);
        assert!(worktrees::readiness(project, spider).expect("reads").ready);
        assert!(!worktrees::readiness(project, wasp).expect("reads").ready);
        // `remainingWorktreeOrder` is keyed by the worktree's ID.
        let archive = worktrees::archive_request(&reply, "canopy", spider).expect("archive");
        assert_eq!(archive.remaining, vec![wasp]);
        assert_eq!(
            archive.created_at.as_deref(),
            Some("2026-12-02T04:11:19.811Z")
        );
        assert!(activity::find_workspace(&reply, "canopy", wasp).is_ok());
    }
}

#[test]
fn an_unreadable_row_is_left_out_and_the_roster_still_loads() {
    let mut reply = protocol_29();
    let rows = reply["items"][0]["worktrees"]
        .as_array_mut()
        .expect("worktrees");
    // No usable ID: never listed under a guessed one.
    rows.insert(0, json!({"uuid": 42, "branchName": "fix/bad-id"}));
    rows.insert(
        1,
        json!({"displayName": "no-id", "branchName": "fix/no-id"}),
    );
    // Not a row, and rows whose fields have the wrong types.
    rows.insert(2, json!("not a row"));
    rows.insert(3, json!({"uuid": "c1", "status": 5}));
    rows.insert(4, json!({"uuid": "c2", "seenPipelineExecutionIds": "run"}));
    // A skipped row with a listed row's ID: its seen runs stay its own.
    rows.push(json!({"uuid": WASP, "status": 5, "seenPipelineExecutionIds": ["run-new"]}));
    let executions = json!({"success": true, "data": [
        {"project_id": "canopy", "worktree_id": WASP, "id": "run-new", "status": "failure"}
    ]});
    let read = desktop::inventory(
        &reply,
        None,
        Some(&executions),
        &HashMap::new(),
        1,
        &fallbacks(),
    )
    .expect("the roster reads");
    let ids: Vec<_> = read
        .worktrees
        .iter()
        .map(|w| (w.id.as_str(), w.pipeline_status.as_deref()))
        .collect();
    assert_eq!(ids, vec![(SPIDER, None), (WASP, Some("unseen-failure"))]);
    let skipped = |index, error| SkippedRow {
        project_id: "canopy".into(),
        index,
        error,
    };
    assert_eq!(
        read.skipped,
        vec![
            skipped(0, Unreadable::Invalid),
            skipped(1, Unreadable::Invalid),
            skipped(2, Unreadable::Invalid),
            skipped(3, Unreadable::Unexpected),
            skipped(4, Unreadable::Unexpected),
            skipped(7, Unreadable::Unexpected),
        ]
    );
    // The project itself still has to be readable.
    let broken = json!({"items": [{"id": "canopy", "worktrees": []}]});
    let error = desktop::inventory(&broken, None, None, &HashMap::new(), 1, &fallbacks())
        .expect_err("a project without a name");
    assert_eq!(
        (error.channel, error.error),
        ("projects:load", Unreadable::Invalid)
    );
}

#[test]
fn an_unreadable_reply_asks_for_a_phone_update_only_from_a_newer_desktop() {
    let update = "Couldn't read this computer. Its desktop app is newer than this phone's app, so update the app on your phone.";
    for error in [Unreadable::Invalid, Unreadable::Unexpected] {
        let newer = ReplyFailure::of(error, Some(TESTED_PROTOCOL + 1));
        assert_eq!(
            (newer.code(), newer.message()),
            ("incompatible_reply", update)
        );
        for version in [Some(TESTED_PROTOCOL), Some(29), None] {
            let failure = ReplyFailure::of(error, version);
            assert_ne!(failure.code(), "incompatible_reply");
            assert_eq!(
                failure.message(),
                "Couldn't read this computer's reply. If this keeps happening, send feedback from Settings."
            );
        }
    }
    assert_eq!(
        ReplyFailure::of(Unreadable::Invalid, Some(TESTED_PROTOCOL)).code(),
        "invalid_message"
    );
    assert_eq!(
        ReplyFailure::of(Unreadable::Unexpected, Some(TESTED_PROTOCOL)).code(),
        "unreadable"
    );
    // The catalog's failure names the channel whose reply it could not read.
    let entries = json!({"entries": []});
    let projects = json!({"projects": []});
    let broken = json!({"projects": "not a list"});
    assert!(desktop::catalog(&entries, &projects, &fallbacks()).is_ok());
    let error = desktop::catalog(&entries, &broken, &fallbacks()).expect_err("broken");
    assert_eq!(error.channel, "chat-project:list");
    let error = desktop::catalog(&broken, &projects, &fallbacks()).expect_err("broken");
    assert_eq!(error.channel, "chat-search:catalog");
}

/// The desktop's recorded remote-control contract, which its lint keeps
/// equal to `REMOTE_PROTOCOL_VERSION`. Read when the test runs, so a
/// checkout without it fails this test alone.
const DESKTOP_CONTRACT: &str =
    "../../../../apps/desktop-app/src/main/remote-control/remote-protocol-contract.json";

#[test]
fn the_core_is_checked_against_the_desktop_protocol() {
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join(DESKTOP_CONTRACT);
    let contract = std::fs::read_to_string(&path)
        .unwrap_or_else(|error| panic!("the desktop contract at {}: {error}", path.display()));
    let contract: Value = serde_json::from_str(&contract).expect("the contract");
    let desktop = contract["protocolVersion"].as_u64().expect("its version");
    assert_eq!(
        desktop, TESTED_PROTOCOL,
        "The desktop remote protocol is now {desktop}; the mobile core was checked \
         against {TESTED_PROTOCOL}. Check the channels the phone reads (projects:load, \
         desktop:session-snapshot, pipelines:list-executions, chat-search:catalog, \
         chat-project:list) against the new shapes, extend this golden for any changed \
         row, then set rpc::TESTED_PROTOCOL to {desktop}."
    );
}

#[test]
fn cowork_rows_are_the_desktop_sidebars_work_entries() {
    let projects = json!({"items": [
        {"id": "chats", "name": "Chats", "type": "cowork", "worktrees": [],
            "itemSortMode": "last-updated"},
        {"id": "planning", "name": "Planning", "type": "cowork", "worktrees": []},
    ]});
    let inventory = desktop::inventory(&projects, None, None, &HashMap::new(), 1, &fallbacks())
        .expect("the roster reads");
    assert_eq!(inventory.recency_sorted, ["chats"]);
    let entries = json!({"entries": [
        {"id": "empty", "title": "New Chat", "createdAt": "2026-12-18T21:39:10.000Z"},
        // 15:00Z: older than the deck, though its text sorts after the deck's.
        {"id": "site", "title": "Manage saved website",
            "lastMessageAt": "2026-12-11T20:00:00+05:00", "hasActiveChat": true},
        {"id": "kept", "title": "Customized", "hasUserChanges": true, "createdAt": "nope"},
        {"id": "deck", "title": "How Our Team Uses AI for Development",
            "lastMessageAt": "2026-12-11T16:21:42.000Z", "unreadChats": [{"chatId": "c"}]},
        {"id": "pinned", "pinned": true},
        // Unreadable rows are left out; the rest still list.
        {"title": "No id", "lastMessageAt": "2026-12-20T00:00:00.000Z"},
        {"id": "bad", "lastMessageAt": "2026-12-20T00:00:00.000Z", "unreadChats": "c"},
    ]});
    let rows = |by_recency| -> Vec<(String, String, bool, bool)> {
        desktop::cowork_entries(&entries, by_recency, &fallbacks())
            .expect("the entries read")
            .into_iter()
            .map(|e| (e.id, e.title, e.unread, e.working))
            .collect()
    };
    let row = |id: &str, title: &str, unread, working| (id.into(), title.into(), unread, working);
    let pinned = row("pinned", "Chat", false, false);
    let deck = row("deck", "How Our Team Uses AI for Development", true, false);
    let kept = row("kept", "Customized", false, false);
    let site = row("site", "Manage saved website", false, true);
    assert_eq!(
        rows(false),
        [pinned.clone(), site.clone(), kept.clone(), deck.clone()]
    );
    assert_eq!(rows(true), [pinned, deck, kept, site]);
}
