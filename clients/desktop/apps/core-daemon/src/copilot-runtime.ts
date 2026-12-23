import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { open, rm } from 'node:fs/promises';
import { constants as osConstants } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import { flushDirectory } from '@canopy/core-platform/directory-flush';
import { renameWithRetry } from '@canopy/core-platform/rename-with-retry';
import type {
  PlatformExecutionOutput,
  PlatformExecutionProcess,
  PlatformExecutionProcessServices,
  PlatformOperatingSystem,
} from '@canopy/core-runtime';
import {
  CopilotRecipientFailure,
  isCopilotNetworkFailure,
  isCopilotPolicyRefusal,
} from '@canopy/copilot-recipient/failure';
import {
  startCopilotLocalRuntime,
  type CopilotLocalPolicy,
} from '@canopy/copilot-recipient/local-driver';
import type {
  CopilotLocalRuntime,
  CopilotProcessOwner,
} from '@canopy/copilot-recipient/local-host';
import { reapCopilotProcessReceipts } from '@canopy/copilot-recipient/process-receipts';
import type { CopilotReceiptStorage } from '@canopy/copilot-recipient/receipt-storage';
import type {
  CopilotProcess,
  CopilotProcessSpawner,
} from '@canopy/copilot-recipient/runtime';
import {
  copilotExecutableName,
  getCopilotRuntimeArtifact,
  type CopilotRuntimeArtifact,
} from '@canopy/desktop-shared/node/copilot/runtime-metadata';
import { verifyManagedExecutable } from '@canopy/desktop-shared/node/managed-runtime/verification';
import type {
  CopilotProbeFailure,
  CopilotVaultPilotOptions,
} from './copilot-pilot';
import {
  applyDaemonGuardedChildEnv,
  type DaemonEgressPolicy,
} from './egress-policy';

/*
 * CAN-10638 C2b-2: the daemon's Copilot runtime source for the vault pilot,
 * not yet composed (C2a wires it). Electron main keeps installing the pinned
 * CLI under <data>/copilot-runtime; the daemon only verifies it, and starts it
 * through its own execution process services. It keeps its own receipt and
 * state directories, so main's startup reaper never touches a daemon runtime.
 */

/** The projected launch policy for one key, from the policy store (S1b/C2a). */
export interface DaemonCopilotLaunch {
  readonly policy: CopilotLocalPolicy;
  readonly owner: CopilotProcessOwner;
  /** The projected main environment; the runtime scrubs it before spawn. */
  readonly environment: Readonly<Record<string, string | undefined>>;
}

export interface DaemonCopilotRuntimeOptions {
  readonly os: PlatformOperatingSystem;
  readonly arch: string;
  readonly dataRoot: string;
  /** The daemon's own environment snapshot: the default launch's environment. */
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly executionProcesses: PlatformExecutionProcessServices;
  readonly egress: DaemonEgressPolicy;
  /** Undefined when the store holds no launch for the key. */
  readonly resolveLaunch?: (
    policyKey: string,
  ) =>
    | DaemonCopilotLaunch
    | undefined
    | Promise<DaemonCopilotLaunch | undefined>;
  /** Test seam; defaults to this build's pinned artifact for os/arch. */
  readonly artifact?: () =>
    | Pick<CopilotRuntimeArtifact, 'version' | 'executableSha256'>
    | undefined;
}

export type DaemonCopilotRuntimeSource = Pick<
  CopilotVaultPilotOptions,
  'capable' | 'start' | 'classifyProbeFailure'
> &
  Required<
    Pick<
      CopilotVaultPilotOptions,
      'recoverRuntimeReceipts' | 'runtimeReceiptOwner'
    >
  >;

const DEFAULT_OWNER: CopilotProcessOwner = Object.freeze({
  kind: 'discovery',
  id: 'copilot-use-probe',
});

/** One recovery namespace per receipt directory, however many sources share it. */
const receiptOwners = new Map<string, object>();

export function daemonCopilotRuntimeReceiptsDir(dataRoot: string): string {
  return join(dataRoot, 'daemon-copilot-runtime-receipts');
}

export function daemonCopilotRuntimeStateDir(dataRoot: string): string {
  return join(dataRoot, 'daemon-copilot-runtime-state');
}

