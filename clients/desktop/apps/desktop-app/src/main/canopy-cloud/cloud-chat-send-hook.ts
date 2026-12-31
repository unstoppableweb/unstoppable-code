import { createCanopyClient } from '@canopy/core-client';
import {
  CLOUD_CUSTOM_SKILL_SOURCE_ID,
  CORE_CATALOG_QUERY_DEFINITIONS,
  CORE_TRANSPORT_INSTRUCTION_DEFINITIONS,
  type CanopyJsonRpcMessage,
} from '@canopy/protocol/canopy-core';
import {
  agentSendFromCaller,
  hostSendFromCaller,
} from '../canopy-runtime/core-chat-message-command-adapter';
import type {
  RelayBindingConnection,
  RelayBindingProvider,
} from '../canopy-runtime/renderer-relay/definitions';
import { getDataDir } from '../lib/paths';
import { CloudCopyConsentStore } from '../skills/cloud-copy-consents';
import { getSkillsRootDir } from '../skills/paths';
import type { KeepInStepOutcome } from '../skills/publish-skill-to-cloud';
import {
  CloudTurnNoticeStore,
  type CloudTurnNotice,
} from './cloud-turn-notices';
import {
  connectWebCore,
  type WebCoreBindingOptions,
} from './web-core-connection';

interface CloudChatSend {
  workspaceId: string;
  worktreeId: string;
  chatId: string;
  messageId: string;
}

export interface CloudChatSendHookDeps {
  accountId: () => Promise<string | null>;
  hasKeepInStepSkills: (accountId: string) => Promise<boolean>;
  selectedItemIds: (send: CloudChatSend) => Promise<readonly string[]>;
  keepInStep: (
    remoteIds: readonly string[],
    deadlineAt: number,
  ) => Promise<KeepInStepOutcome>;
  recordNotices: (
    accountId: string,
    chatId: string,
    messageId: string,
    notices: readonly CloudTurnNotice[],
  ) => void;
  pruneNotices: (accountId: string, chatId: string) => void;
}

export function cloudChatSelectionReadParams(send: { chatId: string }): {
  scope: { chatId: string };
} {
  return { scope: { chatId: send.chatId } };
}

export const CLOUD_CHAT_SEND_HOOK_TIMEOUT_MS = 10_000;
export const CLOUD_CHAT_SEND_HOOK_MARGIN_MS = 1_000;

const CLOUD_SKILL_PREFIX = `skill:${CLOUD_CUSTOM_SKILL_SOURCE_ID}/`;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export interface PendingTurnNotices {
  readonly accountId: string;
  readonly chatId: string;
  readonly notices: readonly CloudTurnNotice[];
}

function readSend(params: unknown): CloudChatSend | null {
  if (!isRecord(params) || !isRecord(params.scope)) return null;
  const { workspaceId, worktreeId } = params.scope;
  const { chatId, messageId } = params;
  return typeof workspaceId === 'string' &&
    typeof worktreeId === 'string' &&
    typeof chatId === 'string' &&
    typeof messageId === 'string'
    ? { workspaceId, worktreeId, chatId, messageId }
    : null;
}

export async function beforeCloudChatSend(
  params: unknown,
  deps: CloudChatSendHookDeps,
  deadlineAt = Date.now() +
    CLOUD_CHAT_SEND_HOOK_TIMEOUT_MS -
    CLOUD_CHAT_SEND_HOOK_MARGIN_MS,
): Promise<PendingTurnNotices | null> {
  const send = readSend(params);
  if (send === null) return null;
  try {
    const accountId = await deps.accountId();
    if (accountId === null || !(await deps.hasKeepInStepSkills(accountId)))
      return null;
    const remoteIds = (await deps.selectedItemIds(send))
      .filter((id) => id.startsWith(CLOUD_SKILL_PREFIX))
      .map((id) => id.slice(CLOUD_SKILL_PREFIX.length));
    if (remoteIds.length === 0) return null;
    const outcome = await deps.keepInStep(remoteIds, deadlineAt);
    if (outcome.usedLastCopy.length === 0) return null;
    return {
      accountId,
      chatId: send.chatId,
      notices: outcome.usedLastCopy.map(({ name }) => ({
        kind: 'capability_copy_stale',
        name,
      })),
    };
  } catch {
    return null;
  }
}

