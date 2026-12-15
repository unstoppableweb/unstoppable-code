import path from 'node:path';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import { isHostAbsolute } from '../git-read/commands';
import { LIBUV_REQUIRED_KEYS } from '../supervision/shared';
import { safeUsername } from './capture';
import { controlFree, normalizeSearchPath, pathDelimiter } from './normalize';
import { readWindowsVariable, windowsSystemRoot } from './registry';
import type { UserEnvironment, UserLocaleKey } from './types';

type Env = Readonly<Record<string, string | undefined>>;

const MAX_VALUE_LENGTH = 32 * 1024;
const LOCALE = /^[A-Za-z0-9_.@-]{1,64}$/;
const LOCALE_KEYS: readonly UserLocaleKey[] = ['LANG', 'LC_ALL', 'LC_CTYPE'];
const WINDOWS_PINNED_PATHEXT = '.COM;.EXE;.BAT;.CMD';

/** [SEC] Owned by the resolver/builder: no extra or configured value replaces them. */
const PROTECTED = new Set([
  'PATH',
  'PATHEXT',
  'COMSPEC',
  'SHELL',
  'HOME',
  'USERPROFILE',
  'SYSTEMROOT',
]);
/** [SEC] Loader, runtime and daemon-custody injection: never passed, from any source. */
const DENIED_NAMES = new Set([
  'CANOPY_DATA_DIR',
  'CANOPY_SECURE_DATA_DIR',
  'CANOPY_ENV_ENHANCED',
  'BASH_ENV',
  'ENV',
  'SHELLOPTS',
  'BASHOPTS',
  'GCONV_PATH',
  'GLIBC_TUNABLES',
]);
const DENIED_PREFIXES = [
  'NODE_',
  'ELECTRON_',
  'CANOPY_DAEMON_',
  'LD_',
  'DYLD_',
  'BASH_FUNC_',
];
/** [SEC] Secret-shaped names: never inherited and never a declared extra. */
const SECRET_NAMES = new Set(['GH_TOKEN', 'GITHUB_TOKEN']);
const SECRET_PREFIXES = ['ANTHROPIC_', 'OPENAI_'];
const SECRET_SUFFIXES = ['_TOKEN', '_API_KEY', '_SECRET', '_PASSWORD'];

/** Whether a name is loader/runtime/custody injection (case-insensitive). */
export function isDeniedChildKey(name: string): boolean {
  const upper = name.toUpperCase();
  return (
    DENIED_NAMES.has(upper) ||
    DENIED_PREFIXES.some((prefix) => upper.startsWith(prefix))
  );
}

function isSecretName(name: string): boolean {
  const upper = name.toUpperCase();
  return (
    SECRET_NAMES.has(upper) ||
    SECRET_PREFIXES.some((prefix) => upper.startsWith(prefix)) ||
    SECRET_SUFFIXES.some((suffix) => upper.endsWith(suffix))
  );
}

const validName = (name: string): boolean =>
  name.length > 0 && !name.includes('=') && controlFree(name);

export interface UserChildEnvironmentRequest {
  readonly os: PlatformOperatingSystem;
  /** The daemon's own (already minimal) env. Read by name, never spread. */
  readonly daemonEnv: Env;
  readonly user: UserEnvironment;
  readonly username?: string;
  /** Names this consumer declares; only these pass from `extras`. */
  readonly extraKeys?: readonly string[];
  readonly extras?: Readonly<Record<string, string>>;
  /**
   * The user's own configuration for this child (an MCP server's env, after
   * sanitizeMcpServerEnvVars). It may carry the API keys the user gave that
   * server, and may set PATH, which is normalized. It cannot set a protected
   * or denied key.
   */
  readonly configured?: Readonly<Record<string, string>>;
}

/**
 * [SEC] A user-facing child's env, built from scratch: an allowlist from the
 * daemon env, the resolved PATH/shell/locale, then extras and configured
 * values under fixed rules. It never spreads `process.env`, so the daemon's
 * handoff marker, storage overrides and NODE_OPTIONS never reach the child.
 */
