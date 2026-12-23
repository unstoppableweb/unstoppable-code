import {
  CANOPY_DAEMON_EXIT_ENDPOINT_REPAIR_REQUIRED,
  canopyDataFolderEvidenceFromExitCode,
} from '@canopy/core-transport';
import { CANOPY_CLIENT_PROTOCOL_VERSIONS, CanopyClientError } from '../errors';
import { toCanopyInitializeError } from '../handshake';
import type {
  CanopyRuntimeDescriptor,
  CanopyRuntimeDescriptorSource,
} from './daemon-ports';
import {
  canopyDaemonRefusalError,
  canopyEndpointRepairRequiredError,
  canopyLaunchDetails,
  canopyLaunchStepDetails,
} from './daemon-refusal';
import { classifyCanopyDescriptor } from './descriptor';
import {
  canopyConnectError,
  validateCanopyTimeout,
  type CanopyClientEndpoint,
} from './endpoint';
import { Deadline, fixed, ignore, typed } from './launch-deadline';
import type {
  CanopyDaemonSupervisor,
  CanopySpawnedDaemon,
  CanopyStartupClaimAcquisition,
  CanopyStartupClaimHandle,
  CanopyStartupClaimPort,
} from './launcher-ports';

export interface CanopyDaemonLaunchOptions<T> {
  readonly dataRoot: string;
  /** 64 lowercase hex characters, echoed by the transport handshake. */
  readonly dataRootHash: string;
  readonly runtimeMode: string;
  readonly daemon: {
    readonly executable: string;
    /** May not set `--data-root` or `--runtime-mode`; the launcher appends both. */
    readonly args?: readonly string[];
    /** Trusted host requests fd 3; never a daemon argument supplied by a peer. */
    readonly migrationChannel?: boolean;
    /** Trusted host only: a spawned daemon opens the W5 host (`--w5-host v1`). */
    readonly w5Host?: boolean;
  };
  /**
   * Runs once, only when this launch is about to spawn: after it holds the
   * startup claim, which the child then adopts, and before `spawnDaemon`. Its
   * own budget replaces the launch deadline meanwhile; caller abort still
   * applies. A failure spawns nothing and releases the claim once `run`
   * settles. Windows refuses it until the W5 pre-spawn step ships there
   * (L7a), even with a startup claim.
   */
  readonly beforeSpawn?: CanopyDaemonBeforeSpawn;
  readonly ports: {
    readonly descriptor: CanopyRuntimeDescriptorSource;
    readonly supervisor: CanopyDaemonSupervisor;
    /**
     * Required off Windows. A Windows host without one falls back to the
     * in-process spawn lease (CAN-10258), which never spans processes.
     */
    readonly claim?: CanopyStartupClaimPort;
  };
  /** Connects and initializes; `unavailable` means not ready yet and is retried. */
  readonly attach: (
    endpoint: CanopyClientEndpoint,
    setup: { readonly timeoutMs: number; readonly signal: AbortSignal },
  ) => Promise<T>;
  /** Closes a value `attach` produced after the launch already failed. */
  readonly dispose: (value: T) => void | PromiseLike<void>;
  /** Gets a redacted release failure that left the client or earlier error primary; throws are ignored. */
  readonly onClaimReleaseError?: (error: CanopyClientError) => void;
  /**
   * The budget before a spawn, then again from the spawn on, so pre-spawn
   * work never eats the child's startup time (CAN-9855); defaults to 30000
   * ms. A launch spends at most twice this, plus any `beforeSpawn` budget.
   */
  readonly timeoutMs?: number;
  /**
   * Called once this launch spawned its child, after the budget restarts.
   * Never called for an adopted child. Throws are ignored.
   */
  readonly onSpawn?: () => void;
  /** Fixed re-probe interval; defaults to 100 ms. */
  readonly probeIntervalMs?: number;
  /** Bounds each cleanup that outlives a failed launch; defaults to 5000 ms. */
  readonly cleanupTimeoutMs?: number;
  readonly protocolVersions?: readonly number[];
  readonly secureStorageLayout?: string;
  readonly platform?: NodeJS.Platform;
  readonly signal?: AbortSignal;
}

