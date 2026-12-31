import {
  CoreApiError,
  getCoreFacade,
  type CoreFacade,
} from '@/lib/agentic-core/core-facade';
import {
  deleteRepositoryRef,
  listRepositoryCheckpointRefs,
  getUserRepositoryById,
} from '@/lib/github/app-client';
import { loggerFor } from '@/lib/logger';
import type { CloudCoreSandbox } from './core-wire';
import { WORKTREE_EXECUTION_CLAIM_ABANDONED_MS } from './cloud-worktree-jobs';
import {
  cleanCheckpointRefs,
  earliest,
  journalsJson,
  nextRefAttempt,
  trackedJournals,
  type RepositoryJournal,
} from './cloud-worktree-checkpoint-refs';
import { dueCheckpointRefs } from './cloud-worktree-ref-cleanup';
import { worktreeSandboxName } from './cloud-worktree-spec';
import {
  readWorktreePurgeInventory,
  reapPurgedWorktreeExecutionClaims,
  recordWorktreePurgePass,
  recordWorktreePurgeResolution,
  CLOUD_TRASH_PURGE_LEASE_MS,
  WORKTREE_PURGE_QUIET_WINDOW_MS,
  type WorktreePurgeFence,
  type WorktreePurgeInventory,
  type WorktreePurgeResolution,
} from './cloud-worktree-purge-store';
import type {
  CloudWorktreeConnectionPort,
  CloudWorktreeGitHubPort,
} from './cloud-worktrees';

const log = loggerFor('cloud-worktree-purge');

export interface CloudWorktreePurgeDependencies {
  readonly core: Pick<
    CoreFacade,
    | 'deleteSandbox'
    | 'deleteAgentSession'
    | 'listSandboxes'
    | 'findAgentSessionByClientIdempotencyKey'
  >;
  readonly github: Pick<
    CloudWorktreeGitHubPort,
    'getRepositoryById' | 'deleteRepositoryRef' | 'listRepositoryCheckpointRefs'
  >;
  readonly connection: CloudWorktreeConnectionPort;
}

export async function createDefaultCloudWorktreePurgeDependencies(): Promise<CloudWorktreePurgeDependencies> {
  const { requireGitHubCloudAccess, markGitHubCloudNeedsReauth } =
    await import('@/lib/github/cloud-connection');
  return {
    core: getCoreFacade(),
    github: {
      getRepositoryById: getUserRepositoryById,
      deleteRepositoryRef,
      listRepositoryCheckpointRefs,
    },
    connection: { requireGitHubCloudAccess, markGitHubCloudNeedsReauth },
  };
}

export interface WorktreePurgeClaim {
  readonly id: number;
  readonly lease: Date;
  readonly lifecycleRevision: number;
  readonly deleteRequestedAt: Date | null;
}

export type WorktreePurgeOutcome = 'purged' | 'settled' | 'pending';