export function userChildEnvironment(
  request: UserChildEnvironmentRequest,
): Record<string, string> {
  const { os, daemonEnv, user } = request;
  const win32 = os === 'win32';
  const upper = (name: string): string => (win32 ? name.toUpperCase() : name);
  const env: Record<string, string> = {};
  const username = safeUsername(request.username ?? user.username);
  const absolute = (value: string | undefined): value is string =>
    value !== undefined &&
    value !== '' &&
    controlFree(value) &&
    isHostAbsolute(os, value) &&
    !value.includes(pathDelimiter(os));

  env['PATH'] = user.path.join(pathDelimiter(os));
  if (win32) {
    const root = windowsSystemRoot(daemonEnv);
    if (root === undefined)
      throw new Error('Invalid user child environment SystemRoot');
    env['SystemRoot'] = root;
    env['WINDIR'] = root;
    env['SystemDrive'] = root.slice(0, 2);
    // [SEC] Pinned: an env/registry ComSpec is a `cmd /c` hijack vector, and
    // a user-extended PATHEXT would let bare names run .JS/.VBS/.PS1.
    env['ComSpec'] = path.win32.join(root, 'System32', 'cmd.exe');
    env['PATHEXT'] = WINDOWS_PINNED_PATHEXT;
    for (const key of [
      'USERPROFILE',
      'APPDATA',
      'LOCALAPPDATA',
      'TEMP',
      'TMP',
      'ProgramFiles',
      'ProgramFiles(x86)',
    ]) {
      const value = readWindowsVariable(daemonEnv, key);
      if (absolute(value)) env[key] = value;
    }
    const profile = /^([A-Za-z]:)(\\.*)$/.exec(env['USERPROFILE'] ?? '');
    if (profile?.[1] !== undefined && profile[2] !== undefined) {
      env['HOMEDRIVE'] = profile[1];
      env['HOMEPATH'] = profile[2];
    }
    if (username !== undefined) env['USERNAME'] = username;
  } else {
    for (const key of ['HOME', 'TMPDIR']) {
      const value = daemonEnv[key];
      if (absolute(value)) env[key] = value;
    }
    if (os === 'linux')
      for (const key of [
        'XDG_DATA_HOME',
        'XDG_CONFIG_HOME',
        'XDG_RUNTIME_DIR',
      ]) {
        const value = daemonEnv[key];
        if (absolute(value)) env[key] = value;
      }
    if (username !== undefined) {
      env['USER'] = username;
      env['LOGNAME'] = username;
    }
    if (user.shell !== undefined && absolute(user.shell))
      env['SHELL'] = user.shell;
    for (const key of LOCALE_KEYS) {
      const value = user.locale[key];
      if (value !== undefined && LOCALE.test(value)) env[key] = value;
    }
    // Terminal.app parity: macOS GUI sessions set no locale in rc files.
    if (os === 'darwin' && LOCALE_KEYS.every((key) => env[key] === undefined))
      env['LANG'] = 'en_US.UTF-8';
    const tz = daemonEnv['TZ'];
    if (tz !== undefined && tz !== '' && tz.length <= 256 && controlFree(tz))
      env['TZ'] = tz;
  }

  const existing = (name: string): string | undefined =>
    Object.keys(env).find((key) => upper(key) === upper(name));
  const assign = (name: string, value: string): void => {
    const key = existing(name);
    if (key !== undefined) delete env[key];
    env[key ?? name] = value;
  };

  const declared = new Set((request.extraKeys ?? []).map(upper));
  for (const [name, value] of Object.entries(request.extras ?? {})) {
    if (!validName(name) || !declared.has(upper(name))) continue;
    if (PROTECTED.has(name.toUpperCase()) || isDeniedChildKey(name)) continue;
    if (isSecretName(name)) continue;
    if (!controlFree(value) || value.length > MAX_VALUE_LENGTH) continue;
    assign(name, value);
  }

  // Windows names are case-insensitive: never choose between conflicting values.
  const configured = new Map<string, [string, string] | null>();
  for (const [name, value] of Object.entries(request.configured ?? {})) {
    const key = upper(name);
    const seen = configured.get(key);
    if (seen === undefined) configured.set(key, [name, value]);
    else if (seen !== null && seen[1] !== value) configured.set(key, null);
  }
  for (const entry of configured.values()) {
    if (entry === null) continue;
    const [name, value] = entry;
    if (!validName(name)) continue;
    if (value.includes('\0') || value.length > MAX_VALUE_LENGTH) continue;
    if (upper(name) === 'PATH') {
      // Today's behavior: a server that sets PATH gets it, but normalized.
      const entries = normalizeSearchPath(os, value);
      if (entries.length > 0) env['PATH'] = entries.join(pathDelimiter(os));
      continue;
    }
    if (PROTECTED.has(name.toUpperCase()) || isDeniedChildKey(name)) continue;
    assign(name, value);
  }

  if (win32) {
    // libuv copies each required key the block lacks from the daemon.
    const present = new Set(Object.keys(env).map((key) => key.toUpperCase()));
    for (const key of LIBUV_REQUIRED_KEYS) if (!present.has(key)) env[key] = '';
  }
  for (const key of Object.keys(env))
    if (isDeniedChildKey(key)) delete env[key];
  return env;
}
