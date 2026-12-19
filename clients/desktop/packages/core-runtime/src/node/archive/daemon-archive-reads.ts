import { join } from 'node:path';
import {
  ARCHIVE_GRANTS,
  CORE_ARCHIVE_CHAT_READ_QUERY_DEFINITIONS,
  CORE_ARCHIVE_QUERY_DEFINITIONS,
} from '@canopy/protocol/canopy-core';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';
import type { CanopyDispatcherHandlerMap } from '../../runtime/types';
import { readNodeW5File } from '../w5/file-store';
import { createW5RecordImageReaders } from '../w5/record-image-repositories';
import { normalizeCoreWorkspaceActivitySectionOrder } from '../workspace/core-workspace-projection';
import {
  createCoreArchiveListQueries,
  type CoreArchiveHost,
} from './core-archive-list';

/*
 * CAN-4098: the daemon's read-only `core.archive.container.list` (and, from
 * CAN-9908, `core.archive.chat.get`). Electron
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

/** `core.archive.chat.get`'s handler; the daemon composes it (CAN-9908). */
export type CoreArchiveChatGetHandler = CanopyDispatcherHandlerMap<
  Pick<typeof CORE_ARCHIVE_QUERY_DEFINITIONS, 'core.archive.chat.get'>
>['core.archive.chat.get'];

/**
 * `core.archive.container.list` over the daemon's read-only host, and
 * `core.archive.chat.get` when `chatGet` is given (CAN-9908).
 */
export function createCoreArchiveListReadModule(
  host: CoreArchiveHost,
  chatGet?: CoreArchiveChatGetHandler,
): RuntimeModule {
  // The connection's lease and the read grant admit the caller; main checks
  // its own desktop authority before it routes.
  const { queries } = createCoreArchiveListQueries(host, () => undefined);
  const list = {
    'core.archive.container.list':
      CORE_ARCHIVE_QUERY_DEFINITIONS['core.archive.container.list'],
  };
  if (!chatGet)
    return defineRuntimeModule({
      name: 'core.archive.list',
      plane: 'core',
      definitions: { queries: list, instructions: {}, streams: {} },
      handlers: { queries, instructions: {}, streams: {} },
    });
  return defineRuntimeModule({
    name: 'core.archive.list',
    plane: 'core',
    definitions: {
      queries: {
        ...list,
        'core.archive.chat.get':
          CORE_ARCHIVE_QUERY_DEFINITIONS['core.archive.chat.get'],
      },
      instructions: {},
      streams: {},
    },
    handlers: {
      queries: { ...queries, 'core.archive.chat.get': chatGet },
      instructions: {},
      streams: {},
    },
  });
}

/** The archived container chat reads' handlers; the daemon composes them (CAN-9912). */
export type CoreArchiveChatReadHandlers = CanopyDispatcherHandlerMap<
  typeof CORE_ARCHIVE_CHAT_READ_QUERY_DEFINITIONS
>;

/** An archived container's chat list and viewer tab (CAN-9912), read-only. */
export function createCoreArchiveChatReadModule(
  queries: CoreArchiveChatReadHandlers,
): RuntimeModule {
  return defineRuntimeModule({
    name: 'core.archive.chatReads',
    plane: 'core',
    definitions: {
      queries: CORE_ARCHIVE_CHAT_READ_QUERY_DEFINITIONS,
      instructions: {},
      streams: {},
    },
    handlers: { queries, instructions: {}, streams: {} },
  });
}
