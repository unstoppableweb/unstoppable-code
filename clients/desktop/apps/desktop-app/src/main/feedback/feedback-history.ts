import { posix } from 'node:path';
import type {
  ChatHistoryZipParams,
  ChatHistoryZipResult,
} from '@canopy/protocol/canopy-core';
import {
  historyRecords,
  historyScope,
  historyZipPage,
} from '../canopy-runtime/daemon-chat-history-reads';
import type { FeedbackBundleBuilder } from './feedback-archive';

type ReadPage = (
  cursor?: ChatHistoryZipParams['cursor'],
) => Promise<ChatHistoryZipResult>;

async function loadFile(
  read: ReadPage,
  { size, revision }: Extract<ChatHistoryZipResult, { kind: 'file' }>,
  signal: AbortSignal,
): Promise<Buffer | 'changed' | 'inaccessible'> {
  const bytes = Buffer.alloc(size);
  let offset = 0;
  do {
    signal.throwIfAborted();
    const page = await read({ kind: 'bytes', offset, revision }).catch(
      () => undefined,
    );
    if (!page) return 'inaccessible';
    if (page.kind !== 'bytes') return 'changed';
    const chunk = Buffer.from(page.data, 'base64');
    if ((!chunk.length && size) || offset + chunk.length > size)
      return 'changed';
    offset += chunk.copy(bytes, offset);
  } while (offset < size);
  return bytes;
}

export async function includeStandaloneChatHistory(
  builder: FeedbackBundleBuilder,
  chatProjectId: string,
): Promise<void> {
  const scope = historyScope(chatProjectId);
  const history = posix.join('workspaces', scope.workspaceId, 'chat-history');
  async function collect(
    chatId: string,
    source: ChatHistoryZipParams['source'],
    zipPath: string,
    members: string[] = [],
  ): Promise<void> {
    const read: ReadPage = (cursor) =>
      historyZipPage({ scope, chatId, source, members, cursor });
    await builder.addHistoryEvidence(
      zipPath,
      source !== 'metadata' && source !== 'summary',
      async () => {
        let page = await read().catch(() => undefined);
        if (!page) return { kind: 'skip', reason: 'inaccessible' };
        if (page.kind === 'skip') return page;
        if (page.kind === 'file') {
          const file = page;
          return {
            kind: 'history',
            size: file.size,
            load: (signal): ReturnType<typeof loadFile> =>
              loadFile(read, file, signal),
          };
        }
        let after: string | undefined;
        while (page?.kind === 'directory') {
          for (const name of page.entries) {
            if (builder.hasReachedCollectionLimit())
              return { kind: 'directory' };
            await collect(chatId, source, posix.join(zipPath, name), [
              ...members,
              name,
            ]);
          }
          if (!page.next) return { kind: 'directory' };
          if (
            page.next !== page.entries[page.entries.length - 1] ||
            (after && page.next <= after)
          )
            break;
          after = page.next;
          page = await read({ kind: 'entries', after }).catch(() => undefined);
        }
        return { kind: 'skip', reason: 'inaccessible' };
      },
    );
  }

  const records = historyRecords(scope, 'ids');
  for (;;) {
    const row = await records.next().catch(() => undefined);
    if (!row) return builder.recordSkipped(history, 'inaccessible');
    if (row.done) return;
    const { chatId } = row.value;
    const root = posix.join(history, chatId);
    await collect(chatId, 'metadata', posix.join(root, 'meta.json'));
    await collect(chatId, 'summary', posix.join(root, 'summary.md'));
    await collect(
      chatId,
      'manifest',
      posix.join(root, 'chat-storage-manifests', chatId + '.json'),
    );
    await collect(
      chatId,
      'storage',
      posix.join(root, 'chat-storage-v2', chatId),
    );
    await collect(
      chatId,
      'conversation',
      posix.join(root, 'conversation.json'),
    );
  }
}
