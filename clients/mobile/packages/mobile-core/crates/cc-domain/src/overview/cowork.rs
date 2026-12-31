use super::ChatRef;
use std::collections::HashMap;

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
