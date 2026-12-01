-- Retry receipts intentionally contain no feedback answer, context or trace.
CREATE TABLE "feedback_report_submissions" (
  "id" SERIAL NOT NULL,
  "external_id" UUID NOT NULL,
  "user_id" INTEGER NOT NULL,
  "submission_id" UUID NOT NULL,
  "fingerprint" VARCHAR(64) NOT NULL,
  "reference_id" VARCHAR(12) NOT NULL,
  "issue_identifier" TEXT,
  "issue_url" TEXT,
  "attachment_id" UUID NOT NULL,
  "attachment_committed" BOOLEAN NOT NULL DEFAULT false,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "feedback_report_submissions_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "feedback_report_submissions_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "feedback_report_submissions_external_id_key" ON "feedback_report_submissions"("external_id");
CREATE UNIQUE INDEX "feedback_report_submissions_user_submission_key" ON "feedback_report_submissions"("user_id", "submission_id");
