import type { PersistedChatTab } from '@canopy/agent-transcript/chat-state/types';
import { isRecord } from '../../../type-guards';
import type { ChatIndexEntry } from '../../storage/chat-storage-indexes';

export interface ChatCopySources {
  readonly chatIds: readonly string[];
  readonly incomplete?: true;
  readonly sessionId?: string;
}

export type ChatCopyRecord =
  | {
      readonly createdAt: string;
      readonly chatIds: readonly string[];
      readonly incomplete?: true;
      readonly ownSessionId?: string;
    }
  | 'unreadable';

type CopiedChat = Pick<
  ChatIndexEntry,
  | 'id'
  | 'kind'
  | 'copiedFrom'
  | 'forkedFrom'
  | 'adhocMigrationSource'
  | 'sdkSessionId'
>;

const ID_MAX = 512;

const isId = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= ID_MAX;

function readSaved(value: unknown): ChatCopySources | undefined {
  if (!isRecord(value) || !Array.isArray(value.chatIds)) return undefined;
  const chatIds: unknown[] = value.chatIds;
  const { incomplete, sessionId } = value;
  if (
    !chatIds.every(isId) ||
    (incomplete !== undefined && incomplete !== true) ||
    (sessionId !== undefined && !isId(sessionId))
  )
    return undefined;
  return {
    chatIds,
    ...(incomplete === true && { incomplete }),
    ...(sessionId !== undefined && { sessionId }),
  };
}

function sourcesOf(chat: CopiedChat): ChatCopySources | 'unreadable' {
  const { copiedFrom, forkedFrom, adhocMigrationSource } = chat;
  const saved = readSaved(copiedFrom);
  if (copiedFrom !== undefined && !saved) return 'unreadable';
  const incomplete = saved
    ? saved.incomplete === true
    : forkedFrom !== undefined || adhocMigrationSource !== undefined;
  const chatIds = new Set([
    ...(saved?.chatIds ?? []),
    ...[forkedFrom?.chatId, adhocMigrationSource?.tabId].filter(isId),
  ]);
  chatIds.delete(chat.id);
  return {
    chatIds: [...chatIds],
    ...(incomplete && { incomplete }),
    ...(saved?.sessionId !== undefined && { sessionId: saved.sessionId }),
  };
}

export function copiedFromChat(source: CopiedChat, targetId: string): unknown {
  if (source.id === targetId) return source.copiedFrom;
  if (source.kind === 'file') return undefined;
  const sources = sourcesOf(source);
  if (sources === 'unreadable') return source.copiedFrom;
  const sessionId = source.sdkSessionId ?? sources.sessionId;
  return {
    chatIds: [...new Set([...sources.chatIds, source.id])],
    ...(sources.incomplete && {
      incomplete: sources.incomplete,
      ...(isId(sessionId) && { sessionId }),
    }),
  } satisfies ChatCopySources;
}

export function copiedFromOutside(
  tab: Pick<PersistedChatTab, 'kind' | 'sdkSessionId'>,
  claimed?: unknown,
): ChatCopySources | undefined {
  if (tab.kind === 'file') return undefined;
  return {
    chatIds: readSaved(claimed)?.chatIds ?? [],
    incomplete: true,
    ...(isId(tab.sdkSessionId) && { sessionId: tab.sdkSessionId }),
  };
}

export function startsWithHistory(tab: PersistedChatTab): boolean {
  if (tab.kind === 'file') return false;
  if (tab.sdkSessionId !== undefined) return true;
  return (
    Object.prototype.propertyIsEnumerable.call(tab, 'messages') &&
    tab.messages.some(({ role }) => role === 'assistant')
  );
}

export function chatCopyRecord(chat: ChatIndexEntry): ChatCopyRecord {
  const sources = sourcesOf(chat);
  if (sources === 'unreadable') return sources;
  const { sdkSessionId, claudeForkSessionOnNextSend } = chat;
  const ownsSession =
    isId(sdkSessionId) &&
    claudeForkSessionOnNextSend !== true &&
    sdkSessionId !== sources.sessionId;
  return {
    createdAt: chat.createdAt,
    chatIds: sources.chatIds,
    ...(sources.incomplete && {
      incomplete: sources.incomplete,
      ...(ownsSession && { ownSessionId: sdkSessionId }),
    }),
  };
}
