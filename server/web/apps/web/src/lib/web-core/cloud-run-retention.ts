// ---------------------------------------------------------------------------
// Retention and cleanup of cloud run data (CAN-6870, plan CP-53).
//
// What a cloud run leaves behind, and when it goes:
//
// - Its records, step logs, reports and transcripts (the run's events,
//   artifacts and their objects): kept for 90 days after the run ends
//   (`WEB_CORE_RUN_RECORD_RETENTION_MS`), then deleted with every object
//   under the run's delegations, including objects whose record never
//   committed (`cloud-run-storage.ts` leaves those for this sweep).
// - Its checkpoints (handoffs between incarnations): deleted once the run
//   ended, since nothing resumes an ended run.
// - Orphans of runs that crashed or were abandoned: a lease epoch nothing
//   will end or supersede (its run ended or parked, and the supervisor's
//   `end_incarnation` gave up), a runner credential still open on a released
//   epoch, and an incarnation's encrypted staging (its secret bindings and
//   guard values) left on a supervision that holds no incarnation.
//
// Sandboxes are not swept here. The supervisor deletes an incarnation's
// sandbox on every path before the run parks or ends, and never gives a
// delete up; Core's orphan sweep (`SANDBOX_RUN_ORPHAN_GRACE_MS`) takes any
// sandbox whose RUN lease nothing holds. What this sweep adds is that a run
// is never deleted before its supervision ended, so a pending sandbox delete
// is never lost with its record.
//
// Nothing here touches a live run. Each run is settled in one transaction
// that takes the locks the run's writers take, in their order: the run's
// delegation rows (every executor write, renewal and grant holds its
// delegation row, `withLeaseFence`), then the operation, then the
// supervision row (the supervisor's claim and saves). The decision is
// `planCloudRunCleanup`, over what that transaction read:
//
// - A run is fenced when it is terminal, its supervision ended (or it has
//   none) and nothing claims it, and every lease epoch of its delegations is
//   released. A released epoch refuses every executor write, and only the
//   supervisor grants a new one, which it never does for an ended
//   supervision. So a fenced run stays fenced: its objects can be deleted
//   between two transactions, and the second reads the facts again.
// - An unreleased epoch is an orphan only when no supervision holds an
//   incarnation (ended, or parked paused with none, and unclaimed; or no
//   supervision and the run ended) and nothing has renewed it for its TTL
//   and a grace on top. A live run's epoch is renewed every minute.
// - Staging is cleared only from an unclaimed supervision that holds no
//   incarnation.
//
// The supervisor worker runs the sweep on its own cadence
// (`runCloudRunRetentionLoop` in `src/worker/cloud-run-supervisor-worker.ts`).
// ---------------------------------------------------------------------------

import 'server-only';
import {
  deletePrivateObject,
  listPrivateObjects,
} from '@/lib/uploads/private-object-storage';
import type { CloudRunSupervisionPhase } from './cloud-run-supervision';
import { webCoreCauseLogField } from './log-cause';

/** How often the supervisor worker sweeps. */
export const CLOUD_RUN_RETENTION_SWEEP_INTERVAL_MS = 5 * 60_000;

/**
 * How long past its expiry an unreleased lease epoch must stay unrenewed
 * before it counts as an orphan: with the 5-minute TTL, 15 minutes without a
 * renewal, as Core waits before it sweeps a sandbox no RUN lease holds.
 */
export const CLOUD_RUN_ORPHAN_LEASE_GRACE_MS = 10 * 60_000;

/** Runs one sweep settles at most. */
export const CLOUD_RUN_RETENTION_SWEEP_LIMIT = 50;

/**
 * How long a run whose cleanup failed is left out of the sweeps before it is
 * tried again, so runs that keep failing never hold the ones behind them.
 */
export const CLOUD_RUN_RETENTION_FAILURE_BACKOFF_MS = 60 * 60_000;

