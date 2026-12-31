-- Jira for cloud runs (CAN-11062): a person's Jira connections in the hosted
-- credential store, and their own source in the audit of which run read which
-- secret.
--
-- Rollback: enum values cannot be dropped in place. Reverted code reads and
-- writes neither value, so both stay inert.
ALTER TYPE "CloudIntegrationCredentialKind" ADD VALUE 'JIRA_API_TOKEN';
ALTER TYPE "WebCoreExecutionSecretSource" ADD VALUE 'JIRA';
