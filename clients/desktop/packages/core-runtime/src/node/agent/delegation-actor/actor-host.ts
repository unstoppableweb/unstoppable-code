import { join } from 'node:path';
import type { AgentDelegationResult } from '@canopy/protocol/delegation';
import { normalizeManagedDelegationMaxDepth } from '@canopy/protocol/delegation/discovery';
import {
  AgentDelegationBroker,
  DELEGATION_APPLY_RESPONSE_WAIT_MS,
  type AgentDelegationBrokerOptions,
  type DelegationApplyJournal,
  type DelegationLifetimePolicy,
  type DelegationWorkspaceHooks,
  type StoredDelegation,
} from '../../chat/delegation/broker';
import {
  installDelegationHostPorts,
  type DelegationHostPorts,
} from '../../chat/delegation/delegation-host-ports';
import {
  AgentRunnerRegistry,
  type AgentRunnerRegistration,
} from '../../chat/delegation/runner-registry';
import { FileDelegationStorage } from '../../chat/delegation/storage';
import type { DelegationTranscriptPort } from '../../chat/delegation/transcript-port';
import type { DelegationParentContext } from '../../chat/delegation/types';
import type { StorageOwnershipRow } from '../../../storage';
import { isValidId } from '../../identifiers';
import type {
  StartupStreamRepairScope,
  StartupStreamRepairScopeResult,
} from '../delegation-repair/startup-stream-repair';
import { shouldAuditTerminalStreamRecord } from '../delegation-repair/startup-stream-repair-checkpoint';
import {
  createDelegationGenerationStore,
  type ManagedDelegationLifetimeOwner,
  type ManagedDelegationLifetimeService,
} from './actor-policy';
import { GuardedDelegationStorage } from './run-storage';

export interface DelegationActorScope {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly cwd: string;
}

export type DelegationScopeKey = Pick<
  DelegationActorScope,
  'projectId' | 'worktreeId'
>;

export interface DelegationActor {
  readonly scope: DelegationActorScope;
  readonly directory: string;
  readonly broker: AgentDelegationBroker;
  readonly lifetime: ManagedDelegationLifetimeOwner;
  readonly releasePorts: () => void;
}

export type DelegationActorUnavailableReason =
  | 'host_closed'
  | 'scope_closing'
  | 'scope_refused'
  | 'transcript_unavailable';

export class DelegationActorUnavailableError extends Error {
  constructor(readonly reason: DelegationActorUnavailableReason) {
    super(
      reason === 'transcript_unavailable'
        ? 'Delegation transcripts are not served by this host, so no delegation broker was started.'
        : reason === 'scope_refused'
          ? 'This host does not run delegation for that scope.'
          : reason === 'host_closed'
            ? 'The delegation host has closed, so no delegation broker was started.'
            : 'The delegation scope is closing, so no delegation broker was started.',
    );
    this.name = 'DelegationActorUnavailableError';
  }
}

export type {
  AgentRunnerAdapter,
  AgentRunRequest,
  DelegatedEventSink,
  DelegationParentContext,
  DelegationStopReceipt,
  NativeRunHandle,
  ResolvedAgentRouteSnapshot,
  ResolvedDelegationRoute,
  RunnerAvailability,
} from '../../chat/delegation/types';

export interface DelegationActorWorkspaces {
  create(input: {
    readonly source: string;
    readonly directory: string;
    readonly signal: AbortSignal;
    readonly retain: (
      workspace:
        | {
            readonly cwd: string;
            readonly revision: string;
            readonly ready: boolean;
          }
        | undefined,
    ) => Promise<void>;
  }): Promise<{ readonly cwd: string; readonly revision: string }>;
  reconcile(input: {
    readonly source: string;
    readonly directory: string;
    readonly retained: string;
    readonly revision: string;
    readonly hurried: () => boolean;
  }): Promise<void>;
  rollback(input: {
    readonly journal: DelegationApplyJournal;
    readonly directory: string;
    readonly delegationId: string;
  }): ReturnType<
    NonNullable<AgentDelegationBrokerOptions['rollbackWorkspaceApply']>
  >;
}

