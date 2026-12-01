-- Add the cloud inventory identity kinds before any managed tool uses them.
ALTER TYPE "AgentCloudEntityKind" ADD VALUE 'PLUGIN';
ALTER TYPE "AgentCloudEntityKind" ADD VALUE 'SKILL';
ALTER TYPE "AgentCloudEntityKind" ADD VALUE 'COLLECTION';
ALTER TYPE "AgentCloudEntityKind" ADD VALUE 'MCP_SERVER';
