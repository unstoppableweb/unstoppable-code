import 'server-only';
import { agentActionFingerprint } from '@canopy/agent-actions';
import type { AgentDelegationError } from '@canopy/protocol/delegation';
import { CoreApiError, getCoreFacade } from '@/lib/agentic-core/core-facade';
import type {
  CoreDelegationCreateRequest,
  CoreDelegationLookup,
  CoreDelegationSnapshot,
} from '@/lib/agentic-core/core-delegations';
import { AGENT_ACTION_CLAIM_LEASE_MS } from '@/lib/agent-actions/web-receipt-store';
import type { BrowserFeatureFlagUser } from '@/lib/feature-flags/context';
import { isCloudManagedDelegationEnabledFor } from '@/lib/feature-flags/cloud-managed-delegation';
import { ensureDelegationTreeBudget } from '@/lib/llm-proxy/delegation-tree-budget';
import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';
import { isUniqueConstraintError } from '@/lib/prisma-serializable';
import { isUuid } from '@/lib/uuid';
import { lockCloudWorkspace } from './cloud-workspace-lock';

const logger = loggerFor('cloud/delegated-children');

const DELEGATION_CALL_KEY_MAX_CHARS = 512;

export const DELEGATION_CHILD_SWEEP_AGE_MS =
  AGENT_ACTION_CLAIM_LEASE_MS + 60_000;

const SWEEP_BATCH_SIZE = 200;

const PRE_ACCOUNT_SETTINGS_LIMITS = { maxConcurrent: 5, maxDepth: 1 } as const;

export interface CreateDelegatedChildInput {
  readonly user: BrowserFeatureFlagUser & { readonly id: number };
  readonly parentChatId: string;
  readonly request: CoreDelegationCreateRequest;
}

export type CreateDelegatedChildResult =
  | {
      readonly ok: true;
      readonly childChatId: string;
      readonly snapshot: CoreDelegationSnapshot;
    }
  | {
      readonly ok: false;
      readonly childChatId?: string;
      readonly error: AgentDelegationError;
    };

interface ParentRow {
  readonly id: number;
  readonly externalId: string;
  readonly workspaceId: number;
  readonly coreAgentSessionId: string;
  readonly agentSpawnDepth: number;
  readonly protocolVersion: number;
  readonly taskChatExternalId: string | null;
  readonly cloudWorktreeId: number | null;
  readonly boundCoreSandboxId: string | null;
  readonly catalogBrandId: number | null;
  readonly delegationClaimedAt: Date | null;
  readonly accountId: string;
}

const CHILD_ROW_SELECT = {
  id: true,
  externalId: true,
  workspaceId: true,
  spawnedByChatExternalId: true,
  coreAgentSessionId: true,
  provisioningState: true,
  archivedAt: true,
  delegationRequestFingerprint: true,
  delegationParentCoreSessionId: true,
  delegationId: true,
  delegationActivatedAt: true,
} as const;

interface ChildRow {
  readonly id: number;
  readonly externalId: string;
  readonly workspaceId: number;
  readonly spawnedByChatExternalId: string | null;
  readonly coreAgentSessionId: string;
  readonly provisioningState: 'PENDING' | 'READY' | 'FAILED';
  readonly archivedAt: Date | null;
  readonly delegationRequestFingerprint: string | null;
  readonly delegationParentCoreSessionId: string | null;
  readonly delegationId: string | null;
  readonly delegationActivatedAt: Date | null;
}

function failure(
  code: AgentDelegationError['code'],
  message: string,
  retryable = false,
  childChatId?: string,
): CreateDelegatedChildResult {
  return {
    ok: false,
    ...(childChatId === undefined ? {} : { childChatId }),
    error: { code, message, retryable },
  };
}

class ClaimRefused extends Error {
  constructor(readonly result: CreateDelegatedChildResult) {
    super('delegation claim refused');
  }
}

const CLOSED_MESSAGE =
  'This delegation was closed before it started. Start a new one.';

