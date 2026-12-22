import { stat } from 'node:fs/promises';
import { WorktreeRegistryUnreadableError } from '@canopy/core-runtime/node/w5/worktree-list-repository';
import {
  CanopyOperationError,
  defineRuntimeModule,
  type CanopyHandlerContext,
  type RuntimeInstructionGuard,
  type RuntimeModule,
} from '@canopy/core-runtime';
import {
  RECORDED_WORKTREE_LIST_ABSENT,
  RECORDED_WORKTREE_LIST_UNREADABLE,
  readFilesystemScope,
  worktreeFenceKey,
  type FilesystemScopeResolver,
  type WorktreeRootLookup,
} from '@canopy/core-runtime/node';
import {
  CORE_MUTATION_FENCE_DATA_CLEANUP_SCHEMA_REVISION,
  CORE_MUTATION_FENCE_INSTRUCTION_DEFINITIONS,
  CORE_MUTATION_FENCE_SCHEMA_REVISIONS,
  CORE_MUTATION_FENCE_STREAM_DEFINITIONS,
  CORE_MUTATION_FENCE_WRITES_SCHEMA_REVISION,
  CanopyWorkspaceScopeSchema,
  MUTATION_FENCE_RESERVED_WORKSPACE_IDS,
  type CanopyWorkspaceScope,
  type CoreMutationFenceActivityItem,
  type CoreMutationFencePublishParams,
  type CoreMutationFencePublishResult,
  type CoreMutationFenceTarget,
  type CoreMutationFenceWrite,
  type MutationFenceHold,
} from '@canopy/protocol/canopy-core';
import {
  COWORK_WORKSPACE_FILE_ROOT_ID,
  WORKSPACE_ROOT_REPO_ID,
} from '@canopy/protocol/ui-labels';
import { asWriteScopeError } from './filesystem-writes';

/** Resolves one owner-named worktree to its fence key. */
export type MutationFenceKeyResolver = (
  target: CoreMutationFenceTarget,
) => Promise<string>;

/**
 * Who published: the owner's client instance, and the client lease the
 * publish was admitted under. A set belongs to that lease; only its end
 * stops enforcing it.
 */
export interface MutationFenceOwner {
  readonly clientInstanceId: string;
  readonly leaseId: string;
}

interface OwnerFences {
  /** The lease that published this set. */
  lease: string;
  epoch: number;
  /**
   * The last applied payload, so a resent publish is acknowledged again; or a
   * refused one, marked, so its identical retry is resolved again.
   */
  digest: string;
  /** Each fenced key with the holds on it; a key is fenced while any remain. */
  keys: Map<string, Set<MutationFenceHold>>;
  /**
   * The key each fenced target resolved to, so the release of an archive or
   * Auto Delete hold frees it after the worktree itself is gone.
   */
  placed: Map<string, string>;
  /** A snapshot arrived, so this owner's fences are complete. */
  published: boolean;
  /**
   * The schema revision of the publish that last applied to this set. Below
   * revision 2 the owner cannot check an Auto Delete ack against the writes
   * it has counted, so its set admits no write.
   */
  revision: number;
  /** Its owner lease is held; an ended owner's fences wait for a live one. */
  live: boolean;
}

export interface MutationFenceRegistry {
  /**
   * Applies an owner's publish once its targets resolve, all or nothing, and
   * acknowledges it only once every write admitted to a key it fences has
   * settled: an ack means nothing admitted is still running there.
   */
  publish(
    owner: MutationFenceOwner,
    params: CoreMutationFencePublishParams,
  ): Promise<CoreMutationFencePublishResult>;
  /**
   * A client lease ended. Only the set that lease published stops being
   * live; its fences stay until a live owner publishes. Any other lease,
   * including one with the same client instance, changes nothing.
   */
  ownerLeaseEnded(leaseId: string): void;
  /**
   * Admits a write to `key`, or refuses it while the key is fenced, no owner
   * has published, or a live owner holds no activity stream. An admitted
   * write to a worktree is reported on its owners' streams. With `fence`,
   * the key is held exactly as for a write, but nothing is recorded or
   * reported: a repository write fences the sibling worktrees it does not
   * write to. Holds in `passing` do not refuse a fence-only admission, and
   * one admitted past them is not counted in flight on that key, so no
   * later publish of the key waits for it; `passing` with `write` throws.
   * Call the returned release once the write settles.
   */
  admit(
    key: string,
    scope?: CanopyWorkspaceScope,
    mode?: 'write' | 'fence',
    passing?: ReadonlySet<MutationFenceHold>,
  ): () => void;
  /**
   * Refuses exactly as `admit` does while no owner has published or a live
   * owner holds no activity stream, but admits and holds nothing: a
   * repository write that has no key to admit still waits for its owner.
   */
  assertReady(): void;
  /**
   * Refuses unless an owner's set holds `hold` on `key`, and refuses as
   * `admit` does while the owner isn't ready or any other hold fences the
   * key: a write only that hold permits, such as removing data held for
   * deletion. Nothing is admitted, counted in flight or reported, so call it
   * again right before the write lands.
   */
  assertHeld(key: string, hold: MutationFenceHold): void;
  /**
   * Whether any owner's set holds `hold` on a worktree of `workspaceId`, as
   * write admission sees the sets: a workspace's retention change is refused
   * while one of its worktrees is split-locked (CAN-9912 L6 D3-0).
   */
  workspaceHeld(workspaceId: string, hold: MutationFenceHold): boolean;
  /**
   * Opens an activity stream for an owner's client instance. `emit` returns
   * false once the stream has ended. Call the returned close when it ends.
   */
  openActivity(
    clientInstanceId: string,
    emit: (item: CoreMutationFenceActivityItem) => boolean,
  ): () => void;
}

/** At most one activity item per worktree and stream in this span. */
export const MUTATION_FENCE_ACTIVITY_INTERVAL_MS = 1_000;

interface ActivitySubscriber {
  readonly emit: (item: CoreMutationFenceActivityItem) => boolean;
  /** When each key was last reported on this stream. */
  readonly sent: Map<string, number>;
}

/** The refusal each hold gives, worded as the desktop words that hold. */
const HELD_MESSAGES: Record<MutationFenceHold, string> = {
  autoDelete:
    'This workspace target is being automatically deleted. Retry after deletion finishes.',
  archive: 'This worktree is being archived. Retry after archiving finishes.',
  splitLock: 'This worktree is locked while a pull request is being split.',
  dataCleanup:
    "This worktree's data is being deleted. Retry after deletion finishes.",
};

