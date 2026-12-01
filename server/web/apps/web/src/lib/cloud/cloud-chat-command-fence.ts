// ---------------------------------------------------------------------------
// Superseding a cloud chat send (CAN-6856).
//
// When the composer can't confirm a send and the user sends its text again,
// the first send may still be on its way: it can reach Core after the second
// and run the same message twice. `supersedeChatCommand` stops it, in two
// layers:
//
// 1. A web fence row (`cloud_chat_command_fences`), written first. A send
//    checks it before its pre-post work and again inside `withChatSendFence`'s
//    `send()`, immediately before each Core post.
// 2. A Core fence on every session the chat has run on. Core takes its fence
//    under the session lock acceptance takes, so on each session the send was
//    either accepted first (`applied`) or is refused after (`fenced`).
//
// Why every session the send could post to is fenced. A send moves the chat
// to a new session (a Core continue or a worktree rebuild) only by committing
// that move, its lineage write, before it checks the web fence. So for a send
// whose pre-post check ran before the web fence was written, the session it
// posts to was already in the chat's rows when supersede read them, and Core
// refuses it there or reports it applied. A send whose check runs after the
// web fence was written is refused by the check. The lineage is read again
// after the Core fences, and any session it gained is fenced too.
//
// The invariant that makes lifting a fence safe:
//
// 1. `superseded` is answered, and the fence settled, only after every
//    session the chat has run on, read after the fence was written and read
//    again, refused the command in Core. Each attempt owns its fence row,
//    and its lease, once lapsed, is never revived: settling needs it live,
//    so the fence was up the whole time and no send slipped past.
// 2. The chat's fence refuses a send only while it is pending (a supersede
//    is running, within `PENDING_LEASE_SECONDS`, which each step renews) or
//    settled. Applied, can't fence (a Core deployed before fences) and any
//    failure lift that attempt's fence, never another attempt's, and a
//    supersede that dies leaves one that lapses: Send again then works
//    exactly as it did before fences, and a send Core already accepted
//    replays on its retry.
// 3. Only a settled fence refuses a send definitively
//    (`ChatSendSupersededError`). A pending one, and Core's own fenced
//    refusal while the chat's fence isn't settled, refuse it as retryable
//    (`ChatSendSupersedePendingError`): the supersede may yet answer
//    `applied`, and a definitive refusal of a send Core accepted would
//    invite a duplicate.
//
// A settled fence is kept for the chat's lifetime and deleted with it: an
// old command id stays refused however late its send arrives.
// ---------------------------------------------------------------------------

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

/** The Core call supersede makes; the Core facade outside tests. */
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

// The client is read per call, never at import, as every other prisma use is.
export const prismaChatCommandFenceStore: ChatCommandFenceStore =
  createChatCommandFenceStore({
    $executeRaw: (query) => prisma.$executeRaw(query),
    $queryRaw: (query) => prisma.$queryRaw(query),
  });

/** A send refused for good: supersede settled that it never applies. */
export class ChatSendSupersededError extends Error {
  constructor(readonly commandId: string) {
    super('This message was replaced by a later send and was not sent.');
    this.name = 'ChatSendSupersededError';
  }
}

/**
 * A send refused for now: a supersede of it is running and may yet find it
 * applied, or Core fenced it on a session while the chat's fence isn't
 * settled. Retry it with the same command.
 */
export class ChatSendSupersedePendingError extends Error {
  readonly retryAfterSeconds = 1;
  constructor(readonly commandId: string) {
    super(
      'This message is being checked against a later send. Try again in a moment.',
    );
    this.name = 'ChatSendSupersedePendingError';
  }
}

/**
 * Core refused a send as fenced while the chat holds no fence for it: a
 * supersede fenced a session and then found the send applied elsewhere, or
 * failed (CAN-6880). Nothing is running that will settle it, so the send
 * settles it ({@link settleFencedCommand}); until then it is told to retry.
 */
export class ChatSendCommandFencedError extends ChatSendSupersedePendingError {
  constructor(commandId: string) {
    super(commandId);
    this.name = 'ChatSendCommandFencedError';
  }
}

/** Whether Core refused a send because its command was fenced. */
export function isCoreCommandFencedError(error: unknown): boolean {
  return (
    error instanceof CoreApiError &&
    error.status === 409 &&
    error.code === 'CONVERSATION_COMMAND_FENCED'
  );
}

/**
 * Refuses a fenced send before it does any more work: for good once its
 * fence settled, for now while a supersede of it runs.
 */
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

/**
 * Core's fenced refusal of `commandId`, as the send's caller should hear it:
 * for good only once the chat's fence settled; otherwise for now, since a
 * running supersede may yet find the send applied on another session. With
 * no fence on the chat at all, it is {@link ChatSendCommandFencedError}, for
 * the send to settle. A fence that can't be read is a plain retry.
 */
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