export function delegationErrorOf(error: unknown): AgentDelegationError {
  if (!(error instanceof CoreApiError) || error.status >= 500) {
    return {
      code: 'launch_uncertain',
      message: 'The delegation couldn’t be confirmed. Try the same call again.',
      retryable: true,
    };
  }
  switch (error.code) {
    case 'INVALID_REQUEST':
    case 'DELEGATION_KEY_CONFLICT':
    case 'DELEGATION_NOT_ACTIVE':
    case 'DELEGATION_RESULT_NOT_FOUND':
      return {
        code: 'invalid_request',
        message: 'The delegation request is invalid.',
        retryable: false,
      };
    case 'DELEGATION_CLOSED':
      return {
        code: 'launch_uncertain',
        message: CLOSED_MESSAGE,
        retryable: false,
      };
    case 'DELEGATION_NOT_FOUND':
    case 'PARENT_UNAVAILABLE':
    case 'AGENT_SESSION_NOT_FOUND':
      return {
        code: 'parent_unavailable',
        message: 'This chat can’t start a delegation right now.',
        retryable: false,
      };
    case 'DELEGATION_DEPTH_LIMIT':
      return {
        code: 'policy_blocked',
        message: 'Delegates can’t start delegates of their own.',
        retryable: false,
      };
    case 'DELEGATION_STOP_ALL_IN_PROGRESS':
      return {
        code: 'policy_blocked',
        message: 'Delegates are being stopped. Try again shortly.',
        retryable: true,
      };
    case 'DELEGATION_CAPACITY_EXCEEDED':
      return {
        code: 'capacity_exceeded',
        message: 'Too many delegates are running. Try again when one finishes.',
        retryable: true,
      };
    case 'DELEGATION_LIFETIME_LIMIT':
      return {
        code: 'lifetime_limit_reached',
        message: 'This project has reached its delegation limit.',
        retryable: false,
      };
    case 'DELEGATION_ROUTE_UNAVAILABLE':
      return {
        code: 'route_unavailable',
        message: 'That model can’t run as a delegate here.',
        retryable: false,
      };
    case 'DELEGATION_GRANT_UNAVAILABLE':
      return {
        code: 'capability_unavailable',
        message: 'Delegates can’t be given write access here.',
        retryable: false,
      };
    case undefined:
      if (error.status === 404)
        return {
          code: 'capability_unavailable',
          message: 'Managed delegation is not available in cloud chats yet.',
          retryable: false,
        };
      break;
    default:
      break;
  }
  return {
    code: 'runtime_error',
    message: 'The delegation couldn’t be started.',
    retryable: false,
  };
}

function isCoreCode(error: unknown, code: string): boolean {
  return error instanceof CoreApiError && error.code === code;
}

async function readParent(
  userId: number,
  parentChatId: string,
): Promise<ParentRow | null> {
  if (!isUuid(parentChatId)) return null;
  const row = await prisma.cloudChat.findFirst({
    where: {
      externalId: parentChatId.toLowerCase(),
      provisioningState: 'READY',
      archivedAt: null,
      purgedAt: null,
      workspace: { archivedAt: null, purgedAt: null, account: { userId } },
    },
    select: {
      id: true,
      externalId: true,
      workspaceId: true,
      coreAgentSessionId: true,
      agentSpawnDepth: true,
      protocolVersion: true,
      taskChatExternalId: true,
      cloudWorktreeId: true,
      boundCoreSandboxId: true,
      catalogBrandId: true,
      delegationClaimedAt: true,
      workspace: {
        select: { account: { select: { coreContextAccountId: true } } },
      },
    },
  });
  if (row === null || row.coreAgentSessionId === '') return null;
  const { workspace, ...parent } = row;
  return { ...parent, accountId: workspace.account.coreContextAccountId };
}

