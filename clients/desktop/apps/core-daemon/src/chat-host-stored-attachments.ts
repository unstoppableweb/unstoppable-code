import { realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute } from 'node:path';
import {
  CanopyOperationError,
  defineRuntimeModule,
  isDesktopPeerCaller,
  type CanopyHandlerContext,
  type RuntimeModule,
} from '@canopy/core-runtime';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import {
  storedAttachmentsOf,
  storedMentionsOf,
} from '@canopy/core-runtime/node/chat/stored-attachments';
import { isValidId } from '@canopy/core-runtime/node/identifiers';
import { worktreeIdForStorageKey } from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import {
  STORAGE_OWNERSHIP,
  type StorageOwnershipRow,
} from '@canopy/core-runtime/storage';
import {
  CORE_CHAT_STORED_ATTACHMENTS_QUERY_DEFINITIONS,
  type CoreChatStoredAttachment,
  type CoreChatStoredAttachmentsGetParams,
  type CoreChatStoredAttachmentsGetResult,
} from '@canopy/protocol/canopy-core';
import { historyBackend } from './chat-host-history-transcript';
import { currentPageFiles, type PagePromptFiles } from './chat-host-page-files';
import {
  admitChatReadScope,
  assertDerivedChatStorageConfined,
  assertNoSymlinkChain,
  assertTranscriptSourceServed,
  translateChatReadError,
} from './chat-host-reads';

export const DAEMON_CHAT_STORED_ATTACHMENT_OPERATIONS = [
  'core.chat.storedAttachments.get',
] as const;

export interface DaemonChatStoredAttachmentsModuleOptions {
  readonly getRepository: () => ChatStateV2Repository | undefined;
  readonly dataRoot: string;
  readonly ownershipRows?: readonly StorageOwnershipRow[];
}

type StoredMessage = Awaited<
  ReturnType<ChatStateV2Repository['readStoredParentMessage']>
>;

type StoredMessages = ReadonlyMap<string, PagePromptFiles>;

const SINGLE_READS = 8;
const TAIL_PAGES = 2;

async function isDataRoot(path: string, dataRoot: string): Promise<boolean> {
  if (path === dataRoot) return true;
  try {
    return (await realpath(path)) === dataRoot;
  } catch {
    return false;
  }
}

async function taskFolders(
  dataRoot: string,
  asked: CoreChatStoredAttachmentsGetParams['scope'],
  paths: readonly string[],
): Promise<(path: string) => CoreChatStoredAttachment['folder']> {
  const folders = new Map<string, CoreChatStoredAttachment['folder']>();
  const roots = new Map<string, Promise<boolean>>();
  for (const folder of new Set(paths.map((path) => dirname(path)))) {
    const attachments = dirname(folder);
    const workspace = dirname(attachments);
    const workspaces = dirname(workspace);
    const workspaceId = basename(workspace);
    const storageKey = basename(folder);
    if (
      !isAbsolute(folder) ||
      basename(attachments) !== 'attachments' ||
      !['workspaces', 'app-workspaces'].includes(basename(workspaces)) ||
      !isValidId(workspaceId) ||
      ['', '.', '..'].includes(storageKey)
    )
      continue;
    const root = dirname(workspaces);
    const known = roots.get(root) ?? isDataRoot(root, dataRoot);
    roots.set(root, known);
    if (!(await known)) continue;
    const worktreeId = worktreeIdForStorageKey(workspaceId, storageKey);
    if (workspaceId !== asked.workspaceId || worktreeId !== asked.worktreeId)
      folders.set(folder, { workspaceId, worktreeId });
  }
  return (path) => folders.get(dirname(path));
}

