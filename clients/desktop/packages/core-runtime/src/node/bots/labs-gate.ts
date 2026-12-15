import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import {
  BOTS_EXPERIMENT_ID,
  localLabsChoicesFileSchema,
} from '@canopy/protocol/experiments';

export const BOTS_EFFECTIVE_GATE_RELATIVE_PATH = [
  'labs-experiments',
  'bots-effective.json',
] as const;

const LABS_CHOICES_RELATIVE_PATH = ['labs-experiments', 'choices.json'];

export interface LabsChoicesBotsGate {
  /** Last refreshed enabled value (starts false, fails closed). */
  readonly isEnabled: () => boolean;
  /** Stat-cached async refresh against `<dataRoot>/labs-experiments/{bots-effective,choices}.json`. */
  readonly refresh: () => Promise<boolean>;
}

function errorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) {
    return undefined;
  }
  return typeof error.code === 'string' ? error.code : undefined;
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
 * Evaluates whether the `bots` Labs experiment is enabled under `dataRoot`.
 *
 * Resolution order:
 * 1. `<dataRoot>/labs-experiments/bots-effective.json` (`{ version: 1, enabled }`),
 *    synced atomically by Electron main from `LabsExperimentsService` so
 *    default-on rollouts (`availability: 'on'` with no explicit user toggle),
 *    dev/test builds, sign-outs, account switches, and remote flag off flips
 *    take effect immediately. Present-but-corrupt files fail closed (`false`).
 * 2. Fallback when `bots-effective.json` is absent (`ENOENT`):
 *    `<dataRoot>/labs-experiments/choices.json` (used by standalone/headless
 *    callers without Electron main), failing closed (`false`) when absent,
 *    unreadable, or invalid.
 *
 * Uses async `stat` + `readFile` only (never blocking main-thread sync I/O).
 */
export function createLabsChoicesBotsGate(
  dataRoot: string,
): LabsChoicesBotsGate {
  const effectivePath = join(dataRoot, ...BOTS_EFFECTIVE_GATE_RELATIVE_PATH);
  const choicesPath = join(dataRoot, ...LABS_CHOICES_RELATIVE_PATH);
  let lastSource: 'effective' | 'choices' | null = null;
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
        if (lastSource === 'effective' && stamp === lastStamp) {
          return lastEnabled;
        }
        const raw: unknown = JSON.parse(await readFile(effectivePath, 'utf8'));
        const after = await stat(effectivePath);
        const afterStamp = `${after.dev}:${after.ino}:${after.size}:${after.mtimeMs}`;
        const effective = parseEffectiveBotsGate(raw);
        if (stamp !== afterStamp && attempt < 2) continue;
        lastSource = 'effective';
        lastStamp = stamp === afterStamp ? stamp : null;
        lastEnabled = effective === true;
        return lastEnabled;
      } catch (effectiveError) {
        if (errorCode(effectiveError) !== 'ENOENT') {
          lastSource = 'effective';
          lastStamp = null;
          lastEnabled = false;
          return false;
        }
        break;
      }
    }

    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        const before = await stat(choicesPath);
        const stamp = `${before.dev}:${before.ino}:${before.size}:${before.mtimeMs}`;
        if (lastSource === 'choices' && stamp === lastStamp) {
          return lastEnabled;
        }
        const raw: unknown = JSON.parse(await readFile(choicesPath, 'utf8'));
        const after = await stat(choicesPath);
        const afterStamp = `${after.dev}:${after.ino}:${after.size}:${after.mtimeMs}`;
        const parsed = localLabsChoicesFileSchema.safeParse(raw);
        if (stamp !== afterStamp && attempt < 2) continue;
        if (!parsed.success) {
          lastSource = 'choices';
          lastStamp = stamp === afterStamp ? stamp : null;
          lastEnabled = false;
          return false;
        }
        const desktopChoice = parsed.data.desktop?.[BOTS_EXPERIMENT_ID];
        let enabled: boolean;
        if (typeof desktopChoice === 'boolean') {
          enabled = desktopChoice;
        } else {
          const accountEntries = Object.values(parsed.data.accounts);
          enabled = accountEntries.some(
            (choices) => choices[BOTS_EXPERIMENT_ID] === true,
          );
        }
        lastSource = 'choices';
        lastStamp = stamp === afterStamp ? stamp : null;
        lastEnabled = enabled;
        return enabled;
      } catch {
        lastSource = null;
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