function receiptMessageId(message: CanopyJsonRpcMessage): string | null {
  if (!('result' in message) || !isRecord(message.result)) return null;
  const receipt =
    message.result.outcome === 'matched'
      ? message.result.receipt
      : message.result;
  if (!isRecord(receipt)) return null;
  const { messageId, outcome } = receipt;
  return typeof messageId === 'string' &&
    (outcome === 'applied' || outcome === 'already_applied')
    ? messageId
    : null;
}

function receiptQueryKey(params: unknown): string | null {
  if (!isRecord(params) || !isRecord(params.scope)) return null;
  const { chatId } = params.scope;
  const { commandId } = params;
  return typeof chatId === 'string' && typeof commandId === 'string'
    ? commandKey(chatId, commandId)
    : null;
}

const commandKey = (chatId: string, commandId: string): string =>
  JSON.stringify([chatId, commandId]);

export async function onCloudChatArchived(
  params: unknown,
  deps: Pick<CloudChatSendHookDeps, 'accountId' | 'pruneNotices'>,
): Promise<void> {
  const action = isRecord(params) ? params.action : undefined;
  if (
    !isRecord(action) ||
    action.type !== 'chat.archive_tab' ||
    typeof action.tabId !== 'string'
  )
    return;
  const chatId = action.tabId;
  try {
    const accountId = await deps.accountId();
    if (accountId !== null) deps.pruneNotices(accountId, chatId);
  } catch {}
}

function withTimeout<T>(
  work: Promise<T>,
  timeoutMs: number,
): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    work,
    new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), timeoutMs);
    }),
  ]).finally(() => clearTimeout(timer));
}

const MAX_PENDING_RECEIPTS = 100;

export function withCloudChatSendHook(
  connection: RelayBindingConnection,
  deps: CloudChatSendHookDeps,
  timeoutMs = CLOUD_CHAT_SEND_HOOK_TIMEOUT_MS,
  owed: Map<string, PendingTurnNotices> = new Map(),
): RelayBindingConnection {
  const allowPeer = connection.allowPeerMessageBytes?.bind(connection);
  const releaseStream = connection.releaseStream?.bind(connection);
  const awaiting = new Map<string | number, string>();
  const bound = <K, V>(map: Map<K, V>, key: K, value: V): void => {
    map.set(key, value);
    if (map.size > MAX_PENDING_RECEIPTS) {
      const oldest = map.keys().next();
      if (oldest.done !== true) map.delete(oldest.value);
    }
  };
  return {
    connectionId: connection.connectionId,
    signal: connection.signal,
    ...(connection.maxMessageBytes === undefined
      ? {}
      : { maxMessageBytes: connection.maxMessageBytes }),
    ...(allowPeer === undefined ? {} : { allowPeerMessageBytes: allowPeer }),
    ...(releaseStream === undefined ? {} : { releaseStream }),
    receive: async (options) => {
      const message = await connection.receive(options);
      if ('id' in message && !('method' in message) && message.id !== null) {
        const key = awaiting.get(message.id);
        const notes = key === undefined ? undefined : owed.get(key);
        awaiting.delete(message.id);
        if (key !== undefined && notes !== undefined) {
          const messageId = receiptMessageId(message);
          if ('result' in message) owed.delete(key);
          if (messageId !== null)
            try {
              deps.recordNotices(
                notes.accountId,
                notes.chatId,
                messageId,
                notes.notices,
              );
            } catch {}
        }
      }
      return message;
    },
    openChannel: (request) => connection.openChannel(request),
    onChannel: (listener, options) => connection.onChannel(listener, options),
    close: (error) => connection.close(error),
    send: async (message: CanopyJsonRpcMessage, options) => {
      if ('method' in message && message.method === 'core.chat.message.send') {
        if (isRecord(message.params) && 'agentSend' in message.params)
          throw agentSendFromCaller();
        if (
          isRecord(message.params) &&
          ('hostSend' in message.params || 'hostAttachments' in message.params)
        )
          throw hostSendFromCaller();
        const margin = Math.min(CLOUD_CHAT_SEND_HOOK_MARGIN_MS, timeoutMs / 2);
        const notes = await withTimeout(
          beforeCloudChatSend(
            message.params,
            deps,
            Date.now() + timeoutMs - margin,
          ),
          timeoutMs,
        );
        if (notes !== null && 'id' in message && message.id !== null) {
          const commandId = isRecord(message.params)
            ? message.params.commandId
            : undefined;
          const key =
            typeof commandId === 'string'
              ? commandKey(notes.chatId, commandId)
              : JSON.stringify(['request', message.id]);
          bound(owed, key, notes);
          bound(awaiting, message.id, key);
        }
      } else if (
        'method' in message &&
        message.method === 'core.chat.send.receipt' &&
        'id' in message &&
        message.id !== null
      ) {
        const key = receiptQueryKey(message.params);
        if (key !== null && owed.has(key)) bound(awaiting, message.id, key);
      } else if ('method' in message && message.method === 'core.chat.archive')
        await onCloudChatArchived(message.params, deps);
      return connection.send(message, options);
    },
  };
}

