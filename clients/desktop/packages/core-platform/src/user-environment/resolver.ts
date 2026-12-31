import path from 'node:path';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import {
  CAPTURE_MAX_BYTES,
  captureHome,
  LOGIN_SHELL_TIMEOUT_MS,
  loginShellCommand,
  loginShellProbeEnvironment,
  parseLoginShellCapture,
  safeUsername,
  selectLoginShell,
} from './capture';
import { normalizeSearchPath, POSIX_SYSTEM_PATH } from './normalize';
import {
  composeWindowsPath,
  MACHINE_ENVIRONMENT_KEY,
  parseRegValues,
  REGISTRY_TIMEOUT_MS,
  registryQuery,
  registryVariables,
  USER_ENVIRONMENT_KEY,
  windowsFallbackPath,
  windowsSystemRoot,
} from './registry';
import type {
  UserAccount,
  UserEnvironment,
  UserEnvironmentIo,
  UserEnvironmentPort,
  UserEnvironmentReason,
  UserEnvironmentRunResult,
  UserLocale,
} from './types';

/** Stale-while-revalidate TTL (as main's config-paths and git-read selection). */
export const USER_ENVIRONMENT_TTL_MS = 5 * 60_000;
/** [SEC] At most one forced capture per this interval. */
export const USER_ENVIRONMENT_FORCED_INTERVAL_MS = 30_000;
/** No consumer waits longer than this for a capture. */
export const USER_ENVIRONMENT_READY_CAP_MS = 10_000;

const DARWIN_DEFAULT_PATH = POSIX_SYSTEM_PATH;
const LINUX_DEFAULT_PATH: readonly string[] = [
  '/usr/local/sbin',
  '/usr/local/bin',
  '/usr/sbin',
  '/usr/bin',
  '/sbin',
  '/bin',
];

type Env = Readonly<Record<string, string | undefined>>;

const disposedError = (): Error =>
  new Error('The user environment resolver was disposed.');

type Outcome =
  | {
      readonly ok: true;
      readonly path: readonly string[];
      readonly shell?: string;
      readonly locale: UserLocale;
      readonly source: 'login_shell' | 'registry';
    }
  | {
      readonly ok: false;
      readonly reason: UserEnvironmentReason;
      readonly shell?: string;
    };

function posixDefault(os: PlatformOperatingSystem): readonly string[] {
  return os === 'darwin' ? DARWIN_DEFAULT_PATH : LINUX_DEFAULT_PATH;
}

/** User entries, then the daemon's own PATH, then the POSIX system dirs. */
function withSystem(
  os: PlatformOperatingSystem,
  entries: readonly string[],
  daemonEnv: Env,
): string[] {
  if (os === 'win32') return normalizeSearchPath(os, entries);
  return normalizeSearchPath(os, [
    ...entries,
    ...normalizeSearchPath(os, daemonEnv['PATH']),
    ...POSIX_SYSTEM_PATH,
  ]);
}

/**
 * One resolver per daemon process. It reads the user's PATH itself, never
 * from main ([SEC] one trust boundary; no main fallback), keeps it in memory
 * only ([SEC] no on-disk PATH-injection point) and hands it out as a value
 * ([SEC] the daemon's own process.env is never written).
 *
 * dispose() (CAN-10348): no new capture starts; an in-flight capture is
 * killed and never updates the value; ready() rejects; snapshot() keeps
 * returning the last value. Best-effort and never throws.
 */