export async function findDelegateChatExternalId(
  parentChatId: string,
  delegationId: string,
): Promise<string | null> {
  if (!isUuid(parentChatId) || !isUuid(delegationId)) return null;
  const row = await prisma.cloudChat.findFirst({
    where: {
      delegationId: delegationId.toLowerCase(),
      spawnedByChatExternalId: parentChatId.toLowerCase(),
      provisioningState: 'READY',
      purgedAt: null,
    },
    select: { externalId: true },
  });
  return row?.externalId ?? null;
}

function readChildByCallKey(callKey: string): Promise<ChildRow | null> {
  return prisma.cloudChat.findUnique({
    where: { delegationCallKey: callKey },
    select: CHILD_ROW_SELECT,
  });
}

function readChild(id: number): Promise<ChildRow | null> {
  return prisma.cloudChat.findUnique({
    where: { id },
    select: CHILD_ROW_SELECT,
  });
}

async function claimChildRow(
  input: CreateDelegatedChildInput,
  parent: ParentRow,
  fingerprint: string,
): Promise<ChildRow | CreateDelegatedChildResult> {
  const { request } = input;
  try {
    return await prisma.$transaction(async (tx) => {
      await lockCloudWorkspace(tx, parent.workspaceId);
      const live = await tx.cloudChat.findFirst({
        where: {
          id: parent.id,
          archivedAt: null,
          purgedAt: null,
          workspace: { archivedAt: null, purgedAt: null },
        },
        select: { id: true, delegationStopAllUntil: true, memoryUsedAt: true },
      });
      if (live === null)
        throw new ClaimRefused(
          failure('parent_unavailable', 'This chat was archived.'),
        );
      if (live.memoryUsedAt != null)
        throw new ClaimRefused(
          failure(
            'policy_blocked',
            'A chat that used cloud memory cannot start a delegate.',
          ),
        );
      const fence = live.delegationStopAllUntil;
      if (fence instanceof Date && fence.getTime() > Date.now())
        throw new ClaimRefused(
          failure(
            'policy_blocked',
            'Delegates in this chat are being stopped. Try again after they stop.',
            true,
          ),
        );
      const budget = await ensureDelegationTreeBudget(tx, {
        userId: input.user.id,
        rootCoreSessionId: parent.coreAgentSessionId,
      });
      if (budget !== 'ready')
        throw new ClaimRefused(
          budget === 'root_is_child'
            ? failure(
                'policy_blocked',
                'Delegates can’t start delegates of their own.',
              )
            : failure(
                'parent_unavailable',
                'This chat can’t start a delegation right now.',
                true,
              ),
        );
      return tx.cloudChat.create({
        data: {
          workspaceId: parent.workspaceId,
          coreAgentSessionId: '',
          coreProvisioningTracked: true,
          provisioningState: 'PENDING',
          title: request.name ?? request.description,
          modelDefinitionId: request.modelDefinitionId,
          thinkingLevel: request.thinkingEffort ?? null,
          fastMode: request.fastMode ?? null,
          protocolVersion: parent.protocolVersion,
          taskChatExternalId: parent.taskChatExternalId ?? parent.externalId,
          cloudWorktreeId: parent.cloudWorktreeId,
          boundCoreSandboxId: parent.boundCoreSandboxId,
          catalogBrandId: parent.catalogBrandId,
          spawnedByChatExternalId: parent.externalId,
          agentSpawnDepth: parent.agentSpawnDepth + 1,
          delegationClaimedAt: new Date(),
          delegationCallKey: request.callKey,
          delegationRequestFingerprint: fingerprint,
          delegationParentCoreSessionId: parent.coreAgentSessionId,
        },
        select: CHILD_ROW_SELECT,
      });
    });
  } catch (error) {
    if (error instanceof ClaimRefused) return error.result;
    if (!isUniqueConstraintError(error)) throw error;
    const winner = await readChildByCallKey(request.callKey);
    if (winner === null) throw error;
    return winner;
  }
}

