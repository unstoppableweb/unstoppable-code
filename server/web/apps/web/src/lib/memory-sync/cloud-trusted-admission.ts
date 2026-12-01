import 'server-only';
import type { CloudChatActor } from '@/lib/cloud/cloud-chat-actor';
import type { OwnedChat } from '@/lib/cloud/cloud-service';
import { CLOUD_TURN_DELIVERY_ATTEMPT_HEADER } from '@/lib/backend-api/request-headers';
import { lockCloudWorkspace } from '@/lib/cloud/cloud-workspace-lock';
import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';
import type { Prisma } from '../../../generated/client';
import { cloudMemoryUseEnabled } from './cloud-use-consent';

import { getCoreFacade, type CoreFacade } from '@/lib/agentic-core/core-facade';
import { conversationTurnIdOf } from '@/lib/cloud/core-wire';
import { refuse } from '@/lib/web-core/operations';
import type {
  CloudMemoryAdmission,
  CloudMemoryAdmissionFence,
} from './cloud-memory-policy';
import { CloudMemoryProjectBindingSchema } from '@canopy/protocol/canopy-core';

const admissionRelations = {
  workspace: { include: { account: { include: { user: true } } } },
  sharedContainer: true,
  cloudWorktree: true,
} satisfies Prisma.CloudChatInclude;
type AdmissionChat = Prisma.CloudChatGetPayload<{
  include: typeof admissionRelations;
}>;
type AdmissionSession = Awaited<ReturnType<CoreFacade['getAgentSession']>>;

const log = loggerFor('memory-sync/provenance');
type TurnTarget = Pick<
  OwnedChat,
  'chatId' | 'userId' | 'coreAgentSessionId' | 'continuedFromCoreSessionId'
>;
interface AcceptedTurn {
  readonly replayed: boolean;
  readonly sessionId?: string;
  /** Core's per-session acceptance order (v2). Absent from v1 receipts. */
  readonly acceptedStateVersion?: string;
  readonly message: {
    readonly id: string;
    readonly role: string;
    readonly clientRequestId?: string | null;
    readonly turnId?: string | null;
  };
  readonly turn?: {
    readonly turnId: string;
    readonly revision?: number;
    readonly clientRequestId: string;
    readonly userMessageId: string;
  };
}

/** A lost acknowledgement or write leaves this turn permanently unverified. */
export async function recordCloudMemoryTurn(
  actor: CloudChatActor,
  target: TurnTarget,
  request: {
    readonly clientRequestId?: string;
    readonly retry?: boolean;
    readonly agentSent: boolean;
  },
  receipt: AcceptedTurn,
): Promise<void> {
  const clientRequestId = request.clientRequestId;
  const coreTurnId = receipt.turn?.turnId ?? receipt.message.turnId;
  const coreTurnRevision = receipt.turn?.revision;
  const coreAcceptedStateVersion = acceptedStateVersionOf(
    receipt.acceptedStateVersion,
  );
  if (
    actor.kind !== 'session' ||
    actor.personAuthenticated !== true ||
    actor.request.headers.get(CLOUD_TURN_DELIVERY_ATTEMPT_HEADER) !==
      'initial' ||
    actor.user.isAnonymous ||
    actor.user.id !== target.userId ||
    request.agentSent ||
    request.retry === true ||
    receipt.replayed !== false ||
    target.continuedFromCoreSessionId != null ||
    !clientRequestId ||
    !coreTurnId ||
    typeof coreTurnRevision !== 'number' ||
    !Number.isInteger(coreTurnRevision) ||
    coreTurnRevision < 1 ||
    coreTurnRevision > 2_147_483_647 ||
    coreAcceptedStateVersion === null ||
    !receipt.message.id ||
    receipt.message.role !== 'USER' ||
    receipt.message.clientRequestId !== clientRequestId ||
    (receipt.sessionId !== undefined &&
      receipt.sessionId !== target.coreAgentSessionId) ||
    (receipt.turn !== undefined &&
      (receipt.turn.clientRequestId !== clientRequestId ||
        receipt.turn.userMessageId !== receipt.message.id ||
        receipt.message.turnId !== coreTurnId))
  )
    return;
  try {
    const chat = await prisma.cloudChat.findFirst({
      where: {
        externalId: target.chatId,
        coreAgentSessionId: target.coreAgentSessionId,
        workspace: { account: { userId: actor.user.id } },
        continuedFromCoreSessionId: null,
        spawnedByChatExternalId: null,
        agentSpawnDepth: 0,
        delegationClaimedAt: null,
        delegationParentCoreSessionId: null,
        sharedContainer: null,
      },
      select: { id: true },
    });
    if (chat === null) return;
    const data = {
      cloudChatId: chat.id,
      coreSessionId: target.coreAgentSessionId,
      coreTurnId,
      coreTurnRevision,
      coreMessageId: receipt.message.id,
      clientRequestId,
      actorUserId: actor.user.id,
      coreAcceptedStateVersion,
    };
    const inserted = await prisma.cloudMemoryTurnAdmission.createMany({
      data,
      skipDuplicates: true,
    });
    if (inserted.count === 1) return;
    const existing = await prisma.cloudMemoryTurnAdmission.findUnique({
      where: {
        cloudChatId_coreSessionId_clientRequestId: {
          cloudChatId: chat.id,
          coreSessionId: target.coreAgentSessionId,
          clientRequestId,
        },
      },
    });
    if (
      existing === null ||
      existing.actorUserId !== data.actorUserId ||
      existing.coreTurnId !== coreTurnId ||
      existing.coreTurnRevision !== coreTurnRevision ||
      existing.coreMessageId !== data.coreMessageId ||
      existing.coreAcceptedStateVersion !== coreAcceptedStateVersion
    )
      log.warn('cloud_memory_provenance', { outcome: 'conflict', count: 1 });
  } catch {
    // Core already accepted the turn; this write must never invite another send.
    log.warn('cloud_memory_provenance', { outcome: 'write_failed', count: 1 });
  }
}

