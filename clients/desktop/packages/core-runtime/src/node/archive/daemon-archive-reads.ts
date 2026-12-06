import { join } from 'node:path';
import {
  ARCHIVE_GRANTS,
  CORE_ARCHIVE_QUERY_DEFINITIONS,
} from '@canopy/protocol/canopy-core';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';
import { readNodeW5File } from '../w5/file-store';
import { createW5RecordImageReaders } from '../w5/record-image-repositories';
import { normalizeCoreWorkspaceActivitySectionOrder } from '../workspace/core-workspace-projection';
import {
  createCoreArchiveListQueries,
  type CoreArchiveHost,
} from './core-archive-list';

/*
 * CAN-4098: the daemon's read-only `core.archive.container.list`. Electron
 * main stays the archive's writer: the daemon reads the manifests main
 * commits, never purges an expired container and never measures disk usage.
 */

/** The grants a daemon client needs for the archive list. */
export const CORE_ARCHIVE_LIST_CALLER_GRANTS = [ARCHIVE_GRANTS.read] as const;

/** A project's name from the workspace index under the data root, as main's sidebar reads it. */
export function createDaemonArchiveWorkspaceNames(
  dataRoot: string,
): CoreArchiveHost['workspaceName'] {
  const index = createW5RecordImageReaders({
    root: () => join(dataRoot, 'workspaces'),
    store: { read: readNodeW5File },
  }).index(normalizeCoreWorkspaceActivitySectionOrder);
  return async (workspaceId) =>
    (await index.read()).entries.find((entry) => entry.id === workspaceId)
      ?.name ?? null;
}

/** `core.archive.container.list` over the daemon's read-only host. */
export function createCoreArchiveListReadModule(
  host: CoreArchiveHost,
): RuntimeModule {
  // The connection's lease and the read grant admit the caller; main checks
  // its own desktop authority before it routes.
  const { queries } = createCoreArchiveListQueries(host, () => undefined);
  return defineRuntimeModule({
    name: 'core.archive.list',
    plane: 'core',
    definitions: {
      queries: {
        'core.archive.container.list':
          CORE_ARCHIVE_QUERY_DEFINITIONS['core.archive.container.list'],
      },
      instructions: {},
      streams: {},
    },
    handlers: { queries, instructions: {}, streams: {} },
  });
}
