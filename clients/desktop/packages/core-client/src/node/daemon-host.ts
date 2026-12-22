import { createHash, randomBytes } from 'node:crypto';
import { constants, lstat, open, realpath } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { CanopyClientError } from '../errors';
import type { DaemonOwnerCredential } from './daemon-owner';
import type { CanopyRuntimeDescriptorSource } from './daemon-ports';
import { canopyLaunchDetails, canopyLaunchStepDetails } from './daemon-refusal';
import { canopyConnectError } from './endpoint';
import type {
  CanopyDaemonBeforeSpawn,
  CanopyDaemonLaunchOptions,
} from './launcher';
import type {
  CanopyDaemonSupervisor,
  CanopySpawnedDaemon,
  CanopyStartupClaimPort,
} from './launcher-ports';

type Environment = Readonly<Record<string, string | undefined>>;

/** Structural subset of core-runtime's `PlatformSupervisionServices`. */
export interface CanopyDaemonHostSupervision {
  childEnvironment(request: {
    readonly source: Environment;
  }): Readonly<Record<string, string>>;
  inspectProcess(request: {
    readonly pid: number;
    readonly signal?: AbortSignal;
  }): Promise<
    | { readonly state: 'running'; readonly startIdentity: string }
    | { readonly state: 'absent' | 'unverifiable' }
  >;
}

/** Host-only structural ownership port; native handles stay inside the platform adapter. */
export interface CanopyOwnedDaemonChild extends CanopySpawnedDaemon {
  commit(signal?: AbortSignal): void;
  terminate(signal?: AbortSignal): Promise<void>;
}
export interface CanopyOwnedDaemonChildren {
  spawn(request: {
    readonly executable: string;
    readonly args: readonly string[];
    readonly environment: Readonly<Record<string, string>>;
    readonly stdin?: string;
  }): Promise<CanopyOwnedDaemonChild>;
}

export interface CanopyDaemonMigrationLaunch {
  spawn(
    request: Parameters<CanopyOwnedDaemonChildren['spawn']>[0],
    auth: { readonly secret: string; readonly dataRootHash: string },
    signal: AbortSignal,
  ): Promise<CanopyOwnedDaemonChild>;
  /**
   * CAN-5865 Unit A (Windows): hardens the launcher process before each
   * migration spawn, ahead of any per-launch secret. Resolving anything but
   * `true`, or rejecting, declines: that launch is an ordinary owned spawn
   * with no migration channel. Absent, migration launches proceed as before.
   */
  hardenLauncher?(signal: AbortSignal): Promise<boolean>;
}

/** Only an abort escapes; any other refusal declines the migration. */
async function launcherHardened(
  migration: CanopyDaemonMigrationLaunch,
  signal: AbortSignal,
): Promise<boolean> {
  if (!migration.hardenLauncher) return true;
  let hardened = false;
  try {
    hardened = (await migration.hardenLauncher(signal)) === true;
  } catch {
    hardened = false;
  }
  signal.throwIfAborted();
  return hardened;
}

/** Trusted host inputs only; never renderer- or operation-supplied. */
/** Provider folders a launcher resolved for its daemon (CAN-9909). */
export interface CanopyDaemonProviderHomes {
  /**
   * The launcher's HOME, when it has one. Codex and T3 Code fall back to it
   * before the OS home, and Windows children otherwise get none.
   */
  readonly home?: string;
  /**
   * The launcher's CODEX_HOME, when it sets one; never synthesized from
   * HOME, so Codex's own home stays where Codex puts it.
   */
  readonly codexHome?: string;
  /** The brand's Cursor home variable and its effective value. */
  readonly cursorUserHome: { readonly name: string; readonly value: string };
}