async function parentRefusal(
  parentId: number,
): Promise<'retired' | 'stopping' | null> {
  const live = await prisma.cloudChat.findFirst({
    where: {
      id: parentId,
      archivedAt: null,
      purgedAt: null,
      workspace: { archivedAt: null, purgedAt: null },
    },
    select: { id: true, delegationStopAllUntil: true },
  });
  if (live === null) return 'retired';
  const fence = live.delegationStopAllUntil;
  return fence instanceof Date && fence.getTime() > Date.now()
    ? 'stopping'
    : null;
}

async function archiveChildRow(row: { readonly id: number }): Promise<boolean> {
  const archived = await prisma.cloudChat.updateMany({
    where: {
      id: row.id,
      archivedAt: null,
      delegationActivatedAt: null,
      delegationClaimedAt: { not: null },
    },
    data: { archivedAt: new Date() },
  });
  return archived.count > 0;
}

async function adoptChildRow(
  row: { readonly id: number },
  child: {
    readonly agentSessionId: string;
    readonly delegationId: string;
    readonly activatedAt: string | null;
  },
): Promise<boolean> {
  const adopted = await prisma.cloudChat.updateMany({
    where: {
      id: row.id,
      archivedAt: null,
      delegationActivatedAt: null,
      delegationClaimedAt: { not: null },
    },
    data: {
      coreAgentSessionId: child.agentSessionId,
      delegationId: child.delegationId,
      provisioningState: 'READY',
      delegationActivatedAt:
        child.activatedAt === null ? new Date() : new Date(child.activatedAt),
    },
  });
  return adopted.count > 0;
}

async function resumeChildSaga(
  initial: ChildRow,
  parent: ParentRow,
  request: CoreDelegationCreateRequest,
): Promise<CreateDelegatedChildResult> {
  const core = getCoreFacade();
  const childChatId = initial.externalId;
  const parentSessionId =
    initial.delegationParentCoreSessionId ?? parent.coreAgentSessionId;
  let row = initial;
  const closed = async (): Promise<CreateDelegatedChildResult> => {
    await archiveChildRow(row);
    return failure('launch_uncertain', CLOSED_MESSAGE, false, childChatId);
  };
  const failed = (error: unknown): CreateDelegatedChildResult => {
    logger.warn('delegated child saga step failed', {
      childChatId,
      error: error instanceof Error ? error.message : String(error),
    });
    return { ok: false, childChatId, error: delegationErrorOf(error) };
  };

  if (row.coreAgentSessionId === '' || row.delegationId === null) {
    let created: { agentSessionId: string; delegationId: string };
    try {
      created = await core.createAgentDelegation(
        parent.accountId,
        parentSessionId,
        { ...request, clientKey: childChatId },
      );
    } catch (error) {
      if (isCoreCode(error, 'DELEGATION_CLOSED')) return closed();
      if (!isCoreCode(error, 'DELEGATION_KEY_CONFLICT')) return failed(error);
      try {
        const found = await core.lookupAgentDelegation(
          parent.accountId,
          parentSessionId,
          childChatId,
        );
        if (!found.exists) return failed(error);
        if (found.state === 'closed') return await closed();
        created = found;
      } catch (lookupError) {
        return failed(lookupError);
      }
    }
    await prisma.cloudChat.updateMany({
      where: { id: row.id, archivedAt: null, delegationId: null },
      data: {
        coreAgentSessionId: created.agentSessionId,
        delegationId: created.delegationId,
      },
    });
    const recorded = await readChild(row.id);
    if (recorded === null || recorded.delegationId === null)
      return failed(new Error('child row lost its claim'));
    row = recorded;
  }
  if (row.archivedAt !== null)
    return failure('launch_uncertain', CLOSED_MESSAGE, false, childChatId);
  const delegationId = row.delegationId;
  if (delegationId === null) return failed(new Error('child row has no id'));

  if (row.delegationActivatedAt !== null) {
    try {
      const snapshot = await core.getAgentDelegation(
        parent.accountId,
        parentSessionId,
        delegationId,
      );
      return { ok: true, childChatId, snapshot };
    } catch (error) {
      return failed(error);
    }
  }

  const refusal = await parentRefusal(parent.id);
  if (refusal !== null) {
    try {
      await core.closeAgentDelegation(
        parent.accountId,
        parentSessionId,
        childChatId,
      );
      await archiveChildRow(row);
    } catch (error) {
      if (!isCoreCode(error, 'DELEGATION_ALREADY_ACTIVE')) return failed(error);
      await core
        .stopAgentDelegation(
          parent.accountId,
          parentSessionId,
          delegationId,
          'user',
        )
        .catch((stopError: unknown) => {
          logger.warn('delegate of a retired or stopping chat not stopped', {
            childChatId,
            error:
              stopError instanceof Error
                ? stopError.message
                : String(stopError),
          });
        });
    }
    return refusal === 'retired'
      ? failure(
          'parent_unavailable',
          'This chat was archived.',
          false,
          childChatId,
        )
      : failure(
          'policy_blocked',
          'Delegates in this chat are being stopped. Try again after they stop.',
          true,
          childChatId,
        );
  }

  if (row.provisioningState !== 'READY') {
    await prisma.cloudChat.updateMany({
      where: {
        id: row.id,
        archivedAt: null,
        provisioningState: { not: 'READY' },
      },
      data: { provisioningState: 'READY' },
    });
  }

  let activated: CoreDelegationSnapshot;
  try {
    activated = await core.activateAgentDelegation(
      parent.accountId,
      parentSessionId,
      delegationId,
      childChatId,
    );
  } catch (error) {
    if (isCoreCode(error, 'DELEGATION_CLOSED')) return closed();
    return failed(error);
  }
  if (activated.state !== 'active')
    return failed(new Error(`activate answered ${activated.state}`));
  await prisma.cloudChat.updateMany({
    where: { id: row.id, delegationActivatedAt: null },
    data: {
      delegationActivatedAt:
        activated.activatedAt === null
          ? new Date()
          : new Date(activated.activatedAt),
    },
  });
  return { ok: true, childChatId, snapshot: activated };
}

