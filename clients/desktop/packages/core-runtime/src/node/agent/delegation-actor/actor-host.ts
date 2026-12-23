/**
 * CAN-9909 B2b: the portable delegation broker actor host. It holds one
 * `AgentDelegationBroker` per worktree scope, with that scope's lifetime
 * owner and generation-store policy (B2a, `./actor-policy`, shared with
 * Electron main's actor). The core daemon composes it over its own data root
 * and chat repository. An actor's broker keeps admission closed, refusing
 * every route and authorization, until the host attaches its child runs
 * (`childRuns`, B4); parent tools (B5) are not wired yet. Its startup stream
 * repair step (S4 R1) repairs a scope
 * that has no actor with a repair-only broker; an actor build waits for it.
 */
import { join } from 'node:path';
import type { AgentDelegationResult } from '@canopy/protocol/delegation';
import {
  AgentDelegationBroker,
  type AgentDelegationBrokerOptions,
  type DelegationLifetimePolicy,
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
  /** The worktree's working directory: the broker's default child cwd. */
  readonly cwd: string;
}

/** A scope's ids, all that storage and transcript lookups take. */
export type DelegationScopeKey = Pick<
  DelegationActorScope,
  'projectId' | 'worktreeId'
>;

export interface DelegationActor {
  readonly scope: DelegationActorScope;
  readonly directory: string;
  readonly broker: AgentDelegationBroker;
  readonly lifetime: ManagedDelegationLifetimeOwner;
  /** Releases this actor's hold on the delegation host ports. */
  readonly releasePorts: () => void;
}

export type DelegationActorUnavailableReason =
  | 'host_closed'
  | 'scope_closing'
  | 'scope_refused'
  | 'transcript_unavailable';

/** An actor the host will not build or hand out; retry after the cause clears. */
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

/** The runner and route types a host's child runs are written against (B4). */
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

/**
 * CAN-9909 B4: how a host's actors admit and run delegated children: its
 * runner registrations and the admission fence, route resolution and
 * authorization they decide by. Absent keeps every actor's admission closed.
 */
export interface DelegationActorChildRuns {
  readonly runners: readonly AgentRunnerRegistration[];
  readonly admissionOpen: () => boolean;
  readonly resolveRoute: AgentDelegationBrokerOptions['resolveRoute'];
  readonly authorize: AgentDelegationBrokerOptions['authorize'];
}

export interface DelegationActorHostOptions {
  /**
   * The host's child runs, read at admission time so a host can attach them
   * after its actors are composed (B4). Undefined keeps admission closed.
   */
  readonly childRuns?: () => DelegationActorChildRuns | undefined;
  /** Scopes this host never touches storage for (ids are always validated). */
  readonly refuseScope?: (scope: DelegationScopeKey) => boolean;
  /** The scope's `delegation` directory; its runs live under `runs/`. */
  readonly directory: (scope: DelegationScopeKey) => string;
  /** The scope's transcript port; undefined when this host may not write transcripts. */
  readonly transcriptPort: (
    scope: DelegationScopeKey,
  ) => DelegationTranscriptPort | undefined;
  readonly generationStoreReadiness: Parameters<
    typeof createDelegationGenerationStore
  >[0];
  readonly lifetime: ManagedDelegationLifetimeService;
  /**
   * The delegation host ports each actor holds from before its first storage
   * read (the lifetime baseline) until it closes. Different ports already
   * installed refuse the build (`DelegationHostPortsConflictError`).
   */
  readonly hostPorts: DelegationHostPorts;
  /** The configured lifetime limit, read when an actor is built. */
  readonly lifetimeSetting?: () => Promise<number | undefined>;
  /**
   * The ownership rows deciding the actor's record writes (default: the
   * compiled rows). While `delegation_records` does not name the daemon,
   * the build refuses before any storage is made.
   */
  readonly ownership?: readonly StorageOwnershipRow[];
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

/** One broker actor per scope directory, built once and closed with its scope or the host. */
export class DelegationActorHost {
  private readonly actors = new Map<string, Promise<DelegationActor>>();
  /** In-flight scope closes; each fences its scope until its teardown settles. */
  private readonly closing = new Map<string, Promise<void>>();
  /** In-flight startup stream repairs; an actor build waits for its scope's. */
  private readonly repairs = new Map<
    string,
    Promise<StartupStreamRepairScopeResult>
  >();
  /** Held scope closes: a scope's hold fences actors and repairs; a chat's, repairs. */
  private readonly holds = new Map<string, number>();
  private readonly chatHolds = new Map<string, number>();
  private closed: Promise<void> | undefined;

