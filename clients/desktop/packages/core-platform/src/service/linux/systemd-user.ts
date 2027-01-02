import { randomUUID } from 'node:crypto';
import {
  lstat,
  readdir,
  readFile,
  realpath,
  rename,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import {
  ServiceManagerError,
  ServiceNotOursError,
  type ServiceInstallOutcome,
  type ServiceJsonObject,
  type ServiceMaintenance,
  type ServiceManager,
  type ServicePreflight,
  type ServiceRef,
  type ServiceState,
} from '@canopy/core-runtime/node/service/backend';
import type { ServiceCommandRunner } from '../system-commands';
import { LINUX_COMMAND_ENVIRONMENT } from './command';
import { isElfForArch } from './elf';
import {
  isServiceUnitRunning,
  serviceStateOf,
  type ServiceUnitStatus,
} from './state';
import {
  droppedServiceUnitSettings,
  readServiceUnitDaemonRoot,
  readServiceUnitRecord,
  renderServiceUnit,
} from './unit-file';
import { lingerStartup, type ServiceLingerState } from './words';

export interface SystemdUserManagerOptions {
  readonly run: ServiceCommandRunner;
  readonly home: string;
  readonly refusalExitCodes: readonly number[];
  readonly lingerDirectory?: string;
}

const SHOW_PROPERTIES = [
  'LoadState',
  'ActiveState',
  'SubState',
  'UnitFileState',
  'MainPID',
  'NRestarts',
  'ExecMainStatus',
  'ExecMainCode',
  'Result',
  'ActiveEnterTimestamp',
  'FragmentPath',
  'NeedDaemonReload',
  'InvocationID',
  'ExecMainStartTimestampMonotonic',
];
const CLD_EXITED = '1';

function errorCode(error: unknown): unknown {
  return typeof error === 'object' && error !== null
    ? Reflect.get(error, 'code')
    : undefined;
}

function firstLine(text: string): string {
  return text.trim().split('\n')[0]?.trim() ?? '';
}

function parseProperties(text: string): ReadonlyMap<string, string> {
  const values = new Map<string, string>();
  for (const line of text.split('\n')) {
    const at = line.indexOf('=');
    if (at > 0) values.set(line.slice(0, at), line.slice(at + 1).trim());
  }
  return values;
}

function parseEnvironment(text: string): ReadonlyMap<string, string> {
  const values = new Map<string, string>();
  for (const line of text.split('\n')) {
    const at = line.indexOf('=');
    if (at > 0) values.set(line.slice(0, at), line.slice(at + 1));
  }
  return values;
}

const ANSI_C_ESCAPES: ReadonlyMap<string, number> = new Map([
  ['a', 0x07],
  ['b', 0x08],
  ['e', 0x1b],
  ['f', 0x0c],
  ['n', 0x0a],
  ['r', 0x0d],
  ['t', 0x09],
  ['v', 0x0b],
  ['\\', 0x5c],
  ["'", 0x27],
  ['"', 0x22],
  ['?', 0x3f],
]);

function ansiCEscape(
  rest: string,
): { readonly byte: number; readonly length: number } | null {
  const simple = ANSI_C_ESCAPES.get(rest.charAt(0));
  if (simple !== undefined) return { byte: simple, length: 1 };
  const octal = /^[0-7]{1,3}/.exec(rest)?.[0];
  if (octal !== undefined)
    return { byte: Number.parseInt(octal, 8), length: octal.length };
  const hex = /^x([0-9A-Fa-f]{1,2})/.exec(rest)?.[1];
  if (hex !== undefined)
    return { byte: Number.parseInt(hex, 16), length: 1 + hex.length };
  return null;
}

function decodeAnsiC(body: string): string | null {
  const encoder = new TextEncoder();
  const bytes: number[] = [];
  for (let at = 0; at < body.length;) {
    const char = body.charAt(at);
    if (char === "'") {
      if (at !== body.length - 1) return null;
      try {
        return new TextDecoder('utf-8', { fatal: true }).decode(
          Uint8Array.from(bytes),
        );
      } catch {
        return null;
      }
    }
    if (char !== '\\') {
      const literal = String.fromCodePoint(body.codePointAt(at) ?? 0);
      bytes.push(...encoder.encode(literal));
      at += literal.length;
      continue;
    }
    const escape = ansiCEscape(body.slice(at + 1));
    if (escape === null || escape.byte === 0 || escape.byte > 0xff) return null;
    bytes.push(escape.byte);
    at += 1 + escape.length;
  }
  return null;
}

function decodeDoubleQuoted(body: string): string | null {
  let value = '';
  for (let at = 0; at < body.length; at += 1) {
    const char = body.charAt(at);
    if (char === '"') return at === body.length - 1 ? value : null;
    if (char === '$' || char === '`') return null;
    const next = body.charAt(at + 1);
    if (char === '\\' && next !== '' && '$`"\\'.includes(next)) {
      value += next;
      at += 1;
    } else value += char;
  }
  return null;
}

function decodeEnvironmentValue(text: string): string | null {
  if (text.startsWith("$'")) return decodeAnsiC(text.slice(2));
  if (text.startsWith('"')) return decodeDoubleQuoted(text.slice(1));
  if (text.startsWith("'"))
    return text.length >= 2 &&
      text.endsWith("'") &&
      !text.slice(1, -1).includes("'")
      ? text.slice(1, -1)
      : null;
  return /["'\\`$\s]/.test(text) ? null : text;
}

function integer(value: string | undefined): number | null {
  return value !== undefined && /^\d+$/.test(value) ? Number(value) : null;
}

export function parseServiceUnitStatus(text: string): ServiceUnitStatus {
  const values = parseProperties(text);
  const exited = values.get('ExecMainCode') === CLD_EXITED;
  const since = values.get('ActiveEnterTimestamp') ?? '';
  return {
    loadState: values.get('LoadState') ?? 'unknown',
    activeState: values.get('ActiveState') ?? 'unknown',
    subState: values.get('SubState') ?? 'unknown',
    unitFileState: values.get('UnitFileState') ?? '',
    mainPid: integer(values.get('MainPID')) ?? 0,
    restarts: integer(values.get('NRestarts')),
    execMainStatus: exited ? integer(values.get('ExecMainStatus')) : null,
    result: values.get('Result') ?? '',
    activeSince: since === '' || since === 'n/a' ? null : since,
    fragmentPath: values.get('FragmentPath') ?? '',
    needDaemonReload: values.get('NeedDaemonReload') === 'yes',
    start: {
      invocationId: values.get('InvocationID') ?? '',
      startedAt: values.get('ExecMainStartTimestampMonotonic') ?? '',
    },
  };
}

async function canonicalFile(
  file: string,
): Promise<{ readonly path: string; readonly exists: boolean }> {
  try {
    return { path: await realpath(file), exists: true };
  } catch {
    const folder = await realpath(dirname(file)).catch(() =>
      resolve(dirname(file)),
    );
    return { path: join(folder, basename(file)), exists: false };
  }
}

type UnitElsewhereReason = 'other_file' | 'masked' | 'gone';

type UnitElsewhereEffect = 'nothing' | 'unit_left' | { readonly wrote: string };

function unitElsewhereError(
  name: string,
  fragmentPath: string,
  reason: UnitElsewhereReason,
  effect: UnitElsewhereEffect,
): ServiceNotOursError {
  const done =
    effect === 'nothing'
      ? 'nothing was changed'
      : effect === 'unit_left'
        ? "service install didn't write, enable or start the unit"
        : `service install wrote ${effect.wrote} but didn't enable or start it`;
  const from = fragmentPath === '' ? '' : ` (${fragmentPath})`;
  return new ServiceNotOursError(
    reason === 'masked'
      ? `The service manager has ${name} masked${from}, so ${done}. Unmask it, then try again.`
      : reason === 'gone'
        ? `The service manager still has ${name} loaded from ${fragmentPath}, which no longer exists, so ${done}. Run systemctl --user daemon-reload, then try again.`
        : `The service manager loads ${name} from ${fragmentPath}, which service install didn't write, so ${done}. Move that file away, then try again.`,
  );
}

function unitFile(ref: ServiceRef): string {
  if (ref.folder === null)
    throw new ServiceManagerError('The service unit has no folder:', ref.name);
  return join(ref.folder, ref.name);
}

async function assertLoadedFromInstall(
  ref: ServiceRef,
  unit: ServiceJsonObject,
  effect: UnitElsewhereEffect = 'nothing',
): Promise<void> {
  const { loadState, fragmentPath } = unit;
  if (typeof fragmentPath !== 'string')
    throw new ServiceManagerError(
      "Couldn't tell which unit file the service manager loads for",
      ref.name,
    );
  if (loadState === 'masked' || fragmentPath === '/dev/null')
    throw unitElsewhereError(ref.name, fragmentPath, 'masked', effect);
  if (fragmentPath === '') return;
  const [loaded, ours] = await Promise.all([
    canonicalFile(fragmentPath),
    canonicalFile(unitFile(ref)),
  ]);
  if (loaded.path === ours.path) return;
  throw unitElsewhereError(
    ref.name,
    fragmentPath,
    loaded.exists ? 'other_file' : 'gone',
    effect,
  );
}

const TEMPORARY_UNIT = /^\.[0-9a-f-]{36}\.tmp$/;

async function clearTemporaryUnits(path: string): Promise<void> {
  const folder = dirname(path);
  const entries = await readdir(folder).catch((error: unknown) => {
    if (errorCode(error) === 'ENOENT') return [];
    throw error;
  });
  const name = basename(path);
  for (const entry of entries)
    if (entry.startsWith(name) && TEMPORARY_UNIT.test(entry.slice(name.length)))
      await unlink(join(folder, entry));
}

async function writeUnitFile(path: string, text: string): Promise<void> {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, text, { flag: 'wx', mode: 0o600 });
    await rename(temporary, path);
  } catch (error) {
    await unlink(temporary).catch(() => undefined);
    throw error;
  }
}