/** The refusal of a write only its hold permits, while that hold is absent. */
const NOT_HELD_MESSAGES: Record<MutationFenceHold, string> = {
  autoDelete:
    'This workspace target is not being automatically deleted, so nothing was changed.',
  archive: 'This worktree is not being archived, so nothing was changed.',
  splitLock: 'This worktree is not locked for a split, so nothing was changed.',
  dataCleanup:
    "This worktree's data is not being deleted, so nothing was changed.",
};

/** Several holds on one key: the refusal names Auto Delete, then archive, then data cleanup, then a split lock. */
function heldBy(holds: ReadonlySet<MutationFenceHold>): MutationFenceHold {
  if (holds.has('autoDelete')) return 'autoDelete';
  if (holds.has('archive')) return 'archive';
  if (holds.has('dataCleanup')) return 'dataCleanup';
  return 'splitLock';
}

function refusal(
  fence: 'held' | 'awaitingOwner',
  message: string,
): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    message,
    details: { fence },
    retry: { kind: 'never' },
  });
}

// Code-free, as the control plane's own lease refusals are.
function leaseEndedRefusal(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'not_found',
    message: 'The owner lease ended before this fence publish applied.',
    retry: { kind: 'never' },
  });
}

function publishRefusal(
  code:
    | 'core.mutationFence.staleEpoch'
    | 'core.mutationFence.unresolved'
    | 'core.mutationFence.busy',
  message: string,
  cause?: unknown,
): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'failed_precondition',
      code,
      message,
      retry: { kind: 'never' },
    },
    cause,
  );
}

const targetId = (target: CoreMutationFenceTarget): string =>
  `${target.workspaceId}\0${target.worktreeId}\0${target.hold}`;

/** Marks a refused publish's digest; a digest itself starts with '['. */
const REFUSED = 'refused:';

function digestOf(params: CoreMutationFencePublishParams): string {
  const sorted = (targets: readonly CoreMutationFenceTarget[]): string[] =>
    targets
      .map((target) =>
        JSON.stringify([target.workspaceId, target.worktreeId, target.hold]),
      )
      .sort();
  return JSON.stringify([
    params.kind,
    sorted(params.fenced),
    params.kind === 'change' ? sorted(params.released) : [],
    params.revision ?? 1,
  ]);
}

/** How long writes may wait for a live owner's set before it is reported. */
export const MUTATION_FENCE_AWAITING_OWNER_BOUND_MS = 30_000;

/**
 * The daemon's log line when Files writes have waited past the bound for the
 * owner, or once they resume: a level, a fixed message and the time waited,
 * never a path, fence key, lease or session id.
 */
export function awaitingOwnerLogLine(
  state: 'overdue' | 'recovered',
  waitedMs: number,
): string {
  const line =
    state === 'overdue'
      ? {
          level: 'warn',
          message: 'Files writes still wait for the desktop owner',
          waitedMs,
        }
      : {
          level: 'info',
          message: 'Files writes resumed after the desktop owner reported',
          waitedMs,
        };
  return `${JSON.stringify(line)}\n`;
}

export interface MutationFenceRegistryOptions {
  readonly awaitingOwnerBoundMs?: number;
  readonly now?: () => number;
  /**
   * A refused write found writes waiting for a live owner's set longer than
   * the bound: reported once per waiting spell, so a lost owner is visible.
   */
  readonly onAwaitingOwnerOverdue?: (waitedMs: number) => void;
  /** A live owner's set ended a waiting spell reported as overdue. */
  readonly onAwaitingOwnerRecovered?: (waitedMs: number) => void;
  /**
   * An owner's publish lifted the dataCleanup hold on `key`: the worktree's
   * data is gone, though its row may still be listed for a moment (CAN-9910).
   * Never throws into a publish.
   */
  readonly onDataCleanupReleased?: (key: string) => void;
}

/**
 * The daemon's mutation fence registry (CAN-4730 E2-G). The desktop owner
 * publishes the worktrees its Split PR service locked; this registry refuses
 * filesystem writes to them for every caller. It refuses every write until a
 * live owner has published a snapshot, so a daemon start or an owner loss
 * never opens a window before the locks are known again. Each set belongs to
 * the client lease that published it: a new lease starts a new set, and only
 * that lease's end stops enforcing it. Epochs rise per lease, and publishes
 * from one owner apply in order.
 */