const POSTGRES_BIGINT_MAX = BigInt('9223372036854775807');

/**
 * Core's acceptedStateVersion as a canonical positive BIGINT, or null. Core
 * counts it in a BIGINT, so nothing valid is larger. Zero is the version
 * Canopy synthesizes for a replay from an earlier session, never an acceptance.
 */
function acceptedStateVersionOf(value: string | undefined): bigint | null {
  if (value === undefined || !/^[1-9][0-9]{0,18}$/.test(value)) return null;
  const version = BigInt(value);
  return version <= POSTGRES_BIGINT_MAX ? version : null;
}

/**
 * Record the logical session binding. The create responses carry no original
 * sandbox generation, so this binding alone cannot qualify isolation.
 */
export async function recordCloudMemoryIsolation(
  chatId: string,
  sessionId: string,
  ownerUserId: number,
): Promise<void> {
  if (!(await cloudMemoryUseEnabled(ownerUserId))) return;
  await prisma.$transaction(async (tx) => {
    const chat = await tx.cloudChat.findUnique({
      where: { externalId: chatId },
      include: { workspace: true },
    });
    if (chat === null || chat.coreAgentSessionId !== sessionId) return;
    await lockCloudWorkspace(tx, chat.workspaceId);
    const sandboxId = chat.boundCoreSandboxId ?? chat.workspace.coreSandboxId;
    if (
      sandboxId === null ||
      (await tx.cloudChat.count(sandboxCountArgs(sandboxId))) !== 1
    )
      return;
    await tx.cloudChat.updateMany({
      where: {
        id: chat.id,
        coreAgentSessionId: sessionId,
        memoryIsolationInvalidated: false,
        memoryIsolationSessionId: null,
        sharedContainer: null,
        coreProvisioningTracked: true,
        spawnedByChatExternalId: null,
        agentSpawnDepth: 0,
        delegationClaimedAt: null,
        continuedFromCoreSessionId: null,
      },
      data: {
        memoryIsolationSessionId: sessionId,
        memoryIsolationSandboxId: sandboxId,
      },
    });
  });
}

