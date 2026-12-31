import 'server-only';
import {
  deletePrivateObject,
  listPrivateObjects,
} from '@/lib/uploads/private-object-storage';
import type { CloudRunSupervisionPhase } from './cloud-run-supervision';
import { webCoreCauseLogField } from './log-cause';

export const CLOUD_RUN_RETENTION_SWEEP_INTERVAL_MS = 5 * 60_000;

export const CLOUD_RUN_ORPHAN_LEASE_GRACE_MS = 10 * 60_000;

export const CLOUD_RUN_RETENTION_SWEEP_LIMIT = 50;

export const CLOUD_RUN_RETENTION_FAILURE_BACKOFF_MS = 60 * 60_000;

export interface CloudRunCleanupLease {
  readonly key: number;
  readonly leaseEpoch: number;
  readonly releasedAt: Date | null;
  readonly expiresAt: Date | null;
  readonly openCredentials: number;
}

export interface CloudRunCleanupSupervision {
  readonly phase: CloudRunSupervisionPhase;
  readonly incarnationId: string | null;
  readonly claimedUntil: Date | null;
  readonly staged: boolean;
}

export interface CloudRunCleanupFacts {
  readonly operationId: string;
  readonly terminal: boolean;
  readonly retainUntil: Date | null;
  readonly supervision: CloudRunCleanupSupervision | null;
  readonly delegationIds: readonly string[];
  readonly childDelegationIds?: readonly string[];
  readonly leases: readonly CloudRunCleanupLease[];
  readonly checkpoints: readonly {
    readonly key: number;
    readonly objectKey: string;
  }[];
  readonly strayObjectKeys: readonly string[];
}

export interface CloudRunCleanupPlan {
  readonly releaseLeases: readonly number[];
  readonly revokeCredentials: readonly number[];
  readonly clearStaging: boolean;
  readonly fenced: boolean;
  readonly deleteCheckpoints: readonly {
    readonly key: number;
    readonly objectKey: string;
  }[];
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

function holdsNoIncarnation(facts: CloudRunCleanupFacts, now: Date): boolean {
  const { supervision } = facts;
  if (supervision === null) return facts.terminal;
  if (claimed(supervision, now)) return false;
  return (
    supervision.phase === 'ended' ||
    (supervision.phase === 'paused' && supervision.incarnationId === null)
  );
}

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

export interface CloudRunCleanupWrites {
  releaseLeases(keys: readonly number[], now: Date): Promise<void>;
  revokeCredentials(keys: readonly number[], now: Date): Promise<void>;
  clearStaging(): Promise<void>;
  deleteCheckpoints(keys: readonly number[]): Promise<void>;
  deleteRun(): Promise<void>;
}

export interface CloudRunRetentionStore {
  candidates(input: {
    readonly now: Date;
    readonly orphanLeaseGraceMs: number;
    readonly limit: number;
    readonly exclude: readonly string[];
  }): Promise<readonly string[]>;
  settle<T>(
    operationId: string,
    now: Date,
    apply: (
      facts: CloudRunCleanupFacts,
      writes: CloudRunCleanupWrites,
    ) => Promise<T>,
  ): Promise<T | null>;
}

export interface CloudRunRetentionObjects {
  list(prefix: string): Promise<readonly string[]>;
  delete(objectKey: string): Promise<void>;
}

export const WEB_CORE_CLOUD_RUN_RETENTION_OBJECTS: CloudRunRetentionObjects = {
  list: async (prefix) =>
    (await listPrivateObjects(prefix)).map((object) => object.name),
  delete: (objectKey) => deletePrivateObject(objectKey),
};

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

async function deleteObjects(
  objects: CloudRunRetentionObjects,
  keys: readonly string[],
): Promise<{
  readonly deleted: Set<string>;
  readonly failed: number;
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

async function sweepRun(
  operationId: string,
  deps: Required<Omit<CloudRunRetentionSweepDeps, 'log' | 'limit'>>,
  tally: Tally,
): Promise<{ readonly cause: unknown } | null> {
  const now = deps.now();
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

  const later = deps.now();
  await deps.store.settle(operationId, later, async (again, writes) => {
    const recheck = planCloudRunCleanup(again, later, deps.policy);
    if (!recheck.fenced) return;
    if (plan.purge && recheck.purge && failed === 0) {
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

export async function sweepCloudRunData(
  deps: CloudRunRetentionSweepDeps,
): Promise<CloudRunRetentionSweepResult> {
  return (await sweepOnce(deps, [])).result;
}

export interface CloudRunRetentionSweeper {
  sweep(): Promise<CloudRunRetentionSweepResult>;
}

export function createCloudRunRetentionSweeper(
  deps: CloudRunRetentionSweepDeps & { readonly failureBackoffMs?: number },
): CloudRunRetentionSweeper {
  const now = deps.now ?? ((): Date => new Date());
  const backoffMs =
    deps.failureBackoffMs ?? CLOUD_RUN_RETENTION_FAILURE_BACKOFF_MS;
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
