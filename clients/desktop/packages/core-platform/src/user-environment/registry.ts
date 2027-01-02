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

export function windowsSystemRoot(env: Env): string | undefined {
  const root = readWindowsVariable(env, 'SystemRoot');
  return root !== undefined && WIN32_DRIVE.test(root) && !root.includes(';')
    ? root
    : undefined;
}

export function windowsSystemPath(root: string): string[] {
  const system32 = path.win32.join(root, 'System32');
  return [
    system32,
    root,
    path.win32.join(system32, 'WindowsPowerShell', 'v1.0'),
  ];
}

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

export function parseRegQuery(stdout: string): RegistryValue | null {
  return parseRegValues(stdout).get('PATH') ?? null;
}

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
    const replacement = upper in known ? known[upper] : variables?.get(upper);
    if (replacement === undefined) {
      dropped = true;
      return whole;
    }
    return replacement;
  });
  return dropped ? null : expanded;
}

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