/** One lease epoch of the run's delegations, as the sweep read it. */
export interface CloudRunCleanupLease {
  /** The store's key for the epoch. */
  readonly key: number;
  readonly leaseEpoch: number;
  readonly releasedAt: Date | null;
  readonly expiresAt: Date | null;
  /** Runner credentials on it not revoked yet. */
  readonly openCredentials: number;
}

/** The run's supervision, as the sweep read it. */
export interface CloudRunCleanupSupervision {
  readonly phase: CloudRunSupervisionPhase;
  readonly incarnationId: string | null;
  /** Until when a supervisor worker's claim holds it, if one does. */
  readonly claimedUntil: Date | null;
  /** Whether an incarnation's encrypted staging is kept on it. */
  readonly staged: boolean;
}

/** What one run's settling transaction read, under its writers' locks. */
export interface CloudRunCleanupFacts {
  readonly operationId: string;
  readonly terminal: boolean;
  readonly retainUntil: Date | null;
  readonly supervision: CloudRunCleanupSupervision | null;
  /** The run's delegation ids: its objects live under each one's prefix. */
  readonly delegationIds: readonly string[];
  /**
   * Its child runs' delegation ids (CAN-6868): their objects, such as their
   * steps' transcripts, go with the run. Their records cascade with it.
   */
  readonly childDelegationIds?: readonly string[];
  readonly leases: readonly CloudRunCleanupLease[];
  readonly checkpoints: readonly {
    readonly key: number;
    readonly objectKey: string;
  }[];
  /** Object keys its records name outside its delegations' prefixes. */
  readonly strayObjectKeys: readonly string[];
}

/** What to do with one run. */
export interface CloudRunCleanupPlan {
  /** Orphaned epochs to release, revoking their credentials. */
  readonly releaseLeases: readonly number[];
  /** Released epochs whose runner credentials are still open. */
  readonly revokeCredentials: readonly number[];
  readonly clearStaging: boolean;
  /** Whether nothing can write to the run again. */
  readonly fenced: boolean;
  readonly deleteCheckpoints: readonly {
    readonly key: number;
    readonly objectKey: string;
  }[];
  /** Whether the run and everything under it is due to be deleted. */
  readonly purge: boolean;
}

export interface CloudRunCleanupPolicy {
  readonly orphanLeaseGraceMs: number;
}

export const CLOUD_RUN_CLEANUP_POLICY: CloudRunCleanupPolicy = {
  orphanLeaseGraceMs: CLOUD_RUN_ORPHAN_LEASE_GRACE_MS,
};

function claimed(supervision: CloudRunCleanupSupervision, now: Date): boolean {
  return (
    supervision.claimedUntil !== null &&
    supervision.claimedUntil.getTime() > now.getTime()
  );
}

/**
 * Whether no supervisor holds an incarnation of the run, nor may take one
 * without a new grant: its supervision ended, or parked paused with none,
 * and no worker claims it. A run with no supervision holds none once it
 * ended.
 */
function holdsNoIncarnation(facts: CloudRunCleanupFacts, now: Date): boolean {
  const { supervision } = facts;
  if (supervision === null) return facts.terminal;
  if (claimed(supervision, now)) return false;
  return (
    supervision.phase === 'ended' ||
    (supervision.phase === 'paused' && supervision.incarnationId === null)
  );
}

/** Whether nothing renewed the epoch for its TTL and the grace after it. */
function unrenewed(
  lease: CloudRunCleanupLease,
  now: Date,
  policy: CloudRunCleanupPolicy,
): boolean {
  return (
    lease.expiresAt === null ||
    lease.expiresAt.getTime() + policy.orphanLeaseGraceMs <= now.getTime()
  );
}

/**
 * Decides what the sweep may do with a run, from what its settling
 * transaction read. Pure: the golden checks it against every live phase.
 */
