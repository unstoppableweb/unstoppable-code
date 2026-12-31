import type {
  ServiceDaemonRoot,
  ServiceDefinition,
  ServiceInstallRecord,
} from '@canopy/core-runtime/node/service/backend';

const RECORD_KEYS = { root: 'service-root', launcher: 'service-launcher' };

export function readServiceUnitRecord(
  text: string,
): Partial<ServiceInstallRecord> | null {
  const lines = text.split('\n');
  const line = (key: string): string | undefined => {
    const prefix = `# ${key}=`;
    return lines
      .find((entry) => entry.startsWith(prefix))
      ?.slice(prefix.length);
  };
  const rootLine = line(RECORD_KEYS.root);
  const launcherLine = line(RECORD_KEYS.launcher);
  if (rootLine === undefined && launcherLine === undefined) return null;
  const absolute = (value: string | undefined): value is string =>
    value?.startsWith('/') === true;
  return {
    ...(absolute(rootLine) && { root: rootLine }),
    ...(absolute(launcherLine) && { launcher: launcherLine }),
  };
}

const isRuntimeMode = (
  value: string,
): value is ServiceDaemonRoot['runtimeMode'] =>
  value === 'prod' || value === 'rc' || value === 'dev';

function readExecStartWords(text: string): readonly string[] | null {
  const prefix = 'ExecStart=';
  const lines = text.split('\n').filter((entry) => entry.startsWith(prefix));
  const [line] = lines;
  if (line === undefined || lines.length > 1) return null;
  const value = line.slice(prefix.length);
  const words: string[] = [];
  let at = 0;
  while (at < value.length) {
    if (value[at] !== '"') return null;
    at += 1;
    let word = '';
    for (;;) {
      const character = value[at];
      const next = value[at + 1];
      if (character === undefined) return null;
      if (character === '"') break;
      if (character === '\\' && (next === '\\' || next === '"')) {
        word += next;
        at += 2;
      } else if (
        (character === '%' || character === '$') &&
        next === character
      ) {
        word += character;
        at += 2;
      } else if (['\\', '%', '$'].includes(character)) return null;
      else {
        word += character;
        at += 1;
      }
    }
    at += 1;
    words.push(word);
    if (at < value.length && (value[at] !== ' ' || at + 1 === value.length))
      return null;
    at += 1;
  }
  return words.length > 0 ? words : null;
}

export function readServiceUnitDaemonRoot(
  text: string,
): ServiceDaemonRoot | null {
  const words = readExecStartWords(text);
  if (words === null) return null;
  const valueOf = (flag: string): string | null => {
    const at = words.indexOf(flag);
    if (at < 1 || words.indexOf(flag, at + 1) !== -1) return null;
    return words[at + 1] ?? null;
  };
  const dataRoot = valueOf('--data-root');
  const runtimeMode = valueOf('--runtime-mode');
  return dataRoot?.startsWith('/') === true &&
    runtimeMode !== null &&
    isRuntimeMode(runtimeMode)
    ? { dataRoot, runtimeMode }
    : null;
}

function unitSettingKeys(text: string): readonly string[] {
  const keys: string[] = [];
  let section = '';
  let pending: string | null = null;
  for (const raw of text.split('\n')) {
    const piece = raw.trim();
    if (piece.startsWith('#') || piece.startsWith(';')) continue;
    if (pending === null && piece === '') continue;
    const joined: string =
      pending === null ? piece : `${pending} ${piece}`.trim();
    if (joined.endsWith('\\')) {
      pending = joined.slice(0, -1).trim();
      continue;
    }
    pending = null;
    if (joined.startsWith('[') && joined.endsWith(']')) {
      section = joined;
      continue;
    }
    const at = joined.indexOf('=');
    if (at > 0) keys.push(`${section} ${joined.slice(0, at).trim()}=`);
  }
  return keys;
}

export function droppedServiceUnitSettings(
  existing: string,
  generated: string,
): string[] {
  const left = new Map<string, number>();
  for (const key of unitSettingKeys(generated))
    left.set(key, (left.get(key) ?? 0) + 1);
  const dropped = new Set<string>();
  for (const key of unitSettingKeys(existing)) {
    const count = left.get(key) ?? 0;
    if (count === 0) dropped.add(key);
    else left.set(key, count - 1);
  }
  return [...dropped];
}

export const SERVICE_RESTART_SEC = 5;

export class ServiceUnitValueError extends Error {
  override readonly name = 'ServiceUnitValueError';
}

const hasControl = (value: string): boolean =>
  [...value].some((character) => {
    const code = character.codePointAt(0) ?? 0;
    return code < 0x20 || code === 0x7f;
  });

export function quoteUnitWord(value: string): string {
  if (value === '' || hasControl(value))
    throw new ServiceUnitValueError(
      'A service setting is empty or has a control character.',
    );
  const escaped = value
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/%/g, '%%')
    .replace(/\$/g, '$$$$');
  return `"${escaped}"`;
}

function plainValue(value: string): string {
  if (value.trim() !== value || hasControl(value) || value === '')
    throw new ServiceUnitValueError(
      'A service setting is empty or has a control character.',
    );
  return value.replace(/%/g, '%%');
}

function recordValue(value: string): string {
  if (hasControl(value))
    throw new ServiceUnitValueError(
      'A service setting is empty or has a control character.',
    );
  return value;
}

export function renderServiceUnit(input: ServiceDefinition): string {
  const { record } = input;
  const { launcher } = record;
  if (
    ![
      input.program,
      record.root,
      ...(launcher === null ? [] : [launcher]),
    ].every((value) => value.startsWith('/'))
  )
    throw new ServiceUnitValueError('The service paths must be absolute.');
  const codes = input.refusalExitCodes;
  if (
    codes.length === 0 ||
    !codes.every((code) => Number.isInteger(code) && code > 0 && code < 256)
  )
    throw new ServiceUnitValueError('Exit codes must be from 1 to 255.');
  const unset = input.unsetEnvironment;
  if (
    unset.length === 0 ||
    !unset.every((name) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(name))
  )
    throw new ServiceUnitValueError(
      'The service needs environment variable names of letters, digits and underscores.',
    );
  const execStart = [input.program, ...input.args].map(quoteUnitWord).join(' ');
  return [
    `# ${RECORD_KEYS.root}=${recordValue(record.root)}`,
    ...(launcher === null
      ? []
      : [`# ${RECORD_KEYS.launcher}=${recordValue(launcher)}`]),
    '[Unit]',
    `Description=${plainValue(input.description)}`,
    '',
    '[Service]',
    'Type=exec',
    `ExecStart=${execStart}`,
    'Restart=always',
    `RestartSec=${String(SERVICE_RESTART_SEC)}`,
    `RestartPreventExitStatus=${codes.join(' ')}`,
    'Environment=DBUS_SESSION_BUS_ADDRESS=disabled:',
    `UnsetEnvironment=${unset.join(' ')}`,
    'KillMode=mixed',
    '',
    '[Install]',
    'WantedBy=default.target',
    '',
  ].join('\n');
}
