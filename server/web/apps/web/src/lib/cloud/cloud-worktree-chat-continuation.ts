import { getAgenticCoreConfig } from '@/lib/agentic-core/config';
import {
  CORE_CONTRACT_VIOLATION,
  CoreApiError,
  getCoreFacade,
} from '@/lib/agentic-core/core-facade';
import { getCapabilityBundleByDigest } from '@/lib/capabilities/capability-bundle-service';
import { isCoreThinkingLevel } from '@/lib/cloud/thinking';
import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';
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

export type WorktreeChatSessionIntent = 'read' | 'mutate' | 'wake';

export type CurrentWorktreeChatSession =
  | {
      readonly kind: 'current';
      readonly chat: OwnedChat;
    }
  | {
      readonly kind: 'binding-pending';
      readonly chat: OwnedChat;
      readonly reason: 'sandbox-asleep' | CloudWorktreeErrorCode;
    };

function chatSessionIsStale(chat: OwnedChat): boolean {
  const worktree = chat.worktree ?? null;
  return (
    worktree !== null &&
    worktree.coreSandboxId !== null &&
    (chat.boundCoreSandboxId ?? null) !== worktree.coreSandboxId
  );
}

async function assertWakingContinuationAllowed(chat: OwnedChat): Promise<void> {
  const ownerOrganization = chat.workspaceOwnerOrganization ?? null;
  await assertCloudWorkOwner(chat.userId, ownerOrganization);
  await assertCloudFunding({
    userId: chat.userId,
    ownerOrganization,
    need: modelFundingNeed(chat.userId, async () => chat.modelDefinitionId),
  });
}

export async function ensureCurrentWorktreeChatSession(
  chatId: string,
  intent: WorktreeChatSessionIntent,
  context: {
    readonly userId: number;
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

export async function currentChatForTurn(
  chat: OwnedChat,
): Promise<OwnedChat | null> {
  if (!chatSessionIsStale(chat)) return chat;
  return getOwnedChatForExecution(chat.userId, chat.chatId, 'wake');
}

export interface TurnSessionRebound {
  readonly fromSessionId: string;
  readonly toSessionId: string;
}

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
    if (chat.boundCoreSandboxId === sandboxId) return;
    const workspace = await getOwnedWorkspace(userId, owned.workspaceId);
    assertCloudExecutionTarget({ workspace, worktree });
    const token = await beginCloudProvisioning(
      chat.workspaceId,
      userId,
      chat.id,
      key,
    );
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
        if (!dispatched || definitivelyRejectedProvisioning(error)) {
          await releaseUnmintedProvisioning(chat.workspaceId, token);
          throw error;
        }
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
