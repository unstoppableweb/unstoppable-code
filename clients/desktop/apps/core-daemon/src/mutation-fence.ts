import { AsyncLocalStorage } from 'node:async_hooks';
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
  type CanopyAgentCustodyMode,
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
import type { AppFreeService } from './app-free-service';
import { isDaemonTurnDiffSave } from './chat-turn-diffs';
import { asWriteScopeError } from './filesystem-writes';

export type MutationFenceKeyResolver = (
  target: CoreMutationFenceTarget,
) => Promise<string>;

export interface MutationFenceOwner {
  readonly clientInstanceId: string;
  readonly leaseId: string;
}

interface OwnerFences {
  lease: string;
  epoch: number;
  digest: string;
  keys: Map<string, Set<MutationFenceHold>>;
  placed: Map<string, string>;
  keptRemovals: ReadonlySet<string>;
  published: boolean;
  revision: number;
  live: boolean;
}

export interface MutationFenceRemovalTarget {
  readonly workspaceId: string;
  readonly worktreeId: string;
}

type TurnDiffSavePurpose = 'turnDiffSave' | { readonly goneApp: number };
type MutationFencePurpose = 'worktreeCreate' | TurnDiffSavePurpose;

export interface MutationFenceRegistry {
  readonly allowInitialCreate: boolean;
  turnDiffSavePurpose(): Promise<TurnDiffSavePurpose | undefined>;
  publish(
    owner: MutationFenceOwner,
    params: CoreMutationFencePublishParams,
  ): Promise<CoreMutationFencePublishResult>;
  ownerLeaseEnded(leaseId: string): void;
  admit(
    key: string,
    scope?: CanopyWorkspaceScope,
    mode?: 'write' | 'fence',
    passing?: ReadonlySet<MutationFenceHold>,
    purpose?: MutationFencePurpose,
  ): () => void;
  assertReady(): void;
  assertHeld(key: string, hold: MutationFenceHold): void;
  workspaceHeld(workspaceId: string, hold: MutationFenceHold): boolean;
  removalTargets(): readonly MutationFenceRemovalTarget[];
  onRemovalTargetsChanged(listener: () => void): () => void;
  splitLockState(key?: string): 'unknown' | 'held' | 'clear';
  splitLockInstalled(key?: string): boolean;
  openActivity(
    clientInstanceId: string,
    emit: (item: CoreMutationFenceActivityItem) => boolean,
  ): () => void;
}

export const MUTATION_FENCE_ACTIVITY_INTERVAL_MS = 1_000;

interface ActivitySubscriber {
  readonly emit: (item: CoreMutationFenceActivityItem) => boolean;
  readonly sent: Map<string, number>;
}

const HELD_MESSAGES: Record<MutationFenceHold, string> = {
  autoDelete:
    'This workspace target is being automatically deleted. Retry after deletion finishes.',
  archive: 'This worktree is being archived. Retry after archiving finishes.',
  splitLock: 'This worktree is locked while a pull request is being split.',
  dataCleanup:
    "This worktree's data is being deleted. Retry after deletion finishes.",
};

const REMOVAL_HOLDS: readonly MutationFenceHold[] = [
  'archive',
  'autoDelete',
  'dataCleanup',
];

const NOT_HELD_MESSAGES: Record<MutationFenceHold, string> = {
  autoDelete:
    'This workspace target is not being automatically deleted, so nothing was changed.',
  archive: 'This worktree is not being archived, so nothing was changed.',
  splitLock: 'This worktree is not locked for a split, so nothing was changed.',
  dataCleanup:
    "This worktree's data is not being deleted, so nothing was changed.",
};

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

function removalIds({
  placed,
  keys,
  keptRemovals,
}: Pick<OwnerFences, 'placed' | 'keys' | 'keptRemovals'>): Set<string> {
  const ids = new Set(keptRemovals);
  for (const [id, key] of placed) {
    const hold = REMOVAL_HOLDS.find((held) => id.endsWith(`\0${held}`));
    if (hold !== undefined && keys.get(key)?.has(hold) === true) ids.add(id);
  }
  return ids;
}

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

export const MUTATION_FENCE_AWAITING_OWNER_BOUND_MS = 30_000;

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
  readonly agentCustody?: CanopyAgentCustodyMode;
  readonly neverHadApp?: () => boolean;
  readonly goneApp?: Pick<AppFreeService, 'findGoneApp' | 'isAppGone'>;
  readonly awaitingOwnerBoundMs?: number;
  readonly now?: () => number;
  readonly onAwaitingOwnerOverdue?: (waitedMs: number) => void;
  readonly onAwaitingOwnerRecovered?: (waitedMs: number) => void;
  readonly onDataCleanupReleased?: (key: string) => void;
  readonly onOwnerReady?: () => void;
}