export interface CanopyDaemonHostLaunchOptions {
  /** Absolute canonical data root. */
  readonly dataRoot: string;
  readonly runtimeMode: 'prod' | 'rc' | 'dev';
  readonly secureStorageLayout?: string;
  /** Absolute, already-resolved daemon executable; the only one spawned. */
  readonly executable: string;
  readonly platform: 'darwin' | 'win32' | 'linux';
  readonly supervision: CanopyDaemonHostSupervision;
  readonly ownedChildren?: CanopyOwnedDaemonChildren;
  /** Electron main's private launcher adapter; absent for CLI and every generic host. */
  readonly migration?: CanopyDaemonMigrationLaunch;
  /** Electron main only (CAN-5771): every spawn hands the daemon a fresh owner secret on stdin. */
  readonly ownerCredential?: DaemonOwnerCredential;
  /**
   * Electron main (CAN-6986): with the owner secret, hand over this process's
   * identity, so a later same-user desktop can take over once this process is
   * gone. Windows sends it too; its daemon composes no takeover yet.
   */
  readonly ownerHandover?: {
    readonly process: { readonly pid: number; readonly startIdentity: string };
  };
  /** Every spawn from this launch opens the W5 host; see the launcher's `w5Host`. */
  readonly w5Host?: boolean;
  /** Shared by every attach-or-start on this launch, so each spawn runs it. */
  readonly beforeSpawn?: CanopyDaemonBeforeSpawn;
  /** Child allowlist plus explicit storage overrides, resolved against the host cwd. */
  readonly environmentSource: Environment;
  /**
   * The provider folders the launcher itself resolved (CAN-9909). The
   * daemon's launch environment is the single authority for the provider
   * folders it reads, so these reach it exactly, overriding anything
   * forwarded from `environmentSource`.
   */
  readonly providerHomes?: CanopyDaemonProviderHomes;
  readonly claim?: CanopyStartupClaimPort;
  /** Creates and verifies the private runtime directory before each descriptor read. */
  readonly prepareRuntime: (signal: AbortSignal) => Promise<void>;
  /** The only endpoint a descriptor may name. */
  readonly expectedEndpoint: {
    readonly kind: 'socket' | 'pipe';
    readonly path: string;
  };
  /** Rejects unless the file is private to this user. */
  readonly verifyPrivateFile: (
    filePath: string,
    signal: AbortSignal,
  ) => Promise<void>;
  /** Waits between Windows file-lock retries; rejects on abort. Defaults to a timer. */
  readonly lockRetryDelay?: (ms: number, signal: AbortSignal) => Promise<void>;
  /**
   * Electron main only (CAN-9855): a child still starting when its launch ran
   * out of time keeps running for a later launch to adopt. The host must stop
   * it at quit; a CLI leaves this off, so a failed launch never outlives it.
   */
  readonly retainStartingDaemon?: boolean;
  /** How long a kept child may be adopted, from its spawn; defaults to 5 minutes. */
  readonly retainedDaemonMaxAgeMs?: number;
}

export type CanopyDaemonHostLaunch = Omit<
  CanopyDaemonLaunchOptions<never>,
  'attach' | 'dispose' | 'signal'
> & {
  /** The host guards transport setup with the same directory identity as discovery. */
  readonly verifyRuntime: (signal: AbortSignal) => Promise<void>;
};

/** Value-free marker: the claim handle follows on stdin, never in argv or env. */
export const CANOPY_DAEMON_CLAIM_HANDOFF_ENV = 'CANOPY_DAEMON_CLAIM_HANDOFF';
/** The handoff marker whose stdin payload also carries an owner secret (CAN-5771). */
export const CANOPY_DAEMON_OWNER_HANDOFF = 'stdin-owner-v1';
/** The owner handoff that also names the launcher process (CAN-6986). */
export const CANOPY_DAEMON_OWNER_HANDOVER_HANDOFF = 'stdin-owner-v2';
const MAX_HANDOFF_BYTES = 4096;
const MAX_FILE_BYTES = 64 * 1024;
const MAX_FILE_OBSERVATIONS = 3;
/**
 * Windows sharing violations (antivirus, indexers, a writer's open handle)
 * surface as these codes. Mirrors core-platform's secure-files rename retry
 * without importing it: 5 tries, 50 ms × attempt, about 500 ms in total.
 */
const LOCK_CODES: ReadonlySet<unknown> = new Set(['EPERM', 'EBUSY', 'EACCES']);
const LOCK_ATTEMPTS = 5;
const LOCK_DELAY_MS = 50;
const FORCED_STOP_MS = 2_000;
/**
 * CAN-9855: a kept child older than this is stopped and replaced, so a hung
 * one doesn't block every later launch until quit.
 */
const RETAINED_DAEMON_MAX_AGE_MS = 300_000;
const TOKEN_NAME =
  /^core-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.token$/;

const failure = (message: string): CanopyClientError =>
  canopyConnectError('failed_precondition', message);