export function createUserEnvironmentResolver(options: {
  readonly os: PlatformOperatingSystem;
  readonly io: UserEnvironmentIo;
  readonly daemonEnv: Env;
}): UserEnvironmentPort {
  const { os, io, daemonEnv } = options;
  const readAccount = (): UserAccount | null => {
    try {
      return io.account();
    } catch {
      return null;
    }
  };
  const username = safeUsername(readAccount()?.username);
  const base = (): Pick<UserEnvironment, 'os' | 'username'> => ({
    os,
    ...(username === undefined ? {} : { username }),
  });

  let current: UserEnvironment = {
    ...base(),
    path:
      os === 'win32'
        ? windowsFallbackPath(daemonEnv)
        : withSystem(os, posixDefault(os), daemonEnv),
    locale: {},
    status: { state: 'pending', source: 'default' },
  };
  let lastGood: UserEnvironment | undefined;
  let attemptedAt: number | undefined;
  let forcedAt: number | undefined;
  let inflight: Promise<void> | undefined;
  // CAN-10348: dispose aborts it; an aborted resolver starts no capture.
  const lifetime = new AbortController();

  async function captureLoginShell(): Promise<Outcome> {
    const account = readAccount();
    const shell = await selectLoginShell(os, account?.shell ?? null, io);
    if (shell === null) return { ok: false, reason: 'shell_invalid' };
    const home = captureHome(account, daemonEnv);
    const nonce = io.nonce();
    const result = await io.run({
      file: shell,
      args: ['-l', '-i', '-c', loginShellCommand(nonce)],
      env: loginShellProbeEnvironment({ shell, home, username, daemonEnv }),
      ...(home === undefined ? {} : { cwd: home }),
      timeoutMs: LOGIN_SHELL_TIMEOUT_MS,
      maxBytes: CAPTURE_MAX_BYTES,
      processGroup: true,
      signal: lifetime.signal,
    });
    if (result.kind !== 'exit')
      return { ok: false, reason: result.kind, shell };
    if (result.code !== 0) return { ok: false, reason: 'exit', shell };
    const parsed = parseLoginShellCapture(result.stdout, nonce);
    if ('failure' in parsed)
      return { ok: false, reason: parsed.failure, shell };
    const entries = normalizeSearchPath(os, parsed.path);
    if (entries.length === 0) return { ok: false, reason: 'invalid', shell };
    return {
      ok: true,
      path: withSystem(os, entries, daemonEnv),
      shell,
      locale: parsed.locale,
      source: 'login_shell',
    };
  }

  async function captureRegistry(): Promise<Outcome> {
    const root = windowsSystemRoot(daemonEnv);
    if (root === undefined) return { ok: false, reason: 'registry_unreadable' };
    const query = (key: string): Promise<UserEnvironmentRunResult> =>
      io.run({
        ...registryQuery(root, key),
        timeoutMs: REGISTRY_TIMEOUT_MS,
        maxBytes: CAPTURE_MAX_BYTES,
        processGroup: false,
        signal: lifetime.signal,
      });
    const machine = await query(MACHINE_ENVIRONMENT_KEY);
    if (machine.kind === 'timeout') return { ok: false, reason: 'timeout' };
    const machineValues =
      machine.kind === 'exit' && machine.code === 0
        ? parseRegValues(machine.stdout)
        : new Map<string, never>();
    const machinePath = machineValues.get('PATH');
    if (machinePath === undefined)
      return { ok: false, reason: 'registry_unreadable' };
    // Disposed after the machine query: start no second one.
    if (lifetime.signal.aborted) return { ok: false, reason: 'timeout' };
    const user = await query(USER_ENVIRONMENT_KEY);
    if (user.kind === 'timeout') return { ok: false, reason: 'timeout' };
    // A user with no HKCU Path is normal, not a failure.
    const userValues =
      user.kind === 'exit' && user.code === 0
        ? parseRegValues(user.stdout)
        : new Map<string, never>();
    const machineVariables = registryVariables(machineValues, daemonEnv);
    const entries = composeWindowsPath({
      machine: machinePath,
      user: userValues.get('PATH') ?? null,
      daemonEnv,
      variables: {
        machine: machineVariables,
        user: registryVariables(userValues, daemonEnv, machineVariables),
      },
    });
    if (entries.length === 0) return { ok: false, reason: 'invalid' };
    return { ok: true, path: entries, locale: {}, source: 'registry' };
  }

  async function fallbackPath(): Promise<string[]> {
    if (os === 'win32') return windowsFallbackPath(daemonEnv);
    if (os === 'darwin') {
      let trusted: readonly string[] | null = null;
      try {
        trusted = await io.trustedSystemPaths();
      } catch {
        trusted = null;
      }
      const entries = normalizeSearchPath(os, trusted ?? []);
      return withSystem(
        os,
        entries.length > 0 ? entries : DARWIN_DEFAULT_PATH,
        daemonEnv,
      );
    }
    return withSystem(os, LINUX_DEFAULT_PATH, daemonEnv);
  }

  async function attempt(): Promise<void> {
    const started = io.now();
    let outcome: Outcome;
    try {
      outcome =
        os === 'win32' ? await captureRegistry() : await captureLoginShell();
    } catch {
      outcome = { ok: false, reason: 'spawn_failed' };
    }
    // Disposed mid-capture: keep the current value and report nothing.
    if (lifetime.signal.aborted) return;
    const resolvedAt = io.now();
    let status: 'resolved' | 'fallback' | 'kept_last_good';
    if (outcome.ok) {
      current = lastGood = {
        ...base(),
        path: outcome.path,
        ...(outcome.shell === undefined ? {} : { shell: outcome.shell }),
        locale: outcome.locale,
        status: { state: 'resolved', source: outcome.source, resolvedAt },
      };
      status = 'resolved';
    } else if (lastGood !== undefined) {
      // Parity with main: a failed refresh keeps the previous good value.
      current = lastGood;
      status = 'kept_last_good';
    } else {
      const path = await fallbackPath();
      if (lifetime.signal.aborted) return;
      current = {
        ...base(),
        path,
        ...(outcome.shell === undefined ? {} : { shell: outcome.shell }),
        locale: {},
        status: {
          state: 'fallback',
          source: 'default',
          reason: outcome.reason,
          resolvedAt,
        },
      };
      status = 'fallback';
    }
    const shell = outcome.shell;
    io.diagnostic({
      level: outcome.ok ? 'info' : 'warn',
      message: 'user environment',
      status,
      ...(outcome.ok ? {} : { reason: outcome.reason }),
      os,
      // A validated, known shell name: never the full path.
      ...(shell === undefined
        ? {}
        : { shellBasename: path.posix.basename(shell) }),
      durationMs: Math.max(0, io.now() - started),
      entries: current.path.length,
    });
  }

  function begin(): void {
    if (lifetime.signal.aborted) return;
    attemptedAt = io.now();
    inflight = attempt()
      .catch(() => undefined)
      .finally(() => {
        inflight = undefined;
      });
  }

  function snapshot(): UserEnvironment {
    if (
      inflight === undefined &&
      (attemptedAt === undefined ||
        io.now() - attemptedAt >= USER_ENVIRONMENT_TTL_MS)
    )
      begin();
    return current;
  }

  async function ready(
    deadlineMs: number,
    readyOptions?: { readonly refresh?: boolean },
  ): Promise<UserEnvironment> {
    if (lifetime.signal.aborted) throw disposedError();
    const now = io.now();
    if (
      readyOptions?.refresh === true &&
      inflight === undefined &&
      (forcedAt === undefined ||
        now - forcedAt >= USER_ENVIRONMENT_FORCED_INTERVAL_MS)
    ) {
      forcedAt = now;
      begin();
    } else {
      snapshot();
    }
    const pending = inflight;
    if (pending !== undefined) {
      const bound = Math.max(
        0,
        Math.min(deadlineMs, USER_ENVIRONMENT_READY_CAP_MS),
      );
      await Promise.race([pending, io.wait(bound)]);
    }
    if (lifetime.signal.aborted) throw disposedError();
    return current;
  }

  function dispose(): void {
    try {
      lifetime.abort();
    } catch {
      // Best-effort: a stop never fails on it.
    }
  }

  return { snapshot, ready, dispose };
}
