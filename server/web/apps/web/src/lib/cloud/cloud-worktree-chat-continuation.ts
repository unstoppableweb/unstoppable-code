// ---------------------------------------------------------------------------
// Chat continuation after a worktree rebuild (REG-3022 C3). Server-only.
// ---------------------------------------------------------------------------
//
// A rebuild's cutover swaps the worktree onto a new sandbox without touching
// any chat (D6: Core cannot rebind a session, and a fork inherits the old
// binding). Each chat creates its replacement session lazily, before its next
// Core-addressing operation: a fresh session on the worktree's current
// sandbox, keyed `worktree-recovery:<worktree>:r<revision>:<chat>` so every
// concurrent request of the chat (a turn, a file, a terminal, a fork) shares
// one Core session, under a `chat` execution claim on that key so the
// worktree's fences wait for it. The swap records the old session in
// `cloud_chat_core_sessions` and `continuedFromCoreSessionId`, as a continue
// does; the old session is never deleted here and stays readable until its
// retention purge. Runtime context does not carry over.

import { getAgenticCoreConfig } from '@/lib/agentic-core/config';
import { CLOUD_TURN_BOUND_SESSION_HEADER } from '@/lib/backend-api/request-headers';
import {
  CORE_CONTRACT_VIOLATION,
  CoreApiError,
  getCoreFacade,
} from '@/lib/agentic-core/core-facade';
import { getCapabilityBundleByDigest } from '@/lib/capabilities/capability-bundle-service';
import { isCoreThinkingLevel } from '@/lib/cloud/thinking';
import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';
import { z } from 'zod';
import type { Prisma } from '../../../generated/client';
import { assertCloudFunding, modelFundingNeed } from './cloud-funding-policy';
import { definitivelyRejectedProvisioning } from './cloud-core-session-start';
import {
  CloudLifecycleConflictError,
  CloudNotFoundError,
} from './cloud-errors';
import {
  assertCloudExecutionTarget,
  cloudExecutionTargetRefusal,
} from './cloud-execution-guard';
import {
  beginCloudProvisioning,
  completeCloudProvisioningLocked,
  lockCloudWorkspace,
} from './cloud-lifecycle-service';
import {
  chatTranscriptChain,
  DEFAULT_CHAT_TITLE,
  getOwnedChat,
  getOwnedChatRow,
  getOwnedWorkspace,
  releaseUnmintedProvisioning,
  startCoreSession,
  type OwnedChat,
} from './cloud-service';
import { assertCloudWorkOwner } from './cloud-work-owner';
import type { CloudWorktreeErrorCode } from './cloud-worktree-contracts';
import { CloudWorktreeError } from './cloud-worktree-errors';
import {
  assertWorktreeSandboxWakeable,
  readWorktreeSandbox,
} from './cloud-worktree-sandbox-state';
import { worktreeChatContinuationKey } from './cloud-worktree-jobs';
import {
  admitChatWorktreeExecution,
  readWorktreeLocked,
  toOwnedChatWorktree,
} from './cloud-worktree-routing';

const logger = loggerFor('cloud-worktree-chat-continuation');

/** What a session request is about to do to the sandbox. */
export type WorktreeChatSessionIntent = 'read' | 'mutate' | 'wake';

export type CurrentWorktreeChatSession =
  | {
      /** The chat's session addresses the worktree's current sandbox (or Cowork). */
      readonly kind: 'current';
      readonly chat: OwnedChat;
    }
  | {
      /**
       * No session addresses the current sandbox yet and this intent may not
       * create one: the sandbox is asleep (a replacement session's immediate
       * attach would wake it), or, for a read, the worktree cannot execute.
       * Nothing reaches the retired sandbox meanwhile.
       */
      readonly kind: 'binding-pending';
      readonly chat: OwnedChat;
      readonly reason: 'sandbox-asleep' | CloudWorktreeErrorCode;
    };

/** A worktree chat whose session is bound to a sandbox the worktree retired. */
function chatSessionIsStale(chat: OwnedChat): boolean {
  const worktree = chat.worktree ?? null;
  return (
    worktree !== null &&
    worktree.coreSandboxId !== null &&
    (chat.boundCoreSandboxId ?? null) !== worktree.coreSandboxId
  );
}

