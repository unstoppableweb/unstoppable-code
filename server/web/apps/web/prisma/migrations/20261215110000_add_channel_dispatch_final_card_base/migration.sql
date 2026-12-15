-- CAN-10212: a Slack card edit rebuilds the card from the text the reply
-- worker posted instead of reading it back with `conversations.replies`,
-- which spends the workspace's one call a minute that an agent's thread read
-- needs. The text is an envelope-encrypted secret (`encryptSecret`, AAD bound
-- to the row's event), set when a send confirms itself and cleared when the
-- row completes. Additive only: null on every existing row, which keeps
-- reading back, and a writer from before this never sets it.
--
-- Authorization state: `channel_dispatches` is not a member of
-- `datastream_publication`.
--
-- Rollback: a code revert leaves the two columns unused; drop them to remove.

-- AlterTable
ALTER TABLE "channel_dispatches" ADD COLUMN     "final_card_base_enc" TEXT,
ADD COLUMN     "final_card_base_key_version" VARCHAR(16);