export function planCloudRunCleanup(
  facts: CloudRunCleanupFacts,
  now: Date,
  policy: CloudRunCleanupPolicy = CLOUD_RUN_CLEANUP_POLICY,
): CloudRunCleanupPlan {
  const idle = holdsNoIncarnation(facts, now);
  const releaseLeases = idle
    ? facts.leases
        .filter(
          (lease) => lease.releasedAt === null && unrenewed(lease, now, policy),
        )
        .map((lease) => lease.key)
    : [];
  const released = (lease: CloudRunCleanupLease): boolean =>
    lease.releasedAt !== null || releaseLeases.includes(lease.key);
  const revokeCredentials = facts.leases
    .filter((lease) => lease.releasedAt !== null && lease.openCredentials > 0)
    .map((lease) => lease.key);
  const { supervision } = facts;
  const clearStaging = supervision !== null && supervision.staged && idle;
  const fenced =
    facts.terminal &&
    (supervision === null ||
      (supervision.phase === 'ended' && !claimed(supervision, now))) &&
    facts.leases.every(released);
  return {
    releaseLeases,
    revokeCredentials,
    clearStaging,
    fenced,
    deleteCheckpoints: fenced ? facts.checkpoints : [],
    purge:
      fenced &&
      facts.retainUntil !== null &&
      facts.retainUntil.getTime() <= now.getTime(),
  };
}

/** The writes a settling transaction may make, under the locks it took. */
export interface CloudRunCleanupWrites {
  /** Releases the epochs as expired and revokes their open credentials. */
  releaseLeases(keys: readonly number[], now: Date): Promise<void>;
  /** Revokes the open credentials of released epochs, with their reason. */
  revokeCredentials(keys: readonly number[], now: Date): Promise<void>;
  clearStaging(): Promise<void>;
  deleteCheckpoints(keys: readonly number[]): Promise<void>;
  /** Deletes the run and everything recorded under it. */
  deleteRun(): Promise<void>;
}

export interface CloudRunRetentionStore {
  /**
   * Runs that may have something due, oldest first; only a hint; each is
   * read again under its locks.
   */
  candidates(input: {
    readonly now: Date;
    readonly orphanLeaseGraceMs: number;
    readonly limit: number;
    /** Runs left out, as their cleanup failed a moment ago. */
    readonly exclude: readonly string[];
  }): Promise<readonly string[]>;
  /**
   * Reads the run under its writers' locks (its delegations, then the
   * operation, then its supervision) and runs `apply` in that transaction.
   * Null when the run is gone.
   */
  settle<T>(
    operationId: string,
    now: Date,
    apply: (
      facts: CloudRunCleanupFacts,
      writes: CloudRunCleanupWrites,
    ) => Promise<T>,
  ): Promise<T | null>;
}

/** Where run objects live; the private bucket outside tests. */
export interface CloudRunRetentionObjects {
  list(prefix: string): Promise<readonly string[]>;
  /** Deletes the object; a missing one counts as deleted. */
  delete(objectKey: string): Promise<void>;
}

export const WEB_CORE_CLOUD_RUN_RETENTION_OBJECTS: CloudRunRetentionObjects = {
  list: async (prefix) =>
    (await listPrivateObjects(prefix)).map((object) => object.name),
  delete: (objectKey) => deletePrivateObject(objectKey),
};

/** Where a delegation's objects live (`cloud-run-storage.ts`). */
export function cloudRunObjectPrefix(delegationId: string): string {
  return `web-core-runs/${delegationId}/`;
}

export interface CloudRunRetentionSweepResult {
  readonly runsPurged: number;
  readonly checkpointsDeleted: number;
  readonly leasesReleased: number;
  readonly credentialsRevoked: number;
  readonly stagingCleared: number;
  readonly objectsDeleted: number;
  /** Runs whose cleanup failed this time and is tried on the next sweep. */
  readonly failures: number;
}

export interface CloudRunRetentionSweepDeps {
  readonly store: CloudRunRetentionStore;
  readonly objects?: CloudRunRetentionObjects;
  readonly now?: () => Date;
  readonly policy?: CloudRunCleanupPolicy;
  readonly limit?: number;
  readonly log?: (event: string, data: Record<string, unknown>) => void;
}