/**
 * The gates a waking continuation passes before its session start (R61). The
 * replacement session's attach wakes the sandbox, which is the turn's paid
 * boundary, so the chat owner's work owner and spend gate refuse it before
 * any Core call, as they refuse the turn itself (`postTurnToCore`). The
 * owner pays for a shared chat's turn, so the owner is checked whoever asks.
 */
async function assertWakingContinuationAllowed(chat: OwnedChat): Promise<void> {
  const ownerOrganization = chat.workspaceOwnerOrganization ?? null;
  await assertCloudWorkOwner(chat.userId, ownerOrganization);
  await assertCloudFunding({
    userId: chat.userId,
    ownerOrganization,
    need: modelFundingNeed(chat.userId, async () => chat.modelDefinitionId),
  });
}

/**
 * The chat a session request of `intent` addresses, its session rehomed onto
 * the worktree's current sandbox first when a rebuild retired the sandbox it
 * was bound to. Serialized per chat: concurrent requests derive one Core key
 * and ride one execution claim, so they create one continuation.
 *
 * - A Cowork chat is unchanged. A current worktree binding is checked for
 *   Core's sticky loss before a paid wake, without rehoming its session.
 * - The worktree cannot execute (recovering, archived, …): a read is
 *   `binding-pending`; a mutation or wake is refused with the typed code.
 * - `read` and `mutate` never wake: with the current sandbox asleep they are
 *   `binding-pending`. `wake` (a turn, an explicit wake) creates the session,
 *   once the chat owner's work owner and spend gate pass: a refusal
 *   (`WorkOwnerRefusedError`, `CloudBillingError`) starts nothing.
 * - Every intent reads the sandbox without waking it before the rehome (a
 *   `wake` after its gates, FF-1): one Core reports lost is never woken by a
 *   session start (a read is `binding-pending`, anything else is refused with
 *   `cloud-worktree-recovery-needed`; the next verification records the
 *   marker, which needs the job lease this request does not hold).
 * - The sandbox state cannot be read: Core's error, never `binding-pending`
 *   and never a blind wake.
 *
 * Null when the chat is not the caller's (or gone). Transcript reads do not
 * come through here: they read the stored session chain.
 */
export async function ensureCurrentWorktreeChatSession(
  chatId: string,
  intent: WorktreeChatSessionIntent,
  context: {
    readonly userId: number;
    /**
     * Refuses the request (by throwing) from the chat as read, before any
     * rehome or Core call: what a request asks for that no rehome changes,
     * such as its explicit sandbox key's binding kind.
     */
    readonly precheck?: (chat: OwnedChat) => void;
  },
): Promise<CurrentWorktreeChatSession | null> {
  const chat = await getOwnedChat(context.userId, chatId);
  if (chat === null) return null;
  context.precheck?.(chat);
  if (!chatSessionIsStale(chat)) {
    const worktree = chat.worktree;
    if (intent === 'wake' && worktree?.coreSandboxId != null) {
      const refusal = cloudExecutionTargetRefusal({
        workspace: {
          executionKind: chat.workspaceExecutionKind ?? 'REPOSITORY',
        },
        worktree,
      });
      if (refusal !== null) throw new CloudWorktreeError(refusal);
      await assertWakingContinuationAllowed(chat);
      await assertWorktreeSandboxWakeable(
        chat.accountId,
        worktree.coreSandboxId,
      );
    }
    return { kind: 'current', chat };
  }
  const worktree = chat.worktree ?? null;
  if (worktree === null || worktree.coreSandboxId === null) {
    return { kind: 'current', chat };
  }
  const refusal = cloudExecutionTargetRefusal({
    workspace: { executionKind: chat.workspaceExecutionKind ?? 'REPOSITORY' },
    worktree,
  });
  if (refusal !== null) {
    if (intent === 'read') {
      return { kind: 'binding-pending', chat, reason: refusal };
    }
    throw new CloudWorktreeError(refusal);
  }
  if (intent === 'wake') await assertWakingContinuationAllowed(chat);
  const sandbox = await readWorktreeSandbox(
    chat.accountId,
    worktree.coreSandboxId,
  );
  if (sandbox === 'lost') {
    const lost = 'cloud-worktree-recovery-needed';
    if (intent === 'read')
      return { kind: 'binding-pending', chat, reason: lost };
    throw new CloudWorktreeError(lost, {
      details: { reason: 'sandbox-lost' },
    });
  }
  if (intent !== 'wake' && sandbox === 'not-awake') {
    return { kind: 'binding-pending', chat, reason: 'sandbox-asleep' };
  }
  await rehomeWorktreeChatSession(context.userId, chat);
  const current = await getOwnedChat(context.userId, chatId);
  if (current === null) return null;
  return chatSessionIsStale(current)
    ? {
        kind: 'binding-pending',
        chat: current,
        reason: 'cloud-worktree-binding-missing',
      }
    : { kind: 'current', chat: current };
}