/**
 * A launcher's trimmed override for an owned daemon child, or undefined when
 * unset or blank. Windows names are case-insensitive, so case variants are
 * folded and refused when they disagree; POSIX reads the exact name.
 */
export function launcherStorageOverride(
  source: Readonly<Record<string, string | undefined>>,
  name: string,
  platform: CanopyDaemonHostLaunchOptions['platform'],
): string | undefined {
  const values = Object.entries(source)
    .filter(
      ([key, value]) =>
        (platform === 'win32' ? key.toUpperCase() : key) === name &&
        value !== undefined,
    )
    .map(([, value]) => value);
  if (new Set(values).size > 1)
    throw failure('Conflicting storage override environment values.');
  return values[0]?.trim() || undefined;
}

const field = (value: unknown, key: string): unknown =>
  typeof value === 'object' && value !== null
    ? Object.getOwnPropertyDescriptor(value, key)?.value
    : undefined;

const absent = (error: unknown): boolean => field(error, 'code') === 'ENOENT';

const timerDelay = async (ms: number, signal?: AbortSignal): Promise<void> => {
  try {
    await sleep(ms, undefined, signal ? { signal } : undefined);
  } catch (error) {
    signal?.throwIfAborted();
    throw error;
  }
};

/**
 * The Windows file-lock backoff shared by every private-file check on a
 * discovery path: waits 50 ms times the 1-based attempt; rejects on abort.
 * Host permission checks reuse it so both layers keep one schedule.
 */
export const waitForCanopyFileLockRetry = (
  attempt: number,
  signal?: AbortSignal,
): Promise<void> => timerDelay(LOCK_DELAY_MS * attempt, signal);

/**
 * A host's private-path refusal names this step, which every port read then
 * keeps; any other typed host error crosses unchanged.
 */
function withPrepareStep(error: CanopyClientError): CanopyClientError {
  const { details } = error.payload;
  if (
    canopyLaunchDetails(error).privacy === undefined ||
    typeof details !== 'object' ||
    details === null ||
    Array.isArray(details)
  )
    return error;
  return new CanopyClientError({
    ...error.payload,
    details: { ...details, operation: 'prepare_runtime' },
  });
}

type PrivateObservation =
  | { readonly kind: 'read'; readonly text: string | null }
  | { readonly kind: 'changed' };

