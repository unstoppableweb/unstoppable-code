// ---------------------------------------------------------------------------
// Canopy chat rows for managed delegation children (CAN-6298; cloud
// delegation contract 04, section 6).
//
// A delegated child is a Core session the parent's agent created through
// `DelegateTask`. It needs a Canopy `cloudChat` row of its own so its session
// token resolves to it in agent-action auth, and so Stop and follow-ups can
// name it. Creating it spans Canopy and Core, so it is a saga in the shape of
// the chat-creation saga (`provisionChat` in cloud-service.ts): claim the row
// before Core, record each Core id as it returns, and make every state change
// a compare-and-set.
//
//   1. claim    — INSERT a hidden PENDING row keyed by the parent call's
//                 agent-actions key (unique), with the tree budget created
//                 in the same transaction
//   2. create   — Core holds the child; `clientKey` is the row's externalId
//   3. record   — write coreAgentSessionId and delegationId, still PENDING
//   4. settle   — READY with delegationActivatedAt null
//   5. activate — Core posts the first run
//   6. confirm  — set delegationActivatedAt from Core's answer
//
// A failure at any step leaves the row for a retry of the same call, which
// resumes at the step the row shows (the only path that adopts a child and
// starts it), or for `sweepDelegatedChildRows`, which never creates or
// activates: it adopts a child Core already activated and closes the rest.
// Core's activate and close exclude each other, so every child either ran
// with a READY row or was closed before it ran.
// ---------------------------------------------------------------------------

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

/** Core's `callKey` limit and the column's width. */
const DELEGATION_CALL_KEY_MAX_CHARS = 512;

/**
 * A child row is swept once it is older than the agent-actions claim lease
 * plus a minute: a retry of the same call can no longer be running the saga
 * by then, and one that arrives later is still safe because Core's activate
 * and close exclude each other.
 */
export const DELEGATION_CHILD_SWEEP_AGE_MS =
  AGENT_ACTION_CLAIM_LEASE_MS + 60_000;

const SWEEP_BATCH_SIZE = 200;

/**
 * The limits every create sent before the owner's settings (CAN-7571), kept
 * in the request fingerprint in place of the owner's.
 */
const PRE_ACCOUNT_SETTINGS_LIMITS = { maxConcurrent: 5, maxDepth: 1 } as const;

export interface CreateDelegatedChildInput {
  /** The parent chat's owner, as the caller authenticated them. */
  readonly user: BrowserFeatureFlagUser & { readonly id: number };
  /** The parent chat's externalId. */
  readonly parentChatId: string;
  /** Core's create body; `callKey` keys the child row and Core's replay. */
  readonly request: CoreDelegationCreateRequest;
}

