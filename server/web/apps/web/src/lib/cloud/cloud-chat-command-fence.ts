import { randomUUID } from 'node:crypto';
import { CoreApiError, getCoreFacade } from '@/lib/agentic-core/core-facade';
import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';
import {
  createChatCommandFenceStore,
  type ChatCommandFenceStore,
} from './cloud-chat-command-fence-store';

export {
  PENDING_LEASE_SECONDS,
  type ChatCommandFenceState,
  type ChatCommandFenceStore,
} from './cloud-chat-command-fence-store';

const log = loggerFor('cloud/chat-command-fence');

export interface ChatCommandFenceCore {
  fenceConversationCommand(
    accountId: string,
    sessionId: string,
    clientRequestId: string,
  ): Promise<
    | {
        readonly outcome: 'applied';
        readonly sessionId: string;
        readonly turnId: string;
        readonly messageId: string;
      }
    | { readonly outcome: 'fenced'; readonly sessionId: string }
  >;
}

export const prismaChatCommandFenceStore: ChatCommandFenceStore =
  createChatCommandFenceStore({
    $executeRaw: (query) => prisma.$executeRaw(query),
    $queryRaw: (query) => prisma.$queryRaw(query),
  });

export class ChatSendSupersededError extends Error {
  constructor(readonly commandId: string) {
    super('This message was replaced by a later send and was not sent.');
    this.name = 'ChatSendSupersededError';
  }
}

export class ChatSendSupersedePendingError extends Error {
  readonly retryAfterSeconds = 1;
  constructor(readonly commandId: string) {
    super(
      'This message is being checked against a later send. Try again in a moment.',
    );
    this.name = 'ChatSendSupersedePendingError';
  }
}

export class ChatSendCommandFencedError extends ChatSendSupersedePendingError {
  constructor(commandId: string) {
    super(commandId);
    this.name = 'ChatSendCommandFencedError';
  }
}

export function isCoreCommandFencedError(error: unknown): boolean {
  return (
    error instanceof CoreApiError &&
    error.status === 409 &&
    error.code === 'CONVERSATION_COMMAND_FENCED'
  );
}

export async function assertChatCommandNotSuperseded(
  chatExternalId: string,
  commandId: string | undefined,
  store: ChatCommandFenceStore = prismaChatCommandFenceStore,
): Promise<void> {
  if (commandId === undefined) return;
  const state = await store.fenceState(chatExternalId, commandId.toLowerCase());
  if (state === 'settled') throw new ChatSendSupersededError(commandId);
  if (state === 'pending') throw new ChatSendSupersedePendingError(commandId);
}

export async function coreCommandFencedRefusal(
  chatExternalId: string,
  commandId: string,
  store: ChatCommandFenceStore = prismaChatCommandFenceStore,
): Promise<ChatSendSupersededError | ChatSendSupersedePendingError> {
  const state = await store
    .fenceState(chatExternalId, commandId.toLowerCase())
    .catch(() => 'unknown' as const);
  if (state === 'settled') return new ChatSendSupersededError(commandId);
  if (state === 'none') return new ChatSendCommandFencedError(commandId);
  return new ChatSendSupersedePendingError(commandId);
}

export type FencedCommandLookup<T> =
  | { readonly found: 'accepted'; readonly turn: T }
  | { readonly found: 'mismatch' }
  | { readonly found: 'none' };

export async function settleFencedCommand<T>(
  commandId: string,
  deps: {
    readonly supersede: () => Promise<ChatCommandSupersedeOutcome | null>;
    readonly readApplied: (
      sessionId: string,
    ) => Promise<FencedCommandLookup<T>>;
  },
): Promise<T> {
  const retry = (): never => {
    throw new ChatSendSupersedePendingError(commandId);
  };
  const outcome = await deps.supersede().catch(retry);
  if (outcome?.outcome === 'superseded')
    throw new ChatSendSupersededError(commandId);
  if (outcome?.outcome !== 'applied') return retry();
  const found = await deps.readApplied(outcome.sessionId).catch(retry);
  if (found.found === 'accepted') return found.turn;
  if (found.found === 'mismatch') throw new ChatSendSupersededError(commandId);
  return retry();
}