export function createMutationFenceRegistry(
  resolveKey: MutationFenceKeyResolver,
  options: MutationFenceRegistryOptions = {},
): MutationFenceRegistry {
  const now = options.now ?? Date.now;
  const boundMs =
    options.awaitingOwnerBoundMs ?? MUTATION_FENCE_AWAITING_OWNER_BOUND_MS;
  /** By owner client instance; each set records the lease that published it. */
  const owners = new Map<string, OwnerFences>();
  const queues = new Map<string, Promise<unknown>>();
  /**
   * Publishes accepted and not yet settled, by lease, and the leases among
   * them that ended meanwhile: a set resolved for an ended lease is never
   * installed, so an owner is not revived after its end.
   */
  const publishing = new Map<string, number>();
  const endedWhilePublishing = new Set<string>();
  /** Admitted writes still running, by key, and who waits for them to end. */
  const inFlight = new Map<string, number>();
  const drainWaiters = new Map<string, Set<() => void>>();
  /** When the last write to each key was admitted, since this daemon started. */
  const lastAdmitted = new Map<string, number>();
  /** Open activity streams, by the owner client instance that opened them. */
  const subscribers = new Map<string, Set<ActivitySubscriber>>();

  const writesFor = (
    targets: ReadonlyArray<{ target: CoreMutationFenceTarget; key: string }>,
  ): CoreMutationFenceWrite[] =>
    targets.flatMap(({ target, key }) => {
      const at = lastAdmitted.get(key);
      return target.hold === 'autoDelete' && at !== undefined
        ? [
            {
              workspaceId: target.workspaceId,
              worktreeId: target.worktreeId,
              at,
            },
          ]
        : [];
    });
  /** `writes` goes only to a revision 2 or later publisher (protocol rule 5). */
  const acknowledgement = (
    params: CoreMutationFencePublishParams,
    writes: CoreMutationFenceWrite[],
  ): CoreMutationFencePublishResult =>
    (params.revision ?? 1) >= CORE_MUTATION_FENCE_WRITES_SCHEMA_REVISION &&
    writes.length > 0
      ? { acknowledged: true, epoch: params.epoch, writes }
      : { acknowledged: true, epoch: params.epoch };

  const drained = async (keys: readonly string[]): Promise<void> => {
    await Promise.all(
      keys
        .filter((key) => (inFlight.get(key) ?? 0) > 0)
        .map(
          (key) =>
            new Promise<void>((resolve) => {
              let waiters = drainWaiters.get(key);
              if (!waiters) {
                waiters = new Set();
                drainWaiters.set(key, waiters);
              }
              waiters.add(resolve);
            }),
        ),
    );
  };

  /**
   * Writes wait while no live owner has a complete fence set, and while any
   * live owner's set is incomplete: one that never snapshotted, or whose
   * publish was refused, so a stale earlier set is never enforced instead.
   * They wait too while a live owner holds no activity stream, or published
   * below revision 2, so no write goes unreported or unchecked by the owner
   * that would delete its worktree.
   */
  const awaitingOwner = (): boolean => {
    const live = Array.from(owners).filter(([, fences]) => fences.live);
    return (
      !live.some(([, fences]) => fences.published) ||
      live.some(
        ([owner, fences]) =>
          !fences.published ||
          fences.revision < CORE_MUTATION_FENCE_WRITES_SCHEMA_REVISION ||
          (subscribers.get(owner)?.size ?? 0) === 0,
      )
    );
  };
  // Writes wait from the start until a live owner's set arrives.
  let awaitingSince: number | null = now();
  let overdueReported = false;
  /** Opens or closes the waiting spell after any change to the sets. */
  const noteState = (): void => {
    const waiting = awaitingOwner();
    if (waiting && awaitingSince === null) {
      awaitingSince = now();
      overdueReported = false;
    } else if (!waiting && awaitingSince !== null) {
      if (overdueReported)
        options.onAwaitingOwnerRecovered?.(now() - awaitingSince);
      awaitingSince = null;
      overdueReported = false;
    }
  };

  /** Every key a dataCleanup hold fences, across all owners' sets. */
  const dataCleanupKeys = (): Set<string> => {
    const held = new Set<string>();
    for (const fences of owners.values())
      for (const [key, holds] of fences.keys)
        if (holds.has('dataCleanup')) held.add(key);
    return held;
  };

  const hasLiveSnapshot = (): boolean =>
    Array.from(owners.values()).some(
      (fences) => fences.live && fences.published,
    );

  const resolveAll = async (
    targets: readonly CoreMutationFenceTarget[],
    placed?: ReadonlyMap<string, string>,
  ): Promise<Array<{ id: string; key: string; hold: MutationFenceHold }>> => {
    const keys: Array<{ id: string; key: string; hold: MutationFenceHold }> =
      [];
    for (const target of targets) {
      const id = targetId(target);
      // A data hold is released under the key it was placed under: the
      // worktree's row, and with it a legacy storage key, may be gone by now.
      const held = target.hold === 'dataCleanup' ? placed?.get(id) : undefined;
      if (held !== undefined) {
        keys.push({ id, key: held, hold: target.hold });
        continue;
      }
      try {
        keys.push({ id, key: await resolveKey(target), hold: target.hold });
      } catch (error) {
        // An archived or deleted worktree whose root no longer resolves has
        // nothing to fence: write admission resolves the same root and
        // refuses it. Its release frees the key it was fenced under. A split
        // lock still needs its worktree.
        if (target.hold !== 'splitLock') {
          const key = placed?.get(id);
          if (key !== undefined) keys.push({ id, key, hold: target.hold });
          continue;
        }
        throw publishRefusal(
          'core.mutationFence.unresolved',
          'A fenced worktree could not be resolved; nothing was applied.',
          error,
        );
      }
    }
    return keys;
  };

  const apply = async (
    { clientInstanceId: owner, leaseId: lease }: MutationFenceOwner,
    params: CoreMutationFencePublishParams,
  ): Promise<CoreMutationFencePublishResult> => {
    // A hold the publisher's revision does not carry is refused before
    // anything is read or applied: the owner's set and epoch stay as they were.
    if (
      (params.revision ?? 1) <
        CORE_MUTATION_FENCE_DATA_CLEANUP_SCHEMA_REVISION &&
      [
        ...params.fenced,
        ...(params.kind === 'change' ? params.released : []),
      ].some(({ hold }) => hold === 'dataCleanup')
    )
      throw new CanopyOperationError({
        kind: 'invalid_argument',
        message: `The dataCleanup hold needs publish revision ${CORE_MUTATION_FENCE_DATA_CLEANUP_SCHEMA_REVISION}.`,
        retry: { kind: 'never' },
      });
    if (endedWhilePublishing.has(lease)) throw leaseEndedRefusal();
    const digest = digestOf(params);
    const current = owners.get(owner);
    // A set this lease published; another lease's set is never extended.
    const own = current?.live === true && current.lease === lease;
    if (own) {
      if (params.epoch < current.epoch)
        throw publishRefusal(
          'core.mutationFence.staleEpoch',
          'This fence publish is older than one already applied.',
        );
      if (params.epoch === current.epoch) {
        if (digest === current.digest)
          return acknowledgement(
            params,
            writesFor(
              params.fenced.flatMap((target) => {
                const key = current.placed.get(targetId(target));
                return key === undefined ? [] : [{ target, key }];
              }),
            ),
          );
        // Nothing was applied at a refused epoch: its identical retry is
        // resolved again below.
        if (current.digest !== REFUSED + digest)
          throw publishRefusal(
            'core.mutationFence.staleEpoch',
            'This fence epoch was already applied with other targets.',
          );
      }
    }
    let fenced: Awaited<ReturnType<typeof resolveAll>>;
    let released: Awaited<ReturnType<typeof resolveAll>>;
    try {
      fenced = await resolveAll(params.fenced);
      released =
        params.kind === 'change'
          ? await resolveAll(params.released, own ? current.placed : undefined)
          : [];
    } catch (error) {
      // The owner's set is no longer known: writes wait for its next snapshot.
      if (own) current.published = false;
      // A new lease's set is unknown too, and the set it was replacing is
      // not trusted in its place: writes wait for this lease's snapshot.
      else if (!endedWhilePublishing.has(lease))
        owners.set(owner, {
          lease,
          epoch: params.epoch,
          digest: REFUSED + digest,
          keys: new Map(),
          placed: new Map(),
          published: false,
          revision: params.revision ?? 1,
          live: true,
        });
      noteState();
      throw error;
    }
    // The lease ended while its targets resolved: nothing is installed.
    if (endedWhilePublishing.has(lease)) throw leaseEndedRefusal();
    // A new Auto Delete hold over a write still running is refused, as the
    // desktop refuses its lease while a write holds its reservation. The
    // set stays as it was; only this epoch is spent.
    if (
      own &&
      params.kind === 'change' &&
      fenced.some(
        ({ key, hold }) =>
          hold === 'autoDelete' &&
          current.keys.get(key)?.has('autoDelete') !== true &&
          (inFlight.get(key) ?? 0) > 0,
      )
    ) {
      current.epoch = params.epoch;
      current.digest = REFUSED + digest;
      throw publishRefusal(
        'core.mutationFence.busy',
        'A file change in this worktree is still running, so Auto Delete was not started.',
      );
    }
    const keys = new Map<string, Set<MutationFenceHold>>(
      params.kind === 'snapshot' || !own
        ? []
        : Array.from(current.keys, ([key, holds]) => [key, new Set(holds)]),
    );
    for (const { key, hold } of fenced) {
      const holds = keys.get(key) ?? new Set<MutationFenceHold>();
      holds.add(hold);
      keys.set(key, holds);
    }
    for (const { key, hold } of released) {
      const holds = keys.get(key);
      holds?.delete(hold);
      if (holds?.size === 0) keys.delete(key);
    }
    const placed = new Map<string, string>(
      params.kind === 'snapshot' || !own ? [] : current.placed,
    );
    for (const { id, key } of fenced) placed.set(id, key);
    for (const { id } of released) placed.delete(id);
    // Every data hold kept before this publish, across owners, so the ones
    // it lifts (a change, a snapshot without them, or a new lease's snapshot
    // replacing the set) are reported once it applies.
    const heldBefore = dataCleanupKeys();
    // A change from a lease that has not snapshotted leaves the set
    // incomplete, so writes wait for that lease's snapshot.
    const published = params.kind === 'snapshot' || (own && current.published);
    owners.set(owner, {
      lease,
      epoch: params.epoch,
      digest,
      keys,
      placed,
      published,
      revision: params.revision ?? 1,
      live: true,
    });
    // A live owner's snapshot is the whole truth; ended owners' fences go.
    if (published)
      for (const [id, fences] of owners) if (!fences.live) owners.delete(id);
    // The data holds this publish lifted: the data is gone, so a late write
    // can't recreate it before the worktree's row goes (CAN-9910).
    if (options.onDataCleanupReleased) {
      const heldAfter = dataCleanupKeys();
      for (const key of heldBefore)
        if (!heldAfter.has(key))
          try {
            options.onDataCleanupReleased(key);
          } catch {
            // Observation only.
          }
    }
    noteState();
    // New writes to these keys are refused from here; the ack waits for the
    // ones admitted before.
    await drained(fenced.map(({ key }) => key));
    const named = new Map(
      params.fenced.map((target) => [targetId(target), target]),
    );
    return acknowledgement(
      params,
      writesFor(
        fenced.flatMap(({ id, key }) => {
          const target = named.get(id);
          return target ? [{ target, key }] : [];
        }),
      ),
    );
  };

  const assertReady = (): void => {
    noteState();
    if (!awaitingOwner()) return;
    const waitedMs = awaitingSince === null ? 0 : now() - awaitingSince;
    if (!overdueReported && waitedMs >= boundMs) {
      overdueReported = true;
      options.onAwaitingOwnerOverdue?.(waitedMs);
    }
    throw refusal(
      'awaitingOwner',
      "Couldn't change these files because the desktop app hasn't reported which worktrees are locked. Open the desktop app, then try again.",
    );
  };

  return {
    publish: (owner, params) => {
      const { clientInstanceId, leaseId } = owner;
      publishing.set(leaseId, (publishing.get(leaseId) ?? 0) + 1);
      const previous = queues.get(clientInstanceId) ?? Promise.resolve();
      const next = previous
        .then(
          () => apply(owner, params),
          () => apply(owner, params),
        )
        .finally(() => {
          const remaining = (publishing.get(leaseId) ?? 1) - 1;
          if (remaining > 0) {
            publishing.set(leaseId, remaining);
            return;
          }
          publishing.delete(leaseId);
          endedWhilePublishing.delete(leaseId);
        });
      queues.set(
        clientInstanceId,
        next.catch(() => undefined),
      );
      return next;
    },
    ownerLeaseEnded: (leaseId) => {
      if (publishing.has(leaseId)) endedWhilePublishing.add(leaseId);
      for (const [owner, fences] of owners) {
        if (fences.lease !== leaseId || !fences.live) continue;
        fences.live = false;
        if (hasLiveSnapshot()) owners.delete(owner);
      }
      noteState();
    },
    openActivity: (clientInstanceId, emit) => {
      const subscriber: ActivitySubscriber = { emit, sent: new Map() };
      let streams = subscribers.get(clientInstanceId);
      if (!streams) {
        streams = new Set();
        subscribers.set(clientInstanceId, streams);
      }
      streams.add(subscriber);
      noteState();
      return (): void => {
        const open = subscribers.get(clientInstanceId);
        if (!open?.delete(subscriber)) return;
        if (open.size === 0) subscribers.delete(clientInstanceId);
        noteState();
      };
    },
    assertReady,
    assertHeld: (key, hold) => {
      assertReady();
      const holds = new Set<MutationFenceHold>();
      for (const fences of owners.values())
        for (const held of fences.keys.get(key) ?? []) holds.add(held);
      if (!holds.delete(hold))
        throw new CanopyOperationError({
          kind: 'failed_precondition',
          message: NOT_HELD_MESSAGES[hold],
          details: { fence: 'notHeld' },
          retry: { kind: 'never' },
        });
      if (holds.size > 0) throw refusal('held', HELD_MESSAGES[heldBy(holds)]);
    },
    workspaceHeld: (workspaceId, hold) => {
      for (const fences of owners.values())
        for (const [id, key] of fences.placed) {
          const [placedWorkspaceId, , placedHold] = id.split('\0');
          if (
            placedWorkspaceId === workspaceId &&
            placedHold === hold &&
            fences.keys.get(key)?.has(hold) === true
          )
            return true;
        }
      return false;
    },
    admit: (key, scope, mode = 'write', passing) => {
      if (mode === 'write' && passing !== undefined)
        throw new Error('Only a fence-only admission can pass holds.');
      assertReady();
      const holds = new Set<MutationFenceHold>();
      let passed = false;
      for (const fences of owners.values())
        for (const hold of fences.keys.get(key) ?? []) {
          if (passing?.has(hold)) passed = true;
          else holds.add(hold);
        }
      if (holds.size > 0) throw refusal('held', HELD_MESSAGES[heldBy(holds)]);
      // Nothing that holds this key now waits on it: a republish of the same
      // hold must not stall behind a write it already let through.
      if (passed) return (): void => undefined;
      const at = now();
      if (mode === 'write') lastAdmitted.set(key, at);
      // Only a worktree can be deleted for inactivity; a workspace-wide
      // write names none, so it has nothing to report.
      const worktreeId = scope?.worktreeId;
      if (
        mode === 'write' &&
        scope?.workspaceId !== undefined &&
        worktreeId !== undefined
      )
        for (const [owner, fences] of owners) {
          if (!fences.live) continue;
          for (const subscriber of subscribers.get(owner) ?? []) {
            const last = subscriber.sent.get(key);
            if (
              last !== undefined &&
              at - last < MUTATION_FENCE_ACTIVITY_INTERVAL_MS
            )
              continue;
            subscriber.sent.set(key, at);
            subscriber.emit({ workspaceId: scope.workspaceId, worktreeId, at });
          }
        }
      inFlight.set(key, (inFlight.get(key) ?? 0) + 1);
      let released = false;
      return (): void => {
        if (released) return;
        released = true;
        const remaining = (inFlight.get(key) ?? 1) - 1;
        if (remaining > 0) {
          inFlight.set(key, remaining);
          return;
        }
        inFlight.delete(key);
        const waiters = drainWaiters.get(key);
        drainWaiters.delete(key);
        waiters?.forEach((resolve) => resolve());
      };
    },
  };
}

