import type { WorkspaceContext } from '@canopy/protocol/workspace-context';
import {
  classifyPersistedWorkspaceOwner,
  normalizeUuid,
} from '@canopy/protocol/workspace-owner';
import type {
  WorkspaceOwnerBinding,
  WorkspaceOwnershipTransfer,
} from './workspace-config-types';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function normalizeWorkspaceOwner(
  value: unknown,
): WorkspaceOwnerBinding | undefined {
  const classified = classifyPersistedWorkspaceOwner(value);
  return classified.kind === 'organization'
    ? { ...classified.owner }
    : undefined;
}

function readTimestamp(value: unknown): string | null {
  return typeof value === 'string' && Number.isFinite(Date.parse(value))
    ? value
    : null;
}

export function normalizeWorkspaceOwnershipTransfer(
  value: unknown,
): WorkspaceOwnershipTransfer | undefined {
  if (
    !isRecord(value) ||
    value.version !== 1 ||
    !isRecord(value.previousOwner) ||
    value.previousOwner.type !== 'personal'
  )
    return undefined;
  const organizationId = normalizeUuid(value.organizationId);
  const projectId = normalizeUuid(value.projectId);
  const convertedAt = readTimestamp(value.convertedAt);
  const movedBackAt =
    value.movedBackAt === undefined
      ? undefined
      : readTimestamp(value.movedBackAt);
  if (
    organizationId === null ||
    projectId === null ||
    convertedAt === null ||
    movedBackAt === null
  )
    return undefined;
  return {
    version: 1,
    previousOwner: { type: 'personal' },
    organizationId,
    projectId,
    convertedAt,
    ...(movedBackAt === undefined ? {} : { movedBackAt }),
  };
}

export function workspaceOwnerMatchesContext(
  owner: Pick<WorkspaceOwnerBinding, 'type' | 'organizationId'> | undefined,
  context: WorkspaceContext | undefined,
): boolean {
  if (context === undefined) return true;
  if (context.kind === 'personal') return owner === undefined;
  return owner !== undefined && owner.organizationId === context.organizationId;
}
