//! Which Cowork scopes a background refresh reads again.
//!
//! A refresh read every Cowork entry's `chat:get-state`, one request each.
//! A computer with thousands of entries and busy agents restarted that
//! refresh every few seconds, so the overview never stopped loading. While
//! the overview watches, every chat change also arrives as its own push and
//! reads its scope at once, so a refresh started by those pushes only needs
//! the scopes whose catalog activity moved since they were last read. The
//! overview also reads a scope again once its last read is older than its
//! recheck bound, so a push it missed or could not read is caught up.
use super::ChatRef;
use std::collections::HashMap;

/// Each scope's newest catalog activity, by [`ChatRef::scope_key`]: the
/// latest `updatedAt` among its chats, or `None` when one of them has none.
pub fn scope_activity(
    chats: &[ChatRef],
    updated_at_ms: &HashMap<String, i64>,
) -> HashMap<String, Option<i64>> {
    let mut activity: HashMap<String, Option<i64>> = HashMap::new();
    for chat in chats {
        let at = updated_at_ms.get(&chat.key()).copied();
        activity
            .entry(chat.scope_key())
            .and_modify(|latest| {
                *latest = match (*latest, at) {
                    (Some(latest), Some(at)) => Some(latest.max(at)),
                    _ => None,
                }
            })
            .or_insert(at);
    }
    activity
}

/// Whether a background refresh reads `scope` again: it was never read,
/// its activity moved since its last read, or the catalog gives it none.
pub fn scope_due(
    scope: &str,
    activity: &HashMap<String, Option<i64>>,
    read_at: &HashMap<String, i64>,
) -> bool {
    match (activity.get(scope).copied().flatten(), read_at.get(scope)) {
        (Some(at), Some(read)) => at > *read,
        _ => true,
    }
}