export async function createDelegatedChild(
  input: CreateDelegatedChildInput,
): Promise<CreateDelegatedChildResult> {
  const { request, user } = input;
  if (!(await isCloudManagedDelegationEnabledFor(user)))
    return failure(
      'capability_unavailable',
      'Managed delegation is not available in cloud chats yet.',
    );
  if (
    request.callKey.length === 0 ||
    request.callKey.length > DELEGATION_CALL_KEY_MAX_CHARS ||
    !isUuid(request.parentTurnId)
  )
    return failure('invalid_request', 'The delegation request is invalid.');
  const parent = await readParent(user.id, input.parentChatId);
  if (parent === null || parent.protocolVersion !== 2)
    return failure(
      'parent_unavailable',
      'This chat can’t start a delegation right now.',
    );
  if (parent.delegationClaimedAt !== null)
    return failure(
      'policy_blocked',
      'Delegates can’t start delegates of their own.',
    );
  const { capabilityBundle, limits, ...requested } = request;
  void capabilityBundle;
  void limits;
  const fingerprint = agentActionFingerprint({
    ...requested,
    limits: PRE_ACCOUNT_SETTINGS_LIMITS,
  });

  const existing = await readChildByCallKey(request.callKey);
  const claimed = existing ?? (await claimChildRow(input, parent, fingerprint));
  if ('ok' in claimed) return claimed;
  if (
    claimed.spawnedByChatExternalId !== parent.externalId ||
    claimed.workspaceId !== parent.workspaceId
  )
    return failure('invalid_request', 'The delegation request is invalid.');
  if (claimed.delegationRequestFingerprint !== fingerprint)
    return failure(
      'invalid_request',
      'This call was already used for a different delegation.',
      false,
      claimed.externalId,
    );
  if (claimed.archivedAt !== null)
    return failure(
      'launch_uncertain',
      CLOSED_MESSAGE,
      false,
      claimed.externalId,
    );
  return resumeChildSaga(claimed, parent, request);
}