export interface DelegationWorkspaceCommand {
  readonly parent: DelegationParentContext;
  readonly record: StoredDelegation;
  readonly operation: 'apply' | 'discard';
  readonly directory: string;
  readonly cwd: string;
  readonly signal: AbortSignal;
  readonly hooks: DelegationWorkspaceHooks;
}

export interface DelegationActorChildRuns {
  readonly parentCwd?: (parent: DelegationParentContext) => string | undefined;
  readonly maxDepth?: (parent: DelegationParentContext) => number | undefined;
  readonly manageWorkspace?: (
    command: DelegationWorkspaceCommand,
  ) => Promise<void>;
  readonly runners: readonly AgentRunnerRegistration[];
  readonly admissionOpen: () => boolean;
  readonly preflight?: AgentDelegationBrokerOptions['preflight'];
  readonly resolveRoute: AgentDelegationBrokerOptions['resolveRoute'];
  readonly authorize: AgentDelegationBrokerOptions['authorize'];
  readonly checkContinuation?: AgentDelegationBrokerOptions['checkContinuation'];
  readonly onAdmitted?: AgentDelegationBrokerOptions['onAdmitted'];
  readonly deliverUpward?: AgentDelegationBrokerOptions['deliverUpward'];
}

export interface DelegationSessionEnd {
  readonly parent: DelegationParentContext;
  readonly delegationId: string;
  readonly parentDelegationId?: string;
  readonly runGeneration: number;
  readonly settledAt: number;
}

export interface DelegationActorHostOptions {
  readonly childRuns?: () => DelegationActorChildRuns | undefined;
  readonly refuseScope?: (scope: DelegationScopeKey) => boolean;
  readonly directory: (scope: DelegationScopeKey) => string;
  readonly transcriptPort: (
    scope: DelegationScopeKey,
  ) => DelegationTranscriptPort | undefined;
  readonly generationStoreReadiness: Parameters<
    typeof createDelegationGenerationStore
  >[0];
  readonly lifetime: ManagedDelegationLifetimeService;
  readonly hostPorts: DelegationHostPorts;
  readonly lifetimeSetting?: () => Promise<number | undefined>;
  readonly ownership?: readonly StorageOwnershipRow[];
  readonly onSettled?: (end: DelegationSessionEnd) => void;
  readonly workspaces?: DelegationActorWorkspaces;
}

function refused(): Promise<AgentDelegationResult<never>> {
  return Promise.resolve({
    ok: false,
    error: {
      code: 'route_unavailable',
      message: 'Delegation launches are not available from this host yet.',
      retryable: false,
    },
  });
}

export class DelegationActorHost {
  private readonly actors = new Map<string, Promise<DelegationActor>>();
  private readonly closing = new Map<string, Promise<void>>();
  private readonly repairs = new Map<
    string,
    Promise<StartupStreamRepairScopeResult>
  >();
  private readonly idleWork = new Map<string, Promise<void>>();
  private readonly holds = new Map<string, number>();
  private readonly chatHolds = new Map<string, number>();
  private closed: Promise<void> | undefined;
  private actorGate: (() => Promise<unknown>) | undefined;

  constructor(private readonly options: DelegationActorHostOptions) {}

  gateActors(gate: () => Promise<unknown>): () => void {
    this.actorGate = gate;
    return (): void => {
      if (this.actorGate === gate) this.actorGate = undefined;
    };
  }

  hasActors(): boolean {
    return this.actors.size > 0;
  }

  isScopeClosing(directory: string): boolean {
    return (
      this.closed !== undefined ||
      this.closing.has(directory) ||
      this.holds.has(directory)
    );
  }

