ALTER TABLE "channel_agent_posts" ADD COLUMN     "displaced_key_hashes" VARCHAR(64)[] DEFAULT ARRAY[]::VARCHAR(64)[],
ADD COLUMN     "follow_ups_stopped_at" TIMESTAMPTZ(3),
ADD COLUMN     "key_version" VARCHAR(32),
ADD COLUMN     "offline_noted_at" TIMESTAMPTZ(3),
ADD COLUMN     "text_enc" TEXT;