export function createDaemonCopilotRuntimeSource(
  options: DaemonCopilotRuntimeOptions,
): DaemonCopilotRuntimeSource {
  const { os, dataRoot } = options;
  const artifact =
    options.artifact ??
    ((): CopilotRuntimeArtifact | undefined =>
      getCopilotRuntimeArtifact(os, options.arch));
  const receiptsDir = daemonCopilotRuntimeReceiptsDir(dataRoot);
  const stateDir = daemonCopilotRuntimeStateDir(dataRoot);
  const receiptStorage = daemonCopilotReceiptStorage(os);
  const ownerKey = resolve(receiptsDir);
  let runtimeReceiptOwner = receiptOwners.get(ownerKey);
  if (!runtimeReceiptOwner) {
    runtimeReceiptOwner = Object.freeze({});
    receiptOwners.set(ownerKey, runtimeReceiptOwner);
  }
  const spawnProcess = copilotProcessSpawner(os, options.executionProcesses);

  async function launchFor(
    policyKey: string | undefined,
  ): Promise<DaemonCopilotLaunch> {
    // No key is setup or discovery. A key the store no longer holds fails
    // closed: its turn must not widen to the daemon's own cwd and environment.
    if (policyKey === undefined)
      return {
        policy: { workingDirectory: stateDir, configDirectory: stateDir },
        owner: DEFAULT_OWNER,
        environment: options.environment,
      };
    const launch = await options.resolveLaunch?.(policyKey);
    if (!launch) throw new Error('Copilot runtime is unavailable.');
    return launch;
  }

  return Object.freeze({
    capable: (): boolean => artifact() !== undefined,
    runtimeReceiptOwner,
    recoverRuntimeReceipts: (): Promise<void> =>
      reapCopilotProcessReceipts(receiptsDir, receiptStorage),
    async start(
      policyKey: string | undefined,
      signal: AbortSignal,
      owner?: CopilotProcessOwner,
    ): Promise<CopilotLocalRuntime> {
      signal.throwIfAborted();
      const launch = await launchFor(policyKey);
      signal.throwIfAborted();
      const pinned = artifact();
      const executable = await verifiedExecutable(pinned, dataRoot, os, signal);
      const env: Record<string, string | undefined> = {
        ...launch.environment,
      };
      applyDaemonGuardedChildEnv(env, options.egress);
      return startCopilotLocalRuntime(
        {
          spawnProcess,
          executable: executable.path,
          expectedVersion: executable.version,
          workingDirectory: launch.policy.workingDirectory,
          stateDirectory: stateDir,
          receiptDirectory: receiptsDir,
          receiptStorage,
          env,
          owner: owner ?? launch.owner,
          signal,
        },
        launch.policy,
      );
    },
    classifyProbeFailure: classifyDaemonCopilotProbeFailure,
  });
}

/**
 * The pilot's three probe outcomes from the shared Copilot refusal policy,
 * in main's order: network evidence, then a policy refusal, then any other
 * refusal, a 403 for a missing seat included.
 */
function classifyDaemonCopilotProbeFailure(
  error: unknown,
): CopilotProbeFailure {
  if (isCopilotNetworkFailure(error)) return 'network';
  return isCopilotPolicyRefusal(error) ? 'policy' : 'no-access';
}

const notInstalled = (): CopilotRecipientFailure =>
  new CopilotRecipientFailure(
    'Copilot could not start. Reconnect it in Settings.',
    'not_installed',
  );

/**
 * Verify before spawning: a missing Windows executable starts with no errno,
 * so the spawn cannot classify it. Any unusable runtime is `not_installed`,
 * which main repairs by installing again; a cancellation stays one.
 */
async function verifiedExecutable(
  pinned:
    | Pick<CopilotRuntimeArtifact, 'version' | 'executableSha256'>
    | undefined,
  dataRoot: string,
  os: PlatformOperatingSystem,
  signal: AbortSignal,
): Promise<{ readonly path: string; readonly version: string }> {
  if (!pinned || !/^\d+\.\d+\.\d+$/.test(pinned.version)) throw notInstalled();
  const executable = join(
    dataRoot,
    'copilot-runtime',
    pinned.version,
    copilotExecutableName(os),
  );
  try {
    await verifyManagedExecutable(
      executable,
      pinned.executableSha256,
      signal,
      'Copilot',
    );
  } catch (error) {
    signal.throwIfAborted();
    throw Object.assign(notInstalled(), { cause: error });
  }
  return { path: executable, version: pinned.version };
}

