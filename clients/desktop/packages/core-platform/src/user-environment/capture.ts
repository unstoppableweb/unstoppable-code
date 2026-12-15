import path from 'node:path';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import { controlFree, MAX_PATH_LENGTH, POSIX_SYSTEM_PATH } from './normalize';
import type {
  UserAccount,
  UserEnvironmentIo,
  UserLocale,
  UserLocaleKey,
} from './types';

export const LOGIN_SHELL_TIMEOUT_MS = 10_000;
export const CAPTURE_MAX_BYTES = 64 * 1024;

const NONCE = /^[0-9a-f]{32}$/;
const LOCALE = /^[A-Za-z0-9_.@-]{1,64}$/;
const LOCALE_TAGS: Readonly<Record<string, UserLocaleKey>> = {
  L: 'LANG',
  A: 'LC_ALL',
  C: 'LC_CTYPE',
};
/** Shells that accept `-l -i -c` and print through an external printf. */
const KNOWN_SHELLS = new Set([
  'zsh',
  'bash',
  'fish',
  'sh',
  'dash',
  'ksh',
  'mksh',
]);

/**
 * [SEC] The `-c` command: `exec` an absolute printf so an rc-defined
 * `printf` function or alias cannot forge output and no logout file runs
 * after it. It names PATH, LANG, LC_ALL and LC_CTYPE only, never `env`, so
 * secrets an rc exports never reach the daemon.
 */
export function loginShellCommand(nonce: string): string {
  if (!NONCE.test(nonce)) throw new Error('Invalid capture nonce');
  return `exec /usr/bin/printf '\\n%s:P:%s\\n%s:L:%s\\n%s:A:%s\\n%s:C:%s\\n' ${nonce} "$PATH" ${nonce} "$LANG" ${nonce} "$LC_ALL" ${nonce} "$LC_CTYPE"`;
}

export type LoginShellCapture =
  | { readonly path: string; readonly locale: UserLocale }
  | { readonly failure: 'no_marker' | 'invalid' };

/**
 * The last `<nonce>:P:` line is PATH. Banner, motd and rc noise, and lines
 * without this capture's nonce, are ignored. A value with NUL or CR, or
 * longer than 32 KiB, fails the capture; a locale value outside
 * `[A-Za-z0-9_.@-]{1,64}` is dropped.
 */
export function parseLoginShellCapture(
  stdout: string,
  nonce: string,
): LoginShellCapture {
  const prefix = `${nonce}:`;
  let found: string | undefined;
  const locale: Partial<Record<UserLocaleKey, string>> = {};
  for (const line of stdout.split('\n')) {
    if (!line.startsWith(prefix) || line.charAt(prefix.length + 1) !== ':')
      continue;
    const tag = line.charAt(prefix.length);
    const value = line.slice(prefix.length + 2);
    if (tag === 'P') {
      found = value;
      continue;
    }
    const key = LOCALE_TAGS[tag];
    if (key === undefined) continue;
    if (LOCALE.test(value)) locale[key] = value;
    else delete locale[key];
  }
  if (found === undefined) return { failure: 'no_marker' };
  if (
    found.length > MAX_PATH_LENGTH ||
    found.includes('\0') ||
    found.includes('\r')
  )
    return { failure: 'invalid' };
  return { path: found, locale };
}

function parseShells(listed: string | null): Set<string> | null {
  if (listed === null) return null;
  return new Set(
    listed
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line !== '' && !line.startsWith('#')),
  );
}

/**
 * [SEC] The account's login shell, or the OS default, when it is absolute,
 * control-free, a known shell, listed in /etc/shells (when present) and an
 * executable regular file. Null when neither qualifies. No env or IPC input
 * chooses the binary run with `-l -i`.
 */
export async function selectLoginShell(
  os: PlatformOperatingSystem,
  accountShell: string | null,
  io: Pick<UserEnvironmentIo, 'readShells' | 'isExecutableFile'>,
): Promise<string | null> {
  const fallback = os === 'darwin' ? '/bin/zsh' : '/bin/bash';
  const listed = parseShells(await io.readShells());
  for (const candidate of new Set([accountShell, fallback])) {
    if (candidate === null || candidate === '') continue;
    if (!path.posix.isAbsolute(candidate) || !controlFree(candidate)) continue;
    if (!KNOWN_SHELLS.has(path.posix.basename(candidate))) continue;
    if (listed !== null && !listed.has(candidate)) continue;
    if (await io.isExecutableFile(candidate)) return candidate;
  }
  return null;
}

const absoluteSafe = (value: string | undefined): value is string =>
  value !== undefined &&
  path.posix.isAbsolute(value) &&
  controlFree(value) &&
  !value.includes(':');

export function safeUsername(value: string | undefined): string | undefined {
  return value !== undefined &&
    value.length > 0 &&
    value.length <= 256 &&
    controlFree(value) &&
    !value.includes('=')
    ? value
    : undefined;
}

/** The capture's home directory: the account's, else the daemon's HOME. */
export function captureHome(
  account: UserAccount | null,
  daemonEnv: Readonly<Record<string, string | undefined>>,
): string | undefined {
  const homedir = account?.homedir;
  if (absoluteSafe(homedir)) return homedir;
  const home = daemonEnv['HOME'];
  return absoluteSafe(home) ? home : undefined;
}

/**
 * [SEC] The capture's env, built from scratch: HOME, USER, LOGNAME, SHELL,
 * TMPDIR, TERM=dumb, the system PATH and CANOPY_RESOLVING_SHELL_ENV=1 (so an
 * rc can skip heavy blocks). No NODE_OPTIONS, ELECTRON_*, CANOPY_DAEMON_*,
 * storage overrides, LD_* or DYLD_* or BASH_ENV/ENV from the daemon.
 */
export function loginShellProbeEnvironment(options: {
  readonly shell: string;
  readonly home: string | undefined;
  readonly username: string | undefined;
  readonly daemonEnv: Readonly<Record<string, string | undefined>>;
}): Record<string, string> {
  const env: Record<string, string> = {};
  if (options.home !== undefined) env['HOME'] = options.home;
  if (options.username !== undefined) {
    env['USER'] = options.username;
    env['LOGNAME'] = options.username;
  }
  env['SHELL'] = options.shell;
  const tmp = options.daemonEnv['TMPDIR'];
  if (absoluteSafe(tmp)) env['TMPDIR'] = tmp;
  env['TERM'] = 'dumb';
  env['PATH'] = POSIX_SYSTEM_PATH.join(':');
  env['CANOPY_RESOLVING_SHELL_ENV'] = '1';
  return env;
}