/** Composes launcher inputs; the caller adds attach, dispose, and its signal. */
export function createCanopyDaemonHostLaunch(
  options: CanopyDaemonHostLaunchOptions,
): CanopyDaemonHostLaunch {
  const { dataRoot, executable, platform, supervision } = options;
  const { expectedEndpoint } = options;
  const paths = platform === 'win32' ? path.win32 : path.posix;
  if (!paths.isAbsolute(dataRoot) || !paths.isAbsolute(executable))
    throw canopyConnectError(
      'invalid_argument',
      'Host paths must be absolute.',
    );
  const runtime = paths.join(dataRoot, 'runtime');
  let runtimeIdentity: { dev: number; ino: number } | undefined;
  async function verifyRuntime(signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    const missing = (): never => {
      signal.throwIfAborted();
      throw failure('Core runtime directory is unavailable.');
    };
    const stat = await lstat(runtime).catch(missing);
    if (
      !stat.isDirectory() ||
      (await realpath(runtime).catch(missing)) !== runtime ||
      (runtimeIdentity &&
        (runtimeIdentity.dev !== stat.dev || runtimeIdentity.ino !== stat.ino))
    )
      throw failure('Core runtime directory was replaced.');
    runtimeIdentity ??= { dev: stat.dev, ino: stat.ino };
    signal.throwIfAborted();
  }
  async function prepare(signal: AbortSignal): Promise<void> {
    try {
      if (runtimeIdentity) await verifyRuntime(signal);
      await options.prepareRuntime(signal);
      await verifyRuntime(signal);
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof CanopyClientError) throw withPrepareStep(error);
      throw canopyConnectError(
        'failed_precondition',
        'Core runtime directory validation failed.',
        canopyLaunchStepDetails('prepare_runtime')(error),
      );
    }
  }

  const lockRetryDelay = options.lockRetryDelay ?? timerDelay;
  const locked = (error: unknown): boolean =>
    platform === 'win32' && LOCK_CODES.has(field(error, 'code'));

  /**
   * One whole observation: lstat, permission check, open, identity, read.
   * `changed` means the path was replaced or vanished mid-read.
   */
  async function observePrivate(
    file: string,
    signal: AbortSignal,
  ): Promise<PrivateObservation> {
    const before = await lstat(file, { bigint: true }).catch((error) => {
      if (absent(error)) return null;
      throw error;
    });
    if (before === null) return { kind: 'read', text: null };
    if (before.isSymbolicLink())
      throw failure('Core runtime file is a symbolic link.');
    try {
      try {
        await options.verifyPrivateFile(file, signal);
      } catch (verifyError) {
        signal.throwIfAborted();
        const current = await lstat(file, { bigint: true }).catch((error) => {
          if (absent(error)) return null;
          throw error;
        });
        // Publication can unlink the verifier's open inode. Revalidate the new path.
        if (
          current === null ||
          current.dev !== before.dev ||
          current.ino !== before.ino
        )
          return { kind: 'changed' };
        throw canopyConnectError(
          'failed_precondition',
          'Core runtime file is exposed.',
          canopyLaunchStepDetails('verify_private_file')(verifyError),
        );
      }
      signal.throwIfAborted();
      const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
      const handle = await open(file, flags);
      try {
        const stat = await handle.stat({ bigint: true });
        // Never read a replacement that the permission check did not validate.
        if (stat.dev !== before.dev || stat.ino !== before.ino)
          return { kind: 'changed' };
        if (!stat.isFile() || stat.size > MAX_FILE_BYTES)
          throw failure('Core runtime file is not a bounded regular file.');
        return {
          kind: 'read',
          text: await handle.readFile({ encoding: 'utf8', signal }),
        };
      } finally {
        // Closed before any lock retry waits: an open handle can hold the lock.
        await handle.close();
      }
    } catch (error) {
      signal.throwIfAborted();
      if (absent(error)) return { kind: 'changed' };
      throw error;
    }
  }

  /**
   * A private, non-symlink, bounded regular file, or `null` when absent. Never
   * unlinks. On Windows a lock error re-runs the whole observation so the
   * identity and privacy checks hold for the read that succeeds; lock retries
   * have their own budget and never consume a file observation. A verifier
   * failure is not retried here: the host's `verifyPrivateFile` retries its
   * own lock reasons (Electron's `privatePath`).
   */
  async function readPrivate(
    file: string,
    signal: AbortSignal,
  ): Promise<string | null> {
    let lockAttempts = 1;
    let observations = 0;
    while (observations < MAX_FILE_OBSERVATIONS) {
      signal.throwIfAborted();
      let observed: PrivateObservation;
      try {
        observed = await observePrivate(file, signal);
      } catch (error) {
        signal.throwIfAborted();
        // Out of attempts: the raw error crosses so its errno reaches the details.
        if (!locked(error) || lockAttempts >= LOCK_ATTEMPTS) throw error;
        await lockRetryDelay(LOCK_DELAY_MS * lockAttempts, signal);
        lockAttempts += 1;
        continue;
      }
      if (observed.kind === 'read') return observed.text;
      observations += 1;
    }
    // Churn is not absence: neither spawn from it nor call a live token missing.
    signal.throwIfAborted();
    throw failure('Core runtime file changed during read.');
  }

  const isOwnToken = (ref: unknown): ref is string =>
    typeof ref === 'string' &&
    paths.dirname(ref) === runtime &&
    TOKEN_NAME.test(paths.basename(ref));

  const descriptor: CanopyRuntimeDescriptorSource = {
    async read(signal) {
      await prepare(signal);
      const text = await readPrivate(paths.join(runtime, 'core.json'), signal);
      await verifyRuntime(signal);
      if (text === null) return null;
      let raw: unknown;
      try {
        raw = JSON.parse(text);
      } catch {
        throw failure('Core runtime descriptor is malformed.');
      }
      // Foreign references fail closed before any token read or connect.
      const endpoint = field(raw, 'endpoint');
      if (
        field(endpoint, 'kind') !== expectedEndpoint.kind ||
        field(endpoint, 'path') !== expectedEndpoint.path ||
        !isOwnToken(field(raw, 'tokenRef'))
      )
        throw failure('Core runtime descriptor names a foreign reference.');
      return raw;
    },
    async readToken(tokenRef, signal) {
      if (!isOwnToken(tokenRef))
        throw failure('Core token reference is foreign.');
      await prepare(signal);
      const secret = await readPrivate(tokenRef, signal);
      await verifyRuntime(signal);
      // Only absence: churn and lock exhaustion already threw in readPrivate.
      if (secret === null) return null;
      if (!/^[0-9a-f]{64}$/.test(secret))
        throw failure('Core token is missing or malformed.');
      return secret;
    },
  };

  const owned = new WeakMap<
    CanopySpawnedDaemon,
    {
      child: CanopyOwnedDaemonChild;
      removeAbort: () => void;
      spawnedAt: number;
      committed: boolean;
    }
  >();
  const retainedMaxAgeMs =
    options.retainedDaemonMaxAgeMs ?? RETAINED_DAEMON_MAX_AGE_MS;
  let retained:
    | {
        readonly daemon: CanopySpawnedDaemon;
        releaseClaim: (() => Promise<void>) | undefined;
        /** Its root exited: never adopted again, only stopped. */
        exited: boolean;
      }
    | undefined;
  /** Drops the kept child; `stopped` (exit confirmed) frees its claim. */
  const forget = (daemon: CanopySpawnedDaemon, stopped: boolean): void => {
    if (retained?.daemon !== daemon) return;
    const { releaseClaim } = retained;
    retained = undefined;
    if (stopped) void releaseClaim?.().catch(() => undefined);
  };
  const retention: Pick<
    CanopyDaemonSupervisor,
    'retainDaemon' | 'retainedDaemon'
  > = {
    retainDaemon(daemon, releaseClaim) {
      const state = owned.get(daemon);
      if (!state) throw failure('Core process is not owned by this host.');
      if (retained?.daemon === daemon) return;
      // A committed child serves and outlives this host; never keep it again.
      if (state.committed) throw failure('Core process is already committed.');
      // One kept child at a time; the launcher stops a second one.
      if (retained) throw failure('Another starting core is already kept.');
      state.removeAbort();
      const kept = { daemon, releaseClaim, exited: false };
      retained = kept;
      const onExit = async (): Promise<void> => {
        if (retained !== kept) return;
        kept.exited = true;
        // Its group outlives the root until stopped (PlatformOwnedChild).
        // Only a confirmed stop frees the claim; otherwise it stays kept,
        // expired, so the next launch or quit retries the stop.
        const stopped = await state.child
          .terminate(AbortSignal.timeout(FORCED_STOP_MS))
          .then(
            () => true,
            () => false,
          );
        if (stopped) forget(daemon, true);
      };
      void daemon.exited.then(onExit, onExit);
    },
    retainedDaemon: () => {
      if (!retained) return undefined;
      const { daemon, exited } = retained;
      const spawnedAt = owned.get(daemon)?.spawnedAt ?? 0;
      return {
        daemon,
        expired: exited || performance.now() - spawnedAt > retainedMaxAgeMs,
      };
    },
  };

  const supervisor: CanopyDaemonSupervisor = {
    ...(options.retainStartingDaemon && retention),
    async inspectProcess(pid, signal) {
      const observed = await supervision.inspectProcess({ pid, signal });
      if (observed.state === 'running')
        return { startIdentity: observed.startIdentity };
      if (observed.state === 'absent') return null;
      throw canopyConnectError(
        'capability_unavailable',
        'Core process identity is unverifiable on this host.',
      );
    },

    async spawnDaemon(command) {
      command.signal.throwIfAborted();
      await prepare(command.signal);
      if (command.executable !== executable)
        throw failure('Core executable is not the trusted host executable.');
      const { claimHandle } = command;
      const migration =
        options.migration &&
        (await launcherHardened(options.migration, command.signal))
          ? options.migration
          : undefined;
      const migrationAuth = migration
        ? {
            secret: randomBytes(32).toString('hex'),
            dataRootHash: createHash('sha256').update(dataRoot).digest('hex'),
          }
        : undefined;
      const { ownerCredential } = options;
      // CAN-9055 B3-pre: a migration launch is owned too, so it carries the owner.
      const owner = ownerCredential && {
        secret: ownerCredential.rotate(),
        ...(options.ownerHandover && {
          pid: options.ownerHandover.process.pid,
          startIdentity: options.ownerHandover.process.startIdentity,
        }),
      };
      const handoff = migrationAuth
        ? JSON.stringify({
            claim: claimHandle ?? null,
            auth: migrationAuth,
            ...(owner && { owner }),
          })
        : owner
          ? JSON.stringify({ claim: claimHandle ?? null, owner })
          : claimHandle && JSON.stringify(claimHandle);
      if (handoff && Buffer.byteLength(handoff) > MAX_HANDOFF_BYTES)
        throw failure('Core startup claim handoff is too large.');
      const env: Record<string, string> = {
        ...supervision.childEnvironment({ source: options.environmentSource }),
        ...(handoff
          ? {
              [CANOPY_DAEMON_CLAIM_HANDOFF_ENV]: migrationAuth
                ? 'stdin-migration-v1'
                : ownerCredential
                  ? options.ownerHandover
                    ? CANOPY_DAEMON_OWNER_HANDOVER_HANDOFF
                    : CANOPY_DAEMON_OWNER_HANDOFF
                  : 'stdin-v1',
            }
          : {}),
      };
      for (const name of [
        'CANOPY_DATA_DIR',
        'CANOPY_SECURE_DATA_DIR',
        // The daemon honours it only in dev and test builds (CAN-7524).
        'CANOPY_BUNDLED_RESOURCES_DIR',
      ]) {
        const value = launcherStorageOverride(
          options.environmentSource,
          name,
          platform,
        );
        // Owned children need not inherit the launcher's working directory.
        if (value) env[name] = paths.resolve(value);
      }
      // CAN-9911 / CAN-9912: forward optional provider config locations so
      // core-daemon reads the same Codex, Claude, T3 Code and OpenCode stores
      // as its launcher (the external project presence probe reads all four).
      // Omit conflicting case variants or control characters rather than
      // blocking daemon startup.
      for (const providerDirKey of [
        'CODEX_HOME',
        'CLAUDE_CONFIG_DIR',
        'T3CODE_HOME',
        'OPENCODE_DB',
        // Development Claude overrides, as the daemon's discovery resolver
        // reads them: every <BRAND>_CLAUDE_BINARY_PATH (the daemon applies
        // its own brand first, then CANOPY_), then CLAUDE_CODE_EXECUTABLE.
        ...(options.runtimeMode === 'dev'
          ? [
              ...new Set(
                Object.keys(options.environmentSource)
                  .map((key) =>
                    platform === 'win32' ? key.toUpperCase() : key,
                  )
                  .filter((key) =>
                    /^[A-Z][A-Z0-9_]*_CLAUDE_BINARY_PATH$/.test(key),
                  ),
              ),
              'CLAUDE_CODE_EXECUTABLE',
            ]
          : []),
      ]) {
        const values = Object.entries(options.environmentSource)
          .filter(
            ([key, value]) =>
              (platform === 'win32' ? key.toUpperCase() : key) ===
                providerDirKey && value !== undefined,
          )
          .map(([, value]) => value);
        if (new Set(values).size === 1) {
          const dirValue = values[0]?.trim();
          if (
            dirValue &&
            Array.from(dirValue).every((ch) => ch >= ' ' && ch !== '\x7f')
          ) {
            // Never turn a bare executable into a path in the launcher's
            // checkout. The daemon worker validates the absolute override.
            if (
              providerDirKey.endsWith('_BINARY_PATH') ||
              providerDirKey === 'CLAUDE_CODE_EXECUTABLE'
            ) {
              if (paths.isAbsolute(dirValue)) env[providerDirKey] = dirValue;
            } else env[providerDirKey] = paths.resolve(dirValue);
          }
        }
      }
      // CAN-10794: the login name, which Claude Code uses as the Keychain
      // account of its macOS login. Without USER, `claude auth status` in
      // the daemon reports signed out. Kept out of
      // supervision.childEnvironment like the tokens below.
      if (platform !== 'win32') {
        for (const name of ['USER', 'LOGNAME']) {
          const value = options.environmentSource[name];
          if (
            value?.trim() &&
            Array.from(value).every((ch) => ch >= ' ' && ch !== '\x7f')
          )
            env[name] = value;
        }
      }
      // CAN-9911 (M8): forward only GITHUB_TOKEN and GH_TOKEN to core-daemon
      // so private-repository skill installs keep working without broadening
      // supervision.childEnvironment (which also serves W5 maintenance and
      // other supervised children). Core-daemon strips both variables before
      // launching execution hosts and user-facing child processes. Omit blank,
      // header-unsafe, or conflicting case variants rather than blocking launch.
      for (const tokenKey of ['GITHUB_TOKEN', 'GH_TOKEN'] as const) {
        const values = Object.entries(options.environmentSource)
          .filter(
            ([key, value]) =>
              (platform === 'win32' ? key.toUpperCase() : key) === tokenKey &&
              value !== undefined,
          )
          .map(([, value]) => value);
        if (new Set(values).size === 1) {
          const tokenValue = values[0]?.trim();
          if (tokenValue && /^[\x21-\x7e]{1,4096}$/.test(tokenValue)) {
            env[tokenKey] = tokenValue;
          }
        }
      }
      // CAN-9909: forward standard proxy environment variables and branded
      // speech-model development override URLs to core-daemon. Control
      // characters in proxy URLs are replaced with an explicit invalid
      // sentinel so core-daemon fails closed instead of silently bypassing
      // the configured proxy.
      const isCleanEnvValue = (value: string): boolean =>
        Array.from(value).every((ch) => ch >= ' ' && ch !== '\x7f');
      const isCleanNoProxyValue = (value: string): boolean =>
        Array.from(value).every(
          (ch) => ch === '\t' || (ch >= ' ' && ch !== '\x7f'),
        );
      const PROXY_URL_NAMES = new Set([
        'HTTP_PROXY',
        'HTTPS_PROXY',
        'ALL_PROXY',
      ]);
      for (const [key, rawValue] of Object.entries(options.environmentSource)) {
        if (rawValue === undefined) continue;
        const upper = key.toUpperCase();
        const isProxyUrl = PROXY_URL_NAMES.has(upper);
        const isNoProxy = upper === 'NO_PROXY';
        if (isProxyUrl || isNoProxy) {
          if (
            platform !== 'win32' &&
            key !== upper &&
            key !== upper.toLowerCase()
          ) {
            continue;
          }
          const targetKey = platform === 'win32' ? upper : key;
          if (env[targetKey] !== undefined && key !== upper) continue;
          if (isNoProxy) {
            const trimmed = rawValue.trim();
            if (trimmed && isCleanNoProxyValue(trimmed)) {
              env[targetKey] = trimmed;
            }
          } else {
            if (!isCleanEnvValue(rawValue)) {
              env[targetKey] = 'invalid://control-char-in-proxy-env';
            } else {
              const trimmed = rawValue.trim();
              if (trimmed) {
                env[targetKey] = trimmed;
              }
            }
          }
          continue;
        }
        if (/^[A-Z0-9_]+_DEV_SPEECH_MODEL_BASE_URL$/i.test(key)) {
          const trimmed = rawValue.trim();
          if (trimmed && isCleanEnvValue(trimmed)) {
            env[key] = trimmed;
          }
        }
      }
      // CAN-9909: forward the brand's Cursor home relocation
      // (<BRAND>_CURSOR_USER_HOME) so the daemon's provider carry-over count
      // reads the same Cursor, agents and Grok roots as its launcher. POSIX
      // reads the exact upper-case name; Windows folds case variants to the
      // upper-case name the daemon reads. A name whose raw variants disagree
      // (even only in surrounding whitespace) or whose value carries a
      // control character anywhere is omitted rather than blocking startup.
      // A blank value is omitted; any other is resolved verbatim, untrimmed,
      // as chat discovery reads it (getBrandEnv).
      const cursorHomes = new Map<string, Set<string>>();
      for (const [key, rawValue] of Object.entries(options.environmentSource)) {
        if (rawValue === undefined) continue;
        const name = platform === 'win32' ? key.toUpperCase() : key;
        if (!/^[A-Z][A-Z0-9_]*_CURSOR_USER_HOME$/.test(name)) continue;
        const values = cursorHomes.get(name) ?? new Set<string>();
        values.add(rawValue);
        cursorHomes.set(name, values);
      }
      for (const [name, values] of cursorHomes) {
        const [raw] = values;
        if (values.size !== 1 || raw === undefined || !isCleanEnvValue(raw))
          continue;
        if (raw.trim()) env[name] = paths.resolve(raw);
      }
      // CAN-9909: the folders the launcher resolved win, so the daemon reads
      // exactly the provider homes its launcher reads. CODEX_HOME and the
      // Cursor home are forwarded verbatim, control characters included, so
      // the daemon never falls back to another folder than the launcher's; a
      // blank one is omitted along with anything forwarded under its name.
      // HOME must be clean (an unclean one is left as the allowlist had it).
      const homes = options.providerHomes;
      if (homes) {
        const { name } = homes.cursorUserHome;
        if (!/^[A-Z][A-Z0-9_]*_CURSOR_USER_HOME$/.test(name))
          throw failure('Invalid Cursor home variable name.');
        for (const [key, value] of [
          ['HOME', homes.home],
          ['CODEX_HOME', homes.codexHome],
          [name, homes.cursorUserHome.value],
        ] as const) {
          if (value === undefined) continue;
          if (key === 'HOME') {
            if (value.trim() && isCleanEnvValue(value))
              env[key] = paths.resolve(value);
          } else if (value.trim()) env[key] = paths.resolve(value);
          else delete env[key];
        }
      }
      const children = options.ownedChildren;
      if (!children)
        throw canopyConnectError(
          'capability_unavailable',
          'Core child ownership is unavailable.',
        );
      const spawnRequest = {
        executable,
        // A declined migration launches without the channel it would name.
        args: migration
          ? command.args
          : command.args.filter((arg) => arg !== '--migration-channel'),
        environment: env,
        ...(handoff ? { stdin: handoff } : {}),
      };
      const child = await (
        migration && migrationAuth
          ? migration.spawn(spawnRequest, migrationAuth, command.signal)
          : children.spawn(spawnRequest)
      ).catch((error: unknown) => {
        // The closed native reason (not the child error's text) tells a missing addon from a blocked one.
        const launchDetails = canopyLaunchDetails({
          nativeStage: field(error, 'reason'),
          errno: field(error, 'spawnErrno'),
          win32Error: field(error, 'spawnWin32'),
          // Tells the process start's own refusal from another step's errno.
          operation: 'spawn',
        });
        const details = Object.keys(launchDetails).length
          ? launchDetails
          : undefined;
        if (field(error, 'code') === 'unavailable')
          throw Object.assign(
            canopyConnectError('unavailable', 'Core cleanup failed.', details),
            {
              cleanupUnconfirmed: true,
            },
          );
        throw field(error, 'code') === 'capability_unavailable'
          ? canopyConnectError(
              'capability_unavailable',
              'Core child ownership is unavailable.',
              details,
            )
          : canopyConnectError(
              'failed_precondition',
              'Core executable could not be started.',
              details,
            );
      });
      ownerCredential?.recordSpawn({ pid: child.pid });
      const daemon: CanopySpawnedDaemon = {
        pid: child.pid,
        exited: child.exited,
        ...(migrationAuth && { migrationChannel: true }),
      };
      const abort = (): void => {
        // The launcher joins this same idempotent cleanup and reports any failure.
        void child
          .terminate(AbortSignal.timeout(FORCED_STOP_MS))
          .catch(() => undefined);
      };
      const removeAbort = (): void =>
        command.signal.removeEventListener('abort', abort);
      owned.set(daemon, {
        child,
        removeAbort,
        spawnedAt: performance.now(),
        committed: false,
      });
      command.signal.addEventListener('abort', abort, { once: true });
      if (command.signal.aborted) abort();
      return daemon;
    },

    commitDaemon(daemon, signal) {
      const state = owned.get(daemon);
      if (!state) throw failure('Core process is not owned by this host.');
      state.child.commit(signal);
      state.committed = true;
      state.removeAbort();
      // A committed child owns its claim.
      forget(daemon, false);
    },

    async terminateDaemon(daemon, signal) {
      const state = owned.get(daemon);
      if (!state) throw failure('Core process is not owned by this host.');
      try {
        await state.child.terminate(signal);
        state.removeAbort();
        forget(daemon, true);
      } catch {
        throw canopyConnectError(
          'unavailable',
          'Core process cleanup could not be confirmed.',
        );
      }
    },
  };

  return {
    verifyRuntime: prepare,
    dataRoot,
    dataRootHash: createHash('sha256').update(dataRoot).digest('hex'),
    runtimeMode: options.runtimeMode,
    secureStorageLayout: options.secureStorageLayout,
    daemon: {
      executable,
      ...(options.migration && { migrationChannel: true }),
      ...(options.w5Host && { w5Host: true }),
    },
    ...(options.beforeSpawn && { beforeSpawn: options.beforeSpawn }),
    ports: {
      descriptor,
      supervisor,
      ...(options.claim ? { claim: options.claim } : {}),
    },
    platform,
  };
}
