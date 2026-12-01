// ---------------------------------------------------------------------------
// Worktree purge (REG-3022 C4). Server-only.
//
// The trash sweep (`purgeCorePendingItems`) claims a tombstoned worktree with
// `FOR UPDATE SKIP LOCKED` and a bounded purge lease, then advances it here,
// one pass per claim, with no lock held across Core or GitHub I/O:
//
// 1. Inventory: what the row owns, read under the project and worktree locks
//    after the irreversible tombstone (`readWorktreePurgeInventory`). The
//    tombstone fences every publication, so nothing is adopted back from the
//    retired lists while the purge deletes them.
// 2. Barriers, resolved from Core before anything is called complete:
//    - a pending worktree-owned session start by its persisted key
//      (`findAgentSessionByClientIdempotencyKey`);
//    - a pending sandbox mint (provisioning or a rebuild's candidate) by its
//      persisted deterministic name `worktree:<id>:r<n>`; Core keeps deleted
//      sandboxes listed, so any row under the name is the outcome;
//    - every live sandbox carrying the worktree's name prefix that the row
//      does not hold yet (proven ownership, R26) joins its retired list.
//    A found resource is recorded before its barrier settles; a barrier with
//    no outcome is kept, however old (age never proves absence), and keeps
//    the purge open.
// 3. Deletes: the worktree-owned sessions (control, retired, a rebuild's
//    maintenance session, an archive's), then, once every chat of the
//    worktree finished its own purge (closed tabs and the C3 session chain
//    included, through the chat and history queues), every sandbox. A partial
//    deletion is retried until each resource answers complete.
// 4. `corePurgedAt`, decided again under the lock: only when everything the
//    row owns is confirmed deleted and no barrier or admitted operation is
//    left (operations abandoned past their expiry are reaped).
// 5. Checkpoint refs (D8), once the sandboxes are gone: one journal entry per
//    sandbox whose ref may exist, recorded before any GitHub call; each ref is
//    deleted with the owner's token from the repository its immutable id
//    names, after its access is verified. Ref cleanup has its own bounded
//    retries and never holds the VM purge open; a failure stays recorded and
//    scheduled after `corePurgedAt`.
// ---------------------------------------------------------------------------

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

/** The Core and GitHub calls a worktree purge makes; nothing else. */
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

/**
 * The production wiring. The GitHub connection service is loaded on first
 * use: it reaches the chat service, which the trash sweep must not import.
 */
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

/** A worktree the sweep claimed: its lease and what the claim read. */
export interface WorktreePurgeClaim {
  readonly id: number;
  readonly lease: Date;
  readonly lifecycleRevision: number;
  readonly deleteRequestedAt: Date | null;
}

/**
 * - `purged`: this pass confirmed every Core resource deleted
 *   (`corePurgedAt` recorded).
 * - `settled`: nothing is left, its refs included.
 * - `pending`: more to do; the next attempt is recorded.
 */
export type WorktreePurgeOutcome = 'purged' | 'settled' | 'pending';

