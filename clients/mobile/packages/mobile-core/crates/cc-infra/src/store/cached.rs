//! What the phone saved of each computer to show before it answers
//! (CAN-10068): the overview and the recent chats' transcript tails, one
//! sealed record each per (origin, account, computer) in table `cached`
//! at `["cached", origin, account, kind, computer]`. The records' shapes
//! are the app's (`cc-app::saved`); the store only seals them. Signing out
//! clears the whole table.
use super::{Store, Table};
use crate::error::{Error, Result};
use cc_app::ports::CachedRecord;
use serde_json::{Value, json};

fn loc(origin: &str, account: &str, computer: &str, kind: CachedRecord) -> String {
    let kind = match kind {
        CachedRecord::Overview => "overview",
        CachedRecord::Transcripts => "transcripts",
    };
    json!(["cached", origin, account, kind, computer]).to_string()
}

fn check(account: &str, computer: &str) -> Result<()> {
    if account.is_empty() || account.len() > 4096 || computer.is_empty() || computer.len() > 4096 {
        return Err(Error::new("invalid_input"));
    }
    Ok(())
}

impl Store {
    /// `computer`'s saved record of `kind`, if any.
    pub fn cached(
        &self,
        account: &str,
        computer: &str,
        kind: CachedRecord,
    ) -> Result<Option<Value>> {
        check(account, computer)?;
        let db = self.conn()?;
        self.get_in(
            &db,
            Table::Cached,
            &loc(&self.scope, account, computer, kind),
        )
    }
    /// Replaces `computer`'s saved record of `kind`; JSON `null` deletes it.
    pub fn put_cached(
        &self,
        account: &str,
        computer: &str,
        kind: CachedRecord,
        record: &Value,
    ) -> Result<()> {
        check(account, computer)?;
        let db = self.conn()?;
        let loc = loc(&self.scope, account, computer, kind);
        if record.is_null() {
            self.delete_in(&db, Table::Cached, &loc)
        } else {
            self.put_in(&db, Table::Cached, &loc, record)
        }
    }
    /// Deletes every saved record, of every account and computer.
    pub fn clear_cached(&self) -> Result<()> {
        let db = self.conn()?;
        db.execute("DELETE FROM cached", [])
            .map_err(|_| Error::new("storage_write"))?;
        Ok(())
    }
}
