import type { RemoteControlBackgroundProcessEntity } from '@canopy/protocol/remote-control/shell';

const KINDS = ['agent', 'bash', 'task', 'workflow'] as const;
const STATUSES = [
  'queued',
  'running',
  'completed',
  'failed',
  'stopped',
] as const;

function pickMember<T extends string>(
  options: readonly T[],
  value: unknown,
): T | undefined {
  return options.find((option) => option === value);
}

/**
 * One cached `background_process` row as the browser keeps it (turn-state
 * phase 41e), or `null` when a required field is missing or malformed.
 */
export function parseRemoteControlBackgroundProcess(
  value: unknown,
  localId?: string,
): RemoteControlBackgroundProcessEntity | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return null;
  }
  const row: Record<string, unknown> = { ...value };
  const id = localId ?? row.localId;
  const {
    workspaceLocalId,
    worktreeLocalId,
    chatId,
    toolUseId,
    taskId,
    description,
    startedAt,
    updatedAt,
    summary,
    lastDescription,
    canStop,
  } = row;
  const kind = pickMember(KINDS, row.kind);
  const status = pickMember(STATUSES, row.status);
  if (
    typeof id !== 'string' ||
    typeof workspaceLocalId !== 'string' ||
    typeof worktreeLocalId !== 'string' ||
    typeof chatId !== 'string' ||
    typeof toolUseId !== 'string' ||
    kind === undefined ||
    typeof description !== 'string' ||
    status === undefined ||
    typeof startedAt !== 'number' ||
    typeof updatedAt !== 'number' ||
    typeof canStop !== 'boolean'
  ) {
    return null;
  }
  return {
    localId: id,
    workspaceLocalId,
    worktreeLocalId,
    chatId,
    toolUseId,
    ...(typeof taskId === 'string' ? { taskId } : {}),
    kind,
    description,
    status,
    startedAt,
    updatedAt,
    ...(typeof summary === 'string' ? { summary } : {}),
    ...(typeof lastDescription === 'string' ? { lastDescription } : {}),
    canStop,
  };
}