export function createDaemonChatStoredAttachmentsModule(
  options: DaemonChatStoredAttachmentsModuleOptions,
): RuntimeModule {
  const { dataRoot, ownershipRows = STORAGE_OWNERSHIP } = options;

  async function readMessages(
    { scope, standaloneHistory }: CoreChatStoredAttachmentsGetParams,
    ids: ReadonlySet<string>,
    signal: AbortSignal,
  ): Promise<StoredMessages> {
    const found = new Map<string, NonNullable<StoredMessage>>();
    const readEach = async (
      read: (messageId: string) => Promise<StoredMessage>,
    ): Promise<StoredMessages> => {
      for (const id of ids) {
        if (found.has(id)) continue;
        if (signal.aborted)
          throw new CanopyOperationError({
            kind: 'cancelled',
            message: 'The attachment read was cancelled.',
            retry: { kind: 'never' },
          });
        const message = await read(id);
        if (message) found.set(id, message);
      }
      return found;
    };
    if (standaloneHistory) {
      const backend = await historyBackend(
        dataRoot,
        scope,
        assertNoSymlinkChain,
        { ownershipRows },
      );
      return readEach((id) =>
        backend.readStoredParentMessage(scope.chatId, id),
      );
    }
    const repository = options.getRepository();
    if (!repository)
      throw new CanopyOperationError({
        kind: 'unavailable',
        message: 'The daemon chat state host is not ready.',
        retry: { kind: 'never' },
      });
    await assertDerivedChatStorageConfined(dataRoot, scope);
    const chatScope = {
      projectId: scope.workspaceId,
      worktreeId: scope.worktreeId,
    };
    const paged = await currentPageFiles(
      repository,
      chatScope,
      scope.chatId,
      ids,
    );
    if (paged) return paged;
    if (ids.size > SINGLE_READS) {
      let pages = 0;
      await repository.readTranscriptTail(
        chatScope,
        scope.chatId,
        { chatIds: [] },
        {
          fromState: () => undefined,
          reachedStart: (_value, page) => {
            for (const message of page)
              if (ids.has(message.id)) found.set(message.id, message);
            pages += 1;
            return found.size === ids.size || pages >= TAIL_PAGES;
          },
        },
      );
    }
    return readEach((id) =>
      repository.readStoredParentMessage(chatScope, scope.chatId, id),
    );
  }

  async function read(
    params: CoreChatStoredAttachmentsGetParams,
    context: CanopyHandlerContext,
  ): Promise<CoreChatStoredAttachmentsGetResult> {
    if (!isDesktopPeerCaller(context.caller))
      throw new CanopyOperationError({
        kind: 'permission_denied',
        message: "Only the launching desktop reads a message's files.",
        retry: { kind: 'never' },
      });
    admitChatReadScope(params.scope, context.caller);
    assertTranscriptSourceServed(params, context);
    try {
      const ids = new Set(params.messageIds);
      const stored = await readMessages(params, ids, context.signal);
      const folderOf = await taskFolders(
        dataRoot,
        params.scope,
        [...stored.values()].flatMap(
          (message) => message.attachmentPaths ?? [],
        ),
      );
      return {
        messages: [...ids].flatMap((messageId) => {
          const message = stored.get(messageId);
          if (!message) return [];
          const mentions = storedMentionsOf(message);
          return message.attachmentPaths?.length || mentions.length > 0
            ? [
                {
                  messageId,
                  ...storedAttachmentsOf(message, folderOf),
                  ...(mentions.length > 0 && { mentions }),
                },
              ]
            : [];
        }),
        unknownMessageIds: [...ids].filter((id) => !stored.has(id)),
      };
    } catch (error) {
      return translateChatReadError(error, 'list');
    }
  }

  return defineRuntimeModule({
    name: 'core.daemon.chat-stored-attachments',
    plane: 'core',
    definitions: {
      queries: {
        'core.chat.storedAttachments.get':
          CORE_CHAT_STORED_ATTACHMENTS_QUERY_DEFINITIONS[
            'core.chat.storedAttachments.get'
          ],
      },
      instructions: {},
      streams: {},
    },
    handlers: {
      queries: { 'core.chat.storedAttachments.get': read },
      instructions: {},
      streams: {},
    },
  });
}