export async function resolveTrustedCloudMemoryAdmission(
  chatId: string,
): Promise<CloudMemoryAdmission> {
  const chat = await prisma.cloudChat.findFirst({
    where: {
      externalId: chatId,
      archivedAt: null,
      purgedAt: null,
      provisioningState: 'READY',
      workspace: { archivedAt: null, purgedAt: null },
    },
    include: admissionRelations,
  });
  if (chat === null) throw new Error('Cloud memory chat unavailable');
  const { workspace } = chat;
  const owner = workspace.account.user;
  const project = CloudMemoryProjectBindingSchema.safeParse(
    workspace.memoryProjectBinding,
  );
  const sandboxId =
    workspace.executionKind === 'REPOSITORY'
      ? (chat.cloudWorktree?.coreSandboxId ?? null)
      : workspace.coreSandboxId;
  const siblings =
    sandboxId === null
      ? 0
      : await prisma.cloudChat.count(sandboxCountArgs(sandboxId));
  const root = isRootChat(chat);
  const { actorUserId, isolated, acceptedTurn, acceptedProviderId } =
    await resolveAcceptedTurnFacts(
      chat,
      sandboxId,
      hasInitialIsolation(chat, sandboxId, siblings),
    );
  const admission: CloudMemoryAdmission = {
    chatKind:
      workspace.executionKind === 'REPOSITORY'
        ? 'code'
        : workspace.executionKind === 'COWORK'
          ? 'normal'
          : 'unknown',
    // Core does not expose an accepted engine on its session detail contract.
    engine: 'unknown',
    ownerUserId: workspace.account.userId,
    actorUserId,
    ownerIsGuest: owner.isAnonymous,
    ownerIsActive: owner.status === 'ACTIVE',
    audience: chat.sharedContainer === null ? 'owner-only' : 'shared',
    execution: root ? 'root' : 'delegated',
    project: project.success ? project.data : { kind: 'unresolved' },
    organizationId: workspace.ownerOrganizationId,
    isolatedForCurrentOwner: isolated,
    ...(isolated &&
    sandboxId !== null &&
    acceptedTurn !== undefined &&
    acceptedProviderId !== undefined
      ? {
          fence: {
            chatId,
            workspaceId: chat.workspaceId,
            worktreeId: chat.cloudWorktreeId,
            coreSessionId: chat.coreAgentSessionId,
            sandboxId,
            providerSessionId: acceptedProviderId,
            ...acceptedTurn,
          },
        }
      : {}),
  };
  if (
    admission.fence !== undefined &&
    admission.ownerIsActive &&
    !admission.ownerIsGuest &&
    project.success
  )
    await prisma.$transaction((tx) => lockCloudMemoryFacts(tx, admission));
  return admission;
}

type AcceptedTurnFacts = {
  actorUserId: number | null;
  isolated: boolean;
  acceptedTurn?: CurrentTurnIdentity;
  acceptedProviderId?: string;
};

async function resolveAcceptedTurnFacts(
  chat: AdmissionChat,
  sandboxId: string | null,
  isolated: boolean,
): Promise<AcceptedTurnFacts> {
  // No last-sender inference, including for a private chat. No model selectors.
  if (!isRootChat(chat) || !isolated || chat.sharedContainer !== null)
    return { actorUserId: null, isolated };
  let actorUserId: number | null = null;
  let acceptedProviderId: string | undefined;
  const { workspace } = chat;
  const core = getCoreFacade();
  const session = await core.getAgentSession(
    workspace.account.coreContextAccountId,
    chat.coreAgentSessionId,
  );
  const acceptedTurn = await resolveAcceptedTurn(core, chat, session);
  if (acceptedTurn !== undefined) {
    const provenance = await prisma.cloudMemoryTurnAdmission.findUnique({
      where: {
        cloudChatId_coreSessionId_clientRequestId: {
          cloudChatId: chat.id,
          coreSessionId: session.id,
          clientRequestId: acceptedTurn.clientRequestId,
        },
      },
    });
    if (
      provenanceMatches(
        provenance,
        acceptedTurn,
        session.id,
        workspace.account.userId,
      )
    )
      actorUserId = provenance?.actorUserId ?? null;
  }
  if (actorUserId === workspace.account.userId && sandboxId !== null) {
    acceptedProviderId = await resolveProviderPin(core, chat, sandboxId);
    isolated = acceptedProviderId !== undefined;
  }
  if (acceptedTurn !== undefined) {
    const current = await core.getAgentSession(
      workspace.account.coreContextAccountId,
      session.id,
    );
    if (
      current.id !== session.id ||
      current.activeTurnId !== session.activeTurnId
    ) {
      actorUserId = null;
      isolated = false;
    }
  }
  return { actorUserId, isolated, acceptedTurn, acceptedProviderId };
}

function isRootChat(chat: AdmissionChat): boolean {
  return (
    chat.spawnedByChatExternalId === null &&
    chat.agentSpawnDepth === 0 &&
    chat.delegationClaimedAt === null &&
    chat.delegationParentCoreSessionId === null
  );
}