/**
 * A worktree's directory, from the same trusted records and catalog the
 * Files reads use: a Git worktree's checkout home or a Cowork home. A scope
 * the host refuses is refused with the host's typed error.
 */
export function daemonWorktreeRootLookup(
  resolveScope: FilesystemScopeResolver,
): WorktreeRootLookup<string | undefined> {
  return async (workspaceId, worktreeRef) => {
    // A Cowork scope names no worktree; its home is the workspace folder.
    const scope: CanopyWorkspaceScope =
      worktreeRef === undefined
        ? { workspaceId }
        : { workspaceId, worktreeId: worktreeRef };
    try {
      const catalog = await readFilesystemScope(
        scope,
        await resolveScope(scope, 'roots'),
      );
      const home =
        catalog.byId.get(WORKSPACE_ROOT_REPO_ID) ??
        catalog.byId.get(workspaceId) ??
        catalog.byId.get(COWORK_WORKSPACE_FILE_ROOT_ID);
      return home?.absolutePath;
    } catch (error) {
      // The host's own scope refusal, so a write the fence cannot place is
      // refused exactly as the Files host and the desktop refuse it.
      if (error instanceof CanopyOperationError) throw asWriteScopeError(error);
      return undefined;
    }
  };
}

function scopeOf(params: unknown): CanopyWorkspaceScope | undefined {
  if (typeof params !== 'object' || params === null || !('scope' in params))
    return undefined;
  const parsed = CanopyWorkspaceScopeSchema.safeParse(params.scope);
  return parsed.success ? parsed.data : undefined;
}