/** What a bounded read of the session supersede named found for a command. */
export type FencedCommandLookup<T> =
  /** The session accepted it with this send's content: replay that turn. */
  | { readonly found: 'accepted'; readonly turn: T }
  /** The session accepted the command id for other content. */
  | { readonly found: 'mismatch' }
  | { readonly found: 'none' };

/**
 * Settles a command Core refused as fenced while the chat holds no fence
 * (CAN-6880), for the send that met the refusal. Supersede runs again first:
 * fences are idempotent, and Core answers `applied`, with its session, for
 * any session that accepted the command, so it searches the whole lineage
 * without the web reading it.
 *
 * - `superseded`: no session accepted it, and none will. Refused for good.
 * - `applied`: the send reads that one session, within its budget. The same
 *   content replays that turn; other content is refused for good, and a
 *   different message is never replayed in its place.
 * - Anything else (a supersede that can't fence, fails or lapses, a chat that
 *   is gone, a read over its budget or that finds no turn): the send is told
 *   to retry.
 *
 * Only `supersedeChatCommand` settles, so a refusal for good still comes
 * only after every session refused the command in Core.
 */
export async function settleFencedCommand<T>(
  commandId: string,
  deps: {
    readonly supersede: () => Promise<ChatCommandSupersedeOutcome | null>;
    /** Reads one session within its budget; throws once over it. */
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
  /** Core accepted the send before the fence: it stands. */
  | {
      readonly outcome: 'applied';
      readonly sessionId: string;
      readonly turnId: string;
      readonly messageId: string;
    }
  /** No session accepted it, and none will. */
  | { readonly outcome: 'superseded' }
  /**
   * A session's Core can't fence, so the send may still land there: the
   * chat's fence is lifted and Send again works as it did before fences.
   */
  | { readonly outcome: 'unavailable'; readonly sessionId: string };

/** A supersede that outlasted its pending lease: it settles nothing. */
export class ChatCommandSupersedeLapsedError extends Error {
  constructor() {
    super('The send could not be stopped in time. Try again.');
    this.name = 'ChatCommandSupersedeLapsedError';
  }
}

/**
 * Whether Core's 404 is a missing fence route rather than a missing session:
 * a Core deployed before the route answers its framework's 404, with no code.
 */
function fenceRouteMissing(error: unknown): boolean {
  return (
    error instanceof CoreApiError &&
    error.status === 404 &&
    error.code !== 'NOT_FOUND' &&
    error.code !== 'AGENT_SESSION_NOT_FOUND'
  );
}

/** A session Core no longer has accepts nothing. */
function sessionGone(error: unknown): boolean {
  return (
    error instanceof CoreApiError &&
    error.status === 404 &&
    (error.code === 'NOT_FOUND' || error.code === 'AGENT_SESSION_NOT_FOUND')
  );
}

/**
 * Supersedes a send: fences `commandId` on the chat, then on every session
 * the chat has run on. See the file header for why no send can apply after
 * a `superseded` answer. Returns null when the chat is gone.
 */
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
  // The chat's fence is keyed by the lowercase id, which every check reads.
  // Core keys a turn by the id exactly as its send posted it: the web core
  // send lowercases it, an owner's REST send keeps it as given. So Core is
  // fenced under both, and a send of either form is refused.
  const commandId = input.commandId.toLowerCase();
  const coreCommandIds = [...new Set([input.commandId, commandId])];
  // This attempt's own fence row, so another attempt's failure never lifts
  // it. The fence first: every lineage read below follows it.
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
        // A lease that lapsed may have let a send past: stop, never settle.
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
            // Nothing to fence.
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
    // Again after the first pass: a session the chat moved to since.
    applied =
      (await fenceSessions(await store.sessionIds(input.chatExternalId))) ??
      (await fenceSessions(await store.sessionIds(input.chatExternalId)));
  } catch (error) {
    await releaseBestEffort(store, input.chatExternalId, commandId, attemptId);
    throw error;
  }
  if (applied !== null) {
    // The send stands, and its retry replays rather than meeting the chat's
    // fence. The Core fences left on other sessions refuse nothing it could
    // still need: it was accepted where Core reported it.
    await store.release(input.chatExternalId, commandId, attemptId);
    return applied;
  }
  if (unavailable !== null) {
    // See the file header.
    await store.release(input.chatExternalId, commandId, attemptId);
    return { outcome: 'unavailable', sessionId: unavailable };
  }
  if (!(await store.settle(input.chatExternalId, commandId, attemptId))) {
    // The lease lapsed, so a send may have passed the chat's fence onto a
    // session this supersede already read: never answer superseded.
    await releaseBestEffort(store, input.chatExternalId, commandId, attemptId);
    throw new ChatCommandSupersedeLapsedError();
  }
  return { outcome: 'superseded' };
}

/** Lifts this attempt's fence after it failed; its error is the one thrown. */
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