function hasInitialIsolation(
  chat: AdmissionChat,
  sandboxId: string | null,
  siblings: number,
): boolean {
  return (
    isRootChat(chat) &&
    chat.memoryIsolationInvalidated === false &&
    siblings === 1 &&
    sandboxId !== null &&
    chat.memoryIsolationSessionId === chat.coreAgentSessionId &&
    chat.memoryIsolationSandboxId === sandboxId &&
    !!chat.memoryIsolationProviderSessionId &&
    chat.continuedFromCoreSessionId === null &&
    (chat.workspace.executionKind !== 'REPOSITORY' ||
      (chat.boundCoreSandboxId === sandboxId &&
        chat.cloudWorktree?.state === 'READY' &&
        chat.cloudWorktree.sandboxRecoveryNeededAt === null))
  );
}

type AcceptedTurnIdentity = Pick<
  CloudMemoryAdmissionFence,
  'clientRequestId' | 'coreTurnId' | 'coreTurnRevision' | 'coreMessageId'
>;
type CurrentTurnIdentity = AcceptedTurnIdentity &
  Pick<CloudMemoryAdmissionFence, 'coreSourceKey'>;

async function resolveAcceptedTurn(
  core: CoreFacade,
  chat: AdmissionChat,
  session: AdmissionSession,
): Promise<CurrentTurnIdentity | undefined> {
  if (
    session.id !== chat.coreAgentSessionId ||
    session.protocolVersion !== 2 ||
    session.activeTurnId === undefined ||
    conversationTurnIdOf(session.activeTurnId) === session.activeTurnId
  )
    return undefined;
  const accountId = chat.workspace.account.coreContextAccountId;
  const conversation = await core.getAgentConversation(accountId, session.id);
  if (conversation.sessionId !== session.id) return undefined;
  const running = conversation.turns.filter(
    (turn) => turn.status === 'RUNNING',
  );
  const [turn] = running;
  if (
    running.length !== 1 ||
    turn === undefined ||
    typeof turn.revision !== 'number' ||
    !Number.isInteger(turn.revision) ||
    turn.revision < 1 ||
    turn.turnId !== conversationTurnIdOf(session.activeTurnId)
  )
    return undefined;
  const prompt = conversation.messages.find(
    (message) => message.id === turn.userMessageId,
  );
  return prompt?.role === 'USER' &&
    prompt.turnId === turn.turnId &&
    prompt.clientRequestId === turn.clientRequestId
    ? {
        clientRequestId: turn.clientRequestId,
        coreTurnId: turn.turnId,
        coreTurnRevision: turn.revision,
        coreMessageId: prompt.id,
        coreSourceKey: session.activeTurnId,
      }
    : undefined;
}

async function resolveProviderPin(
  core: CoreFacade,
  chat: AdmissionChat,
  sandboxId: string,
): Promise<string | undefined> {
  const pin = chat.memoryIsolationProviderSessionId;
  if (!pin) return undefined;
  // The live generation can change after a restore. It can only verify a pin.
  const live = await core.getSandbox(
    chat.workspace.account.coreContextAccountId,
    sandboxId,
  );
  return live.externalId === sandboxId &&
    live.status === 'READY' &&
    live.providerSessionId === pin
    ? pin
    : undefined;
}

/**
 * Canonical workspace → worktree → chat order. No Core I/O under these locks.
 * The disclosure fence passes a non-blocking workspace lock because it already
 * holds the organization (see `claimCloudMemoryExposure`).
 */
export async function lockCloudMemoryFacts(
  tx: Prisma.TransactionClient,
  admission: CloudMemoryAdmission,
  lockWorkspace: (
    tx: Prisma.TransactionClient,
    workspaceId: number,
  ) => Promise<void> = lockCloudWorkspace,
): Promise<CloudMemoryAdmissionFence> {
  const expected = admission.fence;
  if (expected === undefined)
    throw refuse(
      'failed_precondition',
      'Cloud memory is unavailable for this chat.',
    );
  await lockWorkspace(tx, expected.workspaceId);
  if (expected.worktreeId !== null)
    await tx.$queryRaw`
    SELECT id FROM cloud_worktrees WHERE id = ${expected.worktreeId}
    AND cloud_workspace_id = ${expected.workspaceId} FOR UPDATE
  `;
  await tx.$queryRaw`SELECT id FROM cloud_chats WHERE external_id = ${expected.chatId}::uuid FOR UPDATE`;
  await recheckCloudMemoryFacts(tx, admission, expected);
  return expected;
}

