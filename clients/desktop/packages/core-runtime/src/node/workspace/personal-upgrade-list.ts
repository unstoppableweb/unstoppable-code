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
  readonly dataRoot: string;
  readonly pathFlavor?: 'posix' | 'win32';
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
