use std::collections::BTreeMap;

pub const MAX_DRAFTS: usize = 200;
pub const MAX_AGE_MS: i64 = 30 * 24 * 60 * 60 * 1000;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Draft {
    pub text: String,
    pub updated_ms: i64,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct DraftBook {
    drafts: BTreeMap<String, Draft>,
}

impl DraftBook {
    pub fn get(&self, key: &str) -> &str {
        self.drafts.get(key).map_or("", |d| d.text.as_str())
    }
    pub fn set(&mut self, key: &str, text: &str, now_ms: i64) -> bool {
        if self.get(key) == text {
            return false;
        }
        if text.is_empty() {
            self.drafts.remove(key);
        } else {
            self.drafts.insert(
                key.to_owned(),
                Draft {
                    text: text.to_owned(),
                    updated_ms: now_ms,
                },
            );
        }
        true
    }
    pub fn restore(&mut self, key: String, draft: Draft) {
        if !draft.text.is_empty() {
            self.drafts.insert(key, draft);
        }
    }
    pub fn prune(&mut self, now_ms: i64) {
        let cutoff = now_ms - MAX_AGE_MS;
        self.drafts.retain(|_, d| d.updated_ms >= cutoff);
        if self.drafts.len() <= MAX_DRAFTS {
            return;
        }
        let mut by_newest: Vec<(String, i64)> = self
            .drafts
            .iter()
            .map(|(k, d)| (k.clone(), d.updated_ms))
            .collect();
        by_newest.sort_by_key(|e| std::cmp::Reverse(e.1));
        for (key, _) in by_newest.into_iter().skip(MAX_DRAFTS) {
            self.drafts.remove(&key);
        }
    }
    pub fn iter(&self) -> impl Iterator<Item = (&String, &Draft)> {
        self.drafts.iter()
    }
}
