-- Add the identity kinds separately from any transaction that uses them.
ALTER TYPE "AgentRemoteEntityKind" ADD VALUE 'WORK_ENTRY';
ALTER TYPE "AgentCloudEntityKind" ADD VALUE 'WORK_ENTRY';