/**
 * `getOwnedChat` for a request that addresses Core with `intent`: the chat
 * with its session on the worktree's current sandbox (rehomed first if a
 * rebuild retired its sandbox), or null when it is not the caller's. A
 * binding that this intent may not create is the typed refusal: the reason's
 * code, or `cloud-worktree-wake-required` for a sleeping sandbox.
 */
export async function getOwnedChatForExecution(
  userId: number,
  chatId: string,
  intent: WorktreeChatSessionIntent,
): Promise<OwnedChat | null> {
  const ensured = await ensureCurrentWorktreeChatSession(chatId, intent, {
    userId,
  });
  if (ensured === null) return null;
  if (ensured.kind === 'current') return ensured.chat;
  throw new CloudWorktreeError(
    ensured.reason === 'sandbox-asleep'
      ? 'cloud-worktree-wake-required'
      : ensured.reason,
    { details: { reason: 'session-rehome-pending' } },
  );
}

/**
 * The chat a turn posts to (REG-3022 C3): unchanged unless a rebuild retired
 * the sandbox its session is bound to, in which case its replacement session
 * is created first (a turn wakes the sandbox, so it may). Read by the chat's
 * owner identity, whoever is prompting a shared chat. Null when the chat is
 * gone; the typed worktree refusal when the worktree cannot execute.
 */
export async function currentChatForTurn(
  chat: OwnedChat,
): Promise<OwnedChat | null> {
  if (!chatSessionIsStale(chat)) return chat;
  return getOwnedChatForExecution(chat.userId, chat.chatId, 'wake');
}

/**
 * The header a v2 page sends with a turn to name the session its binding is
 * on (FS-I1). Optional: a request without it is answered as before.
 */
export { CLOUD_TURN_BOUND_SESSION_HEADER };

const boundSessionIdSchema = z.string().min(1).max(256);

/**
 * The bound session a turn request names, validated: undefined when the
 * header is absent, null when it is malformed (the route answers 400).
 */
