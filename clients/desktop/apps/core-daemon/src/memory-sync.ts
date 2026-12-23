import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import {
  CanopyOperationError,
  defineRuntimeModule,
  type RuntimeModule,
} from '@canopy/core-runtime';
import {
  hasCloudAccountCredential,
  isGuestCloudAccount,
  type CloudAccountAuthority,
  type CloudAccountAuthorityRead,
  type DaemonCloudEndpoint,
} from '@canopy/core-runtime/node/cloud-account/daemon';
import type { WorkspaceConfigNormalizer } from '@canopy/core-runtime/node/workspace/workspace-config-normalizer';
import {
  CORE_MEMORY_SYNC_INSTRUCTION_DEFINITIONS,
  CORE_MEMORY_SYNC_QUERY_DEFINITIONS,
  CORE_MEMORY_SYNC_STREAM_DEFINITIONS,
  MEMORY_ROUTING_UNSETTLED_REASON,
  type ExplorerMemoryTarget,
  type SyncDevice,
  type SyncChangeResult,
  type SyncReplica,
  type SyncSnapshot,
  type SyncState,
  type SyncEffect,
} from '@canopy/protocol/canopy-core';
import {
  MEMORY_SYNC_CAPABILITY,
  MEMORY_SYNC_LIMITS,
  MemoryAccountIdSchema,
  type MemoryScopeRef,
} from '@canopy/protocol/memory-sync';
import { runWithMemoryDataDir } from '@canopy/memory-store/bot-memory-paths';
import {
  consolidateReplica,
  previewMemoryMerge,
} from '@canopy/memory-store/consolidation/task';
import { underReplicaLock } from '@canopy/memory-store/scope-lock';
import {
  MemorySyncEngine,
  type MemoryFirstEnableMergeRunner,
} from '@canopy/memory-store/sync/engine';
import { createMemoryReplicaHooks } from '@canopy/memory-store/sync/note-hooks';
import {
  LocalMemoryNoteUnsyncableError,
  type LocalMemoryReplicaHooks,
} from '@canopy/memory-store/sync/replica-hooks';
import {
  ProjectMemoryScopeDirectory,
  type ProjectMemoryScopeTarget,
} from '@canopy/memory-store/sync/project-scopes';
import { memoryReplicaProjectsDir } from '@canopy/memory-store/sync/replica-layout';
import { MemoryReplicaRegistry } from '@canopy/memory-store/sync/replica-registry';
import { createMemorySyncTransport } from '@canopy/memory-store/sync/transport';
import {
  memorySyncModel,
  type DaemonMemoryConsolidationRunOptions,
  type DaemonReplicaConsolidation,
} from './memory-consolidation-run';
import type { DaemonMemoryReplicas } from './memory-explorer-module';
import { backupMemoryReplicas } from './memory-sync-backup';
import { readWorkspaceMemoryBindings } from './memory-sync-bindings';
import { syncCloud } from './memory-sync-cloud';
import { memoryControls } from './memory-sync-controls';

export { MEMORY_SYNC_GRANT } from '@canopy/protocol/canopy-core';

interface Options {
  dataRoot: string;
  authority: CloudAccountAuthority | undefined;
  cloud: DaemonCloudEndpoint | null | undefined;
  normalizer: WorkspaceConfigNormalizer;
  owner?: DaemonMemoryConsolidationRunOptions['owner'];
  /** Arms the daemon's background consolidation again after a dropped run (O6). */
  retryConsolidation?: (
    target: Exclude<ExplorerMemoryTarget, { scope: 'bot' }>,
    delayMs: number,
  ) => void;
}
type Event =
  | { kind: 'changed' }
  | { kind: 'retry'; workspaceId?: string; delayMs: number };

function unavailable(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message: 'Memory sync is unavailable.',
    retry: { kind: 'never' },
  });
}

