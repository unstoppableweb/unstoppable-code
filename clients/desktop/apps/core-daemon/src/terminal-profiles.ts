import { execFile } from 'node:child_process';
import type {
  UserEnvironment,
  UserEnvironmentPort,
} from '@canopy/core-platform/user-environment';
import {
  findExecutableOnPath,
  resolveWindowsGitBash,
} from '@canopy/core-platform/windows-shells';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
  type RuntimeModule,
} from '@canopy/core-runtime';
import {
  TerminalShells,
  type TerminalShellHostPort,
} from '@canopy/core-runtime/node/terminal';
import {
  WORKER_TERMINAL_PROFILE_QUERY_DEFINITIONS,
  type WorkerTerminalProfile,
  type WorkerTerminalProfileListResult,
  type WorkerTerminalProfileShellKind,
} from '@canopy/protocol/canopy-core';
import { getGitExecutableDetectionMode } from '@canopy/protocol/git-executable';
import type { TerminalShellProfile } from '@canopy/protocol/terminal';

interface DaemonTerminalProfilesOptions {
  readonly os: PlatformOperatingSystem;
  readonly arch?: string;
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly userEnvironment?: Pick<UserEnvironmentPort, 'snapshot'> &
    Partial<Pick<UserEnvironmentPort, 'ready'>>;
  /**
   * Resolves the Windows Git executable from `preferences.json` or host
   * probing before probing Git Bash, mirroring Electron main's
   * `detectGitExecutable()` step without mutating `process.env`.
   */
  readonly selectGitExecutable?: (
    signal: AbortSignal,
  ) => Promise<string | null>;
  /** Test seam for Linux account shell lookup (`getent passwd`). */
  readonly accountShell?: () => Promise<string | undefined>;
  /** Test seam for PATH executable resolution. */
  readonly findOnPath?: (name: string) => string | null;
  /** Test seam for Windows Git Bash resolution. */
  readonly windowsGitBash?: (
    env: Readonly<Record<string, string | undefined>>,
  ) => string | null;
}

export type DaemonTerminalProfilesOverrides = Partial<
  Omit<DaemonTerminalProfilesOptions, 'environment'>
> & {
  readonly environment?: Readonly<Record<string, string | undefined>>;
};

function readEnvVar(
  env: Readonly<Record<string, string | undefined>>,
  name: string,
  os: PlatformOperatingSystem,
): string | undefined {
  const direct = env[name];
  if (direct !== undefined || os !== 'win32') return direct;
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(env)) {
    if (key.toLowerCase() === lower && value !== undefined) {
      return value;
    }
  }
  return undefined;
}

function buildWindowsProfileEnv(
  environment: Readonly<Record<string, string | undefined>>,
  gitExecutable: string | null,
): Readonly<Record<string, string | undefined>> {
  const programFiles = readEnvVar(environment, 'ProgramFiles', 'win32');
  const programFilesX86 = readEnvVar(environment, 'ProgramFiles(x86)', 'win32');
  const localAppData = readEnvVar(environment, 'LOCALAPPDATA', 'win32');
  const comSpec = readEnvVar(environment, 'ComSpec', 'win32');
  const existingGit = readEnvVar(environment, 'CANOPY_GIT_EXECUTABLE', 'win32');
  return {
    ...environment,
    ...(programFiles !== undefined ? { ProgramFiles: programFiles } : {}),
    ...(programFilesX86 !== undefined
      ? { 'ProgramFiles(x86)': programFilesX86 }
      : {}),
    ...(localAppData !== undefined ? { LOCALAPPDATA: localAppData } : {}),
    ...(comSpec !== undefined ? { ComSpec: comSpec } : {}),
    ...(gitExecutable !== null
      ? { CANOPY_GIT_EXECUTABLE: gitExecutable }
      : existingGit !== undefined
        ? { CANOPY_GIT_EXECUTABLE: existingGit }
        : {}),
  };
}

const LINUX_GETENT_TIMEOUT_MS = 1_000;
const LINUX_GETENT_MAX_BUFFER_BYTES = 16 * 1024;
const LINUX_PROBE_STRIPPED_KEYS = new Set([
  'BASH_ENV',
  'ENV',
  'SHELLOPTS',
  'BASHOPTS',
  'GCONV_PATH',
  'GLIBC_TUNABLES',
  'NODE_OPTIONS',
]);

function linuxProbeEnv(
  environment: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const sanitized: Record<string, string> = {};
  for (const [key, value] of Object.entries(environment)) {
    if (value === undefined) continue;
    const upper = key.toUpperCase();
    if (
      upper.startsWith('LD_') ||
      upper.startsWith('DYLD_') ||
      upper.startsWith('BASH_FUNC_') ||
      LINUX_PROBE_STRIPPED_KEYS.has(upper)
    ) {
      continue;
    }
    sanitized[key] = value;
  }
  return sanitized;
}