export interface CanopyDaemonBeforeSpawn {
  /** Integer from 1 to the timer maximum; expiry fails the launch `deadline_exceeded`. */
  readonly timeoutMs: number;
  readonly run: (
    signal: AbortSignal,
    protection: {
      /** Trusted host capability for pre-spawn recovery, never discovery authority. */
      readonly claimHandle: CanopyStartupClaimHandle;
      /** Only the departed claim's bind marker can prove an unpublished socket. */
      readonly recoveredEndpointBind?: boolean;
      assertHeld(): Promise<void>;
      retainClaim(): void;
    },
  ) => PromiseLike<void>;
}

export interface CanopyDaemonLaunchResult<T> {
  readonly value: T;
  readonly descriptor: CanopyRuntimeDescriptor;
  /** Whether this host spawned the daemon it attached to, an adopted one included. */
  readonly started: boolean;
  /**
   * Present only for a host requesting the inherited channel; `launcher` only
   * when the attached child received it. Never implies endpoint access.
   */
  readonly migration?: 'launcher' | 'not_launcher';
}

const RESERVED_SWITCHES = [
  '--data-root',
  '--runtime-mode',
  '--migration-channel',
  // The W5 host: only the trusted `w5Host` option sets it.
  '--w5-host',
  // Service lifetime: only a service manager's direct launch sets it.
  '--lifetime',
  // CAN-10760: a daemon an app starts always asks that app.
  '--agent-custody',
];

/** `claim` is not a refusal: readers that treat `details.refusal` specially stay unaffected. */
const ambiguousClaim = (
  acquisition?: Extract<CanopyStartupClaimAcquisition, { kind: 'ambiguous' }>,
): CanopyClientError => {
  const { cause, errno, guardHolder } = canopyLaunchDetails(acquisition);
  return canopyConnectError(
    'failed_precondition',
    'Core startup claim state is ambiguous.',
    cause
      ? {
          claim: 'ambiguous',
          cause,
          ...(errno && { errno }),
          ...(guardHolder && { guardHolder }),
        }
      : undefined,
  );
};
const exitedBeforeReady = (
  exit?: Awaited<CanopySpawnedDaemon['exited']>,
): CanopyClientError => {
  if (exit?.signal === null) {
    if (exit.code === CANOPY_DAEMON_EXIT_ENDPOINT_REPAIR_REQUIRED)
      return canopyEndpointRepairRequiredError();
    const dataFolderEvidence = canopyDataFolderEvidenceFromExitCode(exit.code);
    if (dataFolderEvidence)
      return canopyDaemonRefusalError(
        'data_folder_mismatch',
        'Core refused the data folder: it appears to have been copied or moved from another install.',
        'failed_precondition',
        canopyLaunchDetails({ exitCode: exit.code, dataFolderEvidence }),
      );
  }
  return canopyDaemonRefusalError(
    'exited_before_ready',
    'Core exited before it was ready.',
    'unavailable',
    canopyLaunchDetails({ exitCode: exit?.code, signal: exit?.signal }),
  );
};

const readTokenDetails = canopyLaunchStepDetails('read_token');
const tokenReadFailed = (): CanopyClientError =>
  canopyConnectError(
    'failed_precondition',
    'Core token read failed.',
    readTokenDetails(undefined),
  );

function invalid(message: string): never {
  throw canopyConnectError('invalid_argument', message);
}

const isText = (value: string): boolean => value.trim().length > 0;
const isReserved = (arg: string): boolean =>
  RESERVED_SWITCHES.some((name) => arg === name || arg.startsWith(`${name}=`));
const isPositive = (v: number): boolean => Number.isSafeInteger(v) && v > 0;

interface LaunchConfig {
  readonly args: readonly string[];
  readonly versions: readonly number[];
  readonly claim: CanopyStartupClaimPort | undefined;
  readonly timeoutMs: number;
  readonly probeMs: number;
  readonly cleanupMs: number;
  readonly beforeSpawn: CanopyDaemonBeforeSpawn | undefined;
}

