import { CanopyOperationError } from '@canopy/core-runtime';
import { BotHomeUnavailableError } from '@canopy/core-runtime/node/bots/bot-home';
import {
  botArchiveLifecycle,
  readBotRegistryLoadState,
  type BotRegistryStore,
} from '@canopy/core-runtime/node/bots/registry-store';
import type { CanopyErrorPayload } from '@canopy/protocol/canopy-core';
import {
  botIdForProjectId,
  isCustomBotProject,
  type BotId,
} from '@canopy/protocol/chat-targets';

export type DaemonChatBotArchiveState =
  | 'active'
  | 'archiving'
  | 'archived'
  | 'deleted'
  | 'unreadable';

export type DaemonChatBotArchiveStates = (
  botId: BotId,
) => Promise<DaemonChatBotArchiveState>;

export function createDaemonChatBotArchiveStates(
  store: BotRegistryStore,
): DaemonChatBotArchiveStates {
  return async (botId) => {
    try {
      const { status, record } = await readBotRegistryLoadState(store, botId, {
        readOnly: true,
      });
      if (status === 'unreadable' || status === 'unsupported' || !record)
        return 'unreadable';
      return record.deletedAt === null
        ? botArchiveLifecycle(record)
        : 'deleted';
    } catch {
      return 'unreadable';
    }
  };
}

export const DAEMON_CHAT_QUEUE_HOLD_MS = 1_000;
const BOT_QUEUE_LONG_HOLD_MS = 60_000;

export interface DaemonChatBotGate {
  covers(projectId: string): boolean;
  admits(projectId: string): Promise<boolean>;
  queueHoldMs(projectId: string): Promise<number | undefined>;
  assertAdmits(
    projectId: string,
    code?: CanopyErrorPayload['code'],
  ): Promise<void>;
}

const BOT_REFUSALS: Readonly<
  Record<
    Exclude<DaemonChatBotArchiveState, 'active'>,
    Pick<CanopyErrorPayload, 'kind' | 'message'> & { readonly reason: string }
  >
> = {
  archiving: {
    kind: 'failed_precondition',
    message: 'This Bot is being archived.',
    reason: 'bot_archiving',
  },
  archived: {
    kind: 'failed_precondition',
    message: new BotHomeUnavailableError('archived').message,
    reason: 'bot_archived',
  },
  deleted: {
    kind: 'failed_precondition',
    message: new BotHomeUnavailableError('unknown_bot').message,
    reason: 'bot_deleted',
  },
  unreadable: {
    kind: 'unavailable',
    message: "Couldn't check whether this Bot is archived. Try again.",
    reason: 'bot_unreadable',
  },
};

export function createDaemonChatBotGate(
  states: DaemonChatBotArchiveStates | undefined,
): DaemonChatBotGate | undefined {
  if (!states) return undefined;
  const stateOf = async (
    projectId: string,
  ): Promise<DaemonChatBotArchiveState> => {
    if (!isCustomBotProject(projectId)) return 'active';
    const botId = botIdForProjectId(projectId);
    return botId === null ? 'unreadable' : states(botId);
  };
  return {
    covers: isCustomBotProject,
    admits: async (projectId) => (await stateOf(projectId)) === 'active',
    queueHoldMs: async (projectId) => {
      const state = await stateOf(projectId);
      if (state === 'active') return undefined;
      return state === 'archiving'
        ? DAEMON_CHAT_QUEUE_HOLD_MS
        : BOT_QUEUE_LONG_HOLD_MS;
    },
    assertAdmits: async (projectId, code) => {
      const state = await stateOf(projectId);
      if (state === 'active') return;
      const { kind, message, reason } = BOT_REFUSALS[state];
      throw new CanopyOperationError({
        kind,
        ...(code !== undefined && { code }),
        message,
        details: { reason },
        retry: { kind: 'never' },
      });
    },
  };
}
