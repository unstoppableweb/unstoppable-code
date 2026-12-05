import { createReadStream, watch, type FSWatcher } from 'node:fs';
import { lstat, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { isNativeError } from 'node:util/types';
import {
  logMainProcessInfo,
  logMainProcessWarn,
} from '../lib/main-process-logging';
import { observePacmanEntries } from './linux-manual-update';

const PACKAGE_POLL_MS = 60_000;
const PACKAGE_DEBOUNCE_MS = 2_000;

export interface InstalledPackageBackend {
  readonly watchPaths: {
    dirs: readonly string[];
    statPollPaths: readonly string[];
  };
  isRelevantEvent(dir: string, name: string | null): boolean;
  read(): Promise<{ raw: string; settled: boolean } | null>;
  toAppVersion(raw: string): string;
  /** Unknown package formats may be displayed, but cannot prove a running match. */
  isVersionRecognized?(raw: string): boolean;
  readonly transactionProcessNames: readonly string[];
}

export type InstalledPackageReadResult =
  | 'installed-changed'
  | 'baseline'
  | 'unsettled'
  | null;

export interface InstalledPackageWatch {
  dispose(): void;
  readNow(): Promise<InstalledPackageReadResult>;
  /** Cached authorization only; an outstanding read invalidates the old result. */
  isRelaunchReady(): boolean;
}

interface InstalledPackageWatchOptions {
  backend: InstalledPackageBackend;
  runningVersion: string;
  onInstalledChange: (rawVersion: string) => void;
  onBaselineRestored: () => void;
  /** Runs after observation completes, including unsettled/unreadable reads. */
  onReadinessChange?: (result: InstalledPackageReadResult) => void;
  /** Deferred relaunch backstop, even when the package database is unchanged. */
  onPoll?: () => void;
  pollMs?: number;
  debounceMs?: number;
}

/** Observe ownership gaps independently of network update-check preferences. */
export function watchPacmanRegistration(
  pacmanDir: string,
  onRetry: () => Promise<void>,
): () => void {
  let disposed = false;
  let debounce: ReturnType<typeof setTimeout> | null = null;
  let watcher: FSWatcher | null = null;
  function retry(): void {
    if (disposed) return;
    void onRetry().catch((error: unknown) => {
      logMainProcessWarn('Installed package registration retry failed', error);
    });
  }
  const registrationPoll = setInterval(retry, PACKAGE_POLL_MS);
  try {
    watcher = watch(pacmanDir, (_event, name): void => {
      if (disposed || (name !== null && name !== 'db.lck')) return;
      if (debounce !== null) clearTimeout(debounce);
      debounce = setTimeout(() => {
        debounce = null;
        retry();
      }, PACKAGE_DEBOUNCE_MS);
    });
    watcher.on('error', (): void => {
      watcher?.close();
      watcher = null;
    });
  } catch {
    // An unavailable directory or inotify watch keeps the 60-second fallback.
  }
  return (): void => {
    disposed = true;
    clearInterval(registrationPoll);
    if (debounce !== null) clearTimeout(debounce);
    watcher?.close();
  };
}

/** Local observation only: independent of network update-check preferences. */
export function watchInstalledPackage(
  options: InstalledPackageWatchOptions,
): InstalledPackageWatch {
  const { backend, runningVersion } = options;
  let disposed = false;
  let baseline: string | null = null;
  let hasSettledRead = false;
  let installedRaw: string | null = null;
  let debounce: ReturnType<typeof setTimeout> | null = null;
  let pendingRead: Promise<InstalledPackageReadResult> = Promise.resolve(null);
  let pendingReads = 0;
  let latestResult: InstalledPackageReadResult = null;
  const watchers: FSWatcher[] = [];

  async function read(): Promise<InstalledPackageReadResult> {
    if (disposed) return null;
    let installed: Awaited<ReturnType<InstalledPackageBackend['read']>>;
    try {
      installed = await backend.read();
    } catch {
      // An unreadable database is not proof of an installed change.
      return null;
    }
    if (disposed || installed === null) return null;
    if (!installed.settled) return 'unsettled';
    const version = backend.toAppVersion(installed.raw);
    const recognized = backend.isVersionRecognized?.(installed.raw);
    const matchesRunning = recognized !== false && version === runningVersion;
    if (!hasSettledRead && (recognized !== true || matchesRunning)) {
      baseline = installed.raw;
      logMainProcessInfo(
        `Installed package baseline recorded: ${JSON.stringify({
          processId: process.pid,
          installedVersion: installed.raw,
          mappedVersion: version,
          runningVersion,
        })}`,
      );
      if (version !== runningVersion) {
        logMainProcessWarn(
          'Installed package baseline does not map to the running app version',
          {
            installedVersion: installed.raw,
            mappedVersion: version,
            runningVersion,
          },
        );
      }
    }
    hasSettledRead = true;
    if (backend.isVersionRecognized && matchesRunning) baseline = installed.raw;
    if (installed.raw === baseline || matchesRunning) {
      if (installedRaw !== null) {
        installedRaw = null;
        options.onBaselineRestored();
      }
      return 'baseline';
    }
    // A conservative first pacman anchor cannot undo a later proven change.
    if (backend.isVersionRecognized) baseline = null;
    if (
      installedRaw !== installed.raw ||
      latestResult !== 'installed-changed'
    ) {
      installedRaw = installed.raw;
      options.onInstalledChange(installed.raw);
    }
    return 'installed-changed';
  }

  function readNow(): Promise<InstalledPackageReadResult> {
    // Serialize startup, manual and watch reads so only the first settled
    // observation can establish the baseline, even across slow filesystem I/O.
    pendingReads += 1;
    const next = pendingRead.then(
      async (): Promise<InstalledPackageReadResult> => {
        let result: InstalledPackageReadResult = null;
        try {
          result = await read();
          return result;
        } finally {
          latestResult = result;
          pendingReads -= 1;
          if (!disposed) options.onReadinessChange?.(result);
        }
      },
    );
    pendingRead = next.catch(() => null);
    return next;
  }

  function scheduleRead(): void {
    if (disposed) return;
    if (debounce !== null) clearTimeout(debounce);
    debounce = setTimeout(() => {
      debounce = null;
      void readNow().catch((error: unknown) => {
        logMainProcessWarn('Installed package observation failed', error);
      });
    }, options.debounceMs ?? PACKAGE_DEBOUNCE_MS);
  }

  async function statSignature(): Promise<string> {
    const values = await Promise.all(
      backend.watchPaths.statPollPaths.map(async (path): Promise<string> => {
        try {
          const value = await stat(path);
          return `${value.mtimeMs}:${value.size}`;
        } catch {
          return 'unreadable';
        }
      }),
    );
    return JSON.stringify(values);
  }

  let previousStat = statSignature();
  let polling = false;
  const poll = setInterval(() => {
    if (disposed || polling) return;
    polling = true;
    void (async (): Promise<void> => {
      const previous = await previousStat;
      const next = await statSignature();
      previousStat = Promise.resolve(next);
      if (disposed) return;
      if (
        previous !== next ||
        latestResult === null ||
        latestResult === 'unsettled'
      )
        scheduleRead();
      options.onPoll?.();
    })()
      .catch((error: unknown) => {
        logMainProcessWarn('Installed package poll failed', error);
      })
      .finally(() => {
        polling = false;
      });
  }, options.pollMs ?? PACKAGE_POLL_MS);

  for (const dir of backend.watchPaths.dirs) {
    try {
      const watcher = watch(dir, (_event, name): void => {
        if (backend.isRelevantEvent(dir, name)) scheduleRead();
      });
      watcher.on('error', (): void => {
        watcher.close();
      });
      watchers.push(watcher);
    } catch {
      // Missing directories and exhausted inotify limits keep the stat fallback.
    }
  }
  void readNow().catch((error: unknown) => {
    logMainProcessWarn('Installed package baseline read failed', error);
  });

  return {
    readNow,
    isRelaunchReady: (): boolean =>
      !disposed && pendingReads === 0 && latestResult === 'installed-changed',
    dispose(): void {
      disposed = true;
      clearInterval(poll);
      if (debounce !== null) clearTimeout(debounce);
      for (const watcher of watchers) watcher.close();
    },
  };
}

/** Mirrors scripts/release/linux-apt-contract.mjs (apt-v1 and legacy mapping). */
export function appVersionFromDebianVersion(debVersion: string): string {
  const internal = /^0\.0\.0~internal\.([1-9]\d*)$/.exec(debVersion);
  return internal
    ? `9999.0.0-internal.${internal[1]}`
    : debVersion.replace(/~/g, '-');
}

const PACMAN_APP_VERSION =
  /^(\d+\.\d+\.\d+)(?:(rc|internal|verify)(\d+))?-\d+(?:\.\d+)?$/;

/** Mirrors archPackageVersion in scripts/release/arch/render-pkgbuild.mjs. */
export function appVersionFromPacmanVersion(raw: string): string {
  const version = PACMAN_APP_VERSION.exec(raw);
  return version
    ? version[2]
      ? `${version[1]}-${version[2]}.${version[3]}`
      : version[1]
    : raw.replace(/-\d+(?:\.\d+)?$/, '');
}

export function createPacmanBackend({
  packageName,
  ownedPath,
  pacmanDir = '/var/lib/pacman',
}: {
  packageName: string;
  ownedPath: string;
  pacmanDir?: string;
}): InstalledPackageBackend {
  const localDir = join(pacmanDir, 'local');
  const lockPath = join(pacmanDir, 'db.lck');
  let warnedAmbiguous = false;

  async function lockPresent(): Promise<boolean> {
    try {
      await lstat(lockPath);
      return true;
    } catch (error) {
      if (isNativeError(error) && 'code' in error && error.code === 'ENOENT')
        return false;
      throw error;
    }
  }

  async function signature(path: string): Promise<string | null> {
    try {
      const info = await stat(path, { bigint: true });
      return `${info.dev}:${info.ino}:${info.mtimeNs}:${info.ctimeNs}:${info.size}:${info.mode}`;
    } catch (error) {
      if (isNativeError(error) && 'code' in error && error.code === 'ENOENT')
        return null;
      throw error;
    }
  }

  return {
    watchPaths: {
      dirs: [pacmanDir, localDir],
      statPollPaths: [localDir, lockPath],
    },
    transactionProcessNames: ['sudo', 'pacman'],
    isRelevantEvent(dir, name): boolean {
      return (
        name === null ||
        (dir === pacmanDir && name === 'db.lck') ||
        (dir === localDir && name.startsWith(`${packageName}-`))
      );
    },
    async read(): Promise<{ raw: string; settled: boolean } | null> {
      // pacman v7.1.0 lib/libalpm/add.c:485 removes the old package;
      // :493 prepares the new entry before extraction (:526-560), then
      // :599 writes desc/files. Settlement requires lock probes and
      // complete ownership and stable database metadata across the scan.
      // https://gitlab.archlinux.org/pacman/pacman/-/blob/v7.1.0/lib/libalpm/add.c
      try {
        if (await lockPresent()) return { raw: '', settled: false };
        const localBefore = await signature(localDir);
        const entriesBefore = new Map<string, string | null>();
        for (const entry of await readdir(localDir, { withFileTypes: true })) {
          if (!entry.isDirectory() || !entry.name.startsWith(`${packageName}-`))
            continue;
          const entryDir = join(localDir, entry.name);
          for (const path of [
            entryDir,
            join(entryDir, 'desc'),
            join(entryDir, 'files'),
          ]) {
            entriesBefore.set(path, await signature(path));
          }
        }
        const observed = await observePacmanEntries(
          localDir,
          packageName,
          ownedPath,
        );
        if (await lockPresent()) return { raw: '', settled: false };
        // A whole transaction may fit between the lock probes. Include file
        // metadata because rewriting desc/files need not change the directory.
        for (const [path, before] of entriesBefore) {
          if ((await signature(path)) !== before)
            return { raw: '', settled: false };
        }
        if ((await signature(localDir)) !== localBefore)
          return { raw: '', settled: false };
        if (observed.kind === 'unreadable') return null;
        if (observed.versions.length !== 1) {
          if (observed.versions.length > 1 && !warnedAmbiguous) {
            warnedAmbiguous = true;
            logMainProcessWarn('Ambiguous installed pacman package entries', {
              packageName,
              versions: observed.versions,
            });
          }
          return null;
        }
        // The check-then-act window before app.relaunch() is inherent; this
        // final probe only narrows it. No filesystem reads follow it.
        if (await lockPresent()) return { raw: '', settled: false };
        return { raw: observed.versions[0], settled: true };
      } catch {
        return null;
      }
    },
    toAppVersion: appVersionFromPacmanVersion,
    isVersionRecognized(raw): boolean {
      return PACMAN_APP_VERSION.test(raw);
    },
  };
}

const MAX_DPKG_STATUS_BYTES = 64 * 1024 * 1024;

/** Bounded streaming stanza reader: no subprocess, elevation or database writes. */
async function readDpkgStatus(
  statusPath: string,
  packageName: string,
): Promise<{ raw: string; settled: boolean } | null> {
  try {
    if ((await stat(statusPath)).size > MAX_DPKG_STATUS_BYTES) return null;
  } catch {
    return null;
  }
  const input = createReadStream(statusPath, {
    encoding: 'utf8',
    // Bound the read even if the database grows after stat.
    end: MAX_DPKG_STATUS_BYTES,
  });
  const lines = createInterface({ input, crlfDelay: Infinity });
  let bytes = 0;
  let name: string | null = null;
  let version: string | null = null;
  let status: string | null = null;
  function stanza(): { raw: string; settled: boolean } | null {
    return name === packageName && version !== null && status !== null
      ? { raw: version, settled: status === 'install ok installed' }
      : null;
  }
  try {
    for await (const line of lines) {
      bytes += Buffer.byteLength(line, 'utf8') + 1;
      if (bytes > MAX_DPKG_STATUS_BYTES) return null;
      if (line === '') {
        const found = stanza();
        if (found) return found;
        name = version = status = null;
      } else if (line.startsWith('Package: ')) {
        name = line.slice('Package: '.length).trim();
      } else if (line.startsWith('Version: ')) {
        version = line.slice('Version: '.length).trim() || null;
      } else if (line.startsWith('Status: ')) {
        status = line.slice('Status: '.length).trim();
      }
    }
    return stanza();
  } catch {
    return null;
  } finally {
    lines.close();
    input.destroy();
  }
}

export function createDpkgBackend({
  packageName,
  dpkgDir = '/var/lib/dpkg',
}: {
  packageName: string;
  dpkgDir?: string;
}): InstalledPackageBackend {
  const statusPath = join(dpkgDir, 'status');
  return {
    watchPaths: { dirs: [dpkgDir], statPollPaths: [statusPath] },
    transactionProcessNames: ['sudo', 'apt', 'apt-get', 'dpkg'],
    isRelevantEvent(_dir, name): boolean {
      return name === null || name === 'status' || name === 'status-new';
    },
    read: (): Promise<{ raw: string; settled: boolean } | null> =>
      readDpkgStatus(statusPath, packageName),
    toAppVersion: appVersionFromDebianVersion,
  };
}
