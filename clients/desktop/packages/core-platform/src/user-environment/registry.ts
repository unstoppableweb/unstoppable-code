import path from 'node:path';
import { LIBUV_REQUIRED_KEYS, windowsExecutable } from '../supervision/shared';
import { controlFree, normalizeSearchPath } from './normalize';

export const REGISTRY_TIMEOUT_MS = 5_000;
export const MACHINE_ENVIRONMENT_KEY =
  'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment';
export const USER_ENVIRONMENT_KEY = 'HKCU\\Environment';

type Env = Readonly<Record<string, string | undefined>>;

export interface RegistryValue {
  readonly type: 'REG_SZ' | 'REG_EXPAND_SZ';
  readonly value: string;
}

const WIN32_DRIVE = /^[A-Za-z]:\\/;
const VALUE_LINE = /^\s+(\S(?:.*?\S)?)\s+(REG_SZ|REG_EXPAND_SZ)(?: {4}(.*))?$/i;
const VARIABLE = /%([A-Za-z_][A-Za-z0-9_()]*)%/g;

/** A Windows env value by case-insensitive name; conflicting variants count as absent. */
export function readWindowsVariable(
  env: Env,
  name: string,
): string | undefined {
  const upper = name.toUpperCase();
  const values = new Set(
    Object.entries(env)
      .filter(
        ([key, value]) => value !== undefined && key.toUpperCase() === upper,
      )
      .map(([, value]) => value as string),
  );
  if (values.size !== 1) return undefined;
  const [value] = values;
  return value !== undefined && value !== '' && controlFree(value)
    ? value
    : undefined;
}

/** The daemon's SystemRoot when it is a drive path (as supervision/child.ts). */
export function windowsSystemRoot(env: Env): string | undefined {
  const root = readWindowsVariable(env, 'SystemRoot');
  return root !== undefined && WIN32_DRIVE.test(root) && !root.includes(';')
    ? root
    : undefined;
}

/** System32, SystemRoot and Windows PowerShell 5.1: the daemon's own PATH. */
export function windowsSystemPath(root: string): string[] {
  const system32 = path.win32.join(root, 'System32');
  return [
    system32,
    root,
    path.win32.join(system32, 'WindowsPowerShell', 'v1.0'),
  ];
}

/**
 * The string values of one `reg query <key>` by upper-case name (first one
 * wins). NULs from a UTF-16 read are stripped. reg.exe's type tokens are not
 * localized.
 */
export function parseRegValues(
  stdout: string,
): ReadonlyMap<string, RegistryValue> {
  const text = stdout
    .split('\u0000')
    .join('')
    .replace(/^\uFEFF/, '');
  const values = new Map<string, RegistryValue>();
  for (const line of text.split(/\r?\n/)) {
    const match = VALUE_LINE.exec(line);
    const name = match?.[1]?.toUpperCase();
    if (match === null || name === undefined || values.has(name)) continue;
    const type =
      match[2]?.toUpperCase() === 'REG_SZ' ? 'REG_SZ' : 'REG_EXPAND_SZ';
    values.set(name, { type, value: match[3] ?? '' });
  }
  return values;
}

/** The `Path` value of one `reg query <key>`, or null when absent. */
export function parseRegQuery(stdout: string): RegistryValue | null {
  return parseRegValues(stdout).get('PATH') ?? null;
}

/**
 * [SEC] REG_EXPAND_SZ expansion over a fixed variable set taken from the
 * daemon's validated env, then the registry `variables` (see
 * registryVariables). A value naming any other `%VAR%` (or a known one that
 * is unset) is null, so the entry is dropped rather than resolved to an
 * attacker-chosen or relative directory.
 */
export function expandWindowsVariables(
  value: string,
  env: Env,
  variables?: ReadonlyMap<string, string>,
): string | null {
  const root = windowsSystemRoot(env);
  const drive = root?.slice(0, 2);
  const known: Readonly<Record<string, string | undefined>> = {
    SYSTEMROOT: root,
    WINDIR: root,
    SYSTEMDRIVE: drive,
    USERPROFILE: readWindowsVariable(env, 'USERPROFILE'),
    APPDATA: readWindowsVariable(env, 'APPDATA'),
    LOCALAPPDATA: readWindowsVariable(env, 'LOCALAPPDATA'),
    PROGRAMFILES: readWindowsVariable(env, 'ProgramFiles'),
    'PROGRAMFILES(X86)': readWindowsVariable(env, 'ProgramFiles(x86)'),
    PROGRAMDATA:
      readWindowsVariable(env, 'ProgramData') ??
      (drive === undefined ? undefined : `${drive}\\ProgramData`),
    TEMP: readWindowsVariable(env, 'TEMP'),
    TMP: readWindowsVariable(env, 'TMP'),
  };
  let dropped = false;
  const expanded = value.replace(VARIABLE, (whole, name: string) => {
    const upper = name.toUpperCase();
    // A fixed name never falls through to the registry, even when unset.
    const replacement = upper in known ? known[upper] : variables?.get(upper);
    if (replacement === undefined) {
      dropped = true;
      return whole;
    }
    return replacement;
  });
  return dropped ? null : expanded;
}

