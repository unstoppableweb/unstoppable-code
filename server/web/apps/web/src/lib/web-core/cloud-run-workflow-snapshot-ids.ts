// ---------------------------------------------------------------------------
// The ids a schedule's workflow snapshot runs under (CAN-6914, plan CP-46):
// `workflow-snapshot:<pipeline key>:<content hash>`. Pure, so the run
// records can derive a snapshot workflow's pipeline data key without the
// definition reads. See `cloud-run-workflow-snapshots.ts`.
// ---------------------------------------------------------------------------

import { createHash } from 'node:crypto';

export const WORKFLOW_SNAPSHOT_DEFINITION_PREFIX = 'workflow-snapshot:';

const SHA256 = /^[0-9a-f]{64}$/;

/** The stable key of a person's desktop pipeline, as snapshot ids name it. */
export function workflowSnapshotPipelineKey(
  userExternalId: string,
  sourcePipelineId: string,
): string {
  return createHash('sha256')
    .update(JSON.stringify([userExternalId.toLowerCase(), sourcePipelineId]))
    .digest('hex');
}

/**
 * The definition id a run of a person's desktop pipeline reads, pinned to
 * the snapshot with this content hash.
 */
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

/** What a snapshot definition id names; null for any other id. */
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

/**
 * The id a snapshot workflow's pipeline data is kept under: its pipeline
 * key, without the revision's hash; null for any other id.
 */
export function workflowSnapshotPipelineDataId(
  definitionId: string,
): string | null {
  const parsed = parseWorkflowSnapshotDefinitionId(definitionId);
  return parsed === null
    ? null
    : `${WORKFLOW_SNAPSHOT_DEFINITION_PREFIX}${parsed.pipelineKey}`;
}