const trustedSwitches = (
  daemon: CanopyDaemonLaunchOptions<unknown>['daemon'],
): string[] => [
  ...(daemon.migrationChannel ? ['--migration-channel'] : []),
  ...(daemon.w5Host ? ['--w5-host', 'v1'] : []),
];

function validateBeforeSpawn(
  step: CanopyDaemonBeforeSpawn,
  windows: boolean,
): void {
  validateCanopyTimeout(step.timeoutMs);
  if (windows)
    throw canopyConnectError(
      'capability_unavailable',
      'A pre-spawn step is not supported on Windows yet.',
    );
}

function validate<T>(options: CanopyDaemonLaunchOptions<T>): LaunchConfig {
  const { dataRoot, runtimeMode, daemon, ports } = options;
  if (![dataRoot, runtimeMode, daemon.executable].every(isText))
    invalid('dataRoot, runtimeMode, and executable must be non-empty.');
  if (!/^[0-9a-f]{64}$/.test(options.dataRootHash))
    invalid('dataRootHash must be 64 lowercase hex characters.');
  const args = daemon.args ?? [];
  if (args.some(isReserved))
    invalid('Daemon args may not set --data-root or --runtime-mode.');
  const versions = options.protocolVersions ?? CANOPY_CLIENT_PROTOCOL_VERSIONS;
  if (versions.length === 0 || !versions.every(isPositive))
    invalid('Protocol versions must be positive integers.');
  const windows = (options.platform ?? process.platform) === 'win32';
  if (!windows && !ports.claim)
    invalid('A startup claim port is required off Windows.');
  const { beforeSpawn } = options;
  if (beforeSpawn) validateBeforeSpawn(beforeSpawn, windows);
  return {
    args: [
      ...args,
      '--data-root',
      dataRoot,
      '--runtime-mode',
      runtimeMode,
      ...trustedSwitches(daemon),
    ],
    versions,
    claim: ports.claim,
    timeoutMs: validateCanopyTimeout(options.timeoutMs ?? 30_000),
    probeMs: validateCanopyTimeout(options.probeIntervalMs ?? 100),
    cleanupMs: validateCanopyTimeout(options.cleanupTimeoutMs ?? 5_000),
    beforeSpawn,
  };
}

/**
 * Fallback for a Windows host without a startup claim port: overlapping
 * launches in one process each spawned a daemon and the loser exited on the
 * held pipe (CAN-10258). Per data root, only the launch holding this
 * in-process lease may spawn; others keep probing until their own deadline and
 * attach to whichever daemon publishes. Like a claim, the lease is released
 * only when no child exists, the child is committed, or the child's exit is
 * confirmed.
 */
const unclaimedSpawnLeases = new Map<string, symbol>();
/** Leases kept until restart because a spawn could not confirm its cleanup. */
const unconfirmedSpawnLeases = new Set<symbol>();

/** Attaches or spawns once; only no child or confirmed exit permits claim release. */
export async function attachOrStartCanopyDaemon<T>(
  options: CanopyDaemonLaunchOptions<T>,
): Promise<CanopyDaemonLaunchResult<T>> {
  return launch(options, validate(options));
}

