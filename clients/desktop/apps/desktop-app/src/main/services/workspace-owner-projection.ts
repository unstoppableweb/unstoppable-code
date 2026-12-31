import type { WorkspaceContext } from '@canopy/protocol/workspace-context';
import type { WorkspaceType } from '@canopy/desktop-shared/types';
import { backgroundExecutionDeniedMessage } from '@canopy/desktop-shared/node/background-execution-context';
import type { readWorkspaceConfigDetailed } from '../lib/workspace-persistence';
import { workspaceStorageUnavailable } from '../lib/workspace-storage-availability';

export type WorkspaceOwnerManifestRead = Awaited<
  ReturnType<typeof readWorkspaceConfigDetailed>
>;

export interface BackgroundWorkspaceTarget {
  workspaceOwner: WorkspaceContext;
  linkedPersonalCandidate: boolean;
  ownershipTransferred: boolean;
  workspaceType?: WorkspaceType;
  privateMemory: boolean;
  memoryMalformed: boolean;
}

function unknownProvenance(cause?: unknown): Error {
  const error = new Error(
    backgroundExecutionDeniedMessage('unknown-provenance'),
  );
  if (cause !== undefined)
    Object.defineProperty(error, 'cause', { value: cause, configurable: true });
  return error;
}

export function projectBackgroundWorkspaceTarget(
  read: WorkspaceOwnerManifestRead | undefined,
): BackgroundWorkspaceTarget {
  if (read?.authority === 'unreadable')
    throw unknownProvenance(workspaceStorageUnavailable(read.unserved));
  if (!read || read.authority !== 'ok' || read.ownerMalformed)
    throw unknownProvenance();
  return {
    workspaceOwner: read.config.owner
      ? {
          kind: 'organization',
          organizationId: read.config.owner.organizationId,
        }
      : { kind: 'personal' },
    linkedPersonalCandidate: read.config.type === 'single-repo',
    ownershipTransferred: read.config.ownershipTransfer !== undefined,
    workspaceType: read.config.type,
    privateMemory: read.config.privateMemory === true,
    memoryMalformed: read.memoryMalformed,
  };
}