export function desktopCloudChatSendHookDeps(
  binding: WebCoreBindingOptions,
  clientVersion: string,
): CloudChatSendHookDeps {
  const notices = (): CloudTurnNoticeStore =>
    CloudTurnNoticeStore.inDataDir(getDataDir());
  return {
    accountId: async () => {
      try {
        return (await binding.readCredentials()).accountId || null;
      } catch {
        return null;
      }
    },
    hasKeepInStepSkills: (accountId) =>
      Promise.resolve(
        Object.values(
          CloudCopyConsentStore.inSkillsRoot(getSkillsRootDir()).read(),
        ).some(
          (consent) => consent.keepInStep && consent.accountId === accountId,
        ),
      ),
    selectedItemIds: async (send) => {
      const signal = AbortSignal.timeout(CLOUD_CHAT_SEND_HOOK_TIMEOUT_MS);
      const client = await createCanopyClient({
        connection: await connectWebCore(binding, signal),
        clientName: 'canopy-desktop-cloud-chat-send',
        clientVersion,
        definitions: {
          queries: CORE_CATALOG_QUERY_DEFINITIONS,
          instructions: CORE_TRANSPORT_INSTRUCTION_DEFINITIONS,
          streams: {},
        },
        signal,
      });
      try {
        const read = await client.query(
          'core.catalog.selection.get',
          cloudChatSelectionReadParams(send),
        );
        return read.selectedItemIds;
      } finally {
        await client.close();
      }
    },
    keepInStep: async (remoteIds, deadlineAt) =>
      (await import('../skills/publish-skill-to-cloud')).keepCloudSkillsInStep(
        remoteIds,
        { deadlineAt },
      ),
    recordNotices: (accountId, chatId, messageId, recorded) =>
      notices().record(accountId, chatId, messageId, recorded),
    pruneNotices: (accountId, chatId) => notices().prune(accountId, chatId),
  };
}

export function withCloudChatSendHookProvider(
  provider: RelayBindingProvider,
  deps: CloudChatSendHookDeps,
): RelayBindingProvider {
  const owed = new Map<string, PendingTurnNotices>();
  return async (input) =>
    withCloudChatSendHook(
      await provider(input),
      deps,
      CLOUD_CHAT_SEND_HOOK_TIMEOUT_MS,
      owed,
    );
}