interface PurgeContext {
  readonly now: Date;
  readonly signal: AbortSignal;
  readonly retryAt: Date;
  readonly deps: CloudWorktreePurgeDependencies;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function fenceOf(claim: WorktreePurgeClaim): WorktreePurgeFence {
  return {
    worktreeId: claim.id,
    lease: claim.lease,
    lifecycleRevision: claim.lifecycleRevision,
  };
}

interface BarrierPass {
  readonly resolution: WorktreePurgeResolution;
  readonly listed: boolean;
}

function pastQuietWindow(
  inventory: WorktreePurgeInventory,
  context: PurgeContext,
): boolean {
  return (
    context.now.getTime() - inventory.purgedAt.getTime() >
    WORKTREE_PURGE_QUIET_WINDOW_MS
  );
}

function isSessionNotFound(error: unknown): boolean {
  return (
    error instanceof CoreApiError &&
    error.status === 404 &&
    error.code === 'AGENT_SESSION_NOT_FOUND'
  );
}

async function resolveSessionIntents(
  inventory: WorktreePurgeInventory,
  context: PurgeContext,
): Promise<{
  readonly retireSessionIds: readonly string[];
  readonly settleClaims: readonly string[];
  readonly absentClaims: readonly string[];
}> {
  const retireSessionIds: string[] = [];
  const settleClaims: string[] = [];
  const absentClaims: string[] = [];
  const quiet = pastQuietWindow(inventory, context);
  for (const intent of inventory.sessionIntents) {
    context.signal.throwIfAborted();
    try {
      const found =
        await context.deps.core.findAgentSessionByClientIdempotencyKey(
          inventory.coreContextAccountId,
          intent.key,
          { signal: context.signal },
        );
      if (!found.deleted) retireSessionIds.push(found.id);
      settleClaims.push(intent.token);
    } catch (error) {
      if (context.signal.aborted) throw error;
      if (quiet && isSessionNotFound(error)) {
        absentClaims.push(intent.token);
        continue;
      }
      log.warn('cloud worktree purge waits for an unresolved session start', {
        worktreeId: inventory.worktreeId,
        clientIdempotencyKey: intent.key,
        error: errorMessage(error),
      });
    }
  }
  return { retireSessionIds, settleClaims, absentClaims };
}

async function listNamedSandboxes(
  inventory: WorktreePurgeInventory,
  context: PurgeContext,
): Promise<readonly CloudCoreSandbox[] | null> {
  context.signal.throwIfAborted();
  let sandboxes: readonly CloudCoreSandbox[];
  try {
    sandboxes = await context.deps.core.listSandboxes(
      inventory.coreContextAccountId,
    );
  } catch (error) {
    if (context.signal.aborted) throw error;
    log.warn('cloud worktree purge could not list sandboxes', {
      worktreeId: inventory.worktreeId,
      error: errorMessage(error),
    });
    return null;
  }
  const prefix = `worktree:${inventory.externalId}:`;
  return sandboxes.filter((sandbox) => sandbox.name.startsWith(prefix));
}

function resolveSandboxNames(
  inventory: WorktreePurgeInventory,
  named: readonly CloudCoreSandbox[],
  quiet: boolean,
): {
  readonly retireSandboxIds: readonly string[];
  readonly settleClaims: readonly string[];
  readonly absentClaims: readonly string[];
} {
  const retireSandboxIds = named
    .filter(
      (sandbox) =>
        sandbox.status !== 'DELETED' &&
        !inventory.sandboxIds.includes(sandbox.externalId),
    )
    .map((sandbox) => sandbox.externalId);
  const settleClaims: string[] = [];
  const absentClaims: string[] = [];
  const noneLive = named.every((sandbox) => sandbox.status === 'DELETED');
  for (const claim of inventory.sandboxClaims) {
    const name =
      claim.revision === null
        ? null
        : worktreeSandboxName(inventory.externalId, claim.revision);
    if (name !== null && named.some((sandbox) => sandbox.name === name)) {
      settleClaims.push(claim.token);
    } else if (quiet && (name !== null || noneLive)) {
      absentClaims.push(claim.token);
    } else {
      log.warn('cloud worktree purge waits for an unresolved sandbox create', {
        worktreeId: inventory.worktreeId,
        sandboxName: name,
      });
    }
  }
  return { retireSandboxIds, settleClaims, absentClaims };
}

async function resolveBarriers(
  inventory: WorktreePurgeInventory,
  context: PurgeContext,
): Promise<BarrierPass> {
  const sessions = await resolveSessionIntents(inventory, context);
  const named = await listNamedSandboxes(inventory, context);
  const sandboxes =
    named === null
      ? { retireSandboxIds: [], settleClaims: [], absentClaims: [] }
      : resolveSandboxNames(
          inventory,
          named,
          pastQuietWindow(inventory, context),
        );
  return {
    resolution: {
      retireSandboxIds: sandboxes.retireSandboxIds,
      retireSessionIds: sessions.retireSessionIds,
      settleClaims: [...sessions.settleClaims, ...sandboxes.settleClaims],
      absentClaims: [...sessions.absentClaims, ...sandboxes.absentClaims],
    },
    listed: named !== null,
  };
}

interface DeleteOutcome {
  readonly complete: boolean;
  readonly accepted: boolean;
}

async function deleteWorktreeSessions(
  inventory: WorktreePurgeInventory,
  context: PurgeContext,
): Promise<DeleteOutcome> {
  let complete = true;
  let accepted = false;
  for (const sessionId of inventory.sessionIds) {
    context.signal.throwIfAborted();
    try {
      const result = await context.deps.core.deleteAgentSession(
        inventory.coreContextAccountId,
        sessionId,
        { signal: context.signal },
      );
      accepted = true;
      complete &&= result.complete;
    } catch (error) {
      if (context.signal.aborted) throw error;
      complete = false;
      log.warn('cloud worktree purge session delete deferred', {
        worktreeId: inventory.worktreeId,
        sessionId,
        error: errorMessage(error),
      });
    }
  }
  return { complete, accepted };
}

async function deleteWorktreeSandboxes(
  inventory: WorktreePurgeInventory,
  context: PurgeContext,
): Promise<DeleteOutcome> {
  let complete = true;
  let accepted = false;
  for (const sandboxId of inventory.sandboxIds) {
    context.signal.throwIfAborted();
    try {
      const result = await context.deps.core.deleteSandbox(
        inventory.coreContextAccountId,
        sandboxId,
        { signal: context.signal },
      );
      accepted = true;
      complete &&= result.complete;
    } catch (error) {
      if (context.signal.aborted) throw error;
      complete = false;
      log.warn('cloud worktree purge sandbox delete deferred', {
        worktreeId: inventory.worktreeId,
        sandboxId,
        error: errorMessage(error),
      });
    }
  }
  return { complete, accepted };
}

interface CorePass {
  readonly inventory: WorktreePurgeInventory;
  readonly complete: boolean;
  readonly sandboxesGone: boolean;
  readonly accepted: boolean;
}

async function recordBarriers(
  inventory: WorktreePurgeInventory,
  resolution: WorktreePurgeResolution,
  fence: WorktreePurgeFence,
  context: PurgeContext,
): Promise<void> {
  const recorded = await recordWorktreePurgeResolution(
    inventory.worktreeId,
    resolution,
    { fence, now: context.now },
  );
  if (recorded.settledAbsent.length > 0) {
    log.info(
      'cloud worktree purge settled barriers absent after the quiet window',
      {
        worktreeId: inventory.worktreeId,
        settled: recorded.settledAbsent.length,
      },
    );
  }
}

async function purgeCoreResources(
  initial: WorktreePurgeInventory,
  fence: WorktreePurgeFence,
  context: PurgeContext,
): Promise<CorePass> {
  let inventory = initial;
  const barriers = await resolveBarriers(inventory, context);
  const { resolution } = barriers;
  if (
    resolution.retireSandboxIds.length > 0 ||
    resolution.retireSessionIds.length > 0 ||
    resolution.settleClaims.length > 0 ||
    resolution.absentClaims.length > 0
  ) {
    await recordBarriers(inventory, resolution, fence, context);
    inventory =
      (await readWorktreePurgeInventory(inventory.worktreeId)) ?? inventory;
  }
  const operations = await reapPurgedWorktreeExecutionClaims(
    inventory.worktreeId,
    { now: context.now, ttlMs: WORKTREE_EXECUTION_CLAIM_ABANDONED_MS },
  );
  const sessions = await deleteWorktreeSessions(inventory, context);
  const chatsDone = inventory.chatsPending === 0;
  const sandboxes =
    sessions.complete && chatsDone
      ? await deleteWorktreeSandboxes(inventory, context)
      : { complete: false, accepted: false };
  const barriersClear =
    barriers.listed &&
    inventory.sandboxClaims.length === 0 &&
    inventory.sessionIntents.length === 0 &&
    operations !== null &&
    operations.remaining === 0 &&
    !inventory.unreadableProgress;
  if (!barriersClear || !chatsDone) {
    const fields = {
      worktreeId: inventory.worktreeId,
      pendingChats: inventory.chatsPending,
      pendingCreates: inventory.sandboxClaims.length,
      pendingSessionStarts: inventory.sessionIntents.length,
      unsettledOperations: operations?.remaining ?? null,
      unreadableOperations: operations === null,
      unreadableProgress: inventory.unreadableProgress,
      sandboxesListed: barriers.listed,
    };
    if (inventory.unreadableProgress || operations === null) {
      log.warn('cloud worktree purge kept open by unreadable state', fields);
    } else {
      log.info('cloud worktree purge kept open', fields);
    }
  }
  return {
    inventory,
    complete:
      chatsDone && sessions.complete && sandboxes.complete && barriersClear,
    sandboxesGone: sandboxes.complete,
    accepted: sessions.accepted || sandboxes.accepted,
  };
}

function purgedEarlier(inventory: WorktreePurgeInventory): CorePass {
  return { inventory, complete: true, sandboxesGone: true, accepted: false };
}

async function recordCorePass(
  claim: WorktreePurgeClaim,
  core: CorePass,
  journals: readonly RepositoryJournal[],
  context: PurgeContext,
): Promise<{
  readonly recorded: boolean;
  readonly purged: boolean;
  readonly lease: Date | null;
}> {
  const { now } = context;
  const refsDue = journals.some(
    (entry) => dueCheckpointRefs(entry.journal, now).length > 0,
  );
  const completing =
    core.complete && core.inventory.corePurgedAt === null
      ? {
          completed: {
            sandboxIds: core.inventory.sandboxIds,
            sessionIds: core.inventory.sessionIds,
          },
        }
      : {};
  return recordWorktreePurgePass(
    fenceOf(claim),
    {
      ...completing,
      ...(core.accepted
        ? { coreDeleteRequestedAt: claim.deleteRequestedAt ?? now }
        : {}),
      ...(journals.length > 0 ? { refJournals: journalsJson(journals) } : {}),
      nextAttemptAt: refsDue
        ? now
        : earliest(
            core.complete ? null : context.retryAt,
            nextRefAttempt(journals, now),
          ),
      release: !refsDue,
      ...(refsDue
        ? {
            renewLeaseUntil: new Date(
              Math.max(now.getTime(), Date.now()) + CLOUD_TRASH_PURGE_LEASE_MS,
            ),
          }
        : {}),
    },
    now,
  );
}

export async function advanceWorktreePurge(
  claim: WorktreePurgeClaim,
  options: PurgeContext,
): Promise<WorktreePurgeOutcome> {
  const { now } = options;
  const inventory = await readWorktreePurgeInventory(claim.id);
  if (
    inventory === null ||
    inventory.lifecycleRevision !== claim.lifecycleRevision
  ) {
    await deferWorktreePurge(claim, options.retryAt, now);
    return 'pending';
  }
  const core =
    inventory.corePurgedAt === null
      ? await purgeCoreResources(inventory, fenceOf(claim), options)
      : purgedEarlier(inventory);
  const journals = core.sandboxesGone ? trackedJournals(core.inventory) : [];
  const first = await recordCorePass(claim, core, journals, options);
  if (!first.recorded) return 'pending';
  const coreDone = inventory.corePurgedAt !== null || first.purged;
  if (first.lease !== null) {
    const held: WorktreePurgeClaim = { ...claim, lease: first.lease };
    let heldUntil: Date | null;
    try {
      ({ heldUntil } = await cleanCheckpointRefs(
        core.inventory,
        journals,
        options,
      ));
    } catch (error) {
      await deferWorktreePurge(held, options.retryAt, now);
      throw error;
    }
    const next = earliest(
      coreDone ? null : options.retryAt,
      nextRefAttempt(journals, now),
    );
    await recordWorktreePurgePass(
      fenceOf(held),
      {
        refJournals: journalsJson(journals),
        nextAttemptAt:
          heldUntil !== null && next !== null && next < heldUntil
            ? heldUntil
            : next,
        release: true,
      },
      now,
    );
  }
  if (first.purged) return 'purged';
  return coreDone && nextRefAttempt(journals, now) === null
    ? 'settled'
    : 'pending';
}

export async function deferWorktreePurge(
  claim: WorktreePurgeClaim,
  retryAt: Date,
  now: Date,
): Promise<void> {
  await recordWorktreePurgePass(
    fenceOf(claim),
    { nextAttemptAt: retryAt, release: true },
    now,
  );
}