  actor(scope: DelegationActorScope): Promise<DelegationActor> {
    if (this.closed !== undefined)
      return Promise.reject(new DelegationActorUnavailableError('host_closed'));
    if (
      !isValidId(scope.projectId) ||
      !isValidId(scope.worktreeId) ||
      this.options.refuseScope?.(scope)
    )
      return Promise.reject(
        new DelegationActorUnavailableError('scope_refused'),
      );
    const directory = this.options.directory(scope);
    if (this.closing.has(directory) || this.holds.has(directory))
      return Promise.reject(
        new DelegationActorUnavailableError('scope_closing'),
      );
    const prior = this.actors.get(directory);
    if (prior) return prior;
    const repairing = this.repairs.get(directory);
    const idleWork = this.idleWork.get(directory);
    const pending =
      repairing || idleWork
        ? Promise.all([repairing, idleWork]).then(() => {
            if (this.isScopeClosing(directory))
              throw new DelegationActorUnavailableError('scope_closing');
            return this.build(scope, directory);
          })
        : this.build(scope, directory);
    this.actors.set(directory, pending);
    pending.catch(() => {
      if (this.actors.get(directory) === pending) this.actors.delete(directory);
    });
    return pending;
  }

  async existingActor(
    scope: DelegationScopeKey,
  ): Promise<DelegationActor | 'closing' | undefined> {
    if (!isValidId(scope.projectId) || !isValidId(scope.worktreeId))
      return undefined;
    const directory = this.options.directory(scope);
    const pending = this.actors.get(directory);
    if (!pending) return undefined;
    if (this.isScopeClosing(directory)) return 'closing';
    const actor = await pending.catch(() => undefined);
    return this.isScopeClosing(directory) ? 'closing' : actor;
  }

  whileIdle<Result>(
    scope: DelegationScopeKey,
    work: (runs: FileDelegationStorage) => Promise<Result>,
  ): Promise<{ readonly result: Result } | undefined> {
    if (
      !isValidId(scope.projectId) ||
      !isValidId(scope.worktreeId) ||
      this.options.refuseScope?.(scope)
    )
      return Promise.reject(
        new DelegationActorUnavailableError('scope_refused'),
      );
    const directory = this.options.directory(scope);
    if (this.isScopeClosing(directory))
      return Promise.reject(
        new DelegationActorUnavailableError(
          this.closed === undefined ? 'scope_closing' : 'host_closed',
        ),
      );
    if (this.actors.has(directory)) return Promise.resolve(undefined);
    const prior = this.idleWork.get(directory) ?? Promise.resolve();
    const run = prior.then(async () => {
      const releasePorts = installDelegationHostPorts(this.options.hostPorts);
      try {
        const runs = new FileDelegationStorage(join(directory, 'runs'));
        return { result: await work(runs) };
      } finally {
        releasePorts();
      }
    });
    const settled = run
      .then(
        () => undefined,
        () => undefined,
      )
      .then(() => {
        if (this.idleWork.get(directory) === settled)
          this.idleWork.delete(directory);
      });
    this.idleWork.set(directory, settled);
    return run;
  }

  private settled(
    broker: () => AgentDelegationBroker | undefined,
  ): AgentDelegationBrokerOptions['onSettled'] {
    const { onSettled } = this.options;
    if (!onSettled) return undefined;
    return (
      parent,
      delegationId,
      { runGeneration, settledAt },
    ): Promise<void> => {
      const parentDelegationId =
        broker()?.delegationLineage(delegationId)?.parentDelegationId;
      onSettled({
        parent,
        delegationId,
        ...(parentDelegationId && { parentDelegationId }),
        runGeneration,
        settledAt,
      });
      return Promise.resolve();
    };
  }

