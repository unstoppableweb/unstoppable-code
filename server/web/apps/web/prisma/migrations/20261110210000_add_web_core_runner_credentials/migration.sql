-- CAN-6170 (cloud pipelines CP-20): the credential each cloud runner
-- incarnation presents to the pipeline relay, issued for one lease epoch and
-- revoked when it ends. A new operational table only; it is not published to
-- Datastream, and only the token's hash is stored.

CREATE TABLE "web_core_runner_credentials" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "delegation_id" INTEGER NOT NULL,
    "lease_id" INTEGER NOT NULL,
    "lease_epoch" INTEGER NOT NULL,
    "token_sha256" VARCHAR(71) NOT NULL,
    "issued_at" TIMESTAMP(3) NOT NULL,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "revoked_at" TIMESTAMP(3),
    "revoke_reason" "WebCoreLeaseReleaseReason",
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "web_core_runner_credentials_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "web_core_runner_credentials_external_id_key" ON "web_core_runner_credentials"("external_id");

CREATE INDEX "web_core_runner_credentials_delegation_id_idx" ON "web_core_runner_credentials"("delegation_id");

CREATE INDEX "web_core_runner_credentials_lease_id_idx" ON "web_core_runner_credentials"("lease_id");

ALTER TABLE "web_core_runner_credentials" ADD CONSTRAINT "web_core_runner_credentials_delegation_id_fkey" FOREIGN KEY ("delegation_id") REFERENCES "web_core_delegations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "web_core_runner_credentials" ADD CONSTRAINT "web_core_runner_credentials_lease_id_fkey" FOREIGN KEY ("lease_id") REFERENCES "web_core_delegation_leases"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Hand-written: Prisma cannot express these.

-- A revocation records when and why together, and a lease epoch holds at
-- most one credential that is not revoked.
ALTER TABLE "web_core_runner_credentials"
  ADD CONSTRAINT "web_core_runner_credentials_revocation_has_reason"
  CHECK (("revoked_at" IS NULL) = ("revoke_reason" IS NULL)),
  ADD CONSTRAINT "web_core_runner_credentials_lease_epoch_positive"
  CHECK ("lease_epoch" >= 1);

CREATE UNIQUE INDEX "web_core_runner_credentials_held_key"
  ON "web_core_runner_credentials"("lease_id")
  WHERE "revoked_at" IS NULL;