/** Account replicas with the hooks the memory tools save and count uses with. */
export type DaemonMemoryToolsReplicas = DaemonMemoryReplicas & {
  readonly replicaHooks: LocalMemoryReplicaHooks;
  /** Whether the authority still names `accountId` (false if unreadable). */
  confirmAccount(accountId: string): Promise<boolean>;
  /** Changes with replicas, project bindings or first enables (not status). */
  routingVersion(): number;
};

/** Same account, credential generation and offered sync; not refused. */
export function replicaSessionCurrent(
  read: CloudAccountAuthorityRead,
  session: {
    readonly accountId: string;
    readonly credentialGeneration: number;
  },
): boolean {
  if (read.kind !== 'ok' || read.sessionExpired || read.credentialRefused)
    return false;
  const { record } = read;
  return (
    hasCloudAccountCredential(record) &&
    !isGuestCloudAccount(record) &&
    Array.isArray(record.entry.capabilities) &&
    record.entry.capabilities.includes(MEMORY_SYNC_CAPABILITY) &&
    read.credentialGeneration === session.credentialGeneration &&
    record.accountId === session.accountId
  );
}

type AccountEligibility =
  | { readonly kind: 'unavailable' }
  | { readonly kind: 'signed_out' }
  | { readonly kind: 'not_offered' }
  | {
      readonly kind: 'offered';
      readonly accountId: string;
      readonly credentialGeneration: number;
    };

function accountEligibility(
  account: CloudAccountAuthorityRead,
): AccountEligibility {
  if (account.kind === 'unavailable') return { kind: 'unavailable' };
  if (
    account.kind !== 'ok' ||
    account.sessionExpired ||
    !hasCloudAccountCredential(account.record) ||
    isGuestCloudAccount(account.record)
  )
    return { kind: 'signed_out' };
  const parsed = MemoryAccountIdSchema.safeParse(account.record.accountId);
  const capabilities = account.record.entry.capabilities;
  if (
    !parsed.success ||
    !Array.isArray(capabilities) ||
    !capabilities.includes(MEMORY_SYNC_CAPABILITY)
  )
    return { kind: 'not_offered' };
  return {
    kind: 'offered',
    accountId: parsed.data,
    credentialGeneration: account.credentialGeneration,
  };
}

function noDeviceDecision(
  account: CloudAccountAuthorityRead,
): 'settled' | 'unsettled' {
  const eligibility = accountEligibility(account);
  return eligibility.kind === 'signed_out' || eligibility.kind === 'not_offered'
    ? 'settled'
    : 'unsettled';
}

/**
 * A user or project scope whose routing no reconciliation has decided: the
 * desktop surfaces it, never reading the scope in process instead.
 */
function routingUnsettled(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message: 'Memory routing is not settled.',
    details: { reason: MEMORY_ROUTING_UNSETTLED_REASON },
    retry: { kind: 'never' },
  });
}

