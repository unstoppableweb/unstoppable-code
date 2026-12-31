import { readHistoryZipPage } from './chat-host-history-zip';
import { readdir, realpath, stat } from 'node:fs/promises';
import { join } from 'node:path';
import {
  CanopyOperationError,
  defineRuntimeModule,
  type CanopyHandlerContext,
  type RuntimeModule,
} from '@canopy/core-runtime';
import { readStandaloneHistorySummary } from '@canopy/core-runtime/node/chat/history-archive';
import { isMissingFile } from '@canopy/core-runtime/node/chat/history-archive-open';
import {
  buildHistoryEntry,
  readHistoryArchiveListing,
  readHistoryChatMetaFile,
} from '@canopy/core-runtime/node/chat/history-index';
import {
  isValidId,
  isWindowsDeviceName,
} from '@canopy/core-runtime/node/identifiers';
import {
  CORE_CHAT_HISTORY_RECORD_QUERY_DEFINITIONS,
  HistoryRecordMetadataSchema,
  type ChatHistoryRecord,
  type ChatHistoryRecordsParams,
  type ChatHistoryRecordsResult,
} from '@canopy/protocol/canopy-core';
import {
  assertBundleTreeHasNoLinks,
  ChatStorageNewerFormatError,
  chatStorageScopeIds,
  rootMayHoldSharedRun,
} from './chat-host-ports';
import { admitChatReadScope, assertNoSymlinkChain } from './chat-host-reads';
import { servesHistoryScope } from './chat-host-history-transcript';

type Scope = ChatHistoryRecordsParams['scope'];

function safeId(id: string): boolean {
  return isValidId(id) && !isWindowsDeviceName(id);
}

function admitHistory(scope: Scope, context: CanopyHandlerContext): void {
  admitChatReadScope(scope, context.caller);
  if (!servesHistoryScope(scope, context))
    throw new CanopyOperationError({
      kind: 'permission_denied',
      message:
        'Archived chat history requires the local desktop and home scope.',
      retry: { kind: 'never' },
    });
}

function readFailed(error: unknown): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'failed_precondition',
      code: 'core.chat.history.readFailed',
      message: 'Archived chat history could not be read.',
      retry: { kind: 'never' },
    },
    error,
  );
}

async function readRecord(
  dataRoot: string,
  params: ChatHistoryRecordsParams,
  realRoot: string,
  chatId: string,
): Promise<ChatHistoryRecord> {
  const {
    scope: { workspaceId },
    view,
  } = params;
  if (!safeId(chatId)) throw new Error('Invalid archive identifier');
  const workspaces = join(dataRoot, 'workspaces');
  const root = join(workspaces, workspaceId, 'chat-history', chatId);
  const listing = (): ReturnType<typeof readHistoryArchiveListing> =>
    readHistoryArchiveListing(chatId, join(root, 'conversation.json'));
  const metadata = async (): Promise<NonNullable<
    ChatHistoryRecord['metadata']
  > | null> => {
    const value = await readHistoryChatMetaFile(
      join(root, 'meta.json'),
      (raw): raw is NonNullable<ChatHistoryRecord['metadata']> =>
        HistoryRecordMetadataSchema.safeParse(raw).success,
    );
    if (!value) return null;
    if (value.id !== chatId) throw new Error('Mismatched archive metadata');
    return HistoryRecordMetadataSchema.parse(value);
  };
  if (view === 'ids') return { chatId };
  try {
    if (view === 'fingerprint') {
      const segments = ['workspaces', workspaceId, 'chat-history', chatId];
      const info = await stat(root);
      let mtimeMs = Math.trunc(info.mtimeMs);
      let sizeBytes = info.size;
      for (const name of ['meta.json', 'conversation.json']) {
        if (
          !(await assertNoSymlinkChain(
            dataRoot,
            [...segments, name],
            'file',
            realRoot,
          ))
        )
          continue;
        const file = await stat(join(root, name));
        mtimeMs = Math.max(mtimeMs, Math.trunc(file.mtimeMs));
        sizeBytes += file.size;
      }
      return { chatId, fingerprint: { mtimeMs, sizeBytes } };
    }
    if (view === 'metadata') {
      if (
        !(await assertNoSymlinkChain(
          dataRoot,
          ['workspaces', workspaceId, 'chat-history', chatId, 'meta.json'],
          'file',
          realRoot,
        ))
      )
        return { chatId };
      const meta = await metadata();
      return { chatId, ...(meta && { metadata: meta }) };
    }
    await assertBundleTreeHasNoLinks(root);
    if (view === 'index') {
      const index = await buildHistoryEntry(
        chatId,
        () => metadata().catch(() => null),
        listing,
        () => readStandaloneHistorySummary(workspaces, workspaceId, chatId),
      );
      return { chatId, ...(index && { index }) };
    }
    const row = await listing();
    return { chatId, ...(row && { listing: row }) };
  } catch (error) {
    return {
      chatId,
      unreadable: true,
      ...(error instanceof ChatStorageNewerFormatError && {
        newerFormat: true,
      }),
    };
  }
}

