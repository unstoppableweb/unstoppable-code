import {
  BOT_PRIMARY_CHAT_ALIAS,
  BOT_PRIMARY_SCOPE_ID,
  PRIMARY_CHAT_PROTECTED_CODE,
  botIdForProjectId,
  isBotId,
  projectIdForBotId,
  type BotId,
  type PrimaryChatProtectedOperation,
  type PrimaryChatRefusal,
} from '@canopy/protocol/chat-targets';
import { getBotRegistryStore } from './store-runtime';
import { isBotsExperimentEnabled } from './gate';
import {
  PrimaryChatProtectedError,
  primaryChatProtectedMessage,
} from '@canopy/core-runtime/node/chat/host/messaging/primary-chat-protected-error';

export interface BotPrimary {
  readonly botId: BotId;
  readonly projectId: string;
  readonly scopeId: typeof BOT_PRIMARY_SCOPE_ID;
  readonly chatId: string;
  readonly revision: number;
}

export { PrimaryChatProtectedError, primaryChatProtectedMessage };

export function primaryChatRefusal(
  operation: PrimaryChatProtectedOperation,
): PrimaryChatRefusal {
  return { code: PRIMARY_CHAT_PROTECTED_CODE, operation };
}

export function isPrimaryChatProtectedError(
  error: unknown,
): error is PrimaryChatProtectedError {
  return error instanceof PrimaryChatProtectedError;
}

export function isBotPrimaryAlias(chatId: string | undefined): boolean {
  return chatId === BOT_PRIMARY_CHAT_ALIAS;
}

export function readBotPrimary(botId: string): BotPrimary | null {
  if (!isBotId(botId) || !isBotsExperimentEnabled()) return null;
  const record = getBotRegistryStore()
    .snapshot()
    .find((candidate) => candidate.botId === botId);
  if (
    record === undefined ||
    record.deletedAt !== null ||
    record.primaryChatId === null
  )
    return null;
  return {
    botId: record.botId,
    projectId: projectIdForBotId(record.botId),
    scopeId: BOT_PRIMARY_SCOPE_ID,
    chatId: record.primaryChatId,
    revision: record.primaryRevision,
  };
}

export function isCurrentBotPrimary(
  botId: string,
  taskId: string,
  chatId: string,
): boolean {
  const primary = readBotPrimary(botId);
  return (
    primary !== null && taskId === primary.scopeId && chatId === primary.chatId
  );
}

export type BotPrimaryAddressResolution =
  | {
      readonly kind: 'concrete';
      readonly address: {
        readonly botId: string;
        readonly taskId: string;
        readonly chatId: string;
      };
    }
  | {
      readonly kind: 'primary';
      readonly primary: BotPrimary;
      readonly address: {
        readonly botId: string;
        readonly taskId: typeof BOT_PRIMARY_SCOPE_ID;
        readonly chatId: string;
      };
    }
  | { readonly kind: 'no_primary' };

export function resolveBotPrimaryAddress(address: {
  readonly botId: string;
  readonly taskId: string;
  readonly chatId: string;
}): BotPrimaryAddressResolution {
  const primary = readBotPrimary(address.botId);
  if (isBotPrimaryAlias(address.chatId)) {
    if (primary === null) return { kind: 'no_primary' };
    return {
      kind: 'primary',
      primary,
      address: {
        botId: address.botId,
        taskId: primary.scopeId,
        chatId: primary.chatId,
      },
    };
  }
  if (
    primary !== null &&
    address.taskId === primary.scopeId &&
    address.chatId === primary.chatId
  )
    return {
      kind: 'primary',
      primary,
      address: {
        botId: address.botId,
        taskId: primary.scopeId,
        chatId: primary.chatId,
      },
    };
  return { kind: 'concrete', address };
}

export { NO_PRIMARY_CHAT_MESSAGE } from '@canopy/core-runtime/node/chat/host/messaging/messages';

export function isRegistryPrimaryChat(
  projectId: string,
  worktreeId: string,
  tabId: string,
): boolean {
  if (worktreeId !== BOT_PRIMARY_SCOPE_ID) return false;
  const botId = botIdForProjectId(projectId);
  if (botId === null) return false;
  let records: readonly {
    botId: string;
    kind: string;
    deletedAt: string | null;
    primaryChatId: string | null;
  }[];
  try {
    records = getBotRegistryStore().snapshot();
  } catch {
    return false;
  }
  return records.some(
    (record) =>
      record.botId === botId &&
      record.deletedAt === null &&
      record.primaryChatId === tabId,
  );
}

export function isTombstonedBotPrimaryScope(
  projectId: string,
  worktreeId: string,
): boolean {
  if (worktreeId !== BOT_PRIMARY_SCOPE_ID) return false;
  const botId = botIdForProjectId(projectId);
  if (botId === null) return false;
  try {
    return getBotRegistryStore()
      .snapshot()
      .some(
        (record) =>
          record.botId === botId &&
          record.kind === 'custom' &&
          record.deletedAt !== null,
      );
  } catch {
    return false;
  }
}

export function isBotPrimaryScopeTask(botId: string, taskId: string): boolean {
  return taskId === BOT_PRIMARY_SCOPE_ID && readBotPrimary(botId) !== null;
}