/** tmp → fsync → rename → directory flush; the daemon has no shared durable writer. */
export function daemonCopilotReceiptStorage(
  os: PlatformOperatingSystem,
): CopilotReceiptStorage {
  const syncDirectory = async (directory: string): Promise<void> => {
    await flushDirectory(directory, { os });
  };
  return Object.freeze({
    async write(path: string, contents: string): Promise<void> {
      const temporary = `${path}.${randomUUID()}.tmp`;
      let installed = false;
      try {
        const handle = await open(temporary, 'wx', 0o600);
        try {
          await handle.writeFile(contents, 'utf8');
          await handle.sync();
        } finally {
          await handle.close();
        }
        await renameWithRetry(temporary, path);
        installed = true;
      } finally {
        if (!installed)
          await rm(temporary, { force: true }).catch(() => undefined);
      }
      await syncDirectory(dirname(path));
    },
    syncDirectory,
  });
}

/**
 * The child's whole environment: defined values only. Windows keys appear
 * once each, the first in sorted order, as Node's spawn (main's) keeps them,
 * so the runtime's `NO_COLOR` beats an inherited `no_color`.
 */
function daemonCopilotChildEnvironment(
  os: PlatformOperatingSystem,
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const result: Record<string, string> = {};
  const taken = new Set<string>();
  const entries = Object.entries(env);
  if (os === 'win32') entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  for (const [key, value] of entries) {
    if (
      value === undefined ||
      key === '' ||
      key.includes('=') ||
      key.includes('\0') ||
      value.includes('\0')
    )
      continue;
    const folded = os === 'win32' ? key.toUpperCase() : key;
    if (taken.has(folded)) continue;
    taken.add(folded);
    result[key] = value;
  }
  return result;
}

const isSignal = (value: string): value is NodeJS.Signals =>
  Object.prototype.hasOwnProperty.call(osConstants.signals, value);

const nodeSignal = (signal: string | null): NodeJS.Signals | null =>
  signal !== null && isSignal(signal) ? signal : null;

/** Under the runtime's 1.5 s cleanup deadline, which waits for 'close'. */
const OUTPUT_DRAIN_MS = 500;

/** Whether the promise settles within `ms`; the timer never holds the process. */
function settlesWithin(
  promise: Promise<unknown>,
  ms: number,
): Promise<boolean> {
  return new Promise((resolveSettled) => {
    const timer = setTimeout(() => resolveSettled(false), ms);
    timer.unref();
    void promise.then(() => {
      clearTimeout(timer);
      resolveSettled(true);
    });
  });
}

/** The errno a failed POSIX spawn carries, for the runtime's ENOENT check. */
function spawnErrno(error: unknown): string | undefined {
  const details: unknown =
    error && typeof error === 'object'
      ? Reflect.get(error, 'details')
      : undefined;
  const errno: unknown =
    details && typeof details === 'object'
      ? Reflect.get(details, 'errno')
      : undefined;
  return typeof errno === 'string' ? errno : undefined;
}

/**
 * A CopilotProcess over one execution process. It exists before its child:
 * `pid` stays undefined until `spawned` settles, and a start failure is one
 * 'error' then 'close'. 'exit' is the root's own exit, before survivors
 * release its pipes, so the runtime never snapshots a pid that may have
 * been reused. After it the runtime stops nothing, so the tree is stopped
 * here; 'close' follows the outcome, once every pipe is released or its
 * output discarded, after one 'error' when that stop is unconfirmed or
 * the root was lost.
 */
class ExecutionCopilotProcess extends EventEmitter implements CopilotProcess {
  readonly stdin = null;
  readonly stdout = new PassThrough();
  // The runtime only drains stderr; the request discards it at the source.
  readonly stderr = new PassThrough().end();
  readonly spawned: Promise<void>;
  private child: PlatformExecutionProcess | undefined;
  private readonly started: Promise<PlatformExecutionProcess | undefined>;
  private readonly closed: Promise<void>;
  private markClosed: () => void = () => undefined;
  private stopping: Promise<void> | undefined;

  constructor(start: () => Promise<PlatformExecutionProcess>) {
    super();
    this.closed = new Promise<void>((resolveClosed) => {
      this.markClosed = resolveClosed;
    });
    // Deferred, so the runtime attaches its listeners first.
    this.started = Promise.resolve()
      .then(start)
      .then(
        (child) => this.adopt(child),
        (error: unknown) => this.fail(error),
      );
    this.spawned = this.started.then(() => undefined);
  }

