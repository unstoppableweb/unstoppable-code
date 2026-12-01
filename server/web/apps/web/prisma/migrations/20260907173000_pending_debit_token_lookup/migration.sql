-- Pending debit operational state is not in the Datastream publication.
-- Token retention checks this reference before removing an ownership tombstone.
CREATE INDEX "cowork_session_pending_debits_api_key_id_idx"
  ON "cowork_session_pending_debits"("api_key_id");