/**
 * Bounded `/usr/bin/getent passwd <real UID>` lookup matching Electron main's
 * Linux account-shell resolution (1 s, 16 KiB, SIGKILL) without importing
 * `@canopy/execution-engine`. Resolves `undefined` on any probe failure or
 * timeout (never falling back to synchronous `os.userInfo()`, which could
 * block the daemon event loop on the same stalled name-service backend).
 */
function resolveDaemonLinuxAccountShell(
  environment: Readonly<Record<string, string | undefined>>,
): Promise<string | undefined> {
  const uid = process.getuid?.();
  if (uid === undefined || !Number.isSafeInteger(uid) || uid < 0) {
    return Promise.resolve(undefined);
  }
  return new Promise((resolve) => {
    try {
      const child = execFile(
        '/usr/bin/getent',
        ['passwd', String(uid)],
        {
          encoding: 'utf8',
          env: linuxProbeEnv(environment),
          timeout: LINUX_GETENT_TIMEOUT_MS,
          maxBuffer: LINUX_GETENT_MAX_BUFFER_BYTES,
          killSignal: 'SIGKILL',
        },
        (error, stdout) => {
          if (error || typeof stdout !== 'string') {
            resolve(undefined);
            return;
          }
          const records = stdout.trim().split('\n');
          if (records.length !== 1) {
            resolve(undefined);
            return;
          }
          const fields = records[0].split(':');
          resolve(
            fields.length === 7 && fields[2] === String(uid)
              ? fields[6]
              : undefined,
          );
        },
      );
      child.unref();
    } catch {
      resolve(undefined);
    }
  });
}

const USER_ENVIRONMENT_READY_DEADLINE_MS = 3_000;

async function waitForPosixUserEnvironment(
  userEnvironment:
    | (Pick<UserEnvironmentPort, 'snapshot'> &
        Partial<Pick<UserEnvironmentPort, 'ready'>>)
    | undefined,
  signal: AbortSignal,
): Promise<UserEnvironment | undefined> {
  if (!userEnvironment) return undefined;
  const current = userEnvironment.snapshot();
  if (
    current.status.state !== 'pending' ||
    typeof userEnvironment.ready !== 'function'
  ) {
    return current;
  }
  if (signal.aborted) {
    throw cancelledError();
  }
  let onAbort: (() => void) | undefined;
  const abortPromise = new Promise<never>((_resolve, reject) => {
    onAbort = (): void => {
      reject(cancelledError());
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([
      userEnvironment
        .ready(USER_ENVIRONMENT_READY_DEADLINE_MS)
        .catch(() => userEnvironment.snapshot()),
      abortPromise,
    ]);
  } finally {
    if (onAbort !== undefined) {
      signal.removeEventListener('abort', onAbort);
    }
  }
}

function cancelledError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'cancelled',
    message: 'Terminal profile listing was cancelled.',
    retry: { kind: 'never' },
  });
}

function shellKindForProfile(
  profile: TerminalShellProfile,
): WorkerTerminalProfileShellKind {
  switch (profile.id) {
    case 'bash':
    case 'git-bash':
      return 'bash';
    case 'zsh':
      return 'zsh';
    case 'powershell':
      return 'powershell';
    case 'cmd':
      return 'cmd';
    case 'default': {
      const lower = profile.label.toLowerCase();
      if (lower === 'bash') return 'bash';
      if (lower === 'zsh') return 'zsh';
      if (lower === 'fish') return 'fish';
      if (lower === 'powershell' || lower === 'pwsh') return 'powershell';
      if (lower === 'cmd') return 'cmd';
      return 'custom';
    }
  }
}

function supportsLoginForProfile(
  profile: TerminalShellProfile,
  os: PlatformOperatingSystem,
): boolean {
  switch (profile.id) {
    case 'bash':
    case 'zsh':
    case 'git-bash':
      return true;
    case 'cmd':
    case 'powershell':
      return false;
    case 'default':
      return os !== 'win32';
  }
}

function toWireProfile(
  profile: TerminalShellProfile,
  os: PlatformOperatingSystem,
): WorkerTerminalProfile {
  return {
    profileId: profile.id,
    label: profile.label,
    shellKind: shellKindForProfile(profile),
    isDefault: profile.isDefault,
    supportsLogin: supportsLoginForProfile(profile, os),
    supportsRestore: true,
  };
}

/**
 * Worker-plane module serving `worker.terminal.profile.list` on macOS, Linux,
 * and Windows (`win32: true`, CAN-9905). Kept separate from `terminals.ts` so
 * shell profile discovery runs without a PTY host or Electron main fallback.
 */
