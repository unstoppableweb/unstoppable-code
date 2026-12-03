//! Golden: Computer Connect desktop worktree rows (Rust).
//!
//! `projects:load` worktree rows as both released desktop shapes send them:
//! remote protocol 29 lists `uuid` and `displayName` with no `id`; an older
//! desktop lists only `id`, the worktree's name. The phone builds its
//! project roster from either, joins the session projection and pipeline
//! executions by the worktree's ID, and addresses the desktop as it expects:
//! names to avoid on create, IDs in archive's remaining order. A protocol-29
//! row once failed the whole roster with "The peer sent an invalid message."
use cc_domain::{activity, worktrees};
use cc_protocol::desktop::{self, Fallbacks};
use cc_protocol::dto::desktop_value;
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
