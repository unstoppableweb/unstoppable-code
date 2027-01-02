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

export interface CoreArchiveHost {
  list(workspaceId: string): Promise<ArchivedContainerSummary[]>;
  workspaceName(workspaceId: string): Promise<string | null>;
}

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