  get pid(): number | undefined {
    return this.child?.pid;
  }

  /** TERM to the tree, KILL after its grace (graceful mode's own 2 s); resolves after close. */
  stop(): Promise<void> {
    this.stopping ??= (async (): Promise<void> => {
      // A stop before the start resolves stops the child once it exists.
      const child = await this.started;
      if (child) await child.terminate({ mode: 'graceful' });
      await this.closed;
    })().catch((error: unknown) => {
      // A failed stop may be retried; concurrent callers share one attempt.
      this.stopping = undefined;
      throw error;
    });
    return this.stopping;
  }

  private adopt(child: PlatformExecutionProcess): PlatformExecutionProcess {
    this.child = child;
    const pumped = pump(child.stdout, this.stdout);
    void (child.exited ?? child.outcome).then(async (exit) => {
      this.emit('exit', exit.code, nodeSignal(exit.signal));
      // The runtime stops snapshotting the pid on 'exit' and stops nothing
      // after it, so the rest of the tree is stopped through custody now,
      // pipe holders included. Forced, as main SIGKILLs leftovers: a TERM
      // grace (2 s) would outlast the runtime's 1.5 s cleanup deadline.
      const stopped = await child
        .terminate({ mode: 'force', keepOutput: true })
        .then(
          () => true,
          () => false,
        );
      // What custody's members wrote is still delivered. A holder outside
      // custody (a POSIX setsid descendant) can keep the pipe open forever,
      // so the output is discarded after a short drain and 'close' follows.
      if (!stopped || !(await settlesWithin(child.outcome, OUTPUT_DRAIN_MS)))
        await child.terminate({ mode: 'force' }).catch(() => undefined);
    });
    void child.outcome.then(async (outcome) => {
      await pumped;
      // A retry. A tree the service cannot confirm stopped stays in its
      // custody until shutdown. That, or a root never seen to end (`lost`,
      // even if this retry empties the tree), is one 'error' before 'close':
      // a startup then fails instead of reading as an exit.
      const failed = await child.terminate({ mode: 'force' }).then(
        () => undefined,
        (error: unknown) => ({ error }),
      );
      if (failed || outcome.kind === 'lost')
        this.emit(
          'error',
          Object.assign(new Error('Copilot process cleanup failed.'), {
            cause: failed ? failed.error : outcome,
          }),
        );
      this.emit('close', outcome.code, nodeSignal(outcome.signal));
      this.markClosed();
    });
    return child;
  }

  private fail(error: unknown): undefined {
    // POSIX: the errno lets the runtime classify a missing executable.
    const errno = spawnErrno(error);
    this.stdout.end();
    this.emit(
      'error',
      Object.assign(
        new Error('Copilot could not start.'),
        { cause: error },
        errno ? { code: errno } : {},
      ),
    );
    this.emit('close', null, null);
    this.markClosed();
    return undefined;
  }
}

/** The runtime's synchronous spawner over asynchronous execution processes. */
export function copilotProcessSpawner(
  os: PlatformOperatingSystem,
  processes: PlatformExecutionProcessServices,
): CopilotProcessSpawner {
  return (request): CopilotProcess =>
    new ExecutionCopilotProcess(() => {
      // No owner field crosses PlatformExecutionRequest; it is only checked.
      const { owner } = request;
      if (
        owner.id.length === 0 ||
        owner.id.length > 200 ||
        request.stdin === 'pipe'
      )
        return Promise.reject(new Error('Copilot process request is invalid.'));
      return processes.start({
        executable: request.command,
        args: request.args,
        cwd: request.cwd,
        environment: daemonCopilotChildEnvironment(os, request.env),
        stdin: 'ignore',
        stderr: 'discard',
      });
    });
}

/** Delivers credit-window output into a stream, acknowledging every read. */
async function pump(
  output: PlatformExecutionOutput,
  sink: PassThrough,
): Promise<void> {
  try {
    for (let bytes = await output.read(); bytes; bytes = await output.read()) {
      output.acknowledge(bytes.byteLength);
      sink.write(bytes);
    }
  } catch {
    // The outcome waits for every stream's delivery or discard; without the
    // discard a failed read would hold 'exit' and 'close' back forever.
    output.discard();
  } finally {
    sink.end();
  }
}