  private workspaces(
    directory: string,
    broker: () => AgentDelegationBroker,
    children: () => DelegationActorChildRuns | undefined,
  ): Pick<
    AgentDelegationBrokerOptions,
    | 'prepareWorkspace'
    | 'reconcileWorkspaceJournal'
    | 'rollbackWorkspaceApply'
    | 'manageWorkspace'
    | 'applyResponseWaitMs'
  > {
    const { workspaces } = this.options;
    if (!workspaces) return {};
    const checkout = (delegationId: string): string =>
      join(directory, 'worktrees', delegationId);
    return {
      applyResponseWaitMs: DELEGATION_APPLY_RESPONSE_WAIT_MS,
      prepareWorkspace: async (parent, _task, id, signal, retain) => {
        const baseCwd = broker().parentCwd(parent);
        const workspace = await workspaces.create({
          source: baseCwd,
          directory: checkout(id),
          signal,
          retain: (journal) => retain(journal && { ...journal, baseCwd }),
        });
        return { ...workspace, baseCwd };
      },
      reconcileWorkspaceJournal: async (record): Promise<void> => {
        if (!record.executionCwd || !record.isolationRevision)
          throw new Error('Incomplete isolated workspace journal is invalid.');
        await workspaces.reconcile({
          source: record.isolationBaseCwd ?? broker().parentCwd(record.parent),
          directory: checkout(record.state.delegationId),
          retained: record.executionCwd,
          revision: record.isolationRevision,
          hurried: () => this.isScopeClosing(directory),
        });
      },
      rollbackWorkspaceApply: (record, journal) =>
        workspaces.rollback({
          journal,
          directory,
          delegationId: record.state.delegationId,
        }),
      manageWorkspace: async (
        parent,
        record,
        operation,
        signal,
        hooks,
      ): Promise<void> => {
        const manage = children()?.manageWorkspace;
        if (!manage)
          throw new Error('Isolated workspace ownership is unavailable');
        await manage({
          parent,
          record,
          operation,
          directory,
          cwd: record.isolationBaseCwd ?? broker().parentCwd(record.parent),
          signal,
          hooks,
        });
      },
    };
  }

