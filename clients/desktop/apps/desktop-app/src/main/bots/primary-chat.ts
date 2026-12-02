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
import { getBotRegistryStore } from './registry-store';
import { isBotsExperimentEnabled } from './gate';

/**
 * A Bot's current Primary chat (BOTS-04, owner decision D15): one tab in the
 * Bot-level chat scope `(projectId, scopeId)`, shown by every Work Entry of
 * the Bot. The Bot record is the authority; the tab's `role: 'primary'` is
 * its mirror.
 */
export interface BotPrimary {
  readonly botId: BotId;
  readonly projectId: string;
  /** Always {@link BOT_PRIMARY_SCOPE_ID}: the scope is never a Work Entry. */
  readonly scopeId: typeof BOT_PRIMARY_SCOPE_ID;
  readonly chatId: string;
  readonly revision: number;
}

/**
 * Thrown by chat paths outside `ChatStateService.command()` (copies, moves,
 * compatibility writes, Work Entry archive) when they would remove, archive,
 * fork, close, move or auto-archive a Primary chat. Commands answer with
 * `outcome: 'rejected'` and the same `refusal` instead.
 */
export class PrimaryChatProtectedError extends Error {
  readonly code = PRIMARY_CHAT_PROTECTED_CODE;
  readonly refusal: PrimaryChatRefusal;

  constructor(
    readonly operation: PrimaryChatProtectedOperation,
    message: string = primaryChatProtectedMessage(operation),
  ) {
    super(message);
    this.name = 'PrimaryChatProtectedError';
    this.refusal = { code: PRIMARY_CHAT_PROTECTED_CODE, operation };
  }
}

const OPERATION_LABEL: Record<PrimaryChatProtectedOperation, string> = {
  delete: 'deleted',
  archive: 'archived',
  fork: 'forked',
  close: 'closed',
  move: 'moved',
  auto_archive: 'auto-archived',
};

/** One sentence for the free-text `reason` beside the typed refusal. */
export function primaryChatProtectedMessage(
  operation: PrimaryChatProtectedOperation,
): string {
  return `A Bot's Primary chat cannot be ${OPERATION_LABEL[operation]}.`;
}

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

/** Whether `chatId` is the host-resolved alias, not a concrete chat ID. */
export function isBotPrimaryAlias(chatId: string | undefined): boolean {
  return chatId === BOT_PRIMARY_CHAT_ALIAS;
}

/**
 * The Bot's current Primary from the loaded registry snapshot, or `null` when
 * the Bot has none: an unknown or deleted Bot, a Bot whose Primary is not
 * named yet (a custom Bot not yet repaired, the Orchestrator before its
 * startup provisioning), or any Bot, the Orchestrator included, while the
 * Bots experiment is off (BOTS-20 slice 3). Synchronous: callers on an async
 * path await `ensureBotRegistryLoaded()` first.
 */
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

/** Whether a concrete bot address names the Bot's current Primary chat. */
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

/**
 * Resolve the alias in a bot chat address on every call. `{ chatId: 'primary' }`
 * with any `taskId` resolves to the current Primary at `taskId: 'home'`; a
 * concrete address that names the current Primary is reported as `primary`
 * too; any other concrete address is returned unchanged. Task membership of
 * a non-`home` `taskId` is the caller's check, as for any address.
 */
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

/** The agent-facing message when the alias names a Bot with no Primary. */
export const NO_PRIMARY_CHAT_MESSAGE =
  'This Bot has no Primary chat. Use a concrete chat ID from bots.list_task_chats.';

/**
 * Protection predicate, NOT gated by the Bots experiment: whether the loaded
 * registry names `(projectId, worktreeId, tabId)` as a live Bot's
 * Primary chat. The chat state service refuses destructive operations when
 * this is true OR the tab carries `role: 'primary'`, so a Primary is
 * protected before its role mirror is written and while the experiment is
 * off (its data is kept, as for every Bot record). A registry that has not
 * loaded yet answers false; the tab role still protects.
 */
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
  // Every Bot, the default Bot's Primary included (BOTS-20).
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

/**
 * The one rule for a bot address's `taskId: 'home'` (owner decision on
 * canopy#22, 2026-11-17): `home` is a reserved task ID that names the Bot's
 * Primary scope, checked before Tasks. It is accepted only for a Bot that has
 * a Primary (gated; the Orchestrator's too since BOTS-20 slice 3);
 * `bots.list_tasks` never lists it; every other unknown task ID stays
 * `not_found`. Change the rule here only.
 */
export function isBotPrimaryScopeTask(botId: string, taskId: string): boolean {
  return taskId === BOT_PRIMARY_SCOPE_ID && readBotPrimary(botId) !== null;
}