/** Reread the local facts while their existing authority locks are held. */
export async function recheckCloudMemoryFacts(
  tx: Prisma.TransactionClient,
  admission: CloudMemoryAdmission,
  expected: CloudMemoryAdmissionFence,
): Promise<void> {
  const chat = await tx.cloudChat.findFirst({
    where: {
      externalId: expected.chatId,
      workspaceId: expected.workspaceId,
      archivedAt: null,
      purgedAt: null,
      provisioningState: 'READY',
      workspace: {
        archivedAt: null,
        purgedAt: null,
        account: { userId: admission.ownerUserId },
      },
    },
    include: admissionRelations,
  });
  const project = CloudMemoryProjectBindingSchema.safeParse(
    chat?.workspace.memoryProjectBinding,
  );
  if (
    chat === null ||
    !persistedIdentityMatches(chat, admission, expected) ||
    chat.workspace.ownerOrganizationId !== admission.organizationId ||
    !project.success ||
    JSON.stringify(project.data) !== JSON.stringify(admission.project) ||
    !boundSandboxMatches(chat, expected.sandboxId)
  )
    throw refuse(
      'failed_precondition',
      'Cloud memory is no longer available for this chat. Start a new chat.',
    );
  // The latest accepted receipt must be the running one: a later accepted
  // owner send supersedes it. Core's acceptedStateVersion orders acceptances;
  // receipts can be written in any order, so neither the serial ID nor the
  // write time does. A receipt without a version sorts first and refuses.
  // This orders persisted receipts only. A send that Core accepted but whose
  // receipt is not yet written still waits for the CAN-7455 lease.
  const [provenance, siblings] = await Promise.all([
    tx.cloudMemoryTurnAdmission.findFirst({
      where: { cloudChatId: chat.id, coreSessionId: expected.coreSessionId },
      orderBy: { coreAcceptedStateVersion: { sort: 'desc', nulls: 'first' } },
    }),
    tx.cloudChat.count(sandboxCountArgs(expected.sandboxId)),
  ]);
  if (
    !provenanceMatches(
      provenance,
      expected,
      expected.coreSessionId,
      admission.ownerUserId,
    ) ||
    siblings !== 1
  )
    throw refuse(
      'failed_precondition',
      'Cloud memory is no longer available for this chat. Start a new chat.',
    );
}

function provenanceMatches(
  record:
    | (AcceptedTurnIdentity & {
        coreSessionId: string;
        actorUserId: number;
        coreAcceptedStateVersion: bigint | null;
      })
    | null,
  expected: AcceptedTurnIdentity,
  coreSessionId: string,
  ownerUserId: number,
): boolean {
  return (
    record !== null &&
    record.coreAcceptedStateVersion !== null &&
    record.coreAcceptedStateVersion > BigInt(0) &&
    record.actorUserId === ownerUserId &&
    record.coreSessionId === coreSessionId &&
    record.clientRequestId === expected.clientRequestId &&
    record.coreTurnId === expected.coreTurnId &&
    record.coreTurnRevision === expected.coreTurnRevision &&
    record.coreMessageId === expected.coreMessageId
  );
}

function persistedIdentityMatches(
  chat: AdmissionChat,
  admission: CloudMemoryAdmission,
  expected: CloudMemoryAdmissionFence,
): boolean {
  return (
    chat.workspace.account.userId === admission.ownerUserId &&
    !chat.workspace.account.user.isAnonymous &&
    chat.workspace.account.user.status === 'ACTIVE' &&
    admission.actorUserId === admission.ownerUserId &&
    chat.sharedContainer === null &&
    isRootChat(chat) &&
    chat.continuedFromCoreSessionId === null &&
    chat.coreAgentSessionId === expected.coreSessionId &&
    chat.cloudWorktreeId === expected.worktreeId &&
    chat.memoryIsolationInvalidated === false &&
    chat.memoryIsolationSessionId === expected.coreSessionId &&
    chat.memoryIsolationSandboxId === expected.sandboxId &&
    chat.memoryIsolationProviderSessionId === expected.providerSessionId
  );
}

function boundSandboxMatches(chat: AdmissionChat, sandboxId: string): boolean {
  return chat.workspace.executionKind === 'COWORK'
    ? chat.workspace.coreSandboxId === sandboxId
    : chat.workspace.executionKind === 'REPOSITORY' &&
        chat.boundCoreSandboxId === sandboxId &&
        chat.cloudWorktree?.coreSandboxId === sandboxId &&
        chat.cloudWorktree.state === 'READY' &&
        chat.cloudWorktree.sandboxRecoveryNeededAt === null;
}

function sandboxCountArgs(sandboxId: string) {
  return {
    where: {
      OR: [
        { boundCoreSandboxId: sandboxId },
        { workspace: { coreSandboxId: sandboxId } },
      ],
    },
  } satisfies Prisma.CloudChatCountArgs;
}