interface PurgeContext {
  readonly now: Date;
  readonly signal: AbortSignal;
  /** The sweep's backoff for this claim. */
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

// ---------------------------------------------------------------------------
// Barriers
// ---------------------------------------------------------------------------

interface BarrierPass {
  readonly resolution: WorktreePurgeResolution;
  /** The sandbox list was read: absence under the name prefix is known. */
  readonly listed: boolean;
}

/**
 * Whether the quiet window after the worktree's tombstone has passed, so a
 * barrier this pass finds no trace of may be judged absent (R71). The store
 * decides it again under the lock against the row's own `purgedAt`.
 */
function pastQuietWindow(
  inventory: WorktreePurgeInventory,
  context: PurgeContext,
): boolean {
  return (
    context.now.getTime() - inventory.purgedAt.getTime() >
    WORKTREE_PURGE_QUIET_WINDOW_MS
  );
}

/** Core's typed answer that no session was ever started under a key. */
function isSessionNotFound(error: unknown): boolean {
  return (
    error instanceof CoreApiError &&
    error.status === 404 &&
    error.code === 'AGENT_SESSION_NOT_FOUND'
  );
}

/**
 * The pending session starts Core answered for, by their persisted key; and,
 * past the quiet window, those Core answered a typed not-found for (absent).
 * Any other failure keeps the barrier: it proves nothing.
 */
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
      // A deleted session needs no delete; either way the outcome is known.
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

/**
 * Every sandbox Core lists under the worktree's own name prefix, any status
 * (Core keeps deleted ones listed), or null when the list cannot be read.
 * Only names carrying this worktree's own id are ever touched (R26).
 */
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

/**
 * The live sandboxes named for the worktree that the row does not hold yet,
 * and the pending mints whose exact deterministic name Core lists (a prefix
 * of `r1` is `r10`). Core's list is every sandbox of the account, deleted
 * ones included, so past the quiet window a name it does not carry is absent
 * (R71); an unreadable mint names nothing and is absent only once no live
 * sandbox carries the worktree's name at all. Within the window a mint Core
 * does not list keeps its barrier.
 */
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

/**
 * Asks Core what each pending session start and sandbox mint became, and
 * finds every live sandbox named for the worktree that the row does not hold
 * yet. Reads only; the caller records the answer.
 */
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

// ---------------------------------------------------------------------------
// Core deletes
// ---------------------------------------------------------------------------

interface DeleteOutcome {
  readonly complete: boolean;
  readonly accepted: boolean;
}

/**
 * Deletes the worktree-owned sessions the inventory read under the lock. Each
 * failure is logged and keeps the purge open; the rest still go.
 */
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

/** Deletes the sandboxes the inventory read under the lock; see sessions. */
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
  /** Everything owned is deleted and nothing holds the purge open. */
  readonly complete: boolean;
  /** Every owned sandbox answered complete: no sandbox can push a ref. */
  readonly sandboxesGone: boolean;
  readonly accepted: boolean;
}

/** Records the barrier pass, logging each barrier settled as absent. */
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

/** One pass of the Core purge of a worktree whose purge is still open. */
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
    // Re-read under the lock: delete exactly what the row now owns.
    inventory =
      (await readWorktreePurgeInventory(inventory.worktreeId)) ?? inventory;
  }
  const operations = await reapPurgedWorktreeExecutionClaims(
    inventory.worktreeId,
    { now: context.now, ttlMs: WORKTREE_EXECUTION_CLAIM_ABANDONED_MS },
  );
  const sessions = await deleteWorktreeSessions(inventory, context);
  const chatsDone = inventory.chatsPending === 0;
  // A chat's session runs on the worktree's sandbox: it goes first.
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
    // Unreadable state holds the purge open until someone looks: warn.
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

// ---------------------------------------------------------------------------
// Entry
// ---------------------------------------------------------------------------

/** The Core state of a worktree whose Core purge completed earlier. */
function purgedEarlier(inventory: WorktreePurgeInventory): CorePass {
  return { inventory, complete: true, sandboxesGone: true, accepted: false };
}

/**
 * Records a pass's Core outcome and every ref to clean, before any GitHub
 * call: a crash from here on resumes the refs on the next sweep. The lease is
 * kept only when refs are due now (the second record releases it).
 */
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
      // The GitHub calls run under a fresh lease, not the claim's remainder.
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

/**
 * Advances the purge of one claimed worktree by one pass (see the module
 * comment). Every acknowledgement is fenced by the claim's purge lease and
 * lifecycle revision. Throws only for what the sweep must retry on its
 * backoff (a deadline, an unreadable connection); the caller then defers the
 * claim, and whatever this pass recorded stays.
 */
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
      // The sweep's own deferral is fenced by the claim's lease, which this
      // pass renewed: defer under the lease it holds, then let it log.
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
        // A token that answered a rate limit (or a revoked one) holds the
        // refs it did not reach until its retry, not the next batch.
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

/**
 * Defers a claimed worktree after a pass failed: its next attempt and the
 * end of the purge lease, fenced like every acknowledgement. Whatever the
 * pass recorded before it failed stays.
 */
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
