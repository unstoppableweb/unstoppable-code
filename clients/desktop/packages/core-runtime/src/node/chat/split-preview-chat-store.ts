import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { normalizeLegacyPersistedChatTab } from '@canopy/agent-transcript/chat-state/persisted-chat-state';
import type { PersistedChatMessage } from '@canopy/agent-transcript/types';
import { CanopyOperationError } from '../../runtime/errors';
import {
  ChatStorageV2,
  type ChatIndexEntry,
  type ChatMigrationEntry,
} from './storage/chat-storage-v2';
import { ChatTranscriptLog } from './storage/chat-transcript-log';

export interface SplitPreviewChatTabRecord {
  readonly id: string;
  readonly title: string;
  readonly kind?: string;
  readonly selectedRepoId?: string;
  readonly filePath?: string;
  readonly transcript?: unknown;
  readonly pendingRevertAttachmentPath?: string;
  readonly messages?: readonly {
    readonly attachmentPaths?: readonly string[];
    readonly attachmentPromptContexts?: readonly {
      readonly attachmentPath: string;
    }[];
    readonly blocks?: readonly {
      readonly type?: string;
      readonly attachmentPath?: string;
    }[];
  }[];
  readonly [key: string]: unknown;
}

export interface SplitPreviewArchivedChatRecord {
  readonly tab: SplitPreviewChatTabRecord;
  readonly [key: string]: unknown;
}

export interface SplitPreviewChatStoreReaders {
  readonly readChatTabs: (
    workspaceId: string,
    worktreeStorageKey: string,
    signal?: AbortSignal,
  ) => Promise<readonly SplitPreviewChatTabRecord[]>;
  readonly readChatArchives: (
    workspaceId: string,
    worktreeStorageKey: string,
    signal?: AbortSignal,
  ) => Promise<readonly SplitPreviewArchivedChatRecord[]>;
  readonly readChatTranscriptAttachmentPaths: (
    workspaceId: string,
    worktreeId: string,
    worktreeStorageKey: string,
    tab: SplitPreviewChatTabRecord,
    signal?: AbortSignal,
  ) => Promise<readonly string[]>;
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (!signal?.aborted) return;
  throw new CanopyOperationError({
    kind: 'cancelled',
    message: 'Split temporary workspace preview was cancelled.',
    retry: { kind: 'never' },
  });
}

function isMissingFileError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'ENOENT'
  );
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isSplitPreviewChatTabRecord(
  value: unknown,
): value is SplitPreviewChatTabRecord {
  return (
    isPlainRecord(value) &&
    typeof value.id === 'string' &&
    typeof value.title === 'string'
  );
}

function isSplitPreviewArchivedChatRecord(
  value: unknown,
): value is SplitPreviewArchivedChatRecord {
  return isPlainRecord(value) && isSplitPreviewChatTabRecord(value.tab);
}

async function readOptionalJsonFile(filePath: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(filePath, 'utf8'));
  } catch (error) {
    if (isMissingFileError(error)) return null;
    throw error;
  }
}

function projectV2IndexEntryToLegacyTab(
  entry: ChatIndexEntry,
): SplitPreviewChatTabRecord {
  const { transcript, ...metadata } = entry;
  const normalized = normalizeLegacyPersistedChatTab({
    ...metadata,
    messages: [],
  });
  const { messages: _omitted, ...withoutMessages } = normalized;
  void _omitted;
  return {
    ...withoutMessages,
    transcript,
  };
}

function messageAttachmentPaths(message: PersistedChatMessage): string[] {
  const paths: string[] = [];
  if (message.attachmentPaths) {
    paths.push(...message.attachmentPaths);
  }
  for (const context of message.attachmentPromptContexts ?? []) {
    paths.push(context.attachmentPath);
  }
  for (const block of message.blocks) {
    if (block.type === 'revert_info' && block.attachmentPath) {
      paths.push(block.attachmentPath);
    }
  }
  return paths;
}

/**
 * Read-only chat store readers for `core.workspace.splitTemporary.preview`
 * supporting both canonical V2 (`ChatStorageV2` v2/v3/v4 indexes +
 * `ChatTranscriptLog`) and legacy V1 JSON files. Produces the exact own-property
 * tab projection used by `ChatStateService.getCompatibilityTabs` so
 * `previewRevision` matches legacy `previewSplitTemporaryWorkspaceWorktree`
 * byte-for-byte.
 */