/** `core.worktree.create`'s workspace (CAN-10304), from its top-level params. */
function createWorkspaceIdOf(params: unknown): string | undefined {
  if (
    typeof params !== 'object' ||
    params === null ||
    !('workspaceId' in params)
  )
    return undefined;
  const parsed = CanopyWorkspaceScopeSchema.safeParse({
    workspaceId: params.workspaceId,
  });
  return parsed.success ? parsed.data.workspaceId : undefined;
}

/**
 * Hosted worktree writes (`core.worktree.hooks.setPaused`, CAN-8885;
 * `core.worktree.branch.rename`, CAN-3820; `core.worktree.repair`,
 * CAN-10303) name their worktree in top-level params rather than a nested
 * `scope`.
 */
function worktreeWriteScopeOf(
  params: unknown,
): CanopyWorkspaceScope | undefined {
  if (
    typeof params !== 'object' ||
    params === null ||
    !('workspaceId' in params) ||
    !('worktreeId' in params)
  )
    return undefined;
  const parsed = CanopyWorkspaceScopeSchema.safeParse({
    workspaceId: params.workspaceId,
    worktreeId: params.worktreeId,
  });
  return parsed.success ? parsed.data : undefined;
}

/**
 * Why the trusted records could not place a write's worktree (CAN-10516):
 * `missing` when they have no such worktree (the root lookup refused the
 * scope as not found, or found no root for it), `untrusted` when they can't
 * be trusted to say (a malformed or unreadable row, or an incomplete list).
 * Null for anything else, including a root that fails to resolve on disk.
 */
function scopeFailureOf(error: unknown): 'missing' | 'untrusted' | null {
  if (!(error instanceof CanopyOperationError)) return null;
  const { kind, code, details } = error.payload;
  // The lookup's own scope refusal; asWriteScopeError keeps the reader's kind.
  if (code?.startsWith('worker.filesystem.') === true)
    return kind === 'not_found' ? 'missing' : 'untrusted';
  return error.runtimeCause === undefined &&
    typeof details === 'object' &&
    details !== null &&
    !Array.isArray(details) &&
    details.fence === 'unresolved'
    ? 'missing'
    : null;
}

const HOOK_PAUSE_OPERATIONS: ReadonlySet<string> = new Set([
  'core.worktree.hooks.setPaused',
  'core.hookConfig.pause.change',
  'core.hookConfig.pause.set',
]);

/** A hook pause for a missing worktree, refused as the settings boundary refuses it. */
function hookPauseNotFound(
  scope: CanopyWorkspaceScope,
  operation: string,
): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'not_found',
    code: operation.startsWith('core.hookConfig.')
      ? 'core.hookConfig.notFound'
      : 'core.worktree.notFound',
    message: `Worktree ${scope.worktreeId ?? ''} not found in project ${scope.workspaceId}`,
    details: { reason: 'not-found' },
    retry: { kind: 'never' },
  });
}