export type ChatCommandSupersedeOutcome =
  | {
      readonly outcome: 'applied';
      readonly sessionId: string;
      readonly turnId: string;
      readonly messageId: string;
    }
  | { readonly outcome: 'superseded' }
  | { readonly outcome: 'unavailable'; readonly sessionId: string };

export class ChatCommandSupersedeLapsedError extends Error {
  constructor() {
    super('The send could not be stopped in time. Try again.');
    this.name = 'ChatCommandSupersedeLapsedError';
  }
}

function fenceRouteMissing(error: unknown): boolean {
  return (
    error instanceof CoreApiError &&
    error.status === 404 &&
    error.code !== 'NOT_FOUND' &&
    error.code !== 'AGENT_SESSION_NOT_FOUND'
  );
}

function sessionGone(error: unknown): boolean {
  return (
    error instanceof CoreApiError &&
    error.status === 404 &&
    (error.code === 'NOT_FOUND' || error.code === 'AGENT_SESSION_NOT_FOUND')
  );
}

export async function supersedeChatCommand(
  input: {
    readonly chatExternalId: string;
    readonly accountId: string;
    readonly commandId: string;
  },
  deps: {
    readonly store?: ChatCommandFenceStore;
    readonly core?: ChatCommandFenceCore;
    readonly attemptId?: string;
  } = {},
): Promise<ChatCommandSupersedeOutcome | null> {
  const store = deps.store ?? prismaChatCommandFenceStore;
  const core = deps.core ?? getCoreFacade();
  const commandId = input.commandId.toLowerCase();
  const coreCommandIds = [...new Set([input.commandId, commandId])];
  const attemptId = deps.attemptId ?? randomUUID();
  if (!(await store.begin(input.chatExternalId, commandId, attemptId)))
    return null;
  const fenced = new Set<string>();
  let unavailable: string | null = null;
  const fenceSessions = async (
    sessionIds: readonly string[],
  ): Promise<ChatCommandSupersedeOutcome | null> => {
    for (const sessionId of sessionIds) {
      if (fenced.has(sessionId)) continue;
      for (const coreCommandId of coreCommandIds) {
        if (!(await store.renew(input.chatExternalId, commandId, attemptId)))
          throw new ChatCommandSupersedeLapsedError();
        try {
          const receipt = await core.fenceConversationCommand(
            input.accountId,
            sessionId,
            coreCommandId,
          );
          if (receipt.outcome === 'applied')
            return {
              outcome: 'applied',
              sessionId: receipt.sessionId,
              turnId: receipt.turnId,
              messageId: receipt.messageId,
            };
        } catch (error) {
          if (sessionGone(error)) {
          } else if (fenceRouteMissing(error)) {
            unavailable ??= sessionId;
          } else {
            throw error;
          }
        }
      }
      fenced.add(sessionId);
    }
    return null;
  };
  let applied: ChatCommandSupersedeOutcome | null;
  try {
    applied =
      (await fenceSessions(await store.sessionIds(input.chatExternalId))) ??
      (await fenceSessions(await store.sessionIds(input.chatExternalId)));
  } catch (error) {
    await releaseBestEffort(store, input.chatExternalId, commandId, attemptId);
    throw error;
  }
  if (applied !== null) {
    await store.release(input.chatExternalId, commandId, attemptId);
    return applied;
  }
  if (unavailable !== null) {
    await store.release(input.chatExternalId, commandId, attemptId);
    return { outcome: 'unavailable', sessionId: unavailable };
  }
  if (!(await store.settle(input.chatExternalId, commandId, attemptId))) {
    await releaseBestEffort(store, input.chatExternalId, commandId, attemptId);
    throw new ChatCommandSupersedeLapsedError();
  }
  return { outcome: 'superseded' };
}

async function releaseBestEffort(
  store: ChatCommandFenceStore,
  chatExternalId: string,
  commandId: string,
  attemptId: string,
): Promise<void> {
  try {
    await store.release(chatExternalId, commandId, attemptId);
  } catch (error) {
    log.warn(
      'cloud chat command fence was not lifted after a failed supersede',
      {
        chatExternalId,
        error: error instanceof Error ? error.message : String(error),
      },
    );
  }
}
