import {
  LEGACY_REMOTE_CONTROL_STATE_FILE_MAX_BYTES,
  legacyPortalStateFilePath,
  readJsonFileForIdentity,
} from '../lib/install-identity';

const KNOWN_STOP_REASONS: ReadonlySet<unknown> = new Set([
  'local_disconnect',
  'replaced',
  'app_shutdown',
  'server_disconnect',
]);

export type LegacyPortalOptInRead =
  | { reliable: true; active: boolean }
  | { reliable: false };

export async function readLegacyPortalOptIn(): Promise<LegacyPortalOptInRead> {
  let read: Awaited<ReturnType<typeof readJsonFileForIdentity>>;
  try {
    read = await readJsonFileForIdentity(
      legacyPortalStateFilePath(),
      LEGACY_REMOTE_CONTROL_STATE_FILE_MAX_BYTES,
    );
  } catch {
    return { reliable: false };
  }
  if (read.kind !== 'parsed') return { reliable: true, active: false };
  const state = read.value;
  if (
    typeof state !== 'object' ||
    state === null ||
    Reflect.get(state, 'version') !== 1 ||
    typeof Reflect.get(state, 'clientDeviceId') !== 'string'
  ) {
    return { reliable: true, active: false };
  }
  const storedStopReason: unknown = Reflect.get(state, 'lastStopReason');
  const lastStopReason = KNOWN_STOP_REASONS.has(storedStopReason)
    ? storedStopReason
    : undefined;
  const active =
    hasActiveSession(Reflect.get(state, 'activeSession')) &&
    (lastStopReason === undefined || lastStopReason === 'app_shutdown');
  return { reliable: true, active };
}

function hasActiveSession(value: unknown): boolean {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof Reflect.get(value, 'serverId') === 'string' &&
    typeof Reflect.get(value, 'sessionId') === 'string' &&
    typeof Reflect.get(value, 'commandCursor') === 'number'
  );
}