interface Tally {
  runsPurged: number;
  checkpointsDeleted: number;
  leasesReleased: number;
  credentialsRevoked: number;
  stagingCleared: number;
  objectsDeleted: number;
  failures: number;
}

/** Deletes each object; answers the ones it deleted. */
async function deleteObjects(
  objects: CloudRunRetentionObjects,
  keys: readonly string[],
): Promise<{
  readonly deleted: Set<string>;
  readonly failed: number;
  /** The first delete's error, for the sweep's one log of the run. */
  readonly cause?: unknown;
}> {
  const deleted = new Set<string>();
  let failed = 0;
  let cause: unknown;
  for (const key of new Set(keys)) {
    try {
      await objects.delete(key);
      deleted.add(key);
    } catch (error) {
      failed += 1;
      cause ??= error;
    }
  }
  return { deleted, failed, cause };
}

/**
 * Settles one run; answers null, or the failure of part of its cleanup with
 * the first object delete's error as its cause.
 */
async function sweepRun(
  operationId: string,
  deps: Required<Omit<CloudRunRetentionSweepDeps, 'log' | 'limit'>>,
  tally: Tally,
): Promise<{ readonly cause: unknown } | null> {
  const now = deps.now();
  // 1. Under the run's locks: end its orphans, and read what is due.
  const first = await deps.store.settle(
    operationId,
    now,
    async (facts, writes) => {
      const plan = planCloudRunCleanup(facts, now, deps.policy);
      if (plan.releaseLeases.length > 0)
        await writes.releaseLeases(plan.releaseLeases, now);
      if (plan.revokeCredentials.length > 0)
        await writes.revokeCredentials(plan.revokeCredentials, now);
      if (plan.clearStaging) await writes.clearStaging();
      return { facts, plan };
    },
  );
  if (first === null) return null;
  const { facts, plan } = first;
  tally.leasesReleased += plan.releaseLeases.length;
  tally.credentialsRevoked += plan.revokeCredentials.length;
  if (plan.clearStaging) tally.stagingCleared += 1;
  if (!plan.purge && plan.deleteCheckpoints.length === 0) return null;

  // 2. The run is fenced, and stays so: delete its objects outside the
  // transaction. The whole run's, by prefix, when it is due; otherwise its
  // checkpoints'.
  let objectKeys: string[];
  if (plan.purge) {
    objectKeys = [...facts.strayObjectKeys];
    for (const delegationId of [
      ...facts.delegationIds,
      ...(facts.childDelegationIds ?? []),
    ])
      objectKeys.push(
        ...(await deps.objects.list(cloudRunObjectPrefix(delegationId))),
      );
  } else {
    objectKeys = plan.deleteCheckpoints.map(
      (checkpoint) => checkpoint.objectKey,
    );
  }
  const { deleted, failed, cause } = await deleteObjects(
    deps.objects,
    objectKeys,
  );
  tally.objectsDeleted += deleted.size;

  // 3. Under the locks again: delete the records whose objects are gone, if
  // the run is still fenced. A record whose object is still there stays for
  // the next sweep.
  const later = deps.now();
  await deps.store.settle(operationId, later, async (again, writes) => {
    const recheck = planCloudRunCleanup(again, later, deps.policy);
    if (!recheck.fenced) return;
    if (plan.purge && recheck.purge && failed === 0) {
      // Fenced, the run records nothing new, so every object it names was
      // listed under its prefixes or is a stray key already deleted. A record
      // whose object was already gone from storage never holds the run.
      const stray = again.strayObjectKeys.some((key) => !deleted.has(key));
      if (!stray) {
        await writes.deleteRun();
        tally.runsPurged += 1;
        tally.checkpointsDeleted += again.checkpoints.length;
        return;
      }
    }
    const gone = recheck.deleteCheckpoints
      .filter((checkpoint) => deleted.has(checkpoint.objectKey))
      .map((checkpoint) => checkpoint.key);
    if (gone.length > 0) {
      await writes.deleteCheckpoints(gone);
      tally.checkpointsDeleted += gone.length;
    }
  });
  return failed > 0 ? { cause } : null;
}

