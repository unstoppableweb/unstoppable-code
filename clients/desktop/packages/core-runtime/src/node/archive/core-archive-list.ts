import { createHash } from 'node:crypto';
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

const STRIPPED_ARCHIVE_GIT_ENV_RE =
  /^GIT_(DIR|WORK_TREE|COMMON_DIR|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|CEILING_DIRECTORIES|DISCOVERY_ACROSS_FILESYSTEM|CONFIG|CONFIG_COUNT|CONFIG_PARAMETERS|CONFIG_KEY_\d+|CONFIG_VALUE_\d+|ATTR_SOURCE)$/i;

/**
 * Isolated read-only Git environment shared by archive diff/snapshot readers
 * (CAN-9912). Mirrors Electron main's `archiveGitEnv`: strips inherited Git
 * discovery, private-index, config-injection, and attribute-source variables,
 * disables replace objects and interactive prompts, and preserves global and
 * system config (including `safe.directory` on Windows/network/WSL checkouts).
 */
export function archiveGitEnv(
  env: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const isolated: NodeJS.ProcessEnv = {
    ...env,
    LC_ALL: 'C',
    GIT_NO_REPLACE_OBJECTS: '1',
    GIT_TERMINAL_PROMPT: '0',
  };
  for (const name of Object.keys(isolated)) {
    if (STRIPPED_ARCHIVE_GIT_ENV_RE.test(name)) {
      delete isolated[name];
    }
  }
  return isolated;
}

/**
 * Canonical SHA-256 fingerprint for a v2 archived worktree's Git state,
 * byte-for-byte identical to Electron main's `archiveFingerprint` so cursors
 * stay interchangeable across daemon and in-process reads (CAN-9912).
 */
export function archiveChangesFingerprint(gitState: {
  readonly version: number;
  readonly diffFormatVersion: number;
  readonly repositories: readonly {
    readonly repoId: string;
    readonly comparisonBaseCommit: string;
    readonly worktreeSnapshotCommit: string;
    readonly snapshotRef: string;
  }[];
}): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        version: gitState.version,
        diffFormatVersion: gitState.diffFormatVersion,
        repositories: gitState.repositories.map((repository) => ({
          repoId: repository.repoId,
          comparisonBaseCommit: repository.comparisonBaseCommit,
          worktreeSnapshotCommit: repository.worktreeSnapshotCommit,
          snapshotRef: repository.snapshotRef,
        })),
      }),
    )
    .digest('hex');
}

export { notServed, validWorkspaceId, nameOf };
