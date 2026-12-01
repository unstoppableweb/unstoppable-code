-- Pending OAuth state is operational authorization data, intentionally excluded
-- from datastream_publication. No manual publication or Datastream change is needed.
-- Existing flows default to requiring an issuer-specific callback; legacy shared
-- callbacks therefore fail closed and the user must restart authorization.
ALTER TABLE "mcp_oauth_pending_flows"
ADD COLUMN "authorization_response_iss_parameter_supported" BOOLEAN NOT NULL DEFAULT false;
