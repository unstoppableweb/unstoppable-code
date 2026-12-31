import { createHash } from 'node:crypto';

export const WORKFLOW_SNAPSHOT_DEFINITION_PREFIX = 'workflow-snapshot:';

const SHA256 = /^[0-9a-f]{64}$/;

export function workflowSnapshotPipelineKey(
  userExternalId: string,
  sourcePipelineId: string,
): string {
  return createHash('sha256')
    .update(JSON.stringify([userExternalId.toLowerCase(), sourcePipelineId]))
    .digest('hex');
}

export function workflowSnapshotDefinitionId(input: {
  readonly userExternalId: string;
  readonly sourcePipelineId: string;
  readonly contentHash: string;
}): string {
  return `${WORKFLOW_SNAPSHOT_DEFINITION_PREFIX}${workflowSnapshotPipelineKey(
    input.userExternalId,
    input.sourcePipelineId,
  )}:${input.contentHash}`;
}

export function parseWorkflowSnapshotDefinitionId(definitionId: string): {
  readonly pipelineKey: string;
  readonly contentHash: string;
} | null {
  if (!definitionId.startsWith(WORKFLOW_SNAPSHOT_DEFINITION_PREFIX))
    return null;
  const [pipelineKey = '', contentHash = '', ...rest] = definitionId
    .slice(WORKFLOW_SNAPSHOT_DEFINITION_PREFIX.length)
    .split(':');
  return rest.length === 0 &&
    SHA256.test(pipelineKey) &&
    SHA256.test(contentHash)
    ? { pipelineKey, contentHash }
    : null;
}

export function workflowSnapshotPipelineDataId(
  definitionId: string,
): string | null {
  const parsed = parseWorkflowSnapshotDefinitionId(definitionId);
  return parsed === null
    ? null
    : `${WORKFLOW_SNAPSHOT_DEFINITION_PREFIX}${parsed.pipelineKey}`;
}