/** A worktree write whose checkout cannot be resolved from trusted records. */
function worktreeCheckoutUnavailable(cause: unknown): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'failed_precondition',
      code: 'core.worktree.invalidState',
      message:
        'The selected scope cannot be resolved from trusted workspace records.',
      details: { reason: 'checkout-unavailable' },
      retry: { kind: 'after_refresh', resource: 'core.worktree.get' },
    },
    cause,
  );
}

/** Each worktree Git write's declared code for a scope the records lack (CAN-9499). */
type GitScopeUnsupportedCode = `worker.git.${string}.scopeUnsupported`;

const GIT_SCOPE_UNSUPPORTED_CODES: ReadonlyMap<
  string,
  GitScopeUnsupportedCode
> = new Map([
  ['worker.git.checkout', 'worker.git.checkout.scopeUnsupported'],
  ['worker.git.branch.create', 'worker.git.branch.scopeUnsupported'],
  ['worker.git.branch.rename', 'worker.git.branch.scopeUnsupported'],
  ['worker.git.fetch', 'worker.git.fetch.scopeUnsupported'],
  ['worker.git.pull', 'worker.git.pull.scopeUnsupported'],
  ['worker.git.commit', 'worker.git.commit.scopeUnsupported'],
  ['worker.git.push', 'worker.git.push.scopeUnsupported'],
  [
    'worker.git.checkout.file.revert',
    'worker.git.checkoutWrite.scopeUnsupported',
  ],
  [
    'worker.git.checkout.snapshot.restore',
    'worker.git.checkoutWrite.scopeUnsupported',
  ],
  [
    'worker.git.checkout.turnRef.persist',
    'worker.git.checkoutWrite.scopeUnsupported',
  ],
  ['worker.git.checkout.reset', 'worker.git.checkoutWrite.scopeUnsupported'],
  ['worker.git.checkout.clean', 'worker.git.checkoutWrite.scopeUnsupported'],
  [
    'worker.git.checkout.paths.restore',
    'worker.git.checkoutWrite.scopeUnsupported',
  ],
  [
    'worker.git.checkout.paths.remove',
    'worker.git.checkoutWrite.scopeUnsupported',
  ],
  ['worker.git.patch.apply', 'worker.git.checkoutWrite.scopeUnsupported'],
  // The repository-scoped and worktree writes, refused on any recorded
  // worktree the records can't place (CAN-10516).
  ['worker.git.merge', 'worker.git.merge.scopeUnsupported'],
  ['worker.git.branch.delete', 'worker.git.branch.scopeUnsupported'],
  ['worker.git.remote.attach', 'worker.git.checkoutWrite.scopeUnsupported'],
  ['worker.git.worktree.add', 'worker.git.worktree.scopeUnsupported'],
  ['worker.git.worktree.remove', 'worker.git.worktree.scopeUnsupported'],
  ['worker.git.worktree.prune', 'worker.git.worktree.scopeUnsupported'],
  // CAN-10735: a repository shadow declares its own scope code.
  [
    'worker.git.checkout.repoShadow.ensure',
    'worker.git.repoShadow.scopeUnsupported',
  ],
]);

/** A Git write for a missing worktree, refused as the daemon's Git host refuses it. */
function gitScopeUnsupported(
  code: GitScopeUnsupportedCode,
  cause: unknown,
): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'failed_precondition',
      code,
      message:
        'The selected scope cannot be resolved from trusted workspace records.',
      retry: { kind: 'never' },
    },
    cause,
  );
}

/**
 * A workspace or member-repository write whose worktree the trusted records
 * can't place, under its namespace's declared codes.
 */
function namespacedScopeRefusal(
  namespace: 'core.workspace' | 'core.worktree.repo',
  failure: 'missing' | 'untrusted',
  cause: unknown,
): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: failure === 'missing' ? 'not_found' : 'failed_precondition',
      code:
        failure === 'missing'
          ? `${namespace}.notFound`
          : `${namespace}.invalidState`,
      message:
        'The selected scope cannot be resolved from trusted workspace records.',
      retry: { kind: 'never' },
    },
    cause,
  );
}

/**
 * The one answer for a fenced write whose worktree the trusted records can't
 * place (CAN-10516): each operation's own declared pre-effect refusal, or the
 * code-free unresolved fence every operation declares, so a scope refusal
 * never leaves the guard as an undeclared error. A Files write keeps the
 * scope refusal it declares; anything that isn't a scope refusal passes on.
 */
function scopeRefusal(
  operation: string,
  scope: CanopyWorkspaceScope,
  error: unknown,
): unknown {
  const failure = scopeFailureOf(error);
  if (failure === null || operation.startsWith('worker.filesystem.'))
    return error;
  if (HOOK_PAUSE_OPERATIONS.has(operation))
    return hookPauseNotFound(scope, operation);
  if (operation === 'core.worktree.repair')
    return failure === 'missing'
      ? hookPauseNotFound(scope, operation)
      : worktreeCheckoutUnavailable(error);
  if (operation === 'core.worktree.branch.rename')
    return worktreeCheckoutUnavailable(error);
  if (operation === 'core.workspace.sourceChanges.apply')
    return namespacedScopeRefusal('core.workspace', failure, error);
  // CAN-10735: a member add is fenced as a worktree add, and answers as itself.
  if (operation === 'core.worktree.repo.add')
    return namespacedScopeRefusal('core.worktree.repo', failure, error);
  const gitCode = GIT_SCOPE_UNSUPPORTED_CODES.get(operation);
  if (gitCode) return gitScopeUnsupported(gitCode, error);
  return unresolvedWrite(
    "This write's worktree could not be resolved from trusted records, so it is treated as fenced.",
    error,
  );
}

/**
 * The core's guard on every forwarded `worker.filesystem.*` and `worker.git.*`
 * instruction (CAN-4730 E2-G, CAN-4731), and on the hosted worktree hook pause
 * (CAN-8885): every one is a write, so a future one is fenced by default. A
 * reserved workspace is refused as the desktop refuses it; any other write
 * needs a resolvable worktree that no owner has fenced, and a Git write or a
 * hook pause must name that worktree.
 */
/**
 * The Git writes that change a repository's shared refs, and so may change
 * any of its worktrees (CAN-4731): a merge writes into the worktree where its
 * base branch is checked out, and a branch delete names no worktree at all.
 * A worktree add creates or checks out its branch and names a worktree whose
 * checkout does not exist yet (CAN-9221). Each is admitted against every
 * recorded worktree of its workspace; an add passes a sibling's archive or
 * Auto Delete hold (CAN-10194).
 */