export function createDaemonTerminalProfileModule(
  options: DaemonTerminalProfilesOptions,
): RuntimeModule {
  const { os, environment } = options;
  const arch = options.arch ?? process.arch;
  const linuxLoginShells = getGitExecutableDetectionMode(os, arch) === 'linux';
  const accountShellLookup =
    options.accountShell ??
    (linuxLoginShells
      ? (): Promise<string | undefined> =>
          resolveDaemonLinuxAccountShell(environment)
      : (): Promise<string | undefined> => Promise.resolve(undefined));
  const resolveGitBash = options.windowsGitBash ?? resolveWindowsGitBash;

  const resolvePathEnv = (): string => {
    if (os === 'win32') {
      return readEnvVar(environment, 'PATH', 'win32') ?? '';
    }
    const snapshot = options.userEnvironment?.snapshot();
    if (
      snapshot &&
      snapshot.status.state !== 'pending' &&
      snapshot.path.length > 0
    ) {
      return snapshot.path.join(':');
    }
    return environment.PATH ?? '';
  };

  const resolvePosixShell = (
    env: Readonly<Record<string, string | undefined>>,
  ): string | undefined => {
    const explicit = env.SHELL?.trim();
    if (explicit) return explicit;
    // Packaged macOS daemon spawns use childEnvironment, which omits SHELL.
    // Fall back to the daemon's validated UserEnvironment login shell so a
    // Bash/Fish user does not get misclassified as zsh.
    const resolved = options.userEnvironment?.snapshot().shell?.trim();
    return resolved || undefined;
  };

  const windowsPathExt =
    os === 'win32' ? readEnvVar(environment, 'PATHEXT', 'win32') : undefined;

  const findOnPath: TerminalShellHostPort['findOnPath'] =
    options.findOnPath ??
    ((name): string | null =>
      findExecutableOnPath(name, {
        os,
        pathEnv: resolvePathEnv(),
        ...(windowsPathExt !== undefined ? { pathExt: windowsPathExt } : {}),
      }));

  const createHost = (
    hostEnv: Readonly<Record<string, string | undefined>>,
  ): TerminalShellHostPort => ({
    platform: () => os,
    linuxLoginShellsSupported: () => linuxLoginShells,
    accountShell: accountShellLookup,
    findOnPath,
    windowsGitBash: () => (os === 'win32' ? resolveGitBash(hostEnv) : null),
    variable: (name) => {
      if (os !== 'win32' && name === 'SHELL') {
        return resolvePosixShell(hostEnv);
      }
      return readEnvVar(hostEnv, name, os);
    },
  });

  // Non-Windows keeps one TerminalShells instance to retain the 5-minute Linux
  // account-shell cache across requests. Windows constructs per request so
  // concurrent git-executable resolutions never share mutable state.
  const posixShells =
    os === 'win32' ? null : new TerminalShells(createHost(environment));

  return {
    name: 'worker.terminal.profiles',
    plane: 'worker',
    definitions: {
      queries: WORKER_TERMINAL_PROFILE_QUERY_DEFINITIONS,
      instructions: {},
      streams: {},
    },
    handlers: {
      queries: {
        'worker.terminal.profile.list': async (
          _params,
          context,
        ): Promise<WorkerTerminalProfileListResult> => {
          if (context.signal.aborted) {
            throw cancelledError();
          }

          if (os === 'win32' || posixShells === null) {
            let gitExecutable: string | null = null;
            if (options.selectGitExecutable) {
              try {
                const selected = await options.selectGitExecutable(
                  context.signal,
                );
                if (
                  typeof selected === 'string' &&
                  selected.trim().length > 0
                ) {
                  gitExecutable = selected.trim();
                }
              } catch {
                if (context.signal.aborted) {
                  throw cancelledError();
                }
                gitExecutable = null;
              }
            }
            if (context.signal.aborted) {
              throw cancelledError();
            }
            const windowsEnv = buildWindowsProfileEnv(
              environment,
              gitExecutable,
            );
            const shells = new TerminalShells(createHost(windowsEnv));
            const profiles = shells
              .listProfiles()
              .map((profile) => toWireProfile(profile, os));
            return { profiles };
          }

          await waitForPosixUserEnvironment(
            options.userEnvironment,
            context.signal,
          );
          if (context.signal.aborted) {
            throw cancelledError();
          }
          await posixShells.prewarm();
          if (context.signal.aborted) {
            throw cancelledError();
          }
          const profiles = posixShells
            .listProfiles()
            .map((profile) => toWireProfile(profile, os));
          return { profiles };
        },
      },
      instructions: {},
      streams: {},
    },
  };
}