/**
 * [SEC] The variables a hive's PATH entries may name (`%NVM_SYMLINK%`), as
 * Windows builds a logon session's env: Machine values, then User values over
 * them for User PATH entries only, so a User variable never redirects a
 * Machine entry. A value is kept only as one absolute, control-free
 * directory; a REG_EXPAND_SZ value expands over the fixed set and `inherited`.
 * PATH itself is never one.
 */
export function registryVariables(
  values: ReadonlyMap<string, RegistryValue>,
  env: Env,
  inherited: ReadonlyMap<string, string> = new Map(),
): Map<string, string> {
  const variables = new Map(inherited);
  for (const [name, value] of values) {
    if (name === 'PATH') continue;
    const expanded =
      value.type === 'REG_EXPAND_SZ'
        ? expandWindowsVariables(value.value, env, inherited)
        : value.value;
    const entry =
      expanded === null || expanded.includes(';')
        ? []
        : normalizeSearchPath('win32', [expanded]);
    if (entry[0] === undefined) variables.delete(name);
    else variables.set(name, entry[0]);
  }
  return variables;
}

function registryEntries(
  value: RegistryValue | null,
  env: Env,
  variables: ReadonlyMap<string, string> | undefined,
): string[] {
  if (value === null) return [];
  const entries: string[] = [];
  for (const piece of value.value.split(';')) {
    const entry =
      value.type === 'REG_EXPAND_SZ'
        ? expandWindowsVariables(piece, env, variables)
        : piece;
    if (entry !== null && entry !== '') entries.push(entry);
  }
  return entries;
}

/**
 * [SEC] Machine PATH before User PATH, as Explorer builds a logon session's
 * PATH, so a user-writable HKCU entry cannot shadow System32 or machine
 * tools. Then the daemon's own system PATH and WindowsApps (winget/App
 * Installer aliases) if missing.
 */
export function composeWindowsPath(options: {
  readonly machine: RegistryValue | null;
  readonly user: RegistryValue | null;
  readonly daemonEnv: Env;
  readonly variables?: {
    readonly machine: ReadonlyMap<string, string>;
    readonly user: ReadonlyMap<string, string>;
  };
}): string[] {
  const { daemonEnv } = options;
  const root = windowsSystemRoot(daemonEnv);
  const local = readWindowsVariable(daemonEnv, 'LOCALAPPDATA');
  return normalizeSearchPath('win32', [
    ...registryEntries(options.machine, daemonEnv, options.variables?.machine),
    ...registryEntries(options.user, daemonEnv, options.variables?.user),
    ...normalizeSearchPath('win32', readWindowsVariable(daemonEnv, 'PATH')),
    ...(root === undefined ? [] : windowsSystemPath(root)),
    ...(local === undefined
      ? []
      : [path.win32.join(local, 'Microsoft', 'WindowsApps')]),
  ]);
}

/** The PATH when the registry cannot be read. */
export function windowsFallbackPath(daemonEnv: Env): string[] {
  const root = windowsSystemRoot(daemonEnv);
  const programFiles = readWindowsVariable(daemonEnv, 'ProgramFiles');
  const local = readWindowsVariable(daemonEnv, 'LOCALAPPDATA');
  return normalizeSearchPath('win32', [
    ...(root === undefined ? [] : windowsSystemPath(root)),
    ...(programFiles === undefined
      ? []
      : [path.win32.join(programFiles, 'PowerShell', '7')]),
    ...(local === undefined
      ? []
      : [path.win32.join(local, 'Microsoft', 'WindowsApps')]),
    ...normalizeSearchPath('win32', readWindowsVariable(daemonEnv, 'PATH')),
  ]);
}

/**
 * [SEC] reg.exe by absolute System32 path (never a PATH lookup, so a planted
 * reg.exe is not run), with a from-scratch env.
 */
export function registryQuery(
  root: string,
  key: string,
): {
  readonly file: string;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  readonly cwd: string;
} {
  const file = windowsExecutable(root, 'reg.exe');
  const env: Record<string, string> = {
    SystemRoot: root,
    WINDIR: root,
    PATH: windowsSystemPath(root).join(';'),
  };
  const present = new Set(Object.keys(env).map((name) => name.toUpperCase()));
  for (const name of LIBUV_REQUIRED_KEYS)
    if (!present.has(name)) env[name] = '';
  return {
    file,
    args: ['query', key],
    env,
    cwd: path.win32.dirname(file),
  };
}