export const REPOSITORY_SCOPED_GIT_WRITES: ReadonlySet<string> = new Set([
  // Only the optional repair enters this guard. origin/HEAD is shared.
  'worker.git.branch.list',
  'worker.git.merge',
  'worker.git.branch.delete',
  'worker.git.worktree.add',
  'worker.git.remote.attach',
  // CAN-9912: a repository shadow changes only its own checkout under the
  // data root and its registration in the repository's shared Git directory.
  'worker.git.checkout.repoShadow.ensure',
]);

/**
 * The sibling holds a worktree add does not wait out (CAN-10194). A sibling
 * being archived or deleted keeps its own checkout and branch; Git refuses to
 * check out a branch another worktree has, or to delete a checked-out one, so
 * a new worktree's add cannot change it, and a slow or failed removal must
 * not stop worktree setup across the project. The removal's own Git commands
 * run in desktop main, outside this fence, and may now meet the add on a
 * repository-wide lock file (`config.lock`, `packed-refs.lock`). Git takes
 * those briefly and fails the loser cleanly rather than writing through, as
 * it does for any two Git commands an agent runs in sibling worktrees; that
 * one-off failure is the cost of never stalling setup for a whole archive.
 * A split lock or data cleanup still refuses the add, and so does every hold
 * for a merge or branch delete.
 */
const WORKTREE_ADD_PASSES_SIBLING_HOLDS: ReadonlySet<MutationFenceHold> =
  new Set(['archive', 'autoDelete']);

/**
 * A workspace's recorded worktree ids, from the same trusted records the
 * Files reads use; `RECORDED_WORKTREE_LIST_ABSENT` when the list is missing,
 * `RECORDED_WORKTREE_LIST_UNREADABLE` when it is unreadable, incomplete or
 * has unreadable rows, and `null` when anything else can't be read.
 */
export type RecordedWorktreeList = (
  workspaceId: string,
) => Promise<
  | readonly string[]
  | null
  | typeof RECORDED_WORKTREE_LIST_ABSENT
  | typeof RECORDED_WORKTREE_LIST_UNREADABLE
>;

function unresolvedWrite(
  message: string,
  cause?: unknown,
): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'failed_precondition',
      message,
      details: { fence: 'unresolved' },
      retry: { kind: 'never' },
    },
    cause,
  );
}

async function rootIsGone(root: string): Promise<boolean> {
  try {
    await stat(root);
    return false;
  } catch (error) {
    // Not `instanceof Error`: a Node fs error can come from another realm.
    return (
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      (error.code === 'ENOENT' || error.code === 'ENOTDIR')
    );
  }
}

/**
 * Admits a repository-scoped write against every recorded worktree of its
 * workspace, or refuses it with the first fence that holds one, releasing
 * the keys it already admitted. The owner's readiness is checked first, so a
 * write with no worktree left to admit is refused exactly as any write is
 * while no owner has published. A recorded worktree whose root is gone is
 * skipped: no branch can be checked out there. Any other worktree that can't
 * be keyed refuses the write as unresolved. Only the worktree the write names
 * is admitted as a write; every other key is admitted fence-only, so it is
 * held for the write's length but neither reported nor recorded, and a
 * sibling's Auto Delete clock keeps running.
 */
async function admitRepository(
  operation: string,
  workspaceId: string,
  scope: CanopyWorkspaceScope,
  listRecordedWorktrees: RecordedWorktreeList | undefined,
  registry: MutationFenceRegistry,
  lookupWorktreeRoot: WorktreeRootLookup<string | undefined>,
  siblingsPassing?: ReadonlySet<MutationFenceHold>,
  /**
   * A worktree create (CAN-10304): a missing list is no worktrees (a
   * project's first create), and an unreadable one answers as the create
   * module's own `WorktreeRegistryUnreadableError` (`worktrees-unavailable`).
   * Every other write stays fenced for both (heron).
   */
  create = false,
): Promise<() => void> {
  const read = listRecordedWorktrees
    ? await listRecordedWorktrees(workspaceId).catch(() => null)
    : null;
  if (create && read === RECORDED_WORKTREE_LIST_UNREADABLE)
    throw new WorktreeRegistryUnreadableError();
  const worktreeIds =
    create && read === RECORDED_WORKTREE_LIST_ABSENT ? [] : read;
  if (typeof worktreeIds === 'symbol' || worktreeIds === null)
    throw unresolvedWrite(
      "This workspace's worktrees could not be read, so the write is treated as fenced.",
    );
  // With no worktree left to admit, the owner's readiness still applies.
  registry.assertReady();
  // Each key, and whether the worktree the write names is behind it.
  const keys = new Map<string, boolean>();
  for (const worktreeId of worktreeIds) {
    try {
      const root = await lookupWorktreeRoot(workspaceId, worktreeId);
      if (root !== undefined && (await rootIsGone(root))) continue;
      const key = await worktreeFenceKey(
        workspaceId,
        worktreeId,
        lookupWorktreeRoot,
      );
      keys.set(key, keys.get(key) === true || worktreeId === scope.worktreeId);
    } catch (error) {
      // A create on a project whose record the scope reader rejects answers
      // as an unreadable list, not untyped (condor; CAN-10516 generalizes).
      if (
        create &&
        error instanceof CanopyOperationError &&
        error.payload.code?.startsWith('worker.filesystem.root.') === true
      )
        throw new WorktreeRegistryUnreadableError();
      if (create) throw error;
      throw scopeRefusal(operation, scope, error);
    }
  }
  const releases: (() => void)[] = [];
  const releaseAll = (): void => {
    for (const release of releases.splice(0)) release();
  };
  try {
    for (const [key, named] of keys)
      releases.push(
        named
          ? registry.admit(key, scope)
          : registry.admit(key, { workspaceId }, 'fence', siblingsPassing),
      );
  } catch (error) {
    releaseAll();
    throw error;
  }
  return releaseAll;
}

/**
 * The fence guard. `answerAs` names the operation the client called when the
 * fence is checked under another's admission policy (a prune under a branch
 * delete's, a rollback remove or a member add under a worktree add's), so a
 * scope refusal answers the code that operation declares (CAN-10735).
 */
