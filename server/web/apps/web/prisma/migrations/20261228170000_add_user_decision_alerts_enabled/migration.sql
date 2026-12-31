-- Phone settings → "Decision alerts": alerts when a Bot needs a decision (CAN-11269).
-- On by default, including the users that existed before the column.
ALTER TABLE "users" ADD COLUMN "decision_alerts_enabled" BOOLEAN NOT NULL DEFAULT true;