export function createSplitPreviewChatStoreReaders(
  workspacesRoot: string,
): SplitPreviewChatStoreReaders {
  const openStorage = (
    workspaceId: string,
    storageKey: string,
  ): ChatStorageV2 =>
    ChatStorageV2.fromLegacyPaths(
      {
        tabs: join(workspacesRoot, workspaceId, 'chats', `${storageKey}.json`),
        archives: join(
          workspacesRoot,
          workspaceId,
          'chat-archives',
          `${storageKey}.json`,
        ),
        journal: join(
          workspacesRoot,
          workspaceId,
          'chat-journals',
          `${storageKey}.jsonl`,
        ),
      },
      { maxManifestVersion: 4 },
    );

  return {
    readChatTabs: async (workspaceId, storageKey, signal) => {
      throwIfAborted(signal);
      const storage = openStorage(workspaceId, storageKey);
      if ((await storage.authority()) === 'v2') {
        throwIfAborted(signal);
        const { live } = await storage.indexes();
        return live.tabs.map(projectV2IndexEntryToLegacyTab);
      }
      const parsed = await readOptionalJsonFile(
        join(workspacesRoot, workspaceId, 'chats', `${storageKey}.json`),
      );
      if (!isPlainRecord(parsed) || !Array.isArray(parsed.tabs)) return [];
      return parsed.tabs.filter(isSplitPreviewChatTabRecord);
    },
    readChatArchives: async (workspaceId, storageKey, signal) => {
      throwIfAborted(signal);
      const storage = openStorage(workspaceId, storageKey);
      if ((await storage.authority()) === 'v2') {
        throwIfAborted(signal);
        const { archive } = await storage.indexes();
        return archive.archived.map((entry) => ({
          ...entry,
          tab: projectV2IndexEntryToLegacyTab(entry.tab),
        }));
      }
      const parsed = await readOptionalJsonFile(
        join(
          workspacesRoot,
          workspaceId,
          'chat-archives',
          `${storageKey}.json`,
        ),
      );
      if (!isPlainRecord(parsed) || !Array.isArray(parsed.archived)) return [];
      return parsed.archived.filter(isSplitPreviewArchivedChatRecord);
    },
    readChatTranscriptAttachmentPaths: async (
      workspaceId,
      _worktreeId,
      storageKey,
      tab,
      signal,
    ) => {
      throwIfAborted(signal);
      const paths: string[] = tab.pendingRevertAttachmentPath
        ? [tab.pendingRevertAttachmentPath]
        : [];
      if (tab.kind === 'file') {
        return paths;
      }
      const storage = openStorage(workspaceId, storageKey);
      if ((await storage.authority()) !== 'v2') {
        return paths;
      }
      const transcript = new ChatTranscriptLog(
        join(storage.directory, 'transcripts'),
        undefined,
        { readOnly: true, sealing: storage.sealing },
      );
      for await (const message of transcript.iterate(tab.id)) {
        throwIfAborted(signal);
        paths.push(...messageAttachmentPaths(message));
      }
      for (const message of await transcript.activeMessages(tab.id)) {
        throwIfAborted(signal);
        paths.push(...messageAttachmentPaths(message));
      }
      return paths;
    },
  };
}

/**
 * Seeds a canonical V2 chat scope for split-preview daemon tests without
 * importing `chat-storage-v2` into `apps/core-daemon/src` (S4 boundary).
 */
export async function seedSplitPreviewV2ChatScopeForTest(input: {
  readonly workspacesRoot: string;
  readonly workspaceId: string;
  readonly storageKey: string;
  readonly activeTabId: string;
  readonly tabs: readonly {
    readonly id: string;
    readonly title: string;
    readonly createdAt: string;
    readonly selectedRepoId?: string;
    readonly messages: readonly PersistedChatMessage[];
  }[];
}): Promise<'v1' | 'v2'> {
  const storage = ChatStorageV2.fromLegacyPaths(
    {
      tabs: join(
        input.workspacesRoot,
        input.workspaceId,
        'chats',
        `${input.storageKey}.json`,
      ),
      archives: join(
        input.workspacesRoot,
        input.workspaceId,
        'chat-archives',
        `${input.storageKey}.json`,
      ),
      journal: join(
        input.workspacesRoot,
        input.workspaceId,
        'chat-journals',
        `${input.storageKey}.jsonl`,
      ),
    },
    { maxManifestVersion: 4 },
  );
  await storage.migrate(() =>
    Promise.resolve({
      revision: 1,
      index: { activeTabId: input.activeTabId, runtimeByChatId: {} },
      recovery: {
        receipts: [],
        mutationIds: [],
        removedTabIds: [],
        removedArchiveEntryIds: [],
        removedMessageIds: [],
      },
      chats: (async function* (): AsyncGenerator<ChatMigrationEntry> {
        await Promise.resolve();
        for (const tab of input.tabs) {
          yield {
            metadata: {
              id: tab.id,
              title: tab.title,
              createdAt: tab.createdAt,
              ...(tab.selectedRepoId !== undefined
                ? { selectedRepoId: tab.selectedRepoId }
                : {}),
            },
            messages:
              (async function* (): AsyncGenerator<PersistedChatMessage> {
                await Promise.resolve();
                for (const message of tab.messages) {
                  yield message;
                }
              })(),
          };
        }
      })(),
    }),
  );
  return storage.authority();
}
