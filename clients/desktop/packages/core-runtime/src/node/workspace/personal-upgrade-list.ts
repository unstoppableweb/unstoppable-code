import { isAbsolute, join, win32 } from 'node:path';
import {
  CORE_WORKSPACE_PERSONAL_UPGRADE_QUERY_DEFINITIONS,
  type CoreWorkspacePersonalUpgradeProject,
} from '@canopy/protocol/canopy-core';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';
import { CanopyOperationError } from '../../runtime/errors';
import { isValidId } from '../identifiers';
import { readNodeW5File } from '../w5/file-store';
import { createW5RecordImageReaders } from '../w5/record-image-repositories';
import type {
  W5WorktreeListReadRow,
  W5WorktreeListRow,
} from '../w5/worktree-list-repository';
import { normalizeCoreWorkspaceActivitySectionOrder } from './core-workspace-projection';

export const CORE_WORKSPACE_PERSONAL_UPGRADE_OPERATIONS: readonly string[] = [
  'core.workspace.personalUpgrade.list',
];

export interface CoreWorkspacePersonalUpgradeListOptions {
  /** The canonical data root the daemon serves. */
  readonly dataRoot: string;
  /** Path flavor of the serving host (`win32` accepts drive/UNC paths). */
  readonly pathFlavor?: 'posix' | 'win32';
  /** Counts committed archived containers for a workspace; never throws. */
  readonly countArchivedContainers: (workspaceId: string) => Promise<number>;
}

function isHostAbsolute(value: string, pathFlavor: 'posix' | 'win32'): boolean {
  return pathFlavor === 'win32' ? win32.isAbsolute(value) : isAbsolute(value);
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (!signal?.aborted) return;
  throw new CanopyOperationError({
    kind: 'cancelled',
    message: 'Personal project listing was cancelled.',
    retry: { kind: 'never' },
  });
}

function minimalWorktreeRow(row: W5WorktreeListReadRow): W5WorktreeListRow {
  return row;
}

/**
 * The daemon's `core.workspace.personalUpgrade.list` (CAN-9912): lists
 * personal single-repo and multi-repo projects eligible for preview before
 * upgrading a Personal account to a Team. Pure read over the daemon's W5
 * workspace index, manifests, committed worktree lists, and archived container
 * counts. Returns only portable metadata with zero host paths on the wire.
 */
export function createCoreWorkspacePersonalUpgradeListModule(
  options: CoreWorkspacePersonalUpgradeListOptions,
): RuntimeModule {
  const workspacesRoot = join(options.dataRoot, 'workspaces');
  const pathFlavor = options.pathFlavor ?? 'posix';
  const readers = createW5RecordImageReaders({
    root: () => workspacesRoot,
    store: { read: readNodeW5File },
  });
  const indexReader = readers.index(normalizeCoreWorkspaceActivitySectionOrder);
  const manifestReader = readers.manifest();
  const worktreeReader = readers.worktrees(minimalWorktreeRow);

  return defineRuntimeModule({
    name: 'core.workspace.personalUpgrade.list',
    plane: 'core',
    services: [],
    definitions: {
      queries: CORE_WORKSPACE_PERSONAL_UPGRADE_QUERY_DEFINITIONS,
      instructions: {},
      streams: {},
    },
    handlers: {
      queries: {
        'core.workspace.personalUpgrade.list': async (_params, context) => {
          throwIfAborted(context.signal);
          const index = await indexReader.readStored();
          if (index.authority !== 'ok' && index.authority !== 'absent') {
            throw new CanopyOperationError({
              kind: 'failed_precondition',
              code: 'core.workspace.invalidState',
              message: 'Workspace index unavailable',
              retry: { kind: 'never' },
            });
          }
          throwIfAborted(context.signal);
          const sorted = [...index.entries].sort(
            (left, right) => left.order - right.order,
          );
          const rows = await Promise.all(
            sorted.map(
              async ({
                id,
                name,
                type,
              }): Promise<CoreWorkspacePersonalUpgradeProject | null> => {
                if (type !== 'single-repo' && type !== 'multi-repo') {
                  return null;
                }
                if (!isValidId(id)) return null;
                const manifest = await manifestReader.read(id);
                throwIfAborted(context.signal);
                if (manifest.authority !== 'ok') return null;
                const { owner, repoPath, temporary, alwaysShow } =
                  manifest.document;
                // A malformed owner is also ineligible until ownership can be read.
                if (owner !== undefined) return null;
                if (
                  type === 'single-repo' &&
                  (typeof repoPath !== 'string' ||
                    !isHostAbsolute(repoPath, pathFlavor))
                ) {
                  return null;
                }
                if (
                  type === 'multi-repo' &&
                  temporary === true &&
                  alwaysShow !== true
                ) {
                  const list = await worktreeReader.read(id);
                  throwIfAborted(context.signal);
                  const hasWorktrees =
                    list.authority === 'ok' && list.worktrees.length > 0;
                  if (!hasWorktrees) {
                    const archived = await options
                      .countArchivedContainers(id)
                      .catch(() => 0);
                    throwIfAborted(context.signal);
                    if (archived === 0) return null;
                  }
                }
                return { workspaceId: id, name, kind: type };
              },
            ),
          );
          return {
            projects: rows.filter(
              (row): row is CoreWorkspacePersonalUpgradeProject => row !== null,
            ),
          };
        },
      },
      instructions: {},
      streams: {},
    },
  });
}
