const SHARED_PIPELINE_ID_PREFIX = 'shared:';

export function buildSharedPipelineId(
  serverId: string,
  remoteId: string,
): string {
  return `${SHARED_PIPELINE_ID_PREFIX}${serverId}:${remoteId}`;
}

export interface ParsedSharedPipelineLocalId {
  serverId: string;
  remoteId: string;
}

export function parseSharedPipelineLocalId(
  pipelineId: string,
): ParsedSharedPipelineLocalId | null {
  const match = /^shared:([^:]+):([^:]+)$/.exec(pipelineId);
  if (!match) return null;
  return { serverId: match[1], remoteId: match[2] };
}

export function isSharedPipelineLocalId(pipelineId: string): boolean {
  return pipelineId.startsWith(SHARED_PIPELINE_ID_PREFIX);
}

const SHARED_REMOTE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const SHARED_REMOTE_ID_MAX_LENGTH = 128;

export function isAddressableSharedPipelineRemoteId(remoteId: string): boolean {
  return (
    remoteId.length <= SHARED_REMOTE_ID_MAX_LENGTH &&
    SHARED_REMOTE_ID_RE.test(remoteId)
  );
}

export function isSharedPipelineRow(row: {
  origin?: string;
  pipelineId?: string;
}): boolean {
  if (row.origin === 'shared') return true;
  return (
    row.pipelineId !== undefined && isSharedPipelineLocalId(row.pipelineId)
  );
}