async function readUnitFile(path: string): Promise<string | null> {
  const stat = await lstat(path).catch((error: unknown) => {
    if (errorCode(error) === 'ENOENT') return null;
    throw error;
  });
  if (stat === null) return null;
  if (!stat.isFile())
    throw new ServiceManagerError(
      'The service unit file is not a regular file:',
      path,
    );
  return readFile(path, 'utf8');
}

export function createSystemdUserManager(options: SystemdUserManagerOptions): {
  readonly manager: ServiceManager;
  readonly maintenance: ServiceMaintenance;
} {
  const { run, refusalExitCodes } = options;
  const lingerDirectory = options.lingerDirectory ?? '/var/lib/systemd/linger';
  const systemctl = async (
    message: string,
    args: readonly string[],
    timeoutMs?: number,
  ): Promise<string> => {
    const result = await run(
      'systemctl',
      ['--user', ...args],
      timeoutMs === undefined ? undefined : { timeoutMs },
    );
    if (result.code !== 0)
      throw new ServiceManagerError(message, firstLine(result.stderr));
    return result.stdout;
  };
  const readUnitStatus = async (
    ref: ServiceRef,
    statusOptions?: { readonly timeoutMs?: number },
  ): Promise<ServiceUnitStatus> =>
    parseServiceUnitStatus(
      await systemctl(
        "Couldn't read the service state.",
        ['show', ref.name, '-p', SHOW_PROPERTIES.join(',')],
        statusOptions?.timeoutMs,
      ),
    );
  const resetFailed = async (name: string): Promise<void> => {
    await run('systemctl', ['--user', 'reset-failed', name]);
  };
  const lingerState = async (user: string): Promise<ServiceLingerState> => {
    if (user === '' || user.includes('/')) return 'unknown';
    const marker = await lstat(join(lingerDirectory, user)).then(
      () => true,
      (error: unknown) => (errorCode(error) === 'ENOENT' ? false : null),
    );
    if (marker === true) return 'on';
    if (marker === false) return 'off';
    const result = await run('loginctl', [
      'show-user',
      user,
      '-p',
      'Linger',
      '--value',
    ]);
    if (result.code !== 0) return 'unknown';
    const value = result.stdout.trim();
    return value === 'yes' ? 'on' : value === 'no' ? 'off' : 'unknown';
  };
  const manager: ServiceManager = {
    preflight: async (): Promise<ServicePreflight> => {
      const result = await run('systemctl', ['--user', 'show-environment']);
      if (result.code !== 0)
        return {
          kind: 'unreachable',
          detail: firstLine(result.stderr),
        };
      const environment = parseEnvironment(result.stdout);
      const rawHome = environment.get('HOME');
      const decodedHome =
        rawHome === undefined ? null : decodeEnvironmentValue(rawHome);
      const home = decodedHome ?? rawHome;
      const managerHome =
        decodedHome !== null && isAbsolute(decodedHome)
          ? decodedHome
          : options.home;
      const folder = (key: string, fallback: string): string => {
        const raw = environment.get(key);
        const value = raw === undefined ? null : decodeEnvironmentValue(raw);
        return value !== null && isAbsolute(value)
          ? value
          : join(managerHome, fallback);
      };
      return {
        kind: 'ready',
        ...(home !== undefined && { home }),
        definitionFolder: join(
          folder('XDG_CONFIG_HOME', '.config'),
          'systemd',
          'user',
        ),
        dataHome: folder('XDG_DATA_HOME', '.local/share'),
        binHome: folder('XDG_BIN_HOME', '.local/bin'),
      };
    },
    identify: ({ cliName, build, ready }) => {
      const name = `${cliName}${build === 'stable' ? '' : `-${build}`}-daemon.service`;
      return { name, label: name, folder: ready.definitionFolder };
    },
    render: renderServiceUnit,
    parse: readServiceUnitRecord,
    parseDaemonRoot: readServiceUnitDaemonRoot,
    install: async (
      ref,
      text,
      installOptions,
    ): Promise<ServiceInstallOutcome> => {
      const path = unitFile(ref);
      const existing = await readUnitFile(path);
      const before = await readUnitStatus(ref);
      await assertLoadedFromInstall(ref, before, 'unit_left');
      await clearTemporaryUnits(path);
      const rewrite = existing !== text;
      const changed = rewrite || before.needDaemonReload;
      if (changed) await installOptions.beforeChange();
      if (rewrite) await writeUnitFile(path, text);
      await systemctl("Couldn't reload the service manager.", [
        'daemon-reload',
      ]);
      await assertLoadedFromInstall(
        ref,
        await readUnitStatus(ref),
        rewrite ? { wrote: path } : 'unit_left',
      );
      await systemctl("Couldn't enable the service.", ['enable', ref.name]);
      const current = await readUnitStatus(ref);
      const queuedAfter = serviceStateOf(current, refusalExitCodes).start;
      const settled = current.activeState === 'active' && current.mainPid !== 0;
      const isCurrent = !changed && queuedAfter !== installOptions.staleStart;
      if (settled && isCurrent && installOptions.restart !== true)
        return { changed, start: 'running' };
      const restart =
        current.mainPid !== 0 ||
        current.activeState === 'active' ||
        current.activeState === 'reloading';
      if (!restart) await resetFailed(ref.name);
      const start = restart ? 'restarted' : 'started';
      const result = await run('systemctl', [
        '--user',
        restart ? 'restart' : 'start',
        '--no-block',
        ref.name,
      ]);
      if (result.code !== 0)
        return {
          changed,
          start,
          startRefused:
            firstLine(result.stderr) ||
            (result.code === null
              ? 'timed out'
              : `exit ${String(result.code)}`),
        };
      return { changed, start, queuedAfter };
    },
    status: async (ref, statusOptions): Promise<ServiceState> =>
      serviceStateOf(
        await readUnitStatus(ref, statusOptions),
        refusalExitCodes,
      ),
    assertOurs: (ref, state) => assertLoadedFromInstall(ref, state.native),
    readDefinition: (ref) => readUnitFile(unitFile(ref)),
    remove: async (
      ref,
      removeOptions,
    ): Promise<{ readonly removed: boolean }> => {
      const path = unitFile(ref);
      const loaded = await readUnitStatus(ref);
      await assertLoadedFromInstall(ref, loaded);
      let before = loaded;
      if (
        loaded.loadState !== 'not-found' &&
        (await readUnitFile(path)) === null
      ) {
        await systemctl("Couldn't reload the service manager.", [
          'daemon-reload',
        ]);
        before = await readUnitStatus(ref);
      }
      if (before.loadState !== 'not-found')
        await systemctl("Couldn't stop and disable the service.", [
          'disable',
          '--now',
          ref.name,
        ]);
      else if (isServiceUnitRunning(before) || before.mainPid !== 0)
        await systemctl("Couldn't stop the service.", ['stop', ref.name]);
      if (removeOptions?.keepDefinition === true) return { removed: false };
      const existing = await readUnitFile(path);
      if (existing !== null) await unlink(path);
      await clearTemporaryUnits(path);
      await systemctl("Couldn't reload the service manager.", [
        'daemon-reload',
      ]);
      await resetFailed(ref.name);
      return { removed: existing !== null };
    },
    readStartup: async (user) => lingerStartup(await lingerState(user), user),
  };
  const maintenance: ServiceMaintenance = {
    programEnvironment: LINUX_COMMAND_ENVIRONMENT,
    replaceDefinition: async (
      ref,
      text,
    ): Promise<{ readonly changed: boolean }> => {
      const path = unitFile(ref);
      const changed = (await readUnitFile(path)) !== text;
      if (changed) await writeUnitFile(path, text);
      await systemctl("Couldn't reload the service manager.", [
        'daemon-reload',
      ]);
      return { changed };
    },
    droppedSettings: droppedServiceUnitSettings,
    clearFailure: ({ name }) => resetFailed(name),
    restart: async ({ name }): Promise<void> => {
      await systemctl("Couldn't restart the service.", [
        'restart',
        '--no-block',
        name,
      ]);
    },
    isProgramForArch: isElfForArch,
  };
  return { manager, maintenance };
}
