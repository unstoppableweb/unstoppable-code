import type { LedgerContainer } from '@canopy/protocol/canopy-core';
import type { LedgerWorkspaceOwner } from './sync-policy';

export type LedgerWorkspaceOwnershipRead =
  | {
      readonly authority: 'ok';
      readonly owner?: {
        readonly organizationId: string;
        readonly projectId: string;
      };
    }
  | { readonly authority: 'absent' | 'unreadable' };

export function toLedgerWorkspaceOwner(
  read: LedgerWorkspaceOwnershipRead,
): LedgerWorkspaceOwner {
  if (read.authority !== 'ok') return { kind: 'unknown' };
  const owner = read.owner;
  return owner === undefined
    ? { kind: 'personal' }
    : {
        kind: 'organization',
        organizationId: owner.organizationId,
        projectId: owner.projectId,
      };
}

export async function readLedgerWorkspaceOwner(
  container: LedgerContainer,
  readOwnership: (workspaceId: string) => Promise<LedgerWorkspaceOwnershipRead>,
): Promise<LedgerWorkspaceOwner> {
  if (container.kind === 'advisor_entry' || container.kind === 'global') {
    return { kind: 'personal' };
  }
  try {
    return toLedgerWorkspaceOwner(await readOwnership(container.workspaceId));
  } catch {
    return { kind: 'unknown' };
  }
}
