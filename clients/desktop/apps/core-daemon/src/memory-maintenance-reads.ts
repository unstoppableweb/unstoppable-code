import { join } from 'node:path';
import {
  CanopyOperationError,
  defineRuntimeModule,
  type CanopyHandlerContext,
  type RuntimeModule,
} from '@canopy/core-runtime';
import type { CoreWorkspaceReadsLoader } from '@canopy/core-runtime/node/workspace/core-workspace-read-module';
import {
  listMemoryReplacementFiles,
  memoryReplacementRevision,
} from '@canopy/memory-store/memory-replacement-files';
import { listLocalMemorySnapshots } from '@canopy/memory-store/memory-snapshots';
import {
  CORE_MEMORY_MAINTENANCE_QUERY_DEFINITIONS,
  MEMORY_GRANTS,
  type MemoryTarget,
} from '@canopy/protocol/canopy-core';

/** What a leased caller needs for the snapshot list this module serves. */
export const CORE_MEMORY_MAINTENANCE_READ_CALLER_GRANTS = [
  MEMORY_GRANTS.read,
] as const;

export interface DaemonMemoryMaintenanceReadOptions {
  /** The data root Electron main keeps its device-local memory under. */
  readonly dataRoot: string;
  /**
   * Whether the project is one the daemon's own read-only workspace reads
   * list. Absent, workspace memory is not served here.
   */
  readonly workspaceKnown?: (
    workspaceId: string,
    context: CanopyHandlerContext,
  ) => Promise<boolean>;
}

type WorkspaceKnown = NonNullable<
  DaemonMemoryMaintenanceReadOptions['workspaceKnown']
>;

const WORKSPACE_PAGE_SIZE = 500;
/** 32,000 projects: a list longer than that is refused, never walked forever. */
const MAX_WORKSPACE_PAGES = 64;

/**
 * Whether the daemon's own read-only workspace list names the project. That
 * list is the sidebar projection Electron main checks a project against, so a
 * project whose settings can't be read is left out on both sides and the read
 * is refused as not found.
 */
export function workspaceListedBy(
  loader: CoreWorkspaceReadsLoader,
): WorkspaceKnown {
  return async (workspaceId, context) => {
    const list = (await loader.load()).handlers['core.workspace.list'];
    let cursor: string | undefined;
    for (let pages = 0; pages < MAX_WORKSPACE_PAGES; pages += 1) {
      const page = await list(
        {
          pageSize: WORKSPACE_PAGE_SIZE,
          ...(cursor !== undefined && { cursor }),
        },
        context,
      );
      if (page.items.some((item) => item.workspaceId === workspaceId))
        return true;
      if (page.nextCursor === null) return false;
      cursor = page.nextCursor;
    }
    throw workspaceListTooLong();
  };
}

function workspaceNotFound(workspaceId: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'not_found',
    message: `Project ${workspaceId} was not found.`,
    code: 'core.memory.workspace.notFound',
    retry: { kind: 'never' },
  });
}

function workspaceListTooLong(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message: 'This service could not check the project in its project list.',
    retry: { kind: 'never' },
  });
}

function memoryReadsStopped(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message: 'This service is stopping and no longer reads memory.',
    retry: { kind: 'never' },
  });
}

function workspaceMemoryUnavailable(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message: 'This service does not read project memory.',
    retry: { kind: 'never' },
  });
}

/**
 * `core.memory.snapshot.list` for Electron main's own windows (CAN-9056):
 * the same snapshots and revision main's dispatcher answers, read from the
 * same device-local folders under the same data root. It only reads; the
 * workspace check goes through the daemon's own read-only workspace reads.
 */
export function createDaemonMemoryMaintenanceReadModule(
  options: DaemonMemoryMaintenanceReadOptions,
): RuntimeModule {
  let stopped = false;
  const scopeDir = async (
    target: MemoryTarget,
    context: CanopyHandlerContext,
  ): Promise<string> => {
    if (target.scope === 'user') return join(options.dataRoot, 'memory');
    if (options.workspaceKnown === undefined)
      throw workspaceMemoryUnavailable();
    if (!(await options.workspaceKnown(target.workspaceId, context)))
      throw workspaceNotFound(target.workspaceId);
    return join(options.dataRoot, 'workspaces', target.workspaceId, 'memory');
  };
  return defineRuntimeModule({
    name: 'core.memory.maintenance.read',
    plane: 'core',
    services: [
      {
        name: 'core.memory.maintenance.read',
        plane: 'core',
        // Before the shared workspace reads stop (phase 4): a read that comes
        // later is refused, so it never loads them again.
        stop: {
          3: (): void => {
            stopped = true;
          },
        },
      },
    ],
    definitions: {
      queries: {
        'core.memory.snapshot.list':
          CORE_MEMORY_MAINTENANCE_QUERY_DEFINITIONS[
            'core.memory.snapshot.list'
          ],
      },
      instructions: {},
      streams: {},
    },
    handlers: {
      queries: {
        'core.memory.snapshot.list': async ({ target }, context) => {
          if (stopped) throw memoryReadsStopped();
          const dir = await scopeDir(target, context);
          const [files, snapshots] = await Promise.all([
            listMemoryReplacementFiles(dir, options.dataRoot),
            listLocalMemorySnapshots(dir, options.dataRoot),
          ]);
          return {
            revision: memoryReplacementRevision(files),
            snapshots: snapshots.map((snapshot) => ({
              snapshotId: snapshot.id,
              createdAt: snapshot.createdAt,
              reason: snapshot.reason,
              topicCount: snapshot.topicCount,
            })),
          };
        },
      },
      instructions: {},
      streams: {},
    },
  });
}
