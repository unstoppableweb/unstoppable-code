-- CreateTable
CREATE TABLE "notification_spaces" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "user_id" INTEGER NOT NULL,
    "family" VARCHAR(32) NOT NULL,
    "canonical_key" VARCHAR(64) NOT NULL,
    "canonical_identity" TEXT NOT NULL,
    "revision" INTEGER NOT NULL DEFAULT 0,
    "producer_registered" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "notification_spaces_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "space_notification_preferences" (
    "id" SERIAL NOT NULL,
    "notification_space_id" INTEGER NOT NULL,
    "level" VARCHAR(16) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "space_notification_preferences_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "space_notification_preference_transitions" (
    "id" SERIAL NOT NULL,
    "notification_space_id" INTEGER NOT NULL,
    "revision" INTEGER NOT NULL,
    "prior_override" VARCHAR(16),
    "next_override" VARCHAR(16),
    "effective_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "space_notification_preference_transitions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "space_notification_event_decisions" (
    "id" BIGSERIAL NOT NULL,
    "notification_space_id" INTEGER NOT NULL,
    "occurrence_key" VARCHAR(64) NOT NULL,
    "occurrence_identity" TEXT NOT NULL,
    "event_class" VARCHAR(16) NOT NULL,
    "occurred_at" TIMESTAMP(3) NOT NULL,
    "occurrence_revision" INTEGER,
    "channel" VARCHAR(16) NOT NULL,
    "target" VARCHAR(64) NOT NULL,
    "outcome" VARCHAR(16) NOT NULL,
    "handoff_state" VARCHAR(16) NOT NULL DEFAULT 'PENDING',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "space_notification_event_decisions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "notification_space_replica_aliases" (
    "id" SERIAL NOT NULL,
    "user_id" INTEGER NOT NULL,
    "notification_space_id" INTEGER NOT NULL,
    "worktree_id" INTEGER NOT NULL,
    "enforcement_version" INTEGER NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "notification_space_replica_aliases_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "notification_recipient_handoffs" (
    "id" BIGSERIAL NOT NULL,
    "user_id" INTEGER NOT NULL,
    "occurrence_key" VARCHAR(64) NOT NULL,
    "occurrence_identity" TEXT NOT NULL,
    "event_class" VARCHAR(16) NOT NULL,
    "occurred_at" TIMESTAMP(3) NOT NULL,
    "handoff_state" VARCHAR(16) NOT NULL DEFAULT 'CLAIMED',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "notification_recipient_handoffs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "notification_spaces_external_id_key" ON "notification_spaces"("external_id");

-- CreateIndex
CREATE UNIQUE INDEX "notification_spaces_id_user_id_key" ON "notification_spaces"("id", "user_id");

-- CreateIndex
CREATE UNIQUE INDEX "notification_spaces_user_id_family_canonical_key_key" ON "notification_spaces"("user_id", "family", "canonical_key");

-- CreateIndex
CREATE UNIQUE INDEX "space_notification_preferences_notification_space_id_key" ON "space_notification_preferences"("notification_space_id");

-- CreateIndex
CREATE INDEX "space_notification_preference_transitions_notification_spac_idx" ON "space_notification_preference_transitions"("notification_space_id", "effective_at", "revision");

-- CreateIndex
CREATE UNIQUE INDEX "space_notification_preference_transitions_notification_spac_key" ON "space_notification_preference_transitions"("notification_space_id", "revision");

-- CreateIndex
CREATE INDEX "space_notification_event_decisions_notification_space_id_ou_idx" ON "space_notification_event_decisions"("notification_space_id", "outcome", "handoff_state");

-- CreateIndex
CREATE UNIQUE INDEX "space_notification_event_decisions_notification_space_id_oc_key" ON "space_notification_event_decisions"("notification_space_id", "occurrence_key", "channel", "target");

-- CreateIndex
CREATE INDEX "notification_space_replica_aliases_notification_space_id_idx" ON "notification_space_replica_aliases"("notification_space_id");

-- CreateIndex
CREATE UNIQUE INDEX "notification_space_replica_aliases_user_id_worktree_id_key" ON "notification_space_replica_aliases"("user_id", "worktree_id");

-- CreateIndex
CREATE INDEX "notification_recipient_handoffs_user_id_handoff_state_idx" ON "notification_recipient_handoffs"("user_id", "handoff_state");

-- CreateIndex
CREATE UNIQUE INDEX "notification_recipient_handoffs_user_id_occurrence_key_key" ON "notification_recipient_handoffs"("user_id", "occurrence_key");

-- AddForeignKey
ALTER TABLE "notification_spaces" ADD CONSTRAINT "notification_spaces_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "space_notification_preferences" ADD CONSTRAINT "space_notification_preferences_notification_space_id_fkey" FOREIGN KEY ("notification_space_id") REFERENCES "notification_spaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "space_notification_preference_transitions" ADD CONSTRAINT "space_notification_preference_transitions_notification_spa_fkey" FOREIGN KEY ("notification_space_id") REFERENCES "notification_spaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "space_notification_event_decisions" ADD CONSTRAINT "space_notification_event_decisions_notification_space_id_fkey" FOREIGN KEY ("notification_space_id") REFERENCES "notification_spaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "notification_space_replica_aliases" ADD CONSTRAINT "notification_space_replica_aliases_notification_space_id_u_fkey" FOREIGN KEY ("notification_space_id", "user_id") REFERENCES "notification_spaces"("id", "user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "notification_space_replica_aliases" ADD CONSTRAINT "notification_space_replica_aliases_worktree_id_fkey" FOREIGN KEY ("worktree_id") REFERENCES "worktrees"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "notification_recipient_handoffs" ADD CONSTRAINT "notification_recipient_handoffs_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- Operational policy domains. These checks touch only the six new tables.
ALTER TABLE "notification_spaces" ADD CONSTRAINT "notification_space_revision_check" CHECK (revision >= 0);
ALTER TABLE "space_notification_preferences" ADD CONSTRAINT "space_notification_level_check" CHECK (level IN ('all', 'attention', 'mute'));
ALTER TABLE "space_notification_preference_transitions" ADD CONSTRAINT "space_notification_transition_check" CHECK (
  revision > 0 AND (prior_override IS NULL OR prior_override IN ('all', 'attention', 'mute'))
  AND (next_override IS NULL OR next_override IN ('all', 'attention', 'mute'))
  AND prior_override IS DISTINCT FROM next_override
);
ALTER TABLE "space_notification_event_decisions" ADD CONSTRAINT "space_notification_decision_check" CHECK (
  event_class IN ('attention', 'failure', 'routine') AND outcome IN ('eligible', 'suppressed', 'cancelled')
  AND channel IN ('push', 'desktop', 'toast') AND handoff_state IN ('PENDING', 'CLAIMED', 'HANDED_OFF')
  AND (occurrence_revision IS NULL OR occurrence_revision >= 0)
);
ALTER TABLE "notification_space_replica_aliases" ADD CONSTRAINT "notification_space_capability_check" CHECK (enforcement_version = 1);

ALTER TABLE "notification_recipient_handoffs" ADD CONSTRAINT "notification_recipient_handoff_check" CHECK (
  event_class IN ('attention', 'failure', 'routine') AND handoff_state IN ('PENDING', 'CLAIMED', 'HANDED_OFF')
);

-- Match the completion sweep's terminal-decision predicate before pagination.
-- Prisma does not represent expression/partial indexes; retain this SQL index.
CREATE INDEX "space_notification_completed_receipts_idx"
ON "space_notification_event_decisions" ("notification_space_id", (("occurrence_identity"::jsonb)->>1))
WHERE "channel" = 'push' AND "target" = 'account'
  AND ("outcome" <> 'eligible' OR "handoff_state" <> 'PENDING');

-- Match the completion sweep's legacy-receipt predicate the same way.
CREATE INDEX "notification_recipient_completed_receipts_idx"
ON "notification_recipient_handoffs" ("user_id", (("occurrence_identity"::jsonb)->>2))
WHERE "handoff_state" <> 'PENDING';