/**
 * One retention sweep: settles each candidate run in turn, except those in
 * `exclude`. A run that fails is logged, named in `failed` and kept as it
 * was; the others go on.
 */
async function sweepOnce(
  deps: CloudRunRetentionSweepDeps,
  exclude: readonly string[],
): Promise<{
  readonly result: CloudRunRetentionSweepResult;
  readonly failed: readonly string[];
}> {
  const resolved = {
    store: deps.store,
    objects: deps.objects ?? WEB_CORE_CLOUD_RUN_RETENTION_OBJECTS,
    now: deps.now ?? ((): Date => new Date()),
    policy: deps.policy ?? CLOUD_RUN_CLEANUP_POLICY,
  };
  const tally: Tally = {
    runsPurged: 0,
    checkpointsDeleted: 0,
    leasesReleased: 0,
    credentialsRevoked: 0,
    stagingCleared: 0,
    objectsDeleted: 0,
    failures: 0,
  };
  const candidates = await resolved.store.candidates({
    now: resolved.now(),
    orphanLeaseGraceMs: resolved.policy.orphanLeaseGraceMs,
    limit: deps.limit ?? CLOUD_RUN_RETENTION_SWEEP_LIMIT,
    exclude,
  });
  const failed: string[] = [];
  for (const operationId of candidates) {
    try {
      const incomplete = await sweepRun(operationId, resolved, tally);
      if (incomplete !== null) {
        tally.failures += 1;
        failed.push(operationId);
        deps.log?.('cloud_run_retention.run_failed', {
          operationId,
          error: 'An object of the run could not be deleted.',
          // The delete's own error, which that line alone would hide, cut to
          // fields safe to log: a Storage error's message can name the object.
          ...(incomplete.cause === undefined
            ? {}
            : { cause: webCoreCauseLogField(incomplete.cause) }),
        });
      }
    } catch (error) {
      tally.failures += 1;
      failed.push(operationId);
      deps.log?.('cloud_run_retention.run_failed', {
        operationId,
        error,
      });
    }
  }
  return { result: { ...tally }, failed };
}

/** One retention sweep over every candidate run. */
export async function sweepCloudRunData(
  deps: CloudRunRetentionSweepDeps,
): Promise<CloudRunRetentionSweepResult> {
  return (await sweepOnce(deps, [])).result;
}

export interface CloudRunRetentionSweeper {
  sweep(): Promise<CloudRunRetentionSweepResult>;
}

/**
 * The supervisor worker's sweeper: sweeps over and over, leaving a run whose
 * cleanup failed out of the sweeps for a while (in this worker), so the
 * oldest runs that keep failing never hold back the runs behind them. A
 * run left out is tried again once its backoff passes, and by any other
 * worker meanwhile.
 */
export function createCloudRunRetentionSweeper(
  deps: CloudRunRetentionSweepDeps & { readonly failureBackoffMs?: number },
): CloudRunRetentionSweeper {
  const now = deps.now ?? ((): Date => new Date());
  const backoffMs =
    deps.failureBackoffMs ?? CLOUD_RUN_RETENTION_FAILURE_BACKOFF_MS;
  /** When each failed run may be tried again. */
  const retryAt = new Map<string, number>();
  return {
    async sweep() {
      const at = now().getTime();
      for (const [operationId, due] of retryAt)
        if (due <= at) retryAt.delete(operationId);
      const { result, failed } = await sweepOnce(deps, [...retryAt.keys()]);
      for (const operationId of failed)
        retryAt.set(operationId, now().getTime() + backoffMs);
      return result;
    },
  };
}