export function createDaemonMemorySyncModule({
  dataRoot,
  authority,
  cloud,
  normalizer,
  owner,
  retryConsolidation,
}: Options): RuntimeModule & {
  canWriteDeviceLocal: (target: ExplorerMemoryTarget) => boolean;
  replicas: DaemonMemoryToolsReplicas & DaemonReplicaConsolidation;
} {
  let enabling = 0;
  const replicasRoot = join(dataRoot, 'memory-replicas');
  const listeners = new Set<(event: Event) => void>();
  const emit = (event: Event): void => {
    for (const listener of listeners) listener(event);
  };
  // The scope watch retargets on every routing change (CAN-9910 PR1); kept
  // apart from the desktop's event listeners, whose count owns the device.
  const routingListeners = new Set<() => void>();
  const changed = (): void => {
    emit({ kind: 'changed' });
    for (const listener of routingListeners) listener();
  };
  let routingChanges = 0;
  const rerouted = (): void => {
    routingChanges += 1;
    changed();
  };
  const registry = new MemoryReplicaRegistry(rerouted);
  const hooks = createMemoryReplicaHooks(registry);
  let stopped = false;
  let device: SyncDevice | undefined;
  interface Session {
    credentialGeneration: number;
    engine: MemorySyncEngine;
    close: () => void;
    abort: AbortController;
  }
  let active: Session | undefined;
  // The session that admitted the running control. A merge helper started
  // for it never runs under a newer account's session and model route.
  const admitted = new AsyncLocalStorage<Session | undefined>();
  let availability: SyncState['availability'] = 'signed_out';
  let epoch = 0;
  // The epoch whose reconciliation decided the account's routing: until then
  // its replicas are not yet (or no longer) registered, so routing is
  // unsettled. Without an account authority and Cloud, nothing ever syncs.
  let settledEpoch = authority && cloud ? -1 : 0;
  // The last completed no-device routing decision for the current epoch:
  // 'settled' (signed out or not offered; device-local allowed),
  // 'unsettled' (sync offered or authority unreadable; fail closed), or
  // null (reconciliation pending or a device session owns routing).
  let noDeviceRouting: 'settled' | 'unsettled' | null = null;
  let notices = 0; // synchronous: a confirmation or reconcile spanning one is refused
  // Notices whose account check has not finished. Without a device session the
  // decision they may overturn is not trusted meanwhile, although the epoch
  // moves only if it really changed. A scope refused for this reason is
  // announced once the checks end, so a suspended scope watch reopens.
  let noticeChecks = 0;
  let refusedDuringCheck = false;
  const undecided = (): boolean => {
    if (settledEpoch !== epoch) return true;
    if (device || noticeChecks === 0) return false;
    refusedDuringCheck = true;
    return true;
  };
  let pending = Promise.resolve();
  let restart: ReturnType<typeof setTimeout> | undefined;
  let bindingRead = Promise.resolve();
  const projects = new ProjectMemoryScopeDirectory((_workspaces, ids) => {
    active?.engine.projectEligibilityChanged(ids);
    rerouted();
  });
  let bindingReads = 0; // pending: named tool calls refuse (confirmAccount)
  const refreshBindings = (): Promise<void> => {
    bindingReads += 1;
    routingChanges += 1;
    const read = async (): Promise<void> => {
      try {
        projects.replaceAll(
          await readWorkspaceMemoryBindings(dataRoot, normalizer),
        );
      } catch {
        projects.replaceAll([]);
        throw unavailable();
      } finally {
        bindingReads -= 1;
      }
    };
    bindingRead = bindingRead.then(read, read);
    return bindingRead;
  };
  const controls = memoryControls({
    currentMemorySyncEngine: () => active?.engine ?? null,
    availability: () => availability,
    projectDirectory: projects,
    refreshBindings,
    mergeRunner:
      (workspaceId): MemoryFirstEnableMergeRunner =>
      async (input, topics) => {
        const session = admitted.getStore();
        if (!session || active !== session) throw unavailable();
        const model = await memorySyncModel(
          owner,
          workspaceId ? { scope: 'workspace', workspaceId } : { scope: 'user' },
          session.abort.signal,
        );
        if (!model || active !== session)
          return {
            output: null,
            consumedFileKeys: [],
            model: null,
            reason: 'model_unavailable',
          };
        return previewMemoryMerge(input, topics, model);
      },
  });
  // True once the account's routing is decided: no synced account, or its
  // replicas registered. A skipped run (stopped, superseded, or a signed-in
  // account without a device session to load replicas) decides nothing.
  const reconcile = async (version: number, seen: number): Promise<boolean> => {
    if (stopped || !authority || !cloud || version !== epoch) return false;
    const account = await authority.read({ settleMutations: true });
    if (stopped || version !== epoch) return false;
    const eligibility = accountEligibility(account);
    if (eligibility.kind === 'unavailable') throw unavailable();
    if (eligibility.kind === 'signed_out') return notices === seen;
    if (eligibility.kind === 'not_offered') {
      if (notices !== seen) return false;
      if (device) availability = 'not_offered';
      return true;
    }
    if (!device) return false;
    const { accountId, credentialGeneration } = eligibility;
    await backupMemoryReplicas(dataRoot);
    if (stopped || version !== epoch) return false;
    const connection = syncCloud(
      authority,
      cloud.baseUrl,
      accountId,
      credentialGeneration,
    );
    const abort = new AbortController();
    const engine = new MemorySyncEngine({
      accountId,
      device,
      registry,
      replicasRoot,
      transport: createMemorySyncTransport(accountId, connection.cloudHttp),
      accountEligible: (): boolean => !stopped && epoch === version,
      deviceLocalDir: (scope): string | null => {
        if (scope.kind === 'user') return join(dataRoot, 'memory');
        const id = projects.workspaceFor(accountId, scope.projectId);
        return id === null ? null : join(dataRoot, 'workspaces', id, 'memory');
      },
      projectScopes: async (): Promise<readonly ProjectMemoryScopeTarget[]> => {
        await refreshBindings();
        return projects.targets(accountId);
      },
      projectScope: async (id): Promise<ProjectMemoryScopeTarget | null> => {
        await refreshBindings();
        return (
          projects.targets(accountId).find((t) => t.scope.projectId === id) ??
          null
        );
      },
      onFirstEnablePending: (pending): void => {
        enabling += pending ? 1 : -1;
        rerouted();
      },
      onStatusChanged: changed,
      onScopeChanged: changed,
      onProjectModesChanged: changed,
      requestConsolidation: (scope, delayMs): void => {
        if (scope.kind === 'user') {
          emit({ kind: 'retry', delayMs });
          retryConsolidation?.({ scope: 'user' }, delayMs);
        } else {
          const workspaceId = projects.workspaceFor(accountId, scope.projectId);
          if (workspaceId) {
            emit({ kind: 'retry', workspaceId, delayMs });
            retryConsolidation?.({ scope: 'workspace', workspaceId }, delayMs);
          }
        }
      },
      recordProblem: (problem): void =>
        process.emitWarning('Memory sync: ' + problem.kind, {
          code: problem.code,
        }),
    });
    let stream: { stop(): void } | undefined;
    active = {
      credentialGeneration,
      engine,
      abort,
      close: (): void => {
        abort.abort();
        stream?.stop();
        connection.close();
      },
    };
    try {
      await engine.loadReplicas();
      if (stopped || epoch !== version) return false;
      availability = 'available';
      engine.start();
      stream = connection.openMemorySyncNudgeStream(() => engine.requestPull());
      return true;
    } catch (error) {
      if (epoch === version) {
        const old = active;
        active = undefined;
        old?.close();
        registry.unregisterAccount(accountId);
        await engine.stop();
      }
      throw error;
    }
  };
  // Retire the old generation synchronously, including queued HTTP and SSE.
  // A replacement may not open the same replicas until stop has drained.
  const reset = (): Promise<void> => {
    clearTimeout(restart);
    const version = ++epoch;
    noDeviceRouting = null;
    const previous = active;
    active = undefined;
    availability = 'signed_out';
    previous?.close();
    if (previous) registry.unregisterAccount(previous.engine.accountId);
    changed();
    const stop = previous?.engine.stop();
    const run = async (): Promise<void> => {
      await stop;
      if (previous) registry.unregisterAccount(previous.engine.accountId);
      const seen = notices;
      try {
        const decided = await runWithMemoryDataDir(dataRoot, () =>
          reconcile(version, seen),
        );
        if (version === epoch) {
          if (decided) settledEpoch = version;
          if (!stopped && !device && authority && cloud && notices === seen)
            noDeviceRouting = decided ? 'settled' : 'unsettled';
        }
      } catch (error) {
        if (
          version === epoch &&
          !stopped &&
          !device &&
          authority &&
          cloud &&
          notices === seen
        )
          noDeviceRouting = 'unsettled';
        throw error;
      }
    };
    pending = pending.then(run, run);
    void pending.then(changed, () => {
      changed();
      if (version === epoch && !stopped && device && listeners.size) {
        restart = setTimeout(invalidate, 5000);
        restart.unref();
      }
    });
    return pending;
  };
  const invalidate = (): void => {
    void reset();
  };
  // The account authority also announces profile refreshes, probe results and
  // uncertain writes. Reset only when the identity, credential generation,
  // session or offer actually changed: a reset stops the engine, reloads the
  // replicas, reopens the nudge stream and aborts previews and leased commits.
  // Requests stay fenced meanwhile: every Cloud call takes a fresh lease that
  // rechecks the generation and account (memory-sync-cloud.ts).
  let checking = Promise.resolve();
  const sameSession = (read: CloudAccountAuthorityRead): boolean => {
    if (read.kind !== 'ok' || read.sessionExpired) return false;
    if (
      !hasCloudAccountCredential(read.record) ||
      isGuestCloudAccount(read.record)
    )
      return false;
    const offered =
      Array.isArray(read.record.entry.capabilities) &&
      read.record.entry.capabilities.includes(MEMORY_SYNC_CAPABILITY);
    if (active)
      return (
        offered &&
        read.credentialGeneration === active.credentialGeneration &&
        read.record.accountId === active.engine.accountId
      );
    // Not offered before and still not offered: nothing to start.
    return availability === 'not_offered' && !offered;
  };
  const notice = (): void => {
    notices += 1;
    noticeChecks += 1;
    const version = epoch;
    const inspect = async (): Promise<void> => {
      if (!authority || !cloud || stopped || version !== epoch) return;
      // Without a device session, reset only when the no-device routing
      // decision (settled device-local vs fail-closed unsettled) changes.
      if (!device) {
        if (noDeviceRouting === null) {
          invalidate();
          return;
        }
        const read = await authority.read({ settleMutations: true });
        if (stopped || version !== epoch || device) return;
        if (noDeviceDecision(read) !== noDeviceRouting) invalidate();
        return;
      }
      if (!active && availability === 'signed_out') {
        // Nothing runs: a sign-in must start the engine.
        invalidate();
        return;
      }
      const read = await authority.read({ settleMutations: true });
      if (stopped || version !== epoch) return;
      // An unreadable authority is not a change; leases still fail closed.
      if (read.kind === 'unavailable') return;
      if (!sameSession(read)) invalidate();
    };
    checking = checking
      .then(inspect)
      .catch(() => {
        if (stopped || version !== epoch) return;
        if (!device && noDeviceRouting === 'unsettled') return;
        invalidate();
      })
      .then(() => {
        noticeChecks -= 1;
        if (noticeChecks > 0 || !refusedDuringCheck) return;
        refusedDuringCheck = false;
        if (!stopped) changed();
      });
  };
  const unsubscribe = authority?.onAccountChanged(notice);
  const unsubscribeInvalidation = authority?.onCustodyInvalidated?.(notice);
  const run = async <T>(
    accountId: string | null | undefined,
    work: () => Promise<T>,
  ): Promise<T> => {
    await checking;
    await pending.catch(() => {
      throw unavailable();
    });
    const session = active;
    if (
      stopped ||
      (accountId !== undefined &&
        accountId !== (active?.engine.accountId ?? null))
    )
      throw unavailable();
    const value = await runWithMemoryDataDir(dataRoot, () =>
      admitted.run(session, work),
    );
    if (active !== session || stopped) throw unavailable();
    return value;
  };
  const describe = (
    accountId: string,
    scope: MemoryScopeRef,
    workspaceId?: string,
  ): SyncReplica | null => {
    const dir = registry.dirFor(accountId, scope);
    if (!dir) return null;
    // A project may have been re-keyed by the Cloud without moving its local
    // folder. Keep the physical project ID separate from its current binding.
    const project =
      dirname(dir) === memoryReplicaProjectsDir(replicasRoot, accountId);
    return {
      scope,
      workspaceId,
      folderProjectId: project ? basename(dir) : undefined,
      retired:
        dirname(dir) === join(replicasRoot, accountId, '.retired')
          ? basename(dir)
          : null,
    };
  };
  const snapshot = async (): Promise<SyncSnapshot> => {
    const state = await controls.getMemorySyncState();
    if (enabling) throw unavailable();
    const accountId = active?.engine.accountId ?? null;
    const replicas: SyncReplica[] = [];
    if (accountId) {
      const user = describe(accountId, { kind: 'user' });
      if (user) replicas.push(user);
      for (const target of projects.targets(accountId)) {
        const item = describe(accountId, target.scope, target.workspaceId);
        if (item) replicas.push(item);
      }
    }
    return { state, accountId, replicas };
  };
  // Each replica's running synced consolidation, for the desktop's cancel.
  const consolidations = new Map<string, AbortController>();
  async function change(
    accountId: string,
    replica: SyncReplica,
    effect: SyncEffect,
    caller?: AbortSignal,
    admitted?: string,
  ): Promise<SyncChangeResult> {
    const session = active;
    const { scope, workspaceId } = replica;
    if (scope.kind === 'project') await refreshBindings();
    const dir = registry.dirFor(accountId, scope);
    if (admitted !== undefined && dir !== admitted)
      return { status: 'cancelled', reason: 'cancelled' };
    const current = (): boolean =>
      active === session &&
      registry.dirFor(accountId, scope) === dir &&
      (scope.kind === 'user'
        ? workspaceId === undefined
        : workspaceId !== undefined &&
          projects.workspaceFor(accountId, scope.projectId) === workspaceId);
    const location = describe(accountId, scope);
    if (
      !session ||
      !dir ||
      !current() ||
      location?.retired !== replica.retired ||
      location.folderProjectId !== replica.folderProjectId
    )
      throw unavailable();
    if (effect.kind === 'changed') hooks.noteChanged(dir);
    else if (effect.kind === 'usage')
      hooks.usageRecorded(dir, new Map(effect.counts), effect.usedAt);
    else if (effect.kind === 'cancel') consolidations.get(dir)?.abort();
    else if (effect.kind === 'consolidate') {
      // The desktop scheduler's admission ends the run before it commits.
      const run = new AbortController();
      consolidations.get(dir)?.abort();
      consolidations.set(dir, run);
      const release = (): void => {
        if (consolidations.get(dir) === run) consolidations.delete(dir);
      };
      const signal = AbortSignal.any(
        [session.abort.signal, run.signal, caller].filter(
          (s) => s !== undefined,
        ),
      );
      const target = workspaceId
        ? { scope: 'workspace' as const, workspaceId }
        : { scope: 'user' as const };
      return hooks
        .runSyncedConsolidation(
          dir,
          effect.reason,
          async (synced) => {
            const model = await memorySyncModel(owner, target, signal);
            if (!model || !current() || signal.aborted)
              return { status: 'cancelled', reason: 'cancelled' };
            return consolidateReplica(dir, synced, {
              ...model,
              shouldContinue: () => current() && !signal.aborted,
            });
          },
          signal,
        )
        .finally(release);
    } else {
      try {
        await underReplicaLock(dir, effect.lockId, current, async () => {
          if (effect.kind === 'queue')
            await hooks.queueNoteChange(dir, effect.change);
          else if (effect.kind === 'settle') await hooks.settleNoteChanges(dir);
          else await hooks.dropNoteChange(dir, effect.noteId);
        });
      } catch (error) {
        if (error instanceof LocalMemoryNoteUnsyncableError)
          return { status: error.reason };
        throw unavailable();
      }
    }
    return { status: 'ok' as const };
  }
  // The device-local tools and Explorer check the same registry as the
  // desktop projection, under the lock that serializes first enable.
  const canWriteDeviceLocal = (target: ExplorerMemoryTarget): boolean => {
    if (stopped || enabling) return false;
    if (target.scope === 'bot') return true;
    if (undecided()) return false;
    const id = active?.engine.accountId;
    if (!id) return true;
    if (target.scope === 'user') return !registry.dirFor(id, { kind: 'user' });
    return !projects
      .targets(id)
      .some(
        (entry) =>
          entry.workspaceId === target.workspaceId &&
          registry.dirFor(id, entry.scope) !== null,
      );
  };
  // CAN-9910 PR1: the replica a user or project scope resolves to for the
  // signed-in account, from the same registry and bindings the engine keeps.
  // The Explorer, snapshot list and restore and the scope watch write and
  // read it here; the write path rechecks the account under the scope lock.
  // Null only when the scope is this device's own folder (as
  // canWriteDeviceLocal says); while that is unsettled (stopping, a first
  // enable, a reconciliation in progress or failed, two replicas for one
  // project) it throws and nothing is served.
  const replicas: DaemonMemoryToolsReplicas & DaemonReplicaConsolidation = {
    resolveScope: (target) => {
      if (target.scope === 'bot') return null;
      if (stopped || enabling || undecided()) throw routingUnsettled();
      const id = active?.engine.accountId;
      if (!id) return null;
      const dirs = new Set<string>();
      if (target.scope === 'user') {
        const dir = registry.dirFor(id, { kind: 'user' });
        if (dir) dirs.add(dir);
      } else
        for (const entry of projects.targets(id)) {
          if (entry.workspaceId !== target.workspaceId) continue;
          const dir = registry.dirFor(id, entry.scope);
          if (dir) dirs.add(dir);
        }
      if (dirs.size > 1) throw routingUnsettled();
      const [dir] = dirs;
      return dir === undefined ? null : { dir, accountId: id };
    },
    onRoutingChanged: (listener) => {
      routingListeners.add(listener);
      return () => routingListeners.delete(listener);
    },
    replicaHooks: hooks,
    routingVersion: () => routingChanges + epoch,
    // Refuses after a sign-out or switch even before the notice's reset.
    confirmAccount: async (accountId) => {
      await checking;
      const seen = notices;
      const unsettled = (): boolean =>
        stopped || enabling > 0 || bindingReads > 0 || settledEpoch !== epoch;
      if (!authority || unsettled()) return false;
      if (active?.engine.accountId !== accountId) return false;
      const read = await authority
        .read({ settleMutations: true })
        .catch(() => null);
      const session = active;
      return (
        read !== null &&
        notices === seen &&
        !unsettled() &&
        session?.engine.accountId === accountId &&
        replicaSessionCurrent(read, {
          accountId,
          credentialGeneration: session.credentialGeneration,
        })
      );
    },
    // CAN-9910 PR2: a manual run takes the scheduled run's path, under the
    // replica's lease, and the desktop's cancel aborts it the same way. It
    // keeps the replica it was admitted to (`dir`, which names its account
    // and scope): one the active account no longer resolves to is cancelled.
    consolidate: async (target, dir, signal) => {
      const id = active?.engine.accountId;
      const workspaceId =
        target.scope === 'workspace' ? target.workspaceId : undefined;
      const scope =
        target.scope === 'user'
          ? ({ kind: 'user' } as const)
          : id &&
            projects
              .targets(id)
              .find((entry) => entry.workspaceId === workspaceId)?.scope;
      const replica = id && scope ? describe(id, scope, workspaceId) : null;
      if (!id || !scope || !replica || registry.dirFor(id, scope) !== dir)
        return { status: 'cancelled', reason: 'cancelled' };
      const effect = { kind: 'consolidate', reason: 'manual' } as const;
      const { status, ...rest } = await change(
        id,
        replica,
        effect,
        signal,
        dir,
      );
      if (
        status === 'ok' ||
        status === 'unavailable' ||
        status === 'too_large' ||
        status === 'empty' ||
        status === 'invalid'
      )
        throw unavailable();
      return { ...rest, status };
    },
  };
  const module: RuntimeModule = defineRuntimeModule({
    name: 'core.memory.sync',
    plane: 'core',
    services: [
      {
        name: 'core.memory.sync',
        plane: 'core',
        // Decide the routing before any desktop session opens one.
        start: (): void => {
          if (authority && cloud) invalidate();
        },
        stop: {
          3: async (): Promise<void> => {
            stopped = true;
            unsubscribe?.();
            unsubscribeInvalidation?.();
            listeners.clear();
            await reset();
          },
        },
      },
    ],
    definitions: {
      queries: CORE_MEMORY_SYNC_QUERY_DEFINITIONS,
      instructions: CORE_MEMORY_SYNC_INSTRUCTION_DEFINITIONS,
      streams: CORE_MEMORY_SYNC_STREAM_DEFINITIONS,
    },
    handlers: {
      queries: {
        'core.memory.sync.state.get': () => run(undefined, snapshot),
        'core.memory.sync.conflict.get': (p) =>
          run(p.accountId, () => controls.readMemorySyncConflict(p.path)),
        'core.memory.sync.history.list': (p) =>
          run(p.accountId, () => controls.listMemorySyncHistory(p.before)),
      },
      instructions: {
        'core.memory.sync.settings.update': (p) =>
          run(p.accountId, () => controls.updateMemorySyncSettings(p.patch)),
        'core.memory.sync.merge.preview': (p) =>
          run(p.accountId, () =>
            controls.previewMemorySyncMerge(p.workspaceId),
          ),
        'core.memory.sync.merge.apply': (p) =>
          run(p.accountId, () =>
            controls.applyMemorySyncMerge(p.previewId, p.workspaceId),
          ),
        'core.memory.sync.conflict.resolve': (p) =>
          run(p.accountId, () =>
            controls.settleMemorySyncConflict(p.path, p.action),
          ),
        'core.memory.sync.restore': (p) =>
          run(p.accountId, () =>
            controls.restoreMemorySyncRevision(p.revision),
          ),
        'core.memory.sync.cloud.delete': (p) =>
          run(p.accountId, () => controls.deleteMemorySyncFromCloud()),
        'core.memory.sync.project.set': (p) =>
          run(p.accountId, () =>
            controls.setMemorySyncProjectMemory(
              p.workspaceId,
              p.keepOnThisComputer,
            ),
          ),
        'core.memory.sync.replica.change': (p) =>
          run(p.accountId, () => change(p.accountId, p.replica, p.effect)),
        'core.memory.sync.refresh': (p) =>
          run(undefined, async () => {
            if (p.reason === 'bindings') {
              // Fence in-flight project sends before awaiting the index read.
              active?.engine.projectEligibilityChanged();
              await refreshBindings();
            }
            active?.engine.requestPull();
            return {};
          }),
      },
      streams: {
        'core.memory.sync.events': async (p, context, sink) => {
          if (stopped || context.signal.aborted) throw unavailable();
          if (
            device &&
            (device.deviceId !== p.device.deviceId ||
              device.installationGeneration !== p.device.installationGeneration)
          )
            throw unavailable();
          const detach = (): void => {
            if (!listeners.delete(listener) || listeners.size || stopped)
              return;
            device = undefined;
            void reset();
          };
          const listener = (event: Event): void => {
            if (sink.emit(event) === null) detach();
          };
          const initialize = !device;
          listeners.add(listener);
          try {
            if (initialize) {
              device = {
                ...p.device,
                sessionNonce: randomUUID(),
                label: (hostname().trim() || 'Desktop').slice(
                  0,
                  MEMORY_SYNC_LIMITS.deviceLabelMaxChars,
                ),
                platform: hostOperatingSystem() ?? 'linux',
              };
              await reset();
            } else await pending;
            if (stopped || context.signal.aborted) throw unavailable();
            return detach;
          } catch {
            detach();
            throw unavailable();
          }
        },
      },
    },
  });
  return { ...module, canWriteDeviceLocal, replicas };
}