export type CreateDelegatedChildResult =
  | {
      readonly ok: true;
      /** The child row's externalId, which is also Core's `clientKey`. */
      readonly childChatId: string;
      readonly snapshot: CoreDelegationSnapshot;
    }
  | {
      readonly ok: false;
      /** Present once a row was claimed for this call. */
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

/** Thrown inside the claim transaction to roll it back with an answer. */
class ClaimRefused extends Error {
  constructor(readonly result: CreateDelegatedChildResult) {
    super('delegation claim refused');
  }
}

const CLOSED_MESSAGE =
  'This delegation was closed before it started. Start a new one.';

/**
 * Maps a failed Core delegation call onto the agent-facing error (contract
 * 4.0). Anything that doesn't prove Core refused, such as a timeout or a 5xx,
 * is `launch_uncertain`: the row stays, and a retry of the same call resumes.
 */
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
      // Core answers an unknown route, which is what its delegation routes are
      // while AGENT_DELEGATION_ENABLED is off, with a bare 404.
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

/**
 * The chat of a delegate `parentChatId` started and Core activated, for
 * reading its transcript (CAN-6492); null for any other delegation.
 */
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

/**
 * Step 1: insert the hidden PENDING row, or find the one an earlier attempt
 * at this call claimed. The unique call key is the claim: a concurrent second
 * insert fails and re-reads the winner. On a tree's first claim the same
 * transaction creates its budget row (contract section 7), before any Core
 * call can create a child that spends.
 */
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
      // A user's Stop all fences the chat's new delegates while it runs; it
      // takes this lock to set the fence, so no claim slips past it.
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
          // The saga's blank sentinel until Core's create returns (step 3).
          coreAgentSessionId: '',
          coreProvisioningTracked: true,
          provisioningState: 'PENDING',
          title: request.name ?? request.description,
          modelDefinitionId: request.modelDefinitionId,
          thinkingLevel: request.thinkingEffort ?? null,
          fastMode: request.fastMode ?? null,
          protocolVersion: parent.protocolVersion,
          // A tab of the parent's task, so agent actions scope it to that
          // task and the task's lifecycle carries it; never a task of its own.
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

/**
 * Why the parent can't take this delegate now: archived or purged since the
 * claim, or a user's Stop all running on it (CAN-6492). Null when it can.
 */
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

/** Archive a child row Core has closed. Keeps its externalId claimed. */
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

/**
 * Adopt a child Core activated: write its ids if missing, settle the row and
 * stamp the activation. Compare-and-set on the row not yet activated or
 * archived; the ids are Core's for this `clientKey`, so a concurrent writer
 * can only have written the same ones.
 */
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

/**
 * Runs the saga from the step the row's state shows. Every write is guarded
 * on the state it leaves, so two attempts at one call converge.
 */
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

  // Steps 2 and 3: create, then record Core's ids still PENDING.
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
      // A retry after a lost create answer whose server-built parts (the
      // child's bundle, the owner's limits) changed meanwhile: Core already holds the child
      // under this key, so adopt it rather than lose track of it.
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

  // Step 8 for a row a finished attempt already activated.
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

  // The parent may have been archived since the claim. Its retirement stops
  // the delegates it can see, which a held child created after that list
  // isn't, so close this one in Core before it can start (CAN-6301). A
  // user's Stop all that began after the claim refuses it the same way
  // (CAN-6492), so no delegate starts behind it.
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
      // An earlier attempt activated it: stop it instead. The sweep then
      // finds it closed and archives the row.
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

  // Step 4: settle. The child can't run before activation, so READY here
  // never exposes a running child without a row.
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

  // Steps 5 and 6: activate, then confirm from Core's answer.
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

/**
 * Create a delegated child of `parentChatId` and its hidden chat row, or
 * resume the saga of an earlier attempt at the same call. Succeeds only once
 * Core confirms the child is activated. The agent-facing `DelegateTask` tool
 * (CAN-6301) and the `core.managedDelegation.spawn` web core operation call
 * it after authorizing the parent's turn; the call key is theirs.
 */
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
  // The agent's request, without what the server builds for it: the
  // child's bundle follows the parent's active bundle, and the limits the
  // owner's settings (CAN-7571). Either can change between a call and its
  // retry, and must not make the retry a new call. The hash keeps the fixed
  // limits every call carried before the owner's settings, so builds from
  // before and after them agree on it during a deploy.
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
  /** Rows left for the next pass: Core unreachable, or a row we can't ask about. */
  readonly skipped: number;
  /** More candidates than this batch covered; the next pass continues. */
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
    // A parent session Core no longer has can't own a running child: its end
    // closed held children and cancelled live ones (contract 4.10).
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
    // Activated between the lookup and the close: adopt it.
    return adoptOrSkip(
      row,
      await core.lookupAgentDelegation(accountId, parentSessionId, clientKey),
    );
  }
  return (await archiveChildRow(row)) ? 'archived' : 'skipped';
}

/**
 * The delegation child sweep (contract 6.4), every minute from its own cron
 * route. Over child rows claimed longer ago than `DELEGATION_CHILD_SWEEP_AGE_MS`
 * and still unactivated: look the child up in Core without creating it, adopt
 * it if Core activated it, otherwise close its key (which cancels a held
 * child) and archive the row. It never creates or activates, and an
 * unreachable Core leaves the row for the next pass.
 *
 * Raw on purpose: the literal predicate is what lets Postgres prove the
 * partial `cloud_chats_delegation_unactivated_idx`.
 */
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
      // Core unreachable, a 5xx, or one bad row: the next pass revisits it.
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