  private async build(
    scope: DelegationActorScope,
    directory: string,
  ): Promise<DelegationActor> {
    const transcriptPort = this.options.transcriptPort(scope);
    if (!transcriptPort)
      throw new DelegationActorUnavailableError('transcript_unavailable');
    const runs = new GuardedDelegationStorage(
      join(directory, 'runs'),
      'daemon',
      {},
      this.options.ownership,
    );
    runs.assertWritable();
    await this.actorGate?.();
    const service = this.options.lifetime;
    const initialSetting = await this.options.lifetimeSetting?.();
    const releasePorts = installDelegationHostPorts(this.options.hostPorts);
    let lifetime: ManagedDelegationLifetimeOwner | undefined;
    let broker: AgentDelegationBroker | undefined;
    const running = (): AgentDelegationBroker => {
      if (!broker) throw new Error('The delegation broker has not started.');
      return broker;
    };
    const registry = new AgentRunnerRegistry();
    let attached: DelegationActorChildRuns | undefined;
    const children = (): DelegationActorChildRuns | undefined => {
      const current = this.options.childRuns?.();
      if (!current) return undefined;
      if (!attached) {
        for (const runner of current.runners) registry.register(runner);
        attached = current;
      }
      return attached === current ? current : undefined;
    };
    try {
      const owner = service.createOwner({
        storage: new FileDelegationStorage(directory),
        retained: () => broker?.retainedCount() ?? 0,
        active: () => !this.isScopeClosing(directory),
        ...(initialSetting === undefined ? {} : { initialSetting }),
      });
      lifetime = owner;
      await owner.initialize();
      broker = new AgentDelegationBroker({
        asyncAdmission: true,
        storage: runs,
        registry,
        cwd: scope.cwd,
        resolveCwd: (parent): string | undefined =>
          children()?.parentCwd?.(parent),
        maxDepthForParent: (parent): number =>
          normalizeManagedDelegationMaxDepth(children()?.maxDepth?.(parent)),
        ...this.workspaces(directory, running, children),
        transcriptPort,
        generationStore: createDelegationGenerationStore(
          this.options.generationStoreReadiness,
        ),
        lifetimePolicy: (): DelegationLifetimePolicy => {
          const policy = owner.policy();
          return policy.kind === 'available'
            ? { ...policy, cap: service.cap }
            : policy;
        },
        admissionGatesMessages: true,
        admissionOpen: (): boolean =>
          !this.isScopeClosing(directory) &&
          children()?.admissionOpen() === true,
        preflight: (...asked): Promise<AgentDelegationResult<void>> =>
          children()?.preflight?.(...asked) ??
          Promise.resolve({ ok: true, value: undefined }),
        resolveRoute: (
          parent,
          task,
          signal,
          retainedRoute,
        ): ReturnType<DelegationActorChildRuns['resolveRoute']> => {
          const current = children();
          return current
            ? current.resolveRoute(parent, task, signal, retainedRoute)
            : refused();
        },
        authorize: (
          parent,
          route,
          signal,
        ): ReturnType<DelegationActorChildRuns['authorize']> => {
          const current = children();
          return current ? current.authorize(parent, route, signal) : refused();
        },
        checkContinuation: (
          parent,
          target,
        ): Promise<AgentDelegationResult<void>> => {
          const current = children();
          if (!current) return refused();
          return (
            current.checkContinuation?.(parent, target) ??
            Promise.resolve({ ok: true, value: undefined })
          );
        },
        onAdmitted: (...admitted): Promise<void> =>
          children()?.onAdmitted?.(...admitted) ?? Promise.resolve(),
        steersLiveParentsOnly: true,
        deliverUpward: (
          parent,
          source,
          message,
          attemptId,
        ): ReturnType<NonNullable<DelegationActorChildRuns['deliverUpward']>> =>
          children()?.deliverUpward?.(parent, source, message, attemptId) ??
          Promise.resolve({
            kind: 'rejected',
            attemptId,
            reason: 'The direct parent session is unavailable',
          }),
        onSettled: this.settled(() => broker),
      });
      await broker.initialize();
      if (this.isScopeClosing(directory))
        throw new DelegationActorUnavailableError(
          this.closed === undefined ? 'scope_closing' : 'host_closed',
        );
      return { scope, directory, broker, lifetime: owner, releasePorts };
    } catch (error) {
      await closeDelegationActor({ broker, lifetime, releasePorts });
      throw error;
    }
  }

  repairStartupScope(
    scope: StartupStreamRepairScope,
    cutoff: number | undefined,
  ): Promise<StartupStreamRepairScopeResult> {
    const skipped = { repaired: 0, failed: 0, skipped: true };
    if (
      !isValidId(scope.projectId) ||
      !isValidId(scope.worktreeId) ||
      this.options.refuseScope?.(scope)
    )
      return Promise.resolve(skipped);
    const directory = this.options.directory(scope);
    const transcriptPort = this.options.transcriptPort(scope);
    if (
      this.isScopeClosing(directory) ||
      this.chatHolds.has(directory) ||
      this.actors.has(directory) ||
      this.repairs.has(directory) ||
      !transcriptPort
    )
      return Promise.resolve(skipped);
    const repair = this.repair(scope, directory, transcriptPort, cutoff);
    this.repairs.set(directory, repair);
    return repair.finally(() => {
      this.repairs.delete(directory);
    });
  }