export function readTurnBoundSessionId(
  headers: Headers,
): string | undefined | null {
  const value = headers.get(CLOUD_TURN_BOUND_SESSION_HEADER);
  if (value === null) return undefined;
  const parsed = boundSessionIdSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

/** The session a chat moved from and to, as a turn's answer declares it. */
export interface TurnSessionRebound {
  readonly fromSessionId: string;
  readonly toSessionId: string;
}

/**
 * Whether a turn's answer tells the page that the chat moved to a
 * replacement session (REG-3022 C3), and from which session.
 *
 * - The page named the session it is bound to (`boundSessionId`): a rebind
 *   whenever that differs from the chat's current session and is one of the
 *   chat's earlier sessions on the chain the server builds from the chat's
 *   own rows, whichever request rehomed it (this turn, a file read, a
 *   terminal, another tab). An id that is not on the chain is ignored.
 * - Otherwise (no id, or an ignored one): a rebind only when this request's
 *   own continuation moved the chat (`asRead` → `current`).
 */
export async function turnSessionRebound(
  asRead: OwnedChat,
  current: OwnedChat,
  boundSessionId: string | undefined,
): Promise<TurnSessionRebound | null> {
  const toSessionId = current.coreAgentSessionId;
  if (boundSessionId === toSessionId) return null;
  if (
    boundSessionId !== undefined &&
    (await chatTranscriptChain(current)).sessionIds.includes(boundSessionId)
  ) {
    return { fromSessionId: boundSessionId, toSessionId };
  }
  return asRead.coreAgentSessionId === toSessionId
    ? null
    : { fromSessionId: asRead.coreAgentSessionId, toSessionId };
}

/**
 * Before a fork or continue: when a rebuild retired the sandbox the source
 * chat's session is bound to, the session is rehomed onto the worktree's
 * current sandbox and the row is read again. A fork or continue does not
 * wake: on a sleeping sandbox it is refused with
 * `cloud-worktree-wake-required` and starts nothing, and the user's explicit
 * wake (or the next turn) creates the session first. A current or Cowork
 * chat is returned as read, with no further read.
 */
export async function continueStaleWorktreeChat(
  userId: number,
  chatExternalId: string,
  source: Awaited<ReturnType<typeof getOwnedChatRow>>,
): Promise<Awaited<ReturnType<typeof getOwnedChatRow>>> {
  const worktree = source.worktree;
  if (
    worktree === null ||
    worktree.coreSandboxId === null ||
    source.boundCoreSandboxId === worktree.coreSandboxId
  ) {
    return source;
  }
  if (
    (await getOwnedChatForExecution(userId, chatExternalId, 'mutate')) === null
  ) {
    throw new CloudNotFoundError('chat not found');
  }
  return getOwnedChatRow(userId, chatExternalId);
}

/** The chat columns a continuation reads, re-read outside the projection. */
const CONTINUATION_CHAT_SELECT = {
  id: true,
  externalId: true,
  workspaceId: true,
  cloudWorktreeId: true,
  coreAgentSessionId: true,
  boundCoreSandboxId: true,
  title: true,
  modelDefinitionId: true,
  thinkingLevel: true,
  fastMode: true,
  protocolVersion: true,
  activeCapabilityBundleDigest: true,
  billedThroughCoreMessageId: true,
  archivedAt: true,
  purgedAt: true,
} as const satisfies Prisma.CloudChatSelect;

type ContinuationChat = Prisma.CloudChatGetPayload<{
  select: typeof CONTINUATION_CHAT_SELECT;
}>;

/**
 * What the replacement session starts with (`startCoreSession`, attached to
 * the worktree's sandbox): the chat as it is configured, its model, thinking,
 * fast mode and protocol, its active capability bundle (and the instructions
 * it carries), billed like every chat session, under the continuation key.
 */
async function replacementSessionStart(
  userId: number,
  chat: ContinuationChat,
  owner: OwnedChat['ownerRoutingUser'],
  key: string,
): Promise<Parameters<typeof startCoreSession>[1]> {
  const digest = chat.activeCapabilityBundleDigest;
  const stored =
    digest === null
      ? null
      : await getCapabilityBundleByDigest(digest, prisma, {
          ownerUserId: userId,
          chatExternalId: chat.externalId,
        });
  const thinkingLevel = isCoreThinkingLevel(chat.thinkingLevel)
    ? chat.thinkingLevel
    : undefined;
  return {
    userId,
    agentDefinitionId: getAgenticCoreConfig().cloudAgentId,
    ...(owner?.email == null ? {} : { billingOwnerEmail: owner.email }),
    ...(owner?.externalId == null
      ? {}
      : { billingOwnerExternalId: owner.externalId }),
    title: chat.title ?? DEFAULT_CHAT_TITLE,
    ...(chat.modelDefinitionId === null
      ? {}
      : { modelDefinitionId: chat.modelDefinitionId }),
    ...(thinkingLevel === undefined ? {} : { thinkingLevel }),
    ...(chat.fastMode === null ? {} : { fastMode: chat.fastMode }),
    ...(chat.protocolVersion === 2 ? { protocolVersion: 2 as const } : {}),
    idempotencyKey: key,
    ...(stored === null || digest === null
      ? {}
      : { capabilityBundle: { digest, payload: stored.bundle } }),
  };
}

/** Only a confirmed missing key permits a start with the current settings. */
async function acceptedContinuationSession(
  accountId: string,
  key: string,
): Promise<string | null> {
  let receipt: { id: string; deleted: boolean };
  try {
    receipt = await getCoreFacade().findAgentSessionByClientIdempotencyKey(
      accountId,
      key,
    );
  } catch (error) {
    if (
      error instanceof CoreApiError &&
      error.status === 404 &&
      error.code !== CORE_CONTRACT_VIOLATION
    )
      return null;
    throw error;
  }
  if (receipt.deleted) {
    throw new CloudLifecycleConflictError(
      'The replacement session was deleted. Rebuild this worktree before retrying.',
    );
  }
  return receipt.id;
}

/**
 * Creates (or adopts, by its key) the chat's replacement session on the
 * worktree's current sandbox and swaps the chat onto it. Under a `chat`
 * execution claim keyed by the continuation key, so concurrent requests ride
 * one claim and Core answers one session for the key. The swap runs under
 * the project, worktree and chat order, re-checks that the worktree still
 * executes on that sandbox, and is a compare-and-set on the old session: a
 * concurrent request that won it already is the answer. A session that can
 * no longer be swapped in stays on the chat's history for its purge.
 */
async function rehomeWorktreeChatSession(
  userId: number,
  owned: OwnedChat,
): Promise<void> {
  const worktree = owned.worktree ?? null;
  const sandboxId = worktree?.coreSandboxId ?? null;
  if (worktree === null || sandboxId === null) return;
  const worktreeRow = await prisma.cloudWorktree.findUnique({
    where: { externalId: worktree.externalId },
    select: { id: true, sandboxRevision: true, coreSandboxId: true },
  });
  if (worktreeRow === null || worktreeRow.coreSandboxId !== sandboxId) {
    throw new CloudLifecycleConflictError(
      'This worktree changed. Reload and try again.',
    );
  }
  const key = worktreeChatContinuationKey(
    worktree.externalId,
    worktreeRow.sandboxRevision,
    owned.chatId,
  );
  const scope = await admitChatWorktreeExecution({
    userId,
    worktreeExternalId: worktree.externalId,
    kind: 'chat',
    sandboxId,
    lifecycleRevision: worktree.lifecycleRevision,
    idempotencyKey: key,
  });
  try {
    const chat = await prisma.cloudChat.findUnique({
      where: { externalId: owned.chatId },
      select: CONTINUATION_CHAT_SELECT,
    });
    if (
      chat === null ||
      chat.archivedAt !== null ||
      chat.purgedAt !== null ||
      chat.cloudWorktreeId !== worktreeRow.id
    ) {
      throw new CloudNotFoundError('chat not found');
    }
    // A concurrent request of this chat swapped it already.
    if (chat.boundCoreSandboxId === sandboxId) return;
    const workspace = await getOwnedWorkspace(userId, owned.workspaceId);
    // The replacement session runs only on a worktree that can execute (the
    // census pins this guard before the start).
    assertCloudExecutionTarget({ workspace, worktree });
    const token = await beginCloudProvisioning(
      chat.workspaceId,
      userId,
      chat.id,
      key,
    );
    // A lost response may already have accepted the original settings. Do not
    // build or replay a mutable request until Core proves the key is absent.
    // Failed lookups and tombstones keep the provisioning claim for cleanup.
    let sessionId = await acceptedContinuationSession(owned.accountId, key);
    if (sessionId === null) {
      let dispatched = false;
      try {
        const start = await replacementSessionStart(
          userId,
          chat,
          owned.ownerRoutingUser,
          key,
        );
        await scope.dispatched();
        dispatched = true;
        const session = await startCoreSession(
          workspace,
          start,
          undefined,
          () => undefined,
          {
            kind: 'worktree',
            coreSandboxId: sandboxId,
            sandboxStateChecked: true,
          },
        );
        sessionId = session.agentSessionId;
      } catch (error) {
        // A definite refusal created nothing, so release its claim.
        if (!dispatched || definitivelyRejectedProvisioning(error)) {
          await releaseUnmintedProvisioning(chat.workspaceId, token);
          throw error;
        }
        // Another start can win between our absence read and dispatch. Core
        // can answer the loser with a key conflict or, when both inserts race
        // on the key, a 500. Either way, adopt the session the key holds.
        // Otherwise keep the claim: the next request resolves the same key
        // before replay. A failed re-read reports the start's own failure,
        // except a deleted session, which needs a rebuild.
        sessionId = await acceptedContinuationSession(
          owned.accountId,
          key,
        ).catch((lookupError: unknown) => {
          throw lookupError instanceof CloudLifecycleConflictError
            ? lookupError
            : error;
        });
        if (sessionId === null) throw error;
      }
    }
    await swapWorktreeChatSession(chat, {
      worktreeId: worktreeRow.id,
      sandboxId,
      sessionId,
      token,
    });
  } finally {
    await scope.settle();
  }
}

async function swapWorktreeChatSession(
  chat: ContinuationChat,
  input: {
    readonly worktreeId: number;
    readonly sandboxId: string;
    readonly sessionId: string;
    readonly token: string;
  },
): Promise<void> {
  // A session that never became the chat's: kept only for its purge, and
  // never part of the chat's transcript (`ABANDONED` has no successor).
  const keepAsHistory = async (tx: Prisma.TransactionClient): Promise<void> => {
    await tx.cloudChatCoreSession.upsert({
      where: {
        chatId_coreAgentSessionId: {
          chatId: chat.id,
          coreAgentSessionId: input.sessionId,
        },
      },
      create: {
        chatId: chat.id,
        coreAgentSessionId: input.sessionId,
        supersededAt: new Date(),
        successorKind: 'ABANDONED',
      },
      update: {},
    });
  };
  const outcome = await prisma.$transaction(async (tx) => {
    await lockCloudWorkspace(tx, chat.workspaceId);
    const worktree = await readWorktreeLocked(
      tx,
      input.worktreeId,
      chat.workspaceId,
    );
    await tx.$queryRaw`SELECT id FROM cloud_chats WHERE id = ${chat.id} FOR UPDATE`;
    const current = await tx.cloudChat.findUnique({
      where: { id: chat.id },
      select: CONTINUATION_CHAT_SELECT,
    });
    const executable =
      worktree.coreSandboxId === input.sandboxId &&
      cloudExecutionTargetRefusal({
        workspace: { executionKind: 'REPOSITORY' },
        worktree: toOwnedChatWorktree(worktree),
      }) === null;
    if (
      current === null ||
      current.archivedAt !== null ||
      current.purgedAt !== null ||
      !executable
    ) {
      if (current?.coreAgentSessionId !== input.sessionId) {
        await keepAsHistory(tx);
      }
      await completeCloudProvisioningLocked(
        tx,
        chat.workspaceId,
        input.token,
        true,
      );
      return 'refused' as const;
    }
    if (
      current.coreAgentSessionId === input.sessionId ||
      current.boundCoreSandboxId === input.sandboxId
    ) {
      // Swapped already: by a concurrent request of this chat (the same
      // session), or onto the current sandbox some other way (this session
      // then stays on the chat's history for its purge).
      if (current.coreAgentSessionId !== input.sessionId) {
        await keepAsHistory(tx);
      }
      await completeCloudProvisioningLocked(
        tx,
        chat.workspaceId,
        input.token,
        true,
      );
      return 'swapped' as const;
    }
    // A compare-and-set on the session this request continued from: a chat
    // that moved on meanwhile is never overwritten.
    const changed = await tx.cloudChat.updateMany({
      where: {
        id: chat.id,
        coreAgentSessionId: chat.coreAgentSessionId,
        boundCoreSandboxId: chat.boundCoreSandboxId,
      },
      data: {
        coreAgentSessionId: input.sessionId,
        boundCoreSandboxId: input.sandboxId,
        continuedFromCoreSessionId: chat.coreAgentSessionId,
        streamAfter: null,
        billedThroughCoreMessageId: null,
        usageSettledAt: null,
      },
    });
    if (changed.count === 1) {
      await tx.cloudChatCoreSession.deleteMany({
        where: { chatId: chat.id, coreAgentSessionId: input.sessionId },
      });
      // The old session stays readable and billable until its purge. The
      // replacement starts fresh, so the link says the old session's history
      // is read from it (`RECOVERY_REBIND`), in this same transaction.
      const link = {
        successorKind: 'RECOVERY_REBIND',
        successorCoreAgentSessionId: input.sessionId,
      } as const;
      await tx.cloudChatCoreSession.upsert({
        where: {
          chatId_coreAgentSessionId: {
            chatId: chat.id,
            coreAgentSessionId: chat.coreAgentSessionId,
          },
        },
        create: {
          chatId: chat.id,
          coreAgentSessionId: chat.coreAgentSessionId,
          supersededAt: new Date(),
          billedThroughCoreMessageId: current.billedThroughCoreMessageId,
          ...link,
        },
        update: link,
      });
    } else {
      await keepAsHistory(tx);
    }
    await completeCloudProvisioningLocked(
      tx,
      chat.workspaceId,
      input.token,
      true,
    );
    return changed.count === 1 ? ('swapped' as const) : ('refused' as const);
  });
  if (outcome === 'refused') {
    throw new CloudLifecycleConflictError(
      'This worktree changed. Reload and try again.',
    );
  }
  logger.info('cloud chat continued on a rebuilt worktree sandbox', {
    chatExternalId: chat.externalId,
    previousSessionId: chat.coreAgentSessionId,
    sessionId: input.sessionId,
    sandboxId: input.sandboxId,
  });
}