export function createMutationFenceRegistry(
  resolveKey: MutationFenceKeyResolver,
  options: MutationFenceRegistryOptions = {},
): MutationFenceRegistry {
  const now = options.now ?? Date.now;
  const boundMs =
    options.awaitingOwnerBoundMs ?? MUTATION_FENCE_AWAITING_OWNER_BOUND_MS;
  const owners = new Map<string, OwnerFences>();
  let allowInitialCreate = options.agentCustody === 'daemon';
  let hasPublished = false;
  const allowsTurnDiffSave = (): boolean =>
    !hasPublished && options.neverHadApp?.() === true;
  const queues = new Map<string, Promise<unknown>>();
  const publishing = new Map<string, number>();
  const allowsSaveAfterApp = (generation: number): boolean =>
    publishing.size === 0 &&
    Array.from(owners.values()).every(({ published }) => published) &&
    options.goneApp?.isAppGone(generation) === true;
  const isAllowedWithoutApp = (
    purpose: MutationFencePurpose | undefined,
  ): boolean => {
    if (purpose === undefined) return false;
    if (purpose === 'worktreeCreate') return allowInitialCreate;
    if (purpose === 'turnDiffSave') return allowsTurnDiffSave();
    return allowsSaveAfterApp(purpose.goneApp);
  };
  const endedWhilePublishing = new Set<string>();
  const unresolved = new Set<symbol>();
  let clearAfterDeparture = false;
  const inFlight = new Map<string, number>();
  const drainWaiters = new Map<string, Set<() => void>>();
  const lastAdmitted = new Map<string, number>();
  const subscribers = new Map<string, Set<ActivitySubscriber>>();
  const removalListeners = new Set<() => void>();
  const notifyRemovalTargets = (): void => {
    for (const listener of [...removalListeners]) listener();
  };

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
  let awaitingSince: number | null = now();
  let overdueReported = false;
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
      options.onOwnerReady?.();
    }
  };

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
      const held = target.hold === 'dataCleanup' ? placed?.get(id) : undefined;
      if (held !== undefined) {
        keys.push({ id, key: held, hold: target.hold });
        continue;
      }
      try {
        keys.push({ id, key: await resolveKey(target), hold: target.hold });
      } catch (error) {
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
    publication: symbol,
  ): Promise<CoreMutationFencePublishResult> => {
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
    const own = current?.live === true && current.lease === lease;
    if (!own || !current.published) unresolved.add(publication);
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
      if (own) current.published = false;
      else if (!endedWhilePublishing.has(lease))
        owners.set(owner, {
          lease,
          epoch: params.epoch,
          digest: REFUSED + digest,
          keys: new Map(),
          placed: new Map(),
          keptRemovals: current ? removalIds(current) : new Set(),
          published: false,
          revision: params.revision ?? 1,
          live: true,
        });
      noteState();
      notifyRemovalTargets();
      throw error;
    }
    if (endedWhilePublishing.has(lease)) throw leaseEndedRefusal();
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
    const heldBefore = dataCleanupKeys();
    const published = params.kind === 'snapshot' || (own && current.published);
    const keptRemovals = new Set(
      own && !published ? current.keptRemovals : undefined,
    );
    if (params.kind === 'change')
      for (const target of params.released)
        keptRemovals.delete(targetId(target));
    owners.set(owner, {
      lease,
      epoch: params.epoch,
      digest,
      keys,
      placed,
      keptRemovals,
      published,
      revision: params.revision ?? 1,
      live: true,
    });
    if (published)
      for (const [id, fences] of owners) if (!fences.live) owners.delete(id);
    unresolved.delete(publication);
    if (options.onDataCleanupReleased) {
      const heldAfter = dataCleanupKeys();
      for (const key of heldBefore)
        if (!heldAfter.has(key))
          try {
            options.onDataCleanupReleased(key);
          } catch {}
    }
    noteState();
    notifyRemovalTargets();
    const drainKeys = fenced.map(({ key }) => key);
    if (options.agentCustody === 'daemon')
      for (const { workspaceId } of params.fenced)
        drainKeys.push(initialCreateKey(workspaceId));
    await drained(drainKeys);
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
    get allowInitialCreate(): boolean {
      return allowInitialCreate;
    },
    turnDiffSavePurpose: async () => {
      if (allowsTurnDiffSave()) return 'turnDiffSave';
      const goneApp = await options.goneApp?.findGoneApp();
      return goneApp === undefined ? undefined : { goneApp };
    },
    publish: (owner, params) => {
      allowInitialCreate = false;
      hasPublished = true;
      const { clientInstanceId, leaseId } = owner;
      clearAfterDeparture = false;
      publishing.set(leaseId, (publishing.get(leaseId) ?? 0) + 1);
      const publication = Symbol();
      const current = owners.get(clientInstanceId);
      if (
        params.kind === 'snapshot' ||
        !current?.live ||
        !current.published ||
        current.lease !== leaseId ||
        params.fenced.some(({ hold }) => hold === 'splitLock')
      )
        unresolved.add(publication);
      const previous = queues.get(clientInstanceId) ?? Promise.resolve();
      const next = previous
        .then(
          () => apply(owner, params, publication),
          () => apply(owner, params, publication),
        )
        .finally(() => {
          unresolved.delete(publication);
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
        clearAfterDeparture =
          owners.size === 1 &&
          fences.published &&
          publishing.size === 0 &&
          !Array.from(fences.keys.values()).some((holds) =>
            holds.has('splitLock'),
          );
        fences.live = false;
        if (hasLiveSnapshot()) owners.delete(owner);
      }
      noteState();
      notifyRemovalTargets();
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
    splitLockState: (key) => {
      if (clearAfterDeparture) return 'clear';
      if (unresolved.size > 0 || !hasLiveSnapshot()) return 'unknown';
      let held = false;
      for (const fences of owners.values()) {
        if (fences.live && !fences.published) return 'unknown';
        if (key !== undefined) {
          if (fences.keys.get(key)?.has('splitLock')) held = true;
        } else {
          for (const holds of fences.keys.values())
            if (holds.has('splitLock')) held = true;
        }
      }
      return held ? 'held' : 'clear';
    },
    splitLockInstalled: (key) =>
      Array.from(owners.values()).some(
        ({ live, keys }) =>
          live &&
          (key === undefined
            ? Array.from(keys.values()).some((holds) => holds.has('splitLock'))
            : keys.get(key)?.has('splitLock') === true),
      ),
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
    removalTargets: () =>
      Array.from(owners.values()).flatMap((fences) =>
        Array.from(removalIds(fences), (id) => {
          const [workspaceId = '', worktreeId = ''] = id.split('\0');
          return { workspaceId, worktreeId };
        }),
      ),
    onRemovalTargetsChanged: (listener) => {
      removalListeners.add(listener);
      return () => {
        removalListeners.delete(listener);
      };
    },
    admit: (key, scope, mode = 'write', passing, purpose) => {
      if (mode === 'write' && passing !== undefined)
        throw new Error('Only a fence-only admission can pass holds.');
      if (!isAllowedWithoutApp(purpose)) assertReady();
      const holds = new Set<MutationFenceHold>();
      let passed = false;
      for (const fences of owners.values())
        for (const hold of fences.keys.get(key) ?? []) {
          if (passing?.has(hold)) passed = true;
          else holds.add(hold);
        }
      if (holds.size > 0) throw refusal('held', HELD_MESSAGES[heldBy(holds)]);
      if (passed) return (): void => undefined;
      const at = now();
      if (mode === 'write') lastAdmitted.set(key, at);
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

export function daemonWorktreeRootLookup(
  resolveScope: FilesystemScopeResolver,
): WorktreeRootLookup<string | undefined> {
  return async (workspaceId, worktreeRef) => {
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

function scopeFailureOf(error: unknown): 'missing' | 'untrusted' | null {
  if (!(error instanceof CanopyOperationError)) return null;
  const { kind, code, details } = error.payload;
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
  ['worker.git.merge', 'worker.git.merge.scopeUnsupported'],
  ['worker.git.branch.delete', 'worker.git.branch.scopeUnsupported'],
  ['worker.git.remote.attach', 'worker.git.checkoutWrite.scopeUnsupported'],
  ['worker.git.worktree.add', 'worker.git.worktree.scopeUnsupported'],
  ['worker.git.worktree.remove', 'worker.git.worktree.scopeUnsupported'],
  ['worker.git.worktree.prune', 'worker.git.worktree.scopeUnsupported'],
  [
    'worker.git.checkout.repoShadow.ensure',
    'worker.git.repoShadow.scopeUnsupported',
  ],
]);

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
  if (operation === 'core.worktree.repo.add')
    return namespacedScopeRefusal('core.worktree.repo', failure, error);
  const gitCode = GIT_SCOPE_UNSUPPORTED_CODES.get(operation);
  if (gitCode) return gitScopeUnsupported(gitCode, error);
  return unresolvedWrite(
    "This write's worktree could not be resolved from trusted records, so it is treated as fenced.",
    error,
  );
}

export const REPOSITORY_SCOPED_GIT_WRITES: ReadonlySet<string> = new Set([
  'worker.git.branch.list',
  'worker.git.merge',
  'worker.git.branch.delete',
  'worker.git.worktree.add',
  'worker.git.remote.attach',
  'worker.git.checkout.repoShadow.ensure',
]);

const WORKTREE_ADD_PASSES_SIBLING_HOLDS: ReadonlySet<MutationFenceHold> =
  new Set(['archive', 'autoDelete']);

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
    return (
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      (error.code === 'ENOENT' || error.code === 'ENOTDIR')
    );
  }
}

const initialCreateKey = (workspaceId: string): string =>
  `initial-create:${workspaceId}`;

const createAdd = new AsyncLocalStorage<{ context?: CanopyHandlerContext }>();

export function withWorktreeCreateAdd<T>(run: () => T): T {
  return createAdd.run({}, run);
}

function isCreateAdd(context: CanopyHandlerContext): boolean {
  const add = createAdd.getStore();
  if (!add) return false;
  add.context ??= context;
  return add.context === context;
}

async function admitRepository(
  operation: string,
  workspaceId: string,
  scope: CanopyWorkspaceScope,
  listRecordedWorktrees: RecordedWorktreeList | undefined,
  registry: MutationFenceRegistry,
  lookupWorktreeRoot: WorktreeRootLookup<string | undefined>,
  siblingsPassing?: ReadonlySet<MutationFenceHold>,
  create = false,
  purpose?: 'worktreeCreate',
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
  const initialCreate =
    purpose === 'worktreeCreate' && registry.allowInitialCreate;
  if (!initialCreate) registry.assertReady();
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
    if (initialCreate) {
      if (registry.allowInitialCreate)
        keys.set(initialCreateKey(workspaceId), false);
      else registry.assertReady();
    }
    for (const [key, named] of keys)
      releases.push(
        named
          ? registry.admit(key, scope, 'write', undefined, purpose)
          : registry.admit(
              key,
              { workspaceId },
              'fence',
              siblingsPassing,
              purpose,
            ),
      );
  } catch (error) {
    releaseAll();
    throw error;
  }
  return releaseAll;
}

