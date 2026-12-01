-- TS-06 / CAN-766: encryption-at-rest for Canopy Portal live chat transcripts.
-- Adds the AES-256-GCM envelope columns and makes `content` nullable so an
-- encrypted row can null its plaintext body. Reads decrypt transparently and
-- fall back to the plaintext columns for legacy/unencrypted rows, so this is
-- backward-compatible and safe to deploy ahead of flag enablement.

ALTER TABLE "portal_chat_messages"
    ALTER COLUMN "content" DROP NOT NULL,
    ADD COLUMN "encrypted_body" TEXT,
    ADD COLUMN "key_version" VARCHAR(32),
    ADD COLUMN "content_hash" VARCHAR(64);
