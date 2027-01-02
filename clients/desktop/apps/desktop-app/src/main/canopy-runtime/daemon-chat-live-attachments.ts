import {
  IPC_CHANNELS,
  type ChatStateChangedEvent,
  type PersistedChatMessage,
} from '@canopy/desktop-shared/types';
import { setRendererMessageEncoder } from '../lib/web-contents-send';
import { isRemoteBridgeSender } from '../remote-control/host/bridge-window';
import {
  filesByMessage,
  noteMissingFiles,
  readOnDaemon,
  withinDeadline,
  withMessageFiles,
  type MessageFiles,
  type StoredAttachmentsRead,
} from './daemon-chat-stored-attachments';

const LIVE_FILES_DEADLINE_MS = 2_000;
const KEPT_MESSAGES = 500;

export interface LiveAttachmentsOptions {
  readonly read?: StoredAttachmentsRead;
  readonly deadlineMs?: number;
}

type Scope = Pick<ChatStateChangedEvent, 'projectId' | 'worktreeId'>;
type Change = ChatStateChangedEvent['changes'][number];

const keyOf = (scope: Scope, chatId: string, messageId: string): string =>
  JSON.stringify([scope.projectId, scope.worktreeId, chatId, messageId]);

function isPrompt({ role, blocks }: PersistedChatMessage): boolean {
  return (
    role === 'user' &&
    (blocks.length === 0 ||
      blocks.some((block) => block.type !== 'tool_result'))
  );
}

function mapMessages(
  change: Change,
  edit: (chatId: string, message: PersistedChatMessage) => PersistedChatMessage,
): Change {
  switch (change.type) {
    case 'message.upserted':
      return { ...change, message: edit(change.chatId, change.message) };
    case 'messages.replaced':
      return {
        ...change,
        messages: change.messages.map((message) =>
          edit(change.chatId, message),
        ),
      };
    case 'tab.upserted':
      return {
        ...change,
        tab: {
          ...change.tab,
          messages: change.tab.messages.map((message) =>
            edit(change.tab.id, message),
          ),
        },
      };
    default:
      return change;
  }
}

function isChatStateEvent(message: unknown): message is ChatStateChangedEvent {
  return (
    typeof message === 'object' &&
    message !== null &&
    'changes' in message &&
    Array.isArray(message.changes)
  );
}

function isOwnWindow(target: object): boolean {
  return (
    'id' in target &&
    typeof target.id === 'number' &&
    !isRemoteBridgeSender({ id: target.id })
  );
}

export interface LiveAttachments {
  read(event: ChatStateChangedEvent): Promise<void> | undefined;
  close(): void;
}

export function openLiveAttachments({
  read = readOnDaemon,
  deadlineMs = LIVE_FILES_DEADLINE_MS,
}: LiveAttachmentsOptions = {}): LiveAttachments {
  const kept = new Map<string, MessageFiles>();
  const keep = (key: string, files: MessageFiles | undefined): void => {
    kept.delete(key);
    if (!files) return;
    kept.set(key, files);
    const oldest = kept.size > KEPT_MESSAGES ? kept.keys().next() : undefined;
    if (oldest && !oldest.done) kept.delete(oldest.value);
  };
  const withFiles = (event: ChatStateChangedEvent): ChatStateChangedEvent => ({
    ...event,
    changes: event.changes.map((change) =>
      mapMessages(change, (chatId, message) =>
        withMessageFiles(message, kept.get(keyOf(event, chatId, message.id))),
      ),
    ),
  });
  const removeEncoder = setRendererMessageEncoder(
    IPC_CHANNELS.chatStateChanged,
    {
      encode: (target, message) =>
        kept.size > 0 && isChatStateEvent(message) && isOwnWindow(target)
          ? withFiles(message)
          : message,
      discard: () => undefined,
    },
  );

  const readChat = async (
    scope: Scope,
    chatId: string,
    ids: readonly string[],
  ): Promise<void> => {
    try {
      const found = await withinDeadline(
        () =>
          filesByMessage(
            {
              projectId: scope.projectId,
              worktreeId: scope.worktreeId,
              chatId,
            },
            ids,
            read,
          ),
        deadlineMs,
      );
      for (const id of ids) keep(keyOf(scope, chatId, id), found.get(id));
    } catch (error) {
      for (const id of ids) keep(keyOf(scope, chatId, id), undefined);
      noteMissingFiles(error);
    }
  };

  return {
    read: (event) => {
      const prompts = new Map<string, Set<string>>();
      for (const change of event.changes)
        mapMessages(change, (chatId, message) => {
          if (isPrompt(message)) {
            const ids = prompts.get(chatId) ?? new Set<string>();
            prompts.set(chatId, ids.add(message.id));
          }
          return message;
        });
      if (prompts.size === 0) return undefined;
      return Promise.all(
        [...prompts].map(([chatId, ids]) => readChat(event, chatId, [...ids])),
      ).then(() => undefined);
    },
    close: () => {
      removeEncoder();
      kept.clear();
    },
  };
}

export function framesInOrder(): (
  wait: Promise<void> | undefined,
  pass: () => void,
) => void {
  const held: { ready: boolean; readonly pass: () => void }[] = [];
  const release = (): void => {
    while (held[0]?.ready) held.shift()?.pass();
  };
  return (wait, pass) => {
    if (!wait && held.length === 0) {
      pass();
      return;
    }
    const frame = { ready: wait === undefined, pass };
    held.push(frame);
    void wait?.then(() => {
      frame.ready = true;
      release();
    });
  };
}
