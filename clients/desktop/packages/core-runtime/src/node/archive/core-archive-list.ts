import type {
  ArchiveContainerSummary,
  CORE_ARCHIVE_QUERY_DEFINITIONS,
} from '@canopy/protocol/canopy-core';
import { CanopyOperationError } from '../../runtime/errors';
import type {
  CanopyDispatcherHandlerMap,
  CanopyHandlerContext,
} from '../../runtime/types';
import { validateId } from '../identifiers';

/** An archived container's fields the protocol summary reads. */
export interface ArchivedContainerSummary {
  id: string;
  kind: ArchiveContainerSummary['kind'];
  name: string;
  branchName?: string;
  archivedAt: string;
  expiresAt: string;
  lockedAt?: string;
  chatCount: number;
  archivedChatCount: number;
  executionCount: number;
  restoredTo?: unknown;
}

/** The archive reads `core.archive.container.list` answers from. */
export interface CoreArchiveHost {
  list(workspaceId: string): Promise<ArchivedContainerSummary[]>;
  /** The project's name, or null when the index has no such project. */
  workspaceName(workspaceId: string): Promise<string | null>;
}

/** A field only the web core serves (CAN-6109), refused before any read. */
function notServed(field: string, message: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message,
    details: { unsupported: [field] },
    retry: { kind: 'never' },
  });
}

function validWorkspaceId(workspaceId: string | undefined): string {
  if (workspaceId === undefined)
    throw notServed('workspaceId', 'This desktop lists one project at a time.');
  try {
    validateId(workspaceId, 'workspaceId');
  } catch {
    throw new CanopyOperationError({
      kind: 'invalid_argument',
      message: 'Not a valid project id.',
      code: 'core.archive.workspace.invalid',
      retry: { kind: 'never' },
    });
  }
  return workspaceId;
}

/** Its project's name, or its id when the index no longer has it. */
async function nameOf(
  host: CoreArchiveHost,
  workspaceId: string,
): Promise<string> {
  return (await host.workspaceName(workspaceId)) ?? workspaceId;
}

export function toArchiveContainerSummary(
  container: ArchivedContainerSummary,
  workspaceId: string,
  workspaceName: string,
): ArchiveContainerSummary {
  return {
    archiveId: container.id,
    kind: container.kind,
    workspaceId,
    workspaceName,
    // Electron main keeps no per-container revision.
    revision: null,
    name: container.name,
    branchName: container.branchName ?? null,
    archivedAt: container.archivedAt,
    expiresAt: container.expiresAt,
    locked: container.lockedAt !== undefined,
    lockedAt: container.lockedAt ?? null,
    chatCount: container.chatCount,
    archivedChatCount: container.archivedChatCount,
    executionCount: container.executionCount,
    partiallyRestored: container.restoredTo !== undefined,
  };
}

/** `core.archive.container.list` over `host`, after the caller's authority check. */
export function createCoreArchiveListQueries(
  host: CoreArchiveHost,
  ownAuthority: (context: CanopyHandlerContext) => void,
): {
  queries: CanopyDispatcherHandlerMap<
    Pick<typeof CORE_ARCHIVE_QUERY_DEFINITIONS, 'core.archive.container.list'>
  >;
} {
  return {
    queries: {
      'core.archive.container.list': async (params, context) => {
        ownAuthority(context);
        // Revision 2 is the web core's (CAN-6792); desktop names every task.
        if (params.revision !== undefined)
          throw notServed('revision', 'This desktop lists revision 1 only.');
        const workspaceId = validWorkspaceId(params.workspaceId);
        const [containers, workspaceName] = await Promise.all([
          host.list(workspaceId),
          nameOf(host, workspaceId),
        ]);
        return {
          workspaceId,
          containers: containers.map((container) =>
            toArchiveContainerSummary(container, workspaceId, workspaceName),
          ),
        };
      },
    },
  };
}

export { notServed, validWorkspaceId, nameOf };