export type MutationFenceGuard = (
  operation: string,
  params: unknown,
  context: CanopyHandlerContext,
  answerAs?: string,
) => ReturnType<RuntimeInstructionGuard>;

export function createMutationFenceGuard(options: {
  readonly registry: MutationFenceRegistry;
  readonly lookupWorktreeRoot: WorktreeRootLookup<string | undefined>;
  /** Without it, a repository-scoped Git write is refused as unresolved. */
  readonly listRecordedWorktrees?: RecordedWorktreeList;
}): MutationFenceGuard {
  return async (operation, params, _context, answerAs) => {
    const answeredAs = answerAs ?? operation;
    // CAN-10304: a worktree create names no worktree yet. The module calls
    // this guard after its key is admitted and before it reserves the row,
    // so a held workspace refuses before the first effect (the key is freed)
    // instead of answering recoveryRequired after the reservation. Every
    // recorded worktree of the workspace is admitted fence-only, as a branch
    // list's repair is.
    if (
      operation === 'core.worktree.create' ||
      operation === 'core.workspace.sourceRepo.initialize' ||
      operation === 'core.workspace.composition.promote'
    ) {
      const workspaceId = createWorkspaceIdOf(params);
      if (workspaceId === undefined)
        throw unresolvedWrite(
          'This write names no workspace, so it is treated as fenced.',
        );
      if (MUTATION_FENCE_RESERVED_WORKSPACE_IDS.has(workspaceId))
        throw new CanopyOperationError({
          kind: 'permission_denied',
          message: 'This scope is read-only.',
          retry: { kind: 'never' },
        });
      return admitRepository(
        answeredAs,
        workspaceId,
        { workspaceId },
        options.listRecordedWorktrees,
        options.registry,
        options.lookupWorktreeRoot,
        undefined,
        true,
      );
    }
    const hookPause = HOOK_PAUSE_OPERATIONS.has(operation);
    const branchRename = operation === 'core.worktree.branch.rename';
    // CAN-10303: a repair's checkouts and root files are its worktree's.
    const repair = operation === 'core.worktree.repair';
    const worktreeWrite =
      hookPause ||
      branchRename ||
      repair ||
      operation === 'core.workspace.sourceChanges.apply' ||
      operation === 'core.worktree.repo.remove';
    if (
      !worktreeWrite &&
      !operation.startsWith('worker.filesystem.') &&
      !operation.startsWith('worker.git.')
    )
      return;
    // Reconcile names no scope: it acts only on repositories the records
    // name, each under its own shadow lock, and never while the owner's
    // fences are unpublished.
    if (operation === 'worker.git.checkout.repoShadow.reconcile') {
      options.registry.assertReady();
      return;
    }
    const scope = worktreeWrite
      ? worktreeWriteScopeOf(params)
      : scopeOf(params);
    const repositoryScoped = REPOSITORY_SCOPED_GIT_WRITES.has(operation);
    // Any other Git write's fence is its worktree's, so it must name one.
    if (
      !scope?.workspaceId ||
      ((worktreeWrite || operation.startsWith('worker.git.')) &&
        !repositoryScoped &&
        scope.worktreeId === undefined)
    )
      throw unresolvedWrite(
        'This write names no worktree, so it is treated as fenced.',
      );
    if (MUTATION_FENCE_RESERVED_WORKSPACE_IDS.has(scope.workspaceId))
      throw new CanopyOperationError({
        kind: 'permission_denied',
        message: 'This scope is read-only.',
        retry: { kind: 'never' },
      });
    // Cancellation never mutates repository state and must still reach queued
    // or active Git writes even if a fence landed after they started (CAN-9912).
    if (operation === 'worker.git.action.cancel') return;
    if (repositoryScoped)
      return admitRepository(
        answeredAs,
        scope.workspaceId,
        // CAN-9912: a branch list's repair writes only the shared
        // origin/HEAD, never a worktree. Naming none admits every key
        // fence-only, so browsing branches reports and records no activity
        // and no Auto Delete clock is reset.
        operation === 'worker.git.branch.list'
          ? { workspaceId: scope.workspaceId }
          : scope,
        options.listRecordedWorktrees,
        options.registry,
        options.lookupWorktreeRoot,
        operation === 'worker.git.worktree.add'
          ? WORKTREE_ADD_PASSES_SIBLING_HOLDS
          : undefined,
      );
    let key: string;
    try {
      key = await worktreeFenceKey(
        scope.workspaceId,
        scope.worktreeId,
        options.lookupWorktreeRoot,
      );
    } catch (error) {
      throw scopeRefusal(answeredAs, scope, error);
    }
    return options.registry.admit(key, scope);
  };
}

/**
 * Serves `core.mutationFence.publish` and `core.mutationFence.activity` on
 * the daemon's core. The dispatcher checks their owner-only grant and
 * principal before these handlers run, and the host binds the publish to a
 * live client lease: each publish belongs to the client instance and the
 * lease it was admitted under. An activity stream belongs to the client
 * instance that opened it, and enables writes only for that instance's live
 * fence set.
 */
export function createMutationFenceModule(
  registry: MutationFenceRegistry,
): RuntimeModule {
  return defineRuntimeModule({
    name: 'core.mutationFence',
    plane: 'core',
    definitions: {
      queries: {},
      instructions: CORE_MUTATION_FENCE_INSTRUCTION_DEFINITIONS,
      streams: CORE_MUTATION_FENCE_STREAM_DEFINITIONS,
    },
    handlers: {
      queries: {},
      instructions: {
        'core.mutationFence.publish': (params, context) => {
          // The host binds this operation to a lease; refused without one.
          if (!context.lease)
            throw new CanopyOperationError({
              kind: 'not_found',
              message:
                'This operation requires a live client lease on this connection.',
              retry: { kind: 'never' },
            });
          return registry.publish(
            {
              clientInstanceId: context.caller.clientInstanceId,
              leaseId: context.lease.leaseId,
            },
            params,
          );
        },
      },
      streams: {
        'core.mutationFence.activity': (_params, context, sink) => {
          let close = (): void => undefined;
          close = registry.openActivity(
            context.caller.clientInstanceId,
            (item) => {
              if (sink.emit(item) !== null) return true;
              close();
              return false;
            },
          );
          return Promise.resolve(close);
        },
      },
    },
    // Advertised on the owner's manifest and handshake (protocol rule 5).
    schemaRevisions: CORE_MUTATION_FENCE_SCHEMA_REVISIONS,
  });
}
