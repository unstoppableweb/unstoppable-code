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

export const CORE_ARCHIVE_LIST_CALLER_GRANTS = [ARCHIVE_GRANTS.read] as const;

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

export type CoreArchiveChatGetHandler = CanopyDispatcherHandlerMap<
  Pick<typeof CORE_ARCHIVE_QUERY_DEFINITIONS, 'core.archive.chat.get'>
>['core.archive.chat.get'];

export function createCoreArchiveListReadModule(
  host: CoreArchiveHost,
  chatGet?: CoreArchiveChatGetHandler,
): RuntimeModule {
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

export type CoreArchiveChatReadHandlers = CanopyDispatcherHandlerMap<
  typeof CORE_ARCHIVE_CHAT_READ_QUERY_DEFINITIONS
>;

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