  private async repair(
    scope: StartupStreamRepairScope,
    directory: string,
    transcriptPort: DelegationTranscriptPort,
    cutoff: number | undefined,
  ): Promise<StartupStreamRepairScopeResult> {
    const failed = { repaired: 0, failed: 1, skipped: false };
    const runsDirectory = join(directory, 'runs');
    if (
      scope.runsDirectory !== undefined &&
      scope.runsDirectory !== runsDirectory
    )
      return failed;
    let releasePorts = (): void => undefined;
    try {
      const storage = new GuardedDelegationStorage(
        runsDirectory,
        'daemon',
        {
          create: false,
          guardReplace: true,
          ...(scope.expectedRunsDirectory && {
            expectedDirectory: scope.expectedRunsDirectory,
          }),
        },
        this.options.ownership,
      );
      storage.assertWritable();
      releasePorts = installDelegationHostPorts(this.options.hostPorts);
      if (!(await scope.revalidateScope())) return failed;
      const broker: AgentDelegationBroker = new AgentDelegationBroker({
        repairOnly: true,
        storage,
        transcriptPort,
        onSettled: this.settled(() => broker),
        onError: (): void => undefined,
      });
      const result = await broker.repairStreams({
        revalidateScope: async (): Promise<boolean> =>
          !this.isScopeClosing(directory) && (await scope.revalidateScope()),
        shouldAuditTerminal: (record): Promise<boolean> =>
          shouldAuditTerminalStreamRecord(record, runsDirectory, cutoff),
      });
      return { ...result, skipped: false };
    } catch {
      return failed;
    } finally {
      releasePorts();
    }
  }

  async holdScope(
    scope: DelegationScopeKey,
    chat = false,
  ): Promise<() => void> {
    if (!isValidId(scope.projectId) || !isValidId(scope.worktreeId))
      return () => undefined;
    const directory = this.options.directory(scope);
    const holds = chat ? this.chatHolds : this.holds;
    holds.set(directory, (holds.get(directory) ?? 0) + 1);
    let held = true;
    const release = (): void => {
      if (!held) return;
      held = false;
      const next = (holds.get(directory) ?? 1) - 1;
      if (next > 0) holds.set(directory, next);
      else holds.delete(directory);
    };
    try {
      await (chat ? this.repairs.get(directory) : this.fence(directory));
    } catch (error) {
      release();
      throw error;
    }
    return release;
  }

  async closeScope(scope: DelegationScopeKey): Promise<void> {
    (await this.holdScope(scope))();
  }

  revokeHarness(harnessId: string): Promise<void> {
    return settleAll(
      Array.from(this.actors.values(), async (pending) => {
        const actor = await pending.catch(() => undefined);
        await actor?.broker.revokeHarness(harnessId);
      }),
    );
  }

  close(): Promise<void> {
    this.closed ??= settleAll([
      ...Array.from(
        new Set([...this.actors.keys(), ...this.closing.keys()]),
        (directory) => this.fence(directory),
      ),
      ...Array.from(this.repairs.values(), (repair) => repair.then(() => {})),
      ...this.idleWork.values(),
    ]);
    return this.closed;
  }

  private fence(directory: string): Promise<void> {
    const inFlight = this.closing.get(directory);
    if (inFlight) return inFlight;
    const closing = this.release(directory).finally(() => {
      this.closing.delete(directory);
    });
    this.closing.set(directory, closing);
    return closing;
  }

  private async release(directory: string): Promise<void> {
    await this.repairs.get(directory);
    await this.idleWork.get(directory);
    const pending = this.actors.get(directory);
    if (!pending) return;
    try {
      const actor = await pending.catch(() => undefined);
      if (actor) await closeDelegationActor(actor);
    } finally {
      if (this.actors.get(directory) === pending) this.actors.delete(directory);
    }
  }
}

async function settleAll(work: readonly Promise<void>[]): Promise<void> {
  const failed = (await Promise.allSettled(work)).find(
    (outcome) => outcome.status === 'rejected',
  );
  if (failed) throw failed.reason;
}

async function closeDelegationActor(actor: {
  readonly broker?: AgentDelegationBroker;
  readonly lifetime?: ManagedDelegationLifetimeOwner;
  readonly releasePorts: () => void;
}): Promise<void> {
  try {
    await actor.lifetime?.close();
  } finally {
    try {
      await actor.broker?.close();
    } finally {
      actor.releasePorts();
    }
  }
}