  constructor(private readonly options: DelegationActorHostOptions) {}

  isScopeClosing(directory: string): boolean {
    return (
      this.closed !== undefined ||
      this.closing.has(directory) ||
      this.holds.has(directory)
    );
  }

  /** The scope's actor, built on first use; concurrent callers share one build. */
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
    const pending = repairing
      ? repairing.then(() => {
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

  /**
   * CAN-9909: the scope's actor, built or still building, for a control that
   * must never build one. Undefined when the scope has none or its build
   * failed; `'closing'` while a close is tearing it down.
   */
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
    // A close that began while the build settled owns the actor now.
    return this.isScopeClosing(directory) ? 'closing' : actor;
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
    // Only the row's writer builds an actor: before anything, the lifetime
    // baseline directory included, is made.
    runs.assertWritable();
    const service = this.options.lifetime;
    const initialSetting = await this.options.lifetimeSetting?.();
    // Before either store is built and the lifetime owner's first baseline
    // read: storage refuses without them. A conflicting install throws here.
    const releasePorts = installDelegationHostPorts(this.options.hostPorts);
    let lifetime: ManagedDelegationLifetimeOwner | undefined;
    let broker: AgentDelegationBroker | undefined;
    const registry = new AgentRunnerRegistry();
    let attached: DelegationActorChildRuns | undefined;
    // B4: read at admission time. The first attachment this actor sees
    // registers its runners; a later, different one keeps it closed.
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
        // B4-0: messages too, after their replays.
        admissionGatesMessages: true,
        // B4: closed until the host attaches its child runs, and while the
        // scope closes.
        admissionOpen: (): boolean =>
          !this.isScopeClosing(directory) &&
          children()?.admissionOpen() === true,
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
      });
      await broker.initialize();
      // A close that began during the build owns this actor's teardown too.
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

  /**
   * Electron main's `repairStartupStreamScope` for a scope with no actor:
   * skipped while closing, with an actor or repair, or without a transcript
   * port; a scope gone since discovery fails, so the pass keeps its checkpoint.
   */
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
      // Only the row's writer repairs, before any read.
      storage.assertWritable();
      releasePorts = installDelegationHostPorts(this.options.hostPorts);
      if (!(await scope.revalidateScope())) return failed;
      const broker = new AgentDelegationBroker({
        repairOnly: true,
        storage,
        transcriptPort,
        // Storage and provider errors can hold private paths or chat content.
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

  /**
   * Holds the scope closed until the returned release runs: no actor builds
   * and no startup repair starts meanwhile. The hold resolves once the scope's
   * in-flight repair and actor teardown settle. A chat's hold keeps the actor
   * and only fences repairs. Invalid ids hold nothing.
   */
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

  /** Closes the scope's actor, then lifts the fence so `actor()` builds afresh. */
  async closeScope(scope: DelegationScopeKey): Promise<void> {
    (await this.holdScope(scope))();
  }

  /**
   * CAN-9909 B5a: retires every live actor's runs authorized by `harnessId`
   * (their subtrees too), as Electron main's `revokeManagedDelegations` does
   * on a sign-out, account change or policy change. An actor still building
   * is revoked once built; a failed build has no runs. Raises the first
   * failure after every actor was tried.
   */
  revokeHarness(harnessId: string): Promise<void> {
    return settleAll(
      Array.from(this.actors.values(), async (pending) => {
        const actor = await pending.catch(() => undefined);
        await actor?.broker.revokeHarness(harnessId);
      }),
    );
  }

  /** Closes every actor and waits for repairs; repeat calls share one close. */
  close(): Promise<void> {
    this.closed ??= settleAll([
      ...Array.from(
        new Set([...this.actors.keys(), ...this.closing.keys()]),
        (directory) => this.fence(directory),
      ),
      ...Array.from(this.repairs.values(), (repair) => repair.then(() => {})),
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
    // A repair sees the fence at its next check; the close waits for it.
    await this.repairs.get(directory);
    const pending = this.actors.get(directory);
    if (!pending) return;
    try {
      // A build in flight sees the fence and tears itself down.
      const actor = await pending.catch(() => undefined);
      if (actor) await closeDelegationActor(actor);
    } finally {
      if (this.actors.get(directory) === pending) this.actors.delete(directory);
    }
  }
}

/** Waits for every close, then raises the first failure. */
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