interface SweepCandidate {
  readonly id: number;
  readonly externalId: string;
  readonly parentCoreSessionId: string | null;
  readonly coreContextAccountId: string;
}

export interface DelegatedChildSweepResult {
  readonly adopted: number;
  readonly archived: number;
  readonly skipped: number;
  readonly hasMore: boolean;
}

type SweepOutcome = 'adopted' | 'archived' | 'skipped';

async function adoptOrSkip(
  row: SweepCandidate,
  found: CoreDelegationLookup,
): Promise<SweepOutcome> {
  if (!found.exists) return 'skipped';
  return (await adoptChildRow(row, found)) ? 'adopted' : 'skipped';
}

async function sweepOne(row: SweepCandidate): Promise<SweepOutcome> {
  const parentSessionId = row.parentCoreSessionId;
  if (parentSessionId === null || parentSessionId === '') return 'skipped';
  const core = getCoreFacade();
  const accountId = row.coreContextAccountId;
  const clientKey = row.externalId;
  let found: CoreDelegationLookup;
  try {
    found = await core.lookupAgentDelegation(
      accountId,
      parentSessionId,
      clientKey,
    );
  } catch (error) {
    if (isCoreCode(error, 'AGENT_SESSION_NOT_FOUND'))
      return (await archiveChildRow(row)) ? 'archived' : 'skipped';
    throw error;
  }
  if (found.exists && found.state === 'active') return adoptOrSkip(row, found);
  if (found.exists && found.state === 'closed')
    return (await archiveChildRow(row)) ? 'archived' : 'skipped';
  try {
    await core.closeAgentDelegation(accountId, parentSessionId, clientKey);
  } catch (error) {
    if (!isCoreCode(error, 'DELEGATION_ALREADY_ACTIVE')) throw error;
    return adoptOrSkip(
      row,
      await core.lookupAgentDelegation(accountId, parentSessionId, clientKey),
    );
  }
  return (await archiveChildRow(row)) ? 'archived' : 'skipped';
}

export async function sweepDelegatedChildRows(
  options: { readonly olderThanMs?: number } = {},
): Promise<DelegatedChildSweepResult> {
  const olderThanMs = options.olderThanMs ?? DELEGATION_CHILD_SWEEP_AGE_MS;
  const rows = await prisma.$queryRaw<SweepCandidate[]>`
    SELECT c."id"                                AS "id",
           c."external_id"                       AS "externalId",
           c."delegation_parent_core_session_id" AS "parentCoreSessionId",
           a."core_context_account_id"           AS "coreContextAccountId"
    FROM "cloud_chats" c
    JOIN "cloud_workspaces" w ON w."id" = c."workspace_id"
    JOIN "cloud_accounts" a ON a."id" = w."account_id"
    WHERE c."delegation_claimed_at" IS NOT NULL
      AND c."delegation_activated_at" IS NULL AND c."archived_at" IS NULL
      AND c."delegation_claimed_at" < ${new Date(Date.now() - olderThanMs)}
    ORDER BY c."delegation_claimed_at" ASC
    LIMIT ${SWEEP_BATCH_SIZE + 1}
  `;
  const hasMore = rows.length > SWEEP_BATCH_SIZE;
  let adopted = 0;
  let archived = 0;
  let skipped = 0;
  for (const row of rows.slice(0, SWEEP_BATCH_SIZE)) {
    let outcome: SweepOutcome = 'skipped';
    try {
      outcome = await sweepOne(row);
    } catch (error) {
      logger.warn('delegated child row could not be swept', {
        childChatId: row.externalId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    if (outcome === 'adopted') adopted += 1;
    else if (outcome === 'archived') archived += 1;
    else skipped += 1;
  }
  if (adopted > 0 || archived > 0 || hasMore) {
    logger.info('delegated child rows swept', {
      adopted,
      archived,
      skipped,
      hasMore,
    });
  }
  return { adopted, archived, skipped, hasMore };
}
