import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';

export const BOTS_EFFECTIVE_GATE_RELATIVE_PATH = [
  'labs-experiments',
  'bots-effective.json',
] as const;

export interface LabsChoicesBotsGate {
  /** Last refreshed enabled value (starts false, fails closed). */
  readonly isEnabled: () => boolean;
  /** Stat-cached async refresh against `<dataRoot>/labs-experiments/bots-effective.json`. */
  readonly refresh: () => Promise<boolean>;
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

/**
 * Evaluates whether Bots are available under `dataRoot`.
 *
 * The only source is `<dataRoot>/labs-experiments/bots-effective.json`
 * (`{ version: 1, enabled }`), synced atomically by Electron main from
 * `LabsExperimentsService` (`isBotsAvailable`, CAN-10543), so flag flips,
 * dev/test defaults, sign-outs and account switches take effect immediately.
 * An absent, unreadable or corrupt file reads as off. Stored Labs choices
 * are never read: Bots have no per-user choice.
 *
 * Uses async `stat` + `readFile` only (never blocking main-thread sync I/O).
 */
export function createLabsChoicesBotsGate(
  dataRoot: string,
): LabsChoicesBotsGate {
  const effectivePath = join(dataRoot, ...BOTS_EFFECTIVE_GATE_RELATIVE_PATH);
  let lastStamp: string | null = null;
  let lastEnabled = false;
  let refreshQueue: Promise<boolean> = Promise.resolve(false);

  const refreshUncoalesced = async (): Promise<boolean> => {
    // Bounded retry defeats an atomic rename landing between the pre-read
    // stat and post-read stat, ensuring `lastEnabled` matches a stable file.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        const before = await stat(effectivePath);
        const stamp = `${before.dev}:${before.ino}:${before.size}:${before.mtimeMs}`;
        if (stamp === lastStamp) {
          return lastEnabled;
        }
        const raw: unknown = JSON.parse(await readFile(effectivePath, 'utf8'));
        const after = await stat(effectivePath);
        const afterStamp = `${after.dev}:${after.ino}:${after.size}:${after.mtimeMs}`;
        const effective = parseEffectiveBotsGate(raw);
        if (stamp !== afterStamp && attempt < 2) continue;
        lastStamp = stamp === afterStamp ? stamp : null;
        lastEnabled = effective === true;
        return lastEnabled;
      } catch {
        lastStamp = null;
        lastEnabled = false;
        return false;
      }
    }
    return lastEnabled;
  };

  // Serialize refreshes so overlapping calls across a gate flip cannot finish
  // out of order and overwrite newer state with an older stat/read snapshot.
  const refresh = (): Promise<boolean> => {
    const next = refreshQueue.catch(() => false).then(refreshUncoalesced);
    refreshQueue = next;
    return next;
  };

  return {
    isEnabled: () => lastEnabled,
    refresh,
  };
}