async function readRecords(
  dataRoot: string,
  params: ChatHistoryRecordsParams,
  context: CanopyHandlerContext,
): Promise<ChatHistoryRecordsResult> {
  const segments = ['workspaces', params.scope.workspaceId, 'chat-history'];
  const root = await realpath(dataRoot);
  if (params.chatId) {
    if (!safeId(params.chatId)) throw new Error('Invalid archive identifier');
    if (
      !(await assertNoSymlinkChain(
        dataRoot,
        [...segments, params.chatId],
        'directory',
        root,
      ))
    )
      return { records: [] };
    return {
      records: [await readRecord(dataRoot, params, root, params.chatId)],
    };
  }
  if (!(await assertNoSymlinkChain(dataRoot, segments, 'directory', root)))
    return { records: [] };
  const entries = await readdir(join(dataRoot, ...segments), {
    withFileTypes: true,
  });
  const ids = entries
    .filter(
      (entry) =>
        entry.isDirectory() &&
        safeId(entry.name) &&
        (!params.after || entry.name > params.after),
    )
    .map((entry) => entry.name)
    .sort();
  const records: ChatHistoryRecord[] = [];
  for (const id of ids.slice(0, 64)) {
    context.signal?.throwIfAborted();
    records.push(await readRecord(dataRoot, params, root, id));
  }
  return { records, ...(ids.length > 64 && { next: ids[63] }) };
}

async function checkHistory(dataRoot: string, scope: Scope): Promise<boolean> {
  const segments = ['workspaces', scope.workspaceId, 'chat-history'];
  if (
    !(await assertNoSymlinkChain(
      dataRoot,
      segments,
      'directory',
      await realpath(dataRoot),
    ))
  )
    return false;
  const history = join(dataRoot, ...segments);
  for (const entry of await readdir(history, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) return true;
    if (!entry.isDirectory()) continue;
    const root = join(history, entry.name);
    await assertBundleTreeHasNoLinks(root);
    const older = await stat(join(root, 'conversation.json')).catch(
      (error: unknown) => {
        if (isMissingFile(error)) return null;
        throw error;
      },
    );
    if (
      (older && !(await chatStorageScopeIds(root)).length) ||
      (await rootMayHoldSharedRun(root))
    )
      return true;
  }
  return false;
}

export function createDaemonChatHistoryRecordsModule(
  dataRoot: string,
): RuntimeModule {
  return defineRuntimeModule({
    name: 'core.daemon.chat-history-records',
    plane: 'core',
    definitions: {
      queries: CORE_CHAT_HISTORY_RECORD_QUERY_DEFINITIONS,
      instructions: {},
      streams: {},
    },
    handlers: {
      queries: {
        'core.chat.history.records.page': async (params, context) => {
          admitHistory(params.scope, context);
          try {
            return await readRecords(dataRoot, params, context);
          } catch (error) {
            throw readFailed(error);
          }
        },
        'core.chat.history.zip.page': async (params, context) => {
          admitHistory(params.scope, context);
          return readHistoryZipPage(dataRoot, params).catch(() => ({
            kind: 'skip' as const,
            reason: 'inaccessible' as const,
          }));
        },
        'core.chat.history.sharedRun.check': async ({ scope }, context) => {
          admitHistory(scope, context);
          return {
            mayHoldSharedRun: await checkHistory(dataRoot, scope).catch(
              () => true,
            ),
          };
        },
      },
      instructions: {},
      streams: {},
    },
  });
}
