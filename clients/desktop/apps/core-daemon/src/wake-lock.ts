import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  type ExecutionWakeLock,
  type PlatformOperatingSystem,
  type PlatformPowerServices,
  WakeLockPolicy,
} from '@canopy/core-runtime';
import { readDesktopPreferencesRecord } from '@canopy/core-runtime/node/filesystem/directory-read-preferences';

export const DAEMON_WAKE_LOCK_REFRESH_MS = 15_000;

const PRIMARY_PREFERENCES_FILE_NAME = 'preferences.json';
const LAST_GOOD_PREFERENCES_FILE_NAME = 'preferences.last-good.json';
const KEEP_AWAKE_DEFAULT = true;

export interface KeepAwakePreferenceSource {
  read(this: void): Promise<boolean>;
}

export function createKeepAwakePreferenceSource(options: {
  readonly canonicalDataRoot: string;
  readonly readFile?: (absolutePath: string) => Promise<string>;
}): KeepAwakePreferenceSource {
  const readText =
    options.readFile ??
    ((absolutePath: string): Promise<string> => readFile(absolutePath, 'utf8'));
  const readCandidate = async (name: string): Promise<boolean | null> => {
    let raw: string;
    try {
      raw = await readText(join(options.canonicalDataRoot, name));
    } catch {
      return null;
    }
    const record = readDesktopPreferencesRecord(raw);
    if (!record) return null;
    const value = record.keepSystemAwakeWhileAgentsActive;
    return typeof value === 'boolean' ? value : KEEP_AWAKE_DEFAULT;
  };
  return {
    read: async (): Promise<boolean> =>
      (await readCandidate(PRIMARY_PREFERENCES_FILE_NAME)) ??
      (await readCandidate(LAST_GOOD_PREFERENCES_FILE_NAME)) ??
      KEEP_AWAKE_DEFAULT,
  };
}

export interface DaemonWakeLock extends ExecutionWakeLock {
  shutdown(this: void): Promise<void>;
}

function warnToStderr(reason: string): void {
  process.stderr.write(
    `${JSON.stringify({ level: 'warn', message: 'Wake lock unavailable', reason })}\n`,
  );
}

export function createDaemonWakeLock(options: {
  readonly os: PlatformOperatingSystem;
  readonly power: PlatformPowerServices;
  readonly preference: KeepAwakePreferenceSource;
  readonly warn?: (reason: string) => void;
  readonly refreshMs?: number;
}): DaemonWakeLock | undefined {
  const warn = options.warn ?? warnToStderr;
  const warned = new Set<string>();
  const policy = new WakeLockPolicy(options.power, {
    warn: (reason): void => {
      if (warned.has(reason)) return;
      warned.add(reason);
      warn(reason);
    },
  });
  let enabled = false;
  policy.setEnabled(enabled);
  const refreshMs = options.refreshMs ?? DAEMON_WAKE_LOCK_REFRESH_MS;
  let stopped = false;
  let generation = 0;
  let reading: { readonly generation: number } | null = null;
  let timer: ReturnType<typeof setInterval> | undefined;

  const refresh = (): void => {
    if (stopped || reading?.generation === generation) return;
    const current = { generation };
    reading = current;
    void options.preference
      .read()
      .then(
        (next) => {
          if (stopped || current.generation !== generation || next === enabled)
            return;
          enabled = next;
          policy.setEnabled(enabled);
        },
        () => undefined,
      )
      .finally(() => {
        if (reading === current) reading = null;
      });
  };
  const stopRefreshing = (): void => {
    clearInterval(timer);
    timer = undefined;
  };

  return {
    acquire: (key, reason): void => {
      if (stopped) return;
      policy.acquire(key, reason);
      refresh();
      if (timer === undefined) {
        timer = setInterval(refresh, refreshMs);
        timer.unref();
      }
    },
    release: (key): void => {
      policy.release(key);
      if (policy.getState().holderCount > 0) return;
      generation += 1;
      stopRefreshing();
      enabled = false;
      policy.setEnabled(enabled);
    },
    shutdown: async (): Promise<void> => {
      stopped = true;
      stopRefreshing();
      await policy.shutdown();
    },
  };
}
