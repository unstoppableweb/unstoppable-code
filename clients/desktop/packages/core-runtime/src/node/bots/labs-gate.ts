import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';

export const BOTS_EFFECTIVE_GATE_RELATIVE_PATH = [
  'labs-experiments',
  'bots-effective.json',
] as const;

export type LabsBotsGateState = 'enabled' | 'disabled' | 'unavailable';

export interface LabsChoicesBotsGate {
  readonly isEnabled: () => boolean;
  readonly refresh: () => Promise<boolean>;
  readonly refreshState?: () => Promise<LabsBotsGateState>;
}

function parseEffectiveBotsGate(raw: unknown): boolean | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return null;
  }
  const version: unknown = Reflect.get(raw, 'version');
  const enabled: unknown = Reflect.get(raw, 'enabled');
  if (version !== 1 || typeof enabled !== 'boolean') {
    return null;
  }
  return enabled;
}

export function createLabsChoicesBotsGate(
  dataRoot: string,
): Required<LabsChoicesBotsGate> {
  const effectivePath = join(dataRoot, ...BOTS_EFFECTIVE_GATE_RELATIVE_PATH);
  let lastStamp: string | null = null;
  let lastState: LabsBotsGateState = 'unavailable';
  let refreshQueue: Promise<LabsBotsGateState> = Promise.resolve('unavailable');

  const refreshUncoalesced = async (): Promise<LabsBotsGateState> => {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        const before = await stat(effectivePath, { bigint: true });
        const stamp = `${before.dev}:${before.ino}:${before.size}:${before.mtimeNs}:${before.ctimeNs}`;
        if (stamp === lastStamp) {
          return lastState;
        }
        const raw: unknown = JSON.parse(await readFile(effectivePath, 'utf8'));
        const after = await stat(effectivePath, { bigint: true });
        const afterStamp = `${after.dev}:${after.ino}:${after.size}:${after.mtimeNs}:${after.ctimeNs}`;
        const effective = parseEffectiveBotsGate(raw);
        if (stamp !== afterStamp && attempt < 2) continue;
        lastStamp = stamp === afterStamp ? stamp : null;
        lastState =
          effective === true
            ? 'enabled'
            : effective === false
              ? 'disabled'
              : 'unavailable';
        return lastState;
      } catch {
        lastStamp = null;
        lastState = 'unavailable';
        return 'unavailable';
      }
    }
    return lastState;
  };

  const refreshState = (): Promise<LabsBotsGateState> => {
    const next = refreshQueue
      .catch((): LabsBotsGateState => 'unavailable')
      .then(refreshUncoalesced);
    refreshQueue = next;
    return next;
  };

  const refresh = (): Promise<boolean> =>
    refreshState().then((state) => state === 'enabled');

  return {
    isEnabled: () => lastState === 'enabled',
    refresh,
    refreshState,
  };
}
