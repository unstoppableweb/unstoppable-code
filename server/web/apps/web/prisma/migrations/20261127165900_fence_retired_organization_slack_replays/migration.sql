-- Commit this constraint before cleanup so its table lock is released.
-- Both settings transports replay this cache before checking the connection.
-- The old bot used this exact Slack authorization endpoint on both starts.
ALTER TABLE "web_core_idempotency_records"
  ADD CONSTRAINT "web_core_idempotency_no_org_slack_sign_in"
  CHECK (NOT (
    "operation" IN (
      'core.integration.sharedConnection.connect',
      'core.integration.sharedConnection.reconnect'
    )
    AND "outcome"->>'authorizationUrl' LIKE 'https://slack.com/oauth/v2/authorize?%'
  )) NOT VALID;
