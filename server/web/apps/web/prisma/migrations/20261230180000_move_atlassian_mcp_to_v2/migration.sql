UPDATE "curated_mcp_servers"
SET "url" = 'https://mcp.atlassian.com/v2/mcp',
    "updated_at" = CURRENT_TIMESTAMP
WHERE "key" = 'atlassian'
  AND "url" = 'https://mcp.atlassian.com/v1/mcp';
