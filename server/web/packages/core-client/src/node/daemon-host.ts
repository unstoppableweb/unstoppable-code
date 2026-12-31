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
  hardenLauncher?(signal: AbortSignal): Promise<boolean>;
}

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

export interface CanopyDaemonProviderHomes {
  readonly home?: string;
  readonly codexHome?: string;
  readonly cursorUserHome: { readonly name: string; readonly value: string };
}

export interface CanopyDaemonHostLaunchOptions {
  readonly dataRoot: string;
  readonly runtimeMode: 'prod' | 'rc' | 'dev';
  readonly secureStorageLayout?: string;
  readonly executable: string;
  readonly platform: 'darwin' | 'win32' | 'linux';
  readonly supervision: CanopyDaemonHostSupervision;
  readonly ownedChildren?: CanopyOwnedDaemonChildren;
  readonly migration?: CanopyDaemonMigrationLaunch;
  readonly ownerCredential?: DaemonOwnerCredential;
  readonly ownerHandover?: {
    readonly process: { readonly pid: number; readonly startIdentity: string };
  };
  readonly w5Host?: boolean;
  readonly beforeSpawn?: CanopyDaemonBeforeSpawn;
  readonly environmentSource: Environment;
  readonly providerHomes?: CanopyDaemonProviderHomes;
  readonly claim?: CanopyStartupClaimPort;
  readonly prepareRuntime: (signal: AbortSignal) => Promise<void>;
  readonly expectedEndpoint: {
    readonly kind: 'socket' | 'pipe';
    readonly path: string;
  };
  readonly verifyPrivateFile: (
    filePath: string,
    signal: AbortSignal,
  ) => Promise<void>;
  readonly lockRetryDelay?: (ms: number, signal: AbortSignal) => Promise<void>;
  readonly retainStartingDaemon?: boolean;
  readonly retainedDaemonMaxAgeMs?: number;
}

export type CanopyDaemonHostLaunch = Omit<
  CanopyDaemonLaunchOptions<never>,
  'attach' | 'dispose' | 'signal'
> & {
  readonly verifyRuntime: (signal: AbortSignal) => Promise<void>;
};

export const CANOPY_DAEMON_CLAIM_HANDOFF_ENV = 'CANOPY_DAEMON_CLAIM_HANDOFF';
export const CANOPY_DAEMON_OWNER_HANDOFF = 'stdin-owner-v1';
export const CANOPY_DAEMON_OWNER_HANDOVER_HANDOFF = 'stdin-owner-v2';
const MAX_HANDOFF_BYTES = 4096;
const MAX_FILE_BYTES = 64 * 1024;
const MAX_FILE_OBSERVATIONS = 3;
const LOCK_CODES: ReadonlySet<unknown> = new Set(['EPERM', 'EBUSY', 'EACCES']);
const LOCK_ATTEMPTS = 5;
const LOCK_DELAY_MS = 50;
const FORCED_STOP_MS = 2_000;
const RETAINED_DAEMON_MAX_AGE_MS = 300_000;
const TOKEN_NAME =
  /^core-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.token$/;

const failure = (message: string): CanopyClientError =>
  canopyConnectError('failed_precondition', message);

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

export const waitForCanopyFileLockRetry = (
  attempt: number,
  signal?: AbortSignal,
): Promise<void> => timerDelay(LOCK_DELAY_MS * attempt, signal);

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
        if (stat.dev !== before.dev || stat.ino !== before.ino)
          return { kind: 'changed' };
        if (!stat.isFile() || stat.size > MAX_FILE_BYTES)
          throw failure('Core runtime file is not a bounded regular file.');
        return {
          kind: 'read',
          text: await handle.readFile({ encoding: 'utf8', signal }),
        };
      } finally {
        await handle.close();
      }
    } catch (error) {
      signal.throwIfAborted();
      if (absent(error)) return { kind: 'changed' };
      throw error;
    }
  }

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
        if (!locked(error) || lockAttempts >= LOCK_ATTEMPTS) throw error;
        await lockRetryDelay(LOCK_DELAY_MS * lockAttempts, signal);
        lockAttempts += 1;
        continue;
      }
      if (observed.kind === 'read') return observed.text;
      observations += 1;
    }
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
        exited: boolean;
      }
    | undefined;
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
      if (state.committed) throw failure('Core process is already committed.');
      if (retained) throw failure('Another starting core is already kept.');
      state.removeAbort();
      const kept = { daemon, releaseClaim, exited: false };
      retained = kept;
      const onExit = async (): Promise<void> => {
        if (retained !== kept) return;
        kept.exited = true;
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
        'CANOPY_BUNDLED_RESOURCES_DIR',
      ]) {
        const value = launcherStorageOverride(
          options.environmentSource,
          name,
          platform,
        );
        if (value) env[name] = paths.resolve(value);
      }
      for (const providerDirKey of [
        'CODEX_HOME',
        'CLAUDE_CONFIG_DIR',
        'CANOPY_CLAUDE_DESKTOP_DATA_DIR',
        'T3CODE_HOME',
        'OPENCODE_DB',
        ...(platform === 'linux' ? [] : ['XDG_DATA_HOME']),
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
            if (
              providerDirKey.endsWith('_BINARY_PATH') ||
              providerDirKey === 'CLAUDE_CODE_EXECUTABLE' ||
              providerDirKey === 'XDG_DATA_HOME'
            ) {
              if (paths.isAbsolute(dirValue)) env[providerDirKey] = dirValue;
            } else env[providerDirKey] = paths.resolve(dirValue);
          }
        }
      }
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
      const extraCaValues = new Set(
        Object.entries(options.environmentSource)
          .filter(
            ([key, value]) =>
              (platform === 'win32' ? key.toUpperCase() : key) ===
                'NODE_EXTRA_CA_CERTS' && value !== undefined,
          )
          .map(([, value]) => value),
      );
      const [extraCa] = extraCaValues;
      if (
        extraCaValues.size === 1 &&
        extraCa?.trim() &&
        Array.from(extraCa).every((ch) => ch >= ' ' && ch !== '\x7f')
      )
        env.NODE_EXTRA_CA_CERTS = paths.resolve(extraCa);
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
        const launchDetails = canopyLaunchDetails({
          nativeStage: field(error, 'reason'),
          errno: field(error, 'spawnErrno'),
          win32Error: field(error, 'spawnWin32'),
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