export type MutationFenceGuard = (
  operation: string,
  params: unknown,
  context: CanopyHandlerContext,
  answerAs?: string,
) => ReturnType<RuntimeInstructionGuard>;

export function createMutationFenceGuard(options: {
  readonly registry: MutationFenceRegistry;
  readonly lookupWorktreeRoot: WorktreeRootLookup<string | undefined>;
  readonly listRecordedWorktrees?: RecordedWorktreeList;
  readonly mayHaveUnfinishedDeletion?: (
    workspaceId: string,
  ) => Promise<boolean>;
  readonly isNoAppRunning?: () => Promise<boolean>;
}): MutationFenceGuard {
  return async (operation, params, context, answerAs) => {
    const answeredAs = answerAs ?? operation;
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
        operation === 'core.worktree.create' ? 'worktreeCreate' : undefined,
      );
    }
    const hookPause = HOOK_PAUSE_OPERATIONS.has(operation);
    const branchRename = operation === 'core.worktree.branch.rename';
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
    if (operation === 'worker.git.checkout.repoShadow.reconcile') {
      options.registry.assertReady();
      return;
    }
    const scope = worktreeWrite
      ? worktreeWriteScopeOf(params)
      : scopeOf(params);
    const repositoryScoped = REPOSITORY_SCOPED_GIT_WRITES.has(operation);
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
    if (operation === 'worker.git.action.cancel') return;
    if (repositoryScoped)
      return admitRepository(
        answeredAs,
        scope.workspaceId,
        operation === 'worker.git.branch.list'
          ? { workspaceId: scope.workspaceId }
          : scope,
        options.listRecordedWorktrees,
        options.registry,
        options.lookupWorktreeRoot,
        operation === 'worker.git.worktree.add'
          ? WORKTREE_ADD_PASSES_SIBLING_HOLDS
          : undefined,
        false,
        operation === 'worker.git.worktree.add' &&
          answeredAs === operation &&
          isCreateAdd(context)
          ? 'worktreeCreate'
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
    const savePurpose = isDaemonTurnDiffSave(operation, context.caller)
      ? await options.registry.turnDiffSavePurpose()
      : undefined;
    const isSaveAllowed =
      savePurpose !== undefined &&
      (await options.mayHaveUnfinishedDeletion?.(scope.workspaceId)) ===
        false &&
      (await options.isNoAppRunning?.()) === true;
    return options.registry.admit(
      key,
      scope,
      'write',
      undefined,
      isSaveAllowed ? savePurpose : undefined,
    );
  };
}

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
    schemaRevisions: CORE_MUTATION_FENCE_SCHEMA_REVISIONS,
  });
}
