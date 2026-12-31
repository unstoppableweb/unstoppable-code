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
  readonly dataRootHash: string;
  readonly runtimeMode: string;
  readonly daemon: {
    readonly executable: string;
    readonly args?: readonly string[];
    readonly migrationChannel?: boolean;
    readonly w5Host?: boolean;
  };
  readonly beforeSpawn?: CanopyDaemonBeforeSpawn;
  readonly ports: {
    readonly descriptor: CanopyRuntimeDescriptorSource;
    readonly supervisor: CanopyDaemonSupervisor;
    readonly claim?: CanopyStartupClaimPort;
  };
  readonly attach: (
    endpoint: CanopyClientEndpoint,
    setup: { readonly timeoutMs: number; readonly signal: AbortSignal },
  ) => Promise<T>;
  readonly dispose: (value: T) => void | PromiseLike<void>;
  readonly onClaimReleaseError?: (error: CanopyClientError) => void;
  readonly timeoutMs?: number;
  readonly onSpawn?: () => void;
  readonly probeIntervalMs?: number;
  readonly cleanupTimeoutMs?: number;
  readonly protocolVersions?: readonly number[];
  readonly secureStorageLayout?: string;
  readonly platform?: NodeJS.Platform;
  readonly signal?: AbortSignal;
}

export interface CanopyDaemonBeforeSpawn {
  readonly timeoutMs: number;
  readonly run: (
    signal: AbortSignal,
    protection: {
      readonly claimHandle: CanopyStartupClaimHandle;
      readonly recoveredEndpointBind?: boolean;
      assertHeld(): Promise<void>;
      retainClaim(): void;
    },
  ) => PromiseLike<void>;
}

export interface CanopyDaemonLaunchResult<T> {
  readonly value: T;
  readonly descriptor: CanopyRuntimeDescriptor;
  readonly started: boolean;
  readonly migration?: 'launcher' | 'not_launcher';
}

const RESERVED_SWITCHES = [
  '--data-root',
  '--runtime-mode',
  '--migration-channel',
  '--w5-host',
  '--lifetime',
  '--agent-custody',
  '--exit-record',
];

export function canopyServiceDaemonArgs(options: {
  readonly dataRoot: string;
  readonly runtimeMode: string;
}): readonly string[] {
  if (![options.dataRoot, options.runtimeMode].every(isText))
    invalid('dataRoot and runtimeMode must be non-empty.');
  return [
    '--data-root',
    options.dataRoot,
    '--runtime-mode',
    options.runtimeMode,
    ...trustedSwitches({ executable: '', w5Host: true }),
    '--lifetime',
    'service',
  ];
}

type AmbiguousClaim = Extract<
  CanopyStartupClaimAcquisition,
  { kind: 'ambiguous' }
>;
const isBusyGuard = ({ guardHolder }: AmbiguousClaim): boolean =>
  guardHolder === 'live' || guardHolder === 'unchecked';
const ambiguousClaim = (
  acquisition?: AmbiguousClaim,
  timedOut?: CanopyClientError,
): CanopyClientError => {
  const { cause, errno, guardHolder } = canopyLaunchDetails(acquisition);
  return canopyConnectError(
    timedOut?.payload.kind ?? 'failed_precondition',
    timedOut?.payload.message ?? 'Core startup claim state is ambiguous.',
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

const unclaimedSpawnLeases = new Map<string, symbol>();
const unconfirmedSpawnLeases = new Set<symbol>();
const failedSpawns = new Map<
  string,
  { readonly start: number; readonly error: CanopyClientError }
>();
let starts = 0;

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
  const startsWhenAsked = starts;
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
  let adopted = false;
  let retained = false;
  let launchFailure: unknown;
  let spawnClaim: CanopyStartupClaimHandle | undefined;
  const timedOut = (): boolean => {
    if (options.signal?.aborted) {
      const reason: unknown = options.signal.reason;
      return (
        reason instanceof CanopyClientError &&
        reason.payload.kind === 'deadline_exceeded'
      );
    }
    return deadline.failure?.payload.kind === 'deadline_exceeded';
  };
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
    if (supervisor.retainDaemon && !rollback && !exited && timedOut()) {
      try {
        supervisor.retainDaemon(
          owned,
          adopted ? undefined : keptClaimRelease(),
        );
        retained = true;
        return;
      } catch {}
    }
    if (adopted) {
      if (supervisor.retainedDaemon?.()?.daemon !== owned) return;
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
    const stopPendingSpawn = (): void => {
      if (!child) spawnStop.abort(deadline.signal.reason);
    };
    deadline.signal.addEventListener('abort', stopPendingSpawn, { once: true });
  }
  const kept = supervisor.retainedDaemon?.();
  if (kept && !kept.expired) {
    child = kept.daemon;
    adopted = true;
    watchExit(kept.daemon);
  }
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

  let tokenAbsent = false;
  let busyGuard: AmbiguousClaim | undefined;

  const attach = async (
    descriptor: CanopyRuntimeDescriptor,
  ): Promise<CanopyDaemonLaunchResult<T> | null> => {
    const secret = await deadline.run(
      (signal) => source.readToken(descriptor.tokenRef, signal),
      fixed('Core token read failed.', readTokenDetails),
    );
    tokenAbsent = secret === null;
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
        if (exited && !exitSeen) continue;
        const failedSpawn = failedSpawns.get(options.dataRootHash);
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
          if (exitSeen && claim) {
            observeExit(await child.exited);
            throw exitedBeforeReady(exitResult);
          }
          if (lease && exitSeen) {
            releaseLease(lease, child);
            lease = undefined;
          }
        } else if (failedSpawn && failedSpawn.start > startsWhenAsked) {
          throw failedSpawn.error;
        } else if (acquired) {
          const start = (starts += 1);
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
          const spawned = deadline.run(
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
          child = await spawned.catch((error: unknown) => {
            if (
              error instanceof CanopyClientError &&
              !deadline.failure &&
              !spawnCleanupUnconfirmed
            )
              failedSpawns.set(options.dataRootHash, { start, error });
            throw error;
          });
          failedSpawns.delete(options.dataRootHash);
          watchExit(child);
          spawnClaim = handle;
          deadline.restart(config.timeoutMs);
          try {
            options.onSpawn?.();
          } catch {}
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
          busyGuard =
            acquisition.kind === 'ambiguous' && isBusyGuard(acquisition)
              ? acquisition
              : undefined;
          if (acquisition.kind === 'ambiguous' && !busyGuard)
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
      const acquisition = !handle ? await acquiring?.catch(ignore) : undefined;
      if (acquisition?.kind === 'acquired') handle = acquisition.handle;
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
        if (late) {
          child = late;
          await rollbackChild(late);
        } else if (child && !committed) await settleChild(child);
        const releaseDeadline = (cleanup = new Deadline(config.cleanupMs));
        const releaseOwned = async (): Promise<void> => {
          try {
            await release(deadline.failure ? releaseDeadline : deadline);
          } catch (error) {
            if (!issued && deadline.failure) await release(releaseDeadline);
            throw error;
          }
        };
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
    if (spawnCleanupUnconfirmed) {
      unconfirmedSpawnLeases.add(held);
      return;
    }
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
    if (
      tokenAbsent &&
      failure !== undefined &&
      error === failure &&
      failure.payload.kind === 'deadline_exceeded'
    )
      throw tokenReadFailed();
    if (
      busyGuard &&
      failure !== undefined &&
      error === failure &&
      failure.payload.kind === 'deadline_exceeded'
    )
      throw ambiguousClaim(busyGuard, failure);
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