async function launch<T>(
  options: CanopyDaemonLaunchOptions<T>,
  config: LaunchConfig,
): Promise<CanopyDaemonLaunchResult<T>> {
  const { claim } = config;
  const { descriptor: source, supervisor } = options.ports;
  const deadline = new Deadline(config.timeoutMs, options.signal);
  let child: CanopySpawnedDaemon | undefined;
  let exited = false;
  let exitResult: Awaited<CanopySpawnedDaemon['exited']> | undefined;
  const observeExit = (
    result: Awaited<CanopySpawnedDaemon['exited']>,
  ): void => {
    exitResult = result;
    exited = true;
  };
  let committed = false;
  let cleaned = false;
  let spawnCleanupUnconfirmed = false;
  let recoveredEndpointBind = false;
  // An unclaimed child may have lost the bind; wait for the winner until the deadline.
  let unclaimedExitBeforeDeadline = false;
  let rollback: Promise<void> | undefined;
  const rollbackChild = (owned: CanopySpawnedDaemon): Promise<void> => {
    rollback ??= (async (): Promise<void> => {
      const cleanup = new Deadline(config.cleanupMs);
      const failed = fixed('Core cleanup failed.');
      try {
        await cleanup.run(
          (signal) => supervisor.terminateDaemon(owned, signal),
          failed,
        );
        observeExit(await cleanup.run(() => owned.exited, failed));
        cleaned = true;
      } finally {
        cleanup.dispose();
      }
    })();
    return rollback;
  };
  // CAN-9855: a child that is still starting when time runs out keeps running
  // for a later launch to adopt; stopping it would restart any one-time
  // recovery on every launch. Only a host that can retain it opts in.
  let adopted = false;
  let retained = false;
  /** This launch's own failure, once it has one. */
  let launchFailure: unknown;
  /** The claim this launch's own child was spawned with, if any. */
  let spawnClaim: CanopyStartupClaimHandle | undefined;
  const timedOut = (): boolean => {
    // A caller abort wins over an earlier deadline: W5 recovery or quit
    // aborting after the deadline must never leave a child kept.
    if (options.signal?.aborted) {
      const reason: unknown = options.signal.reason;
      return (
        reason instanceof CanopyClientError &&
        reason.payload.kind === 'deadline_exceeded'
      );
    }
    return deadline.failure?.payload.kind === 'deadline_exceeded';
  };
  /**
   * Frees the claim a kept child was spawned with, once the host confirmed
   * it stopped before ever being committed (CAN-9855); a claim it adopted
   * belongs to a dead process by then.
   */
  const keptClaimRelease = (): (() => Promise<void>) | undefined => {
    const held = spawnClaim;
    if (!claim || !held) return undefined;
    return async (): Promise<void> => {
      const scope = new Deadline(config.cleanupMs);
      try {
        const result = await scope.run(
          (signal) => claim.release(held, signal),
          fixed('Core startup claim release failed.'),
        );
        if (result === 'ambiguous') throw ambiguousClaim();
      } catch (error) {
        const failure = typed('Core startup claim release failed.')(error);
        void Promise.resolve(failure)
          .then(options.onClaimReleaseError)
          .then(ignore, ignore);
      } finally {
        scope.dispose();
      }
    };
  };
  const settleChild = async (owned: CanopySpawnedDaemon): Promise<void> => {
    if (retained) return;
    // Only a timeout keeps a child, and never one whose stop was requested.
    if (supervisor.retainDaemon && !rollback && !exited && timedOut()) {
      try {
        supervisor.retainDaemon(
          owned,
          adopted ? undefined : keptClaimRelease(),
        );
        retained = true;
        return;
      } catch {
        // The host keeps one child at a time: stop this one, as before.
      }
    }
    if (adopted) {
      // Another launch committed or stopped it, or its host reaps it on exit.
      if (supervisor.retainedDaemon?.()?.daemon !== owned) return;
      // Others may still be waiting on it: only this launch's own failure
      // (a refused attach, not a timeout or a cancellation) stops it. Quit
      // and W5 recovery stop it through the host.
      if (!launchFailure || deadline.failure || timedOut()) return;
    }
    await rollbackChild(owned);
  };
  const watchExit = (owned: CanopySpawnedDaemon): void => {
    owned.exited.then((result) => {
      observeExit(result);
      if (!claim && deadline.isBeforeExpiration())
        unclaimedExitBeforeDeadline = true;
    }, ignore);
  };
  const spawnStop = new AbortController();
  if (supervisor.retainDaemon) {
    // The spawn port stops its child when this signal aborts; a retaining
    // host only stops one whose spawn is still pending.
    const stopPendingSpawn = (): void => {
      if (!child) spawnStop.abort(deadline.signal.reason);
    };
    deadline.signal.addEventListener('abort', stopPendingSpawn, { once: true });
  }
  // Read synchronously: a kept child's exit can't clear it in between.
  const kept = supervisor.retainedDaemon?.();
  if (kept && !kept.expired) {
    child = kept.daemon;
    adopted = true;
    watchExit(kept.daemon);
  }
  /**
   * Stops a kept child past the host's bound before this launch spawns, or
   * adopts it when it already serves its endpoint.
   */
  const replaceExpired = async (): Promise<void> => {
    if (!kept?.expired) return;
    const stale = kept.daemon;
    const state = await deadline.run(
      (signal) =>
        classifyCanopyDescriptor({
          source,
          supervisor,
          protocolVersions: config.versions,
          secureStorageLayout: options.secureStorageLayout,
          signal,
        }),
      typed('Core discovery failed.'),
    );
    if (state.kind === 'live' && state.descriptor.pid === stale.pid) {
      child = stale;
      adopted = true;
      watchExit(stale);
      return;
    }
    const failed = fixed('Core cleanup failed.');
    await deadline.run(
      (signal) => supervisor.terminateDaemon(stale, signal),
      failed,
    );
    await deadline.run(() => stale.exited, failed);
  };

  // The latest probe found a live descriptor without its token.
  let tokenAbsent = false;

  const attach = async (
    descriptor: CanopyRuntimeDescriptor,
  ): Promise<CanopyDaemonLaunchResult<T> | null> => {
    const secret = await deadline.run(
      (signal) => source.readToken(descriptor.tokenRef, signal),
      fixed('Core token read failed.', readTokenDetails),
    );
    tokenAbsent = secret === null;
    // A stopping daemon unlinks its token before its descriptor, so re-probe
    // until the descriptor goes. Keep that order: reversing it leaks the token
    // (CAN-3934), and older daemons publish this way regardless.
    if (secret === null) return null;
    const { kind, path } = descriptor.endpoint;
    const auth = { secret, dataRootHash: options.dataRootHash };
    const endpoint: CanopyClientEndpoint = { kind, path, auth };
    try {
      const value = await deadline.run(
        (signal) =>
          options.attach(endpoint, {
            timeoutMs: deadline.remainingMs(),
            signal,
          }),
        typed('Core attach failed.'),
        (pending) => void pending.then(options.dispose).then(ignore, ignore),
      );
      // A kept child this host spawned is committed by whichever launch
      // reaches it, so a later launch never stops a serving one (CAN-9855).
      const keptChild = supervisor.retainedDaemon?.()?.daemon;
      const serving =
        !exited && child?.pid === descriptor.pid
          ? child
          : keptChild?.pid === descriptor.pid
            ? keptChild
            : undefined;
      const started = serving !== undefined;
      if (serving) {
        try {
          deadline.signal.throwIfAborted();
          supervisor.commitDaemon?.(serving, deadline.signal);
          if (serving === child) committed = true;
        } catch {
          await options.dispose(value);
          throw canopyConnectError(
            'failed_precondition',
            'Core startup commitment failed.',
          );
        }
      }
      return {
        value,
        descriptor,
        started,
        // The child's own channel, not the request: a declined migration
        // spawns a plain child (CAN-5865), and an adopted kept child carries it.
        ...(options.daemon.migrationChannel && {
          migration:
            serving?.migrationChannel === true
              ? ('launcher' as const)
              : ('not_launcher' as const),
        }),
      };
    } catch (error) {
      if (
        deadline.failure ||
        !(error instanceof CanopyClientError) ||
        error.payload.kind !== 'unavailable'
      )
        throw error;
      return null;
    }
  };

  // Each invocation owns one acquisition, including its late settlement, until finally.
  const discover = async (): Promise<
    CanopyRuntimeDescriptor | CanopyDaemonLaunchResult<T>
  > => {
    let handle: CanopyStartupClaimHandle | undefined;
    let acquired = false;
    let acquiring: Promise<CanopyStartupClaimAcquisition> | undefined;
    let spawning: Promise<CanopySpawnedDaemon> | undefined;
    let preparing: Promise<void> | undefined;
    let probed = false;
    let lease: symbol | undefined;
    try {
      for (;;) {
        const exitSeen = exited;
        const state = await deadline.run(
          (signal) =>
            classifyCanopyDescriptor({
              source,
              supervisor,
              protocolVersions: config.versions,
              secureStorageLayout: options.secureStorageLayout,
              signal,
            }),
          typed('Core discovery failed.'),
        );
        if (state.kind !== 'live') tokenAbsent = false;
        // An exit during the read may postdate it; require a fresh classification.
        if (exited && !exitSeen) continue;
        if (state.kind === 'incompatible')
          throw toCanopyInitializeError(
            canopyConnectError(
              'failed_precondition',
              'Core protocol version is incompatible',
            ),
            config.versions,
          );
        if (state.kind === 'live') {
          if (!child || exited) {
            probed = true;
            return state.descriptor;
          }
          const result = await attach(state.descriptor);
          if (result) return result;
        } else if (child) {
          // Without a claim (a Windows lease host), a sibling launcher's daemon
          // may hold the endpoint our child lost; probe until the deadline.
          if (exitSeen && claim) {
            observeExit(await child.exited);
            throw exitedBeforeReady(exitResult);
          }
          // Our own child exited unpublished: another launch may spawn now.
          if (lease && exitSeen) {
            releaseLease(lease, child);
            lease = undefined;
          }
        } else if (acquired) {
          const { beforeSpawn } = config;
          if (beforeSpawn)
            await deadline.runOwnBudget(
              beforeSpawn.timeoutMs,
              'Core pre-spawn step timed out.',
              (signal) =>
                (preparing = (async (): Promise<void> => {
                  let active = true;
                  try {
                    if (!handle)
                      throw new Error('Pre-spawn claim is not held.');
                    await beforeSpawn.run(signal, {
                      claimHandle: handle,
                      ...(recoveredEndpointBind && { recoveredEndpointBind }),
                      assertHeld: (): Promise<void> => {
                        signal.throwIfAborted();
                        if (!active || !acquired || !handle || !claim)
                          throw new Error('Pre-spawn claim is not held.');
                        return Promise.resolve();
                      },
                      retainClaim: (): void => {
                        if (active) spawnCleanupUnconfirmed = true;
                      },
                    });
                  } finally {
                    active = false;
                  }
                })()),
              typed(
                'Core pre-spawn step failed.',
                canopyLaunchStepDetails('pre_spawn'),
              ),
            );
          child = await deadline.run(
            (signal) =>
              (spawning = supervisor
                .spawnDaemon({
                  executable: options.daemon.executable,
                  args: config.args,
                  signal: supervisor.retainDaemon ? spawnStop.signal : signal,
                  ...(handle ? { claimHandle: handle } : {}),
                })
                .catch((error: unknown) => {
                  spawnCleanupUnconfirmed =
                    error instanceof CanopyClientError &&
                    'cleanupUnconfirmed' in error &&
                    error.cleanupUnconfirmed === true;
                  throw error;
                })),
            fixed('Core launch failed.', canopyLaunchDetails),
          );
          watchExit(child);
          spawnClaim = handle;
          // The child's startup budget starts now, not at the claim.
          deadline.restart(config.timeoutMs);
          try {
            options.onSpawn?.();
          } catch {
            // An observer never fails the launch.
          }
        } else if (!claim) {
          if (!unclaimedSpawnLeases.has(options.dataRootHash)) {
            lease = Symbol('unclaimed spawn lease');
            unclaimedSpawnLeases.set(options.dataRootHash, lease);
            acquired = true;
            continue;
          }
        } else {
          const acquisition = await deadline.run(
            (signal) => (acquiring = claim.tryAcquire(signal)),
            fixed('Core startup claim failed.'),
          );
          if (acquisition.kind === 'ambiguous')
            throw ambiguousClaim(acquisition);
          if (acquisition.kind === 'acquired') {
            handle = acquisition.handle;
            recoveredEndpointBind =
              acquisition.recovered?.endpointBound === true;
            acquired = true;
            continue;
          }
        }
        await deadline.sleep(config.probeMs);
      }
    } finally {
      // Foreground deadline/cancel can return while this owner consumes a late port.
      const acquisition = !handle ? await acquiring?.catch(ignore) : undefined;
      if (acquisition?.kind === 'acquired') handle = acquisition.handle;
      // The claim keeps maintenance out until a late pre-spawn step settles.
      await preparing?.catch(ignore);
      const late =
        !child && spawning ? await spawning.catch(ignore) : undefined;
      let cleanup: Deadline | undefined;
      let issued = false;
      const release = async (scope: Deadline): Promise<void> => {
        if (!handle || !claim || spawnCleanupUnconfirmed || (child && !cleaned))
          return;
        const held = handle;
        const result = await scope.run((signal) => {
          issued = true;
          return claim.release(held, signal);
        }, fixed('Core startup claim release failed.'));
        if (result === 'ambiguous') throw ambiguousClaim();
      };
      try {
        // A late child never started its budget: it is stopped, not retained.
        if (late) {
          child = late;
          await rollbackChild(late);
        } else if (child && !committed) await settleChild(child);
        const releaseDeadline = (cleanup = new Deadline(config.cleanupMs));
        const releaseOwned = async (): Promise<void> => {
          try {
            await release(deadline.failure ? releaseDeadline : deadline);
          } catch (error) {
            // A failed monotonic precheck issued no release; this owner still owes it.
            if (!issued && deadline.failure) await release(releaseDeadline);
            throw error;
          }
        };
        // Only a bare probe has no outcome to keep, so its ambiguity fails closed.
        await releaseOwned().catch((error: unknown) => {
          if (probed) throw error;
          const failure = typed('Core startup claim release failed.')(error);
          void Promise.resolve(failure)
            .then(options.onClaimReleaseError)
            .then(ignore, ignore);
        });
      } finally {
        cleanup?.dispose();
        if (lease) releaseLease(lease, child);
      }
    }
  };
  const releaseLease = (
    held: symbol,
    owned: CanopySpawnedDaemon | undefined,
  ): void => {
    const release = (): void => {
      if (unclaimedSpawnLeases.get(options.dataRootHash) === held)
        unclaimedSpawnLeases.delete(options.dataRootHash);
    };
    // A spawn whose cleanup is unconfirmed may have left a child: never release.
    if (spawnCleanupUnconfirmed) {
      unconfirmedSpawnLeases.add(held);
      return;
    }
    // An exit observer that fails leaves the child unconfirmed: keep and name the lease.
    if (owned && !committed && !exited)
      void owned.exited.then(
        release,
        () => void unconfirmedSpawnLeases.add(held),
      );
    else release();
  };

  try {
    await replaceExpired();
    for (;;) {
      const pending = discover();
      pending.catch(ignore);
      const found = await deadline.run(
        () => pending,
        typed('Core startup failed.'),
        (late) =>
          void late
            .then((value) => {
              if ('value' in value) return options.dispose(value.value);
            })
            .then(ignore, ignore),
      );
      if ('value' in found) return found;
      const result = await attach(found);
      if (result) return result;
      await deadline.sleep(config.probeMs);
    }
  } catch (error) {
    launchFailure = error;
    // No attachable winner in time: report the child's exit, as with a claim.
    const { failure } = deadline;
    if (
      unclaimedExitBeforeDeadline &&
      failure !== undefined &&
      error === failure &&
      failure.payload.kind === 'deadline_exceeded'
    ) {
      if (child) observeExit(await child.exited);
      throw exitedBeforeReady(exitResult);
    }
    // A daemon still published without a token at the deadline keeps the
    // token read failure it reported before CAN-8192, not a bare timeout.
    if (
      tokenAbsent &&
      failure !== undefined &&
      error === failure &&
      failure.payload.kind === 'deadline_exceeded'
    )
      throw tokenReadFailed();
    // Name the stuck state instead of a bare timeout: only a restart clears it.
    const blocking = unclaimedSpawnLeases.get(options.dataRootHash);
    if (
      !claim &&
      blocking !== undefined &&
      unconfirmedSpawnLeases.has(blocking) &&
      failure !== undefined &&
      error === failure &&
      failure.payload.kind === 'deadline_exceeded'
    )
      throw canopyConnectError(
        'failed_precondition',
        'Core startup is blocked until restart.',
      );
    throw error;
  } finally {
    try {
      if (child && !committed) await settleChild(child);
    } finally {
      deadline.dispose();
    }
  }
}
