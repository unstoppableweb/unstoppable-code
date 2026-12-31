import type { Dirent, Stats } from 'node:fs';
import { lstat, readdir, unlink } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import type { MainCrashCapturePolicy } from '@canopy/desktop-instrumentation/node';
import { isMissingFileError } from '../lib/fs-utils';
import { isPathInside } from '../lib/path-safety';

export const CRASH_DUMP_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
export const CRASH_DUMP_MAX_KEPT = 20;
const MAX_DIRECTORY_DEPTH = 8;

export type CrashDumpSweepVerdict = 'process' | 'discard';

export interface CrashDumpSweepOptions {
  readonly crashDumpsDir: string;
  readonly classify?: (filePath: string) => Promise<CrashDumpSweepVerdict>;
  readonly onKept?: (filePath: string, mtimeMs: number) => void;
}

export interface CrashDumpSweepResult {
  readonly listed: number;
  readonly discardedForeign: number;
  readonly deletedByRetention: number;
  readonly kept: number;
  readonly errors: number;
  readonly complete: boolean;
}

interface ListedDump {
  readonly filePath: string;
  readonly mtimeMs: number;
}

export interface CrashDumpFileListing {
  readonly filePaths: readonly string[];
  readonly errors: number;
  readonly complete: boolean;
}

function isInsideCrashDumpsRoot(root: string, candidate: string): boolean {
  return candidate !== root && isPathInside(root, candidate);
}

export async function listCrashDumpFiles(
  crashDumpsDir: string,
): Promise<CrashDumpFileListing> {
  const root = resolve(crashDumpsDir);
  const newDirectory = join(root, 'new');
  const filePaths: string[] = [];
  let errors = 0;
  let complete = true;

  const walk = async (directory: string, depth: number): Promise<void> => {
    let entries: Dirent[];
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch (error) {
      if (!isMissingFileError(error)) errors += 1;
      else if (directory !== root) complete = false;
      return;
    }
    for (const entry of entries) {
      const entryPath = join(directory, entry.name);
      if (!isInsideCrashDumpsRoot(root, entryPath)) {
        errors += 1;
        continue;
      }
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (entryPath === newDirectory || depth >= MAX_DIRECTORY_DEPTH) {
          continue;
        }
        await walk(entryPath, depth + 1);
        continue;
      }
      if (entry.isFile() && entry.name.toLowerCase().endsWith('.dmp')) {
        filePaths.push(entryPath);
      }
    }
  };

  await walk(root, 0);
  return { filePaths, errors, complete: complete && errors === 0 };
}

async function hasUnfinishedCrashpadDumps(root: string): Promise<boolean> {
  const staging = join(root, 'new');
  let stats: Stats;
  try {
    stats = await lstat(staging);
  } catch (error) {
    return !isMissingFileError(error);
  }
  if (!stats.isDirectory()) return true;
  try {
    return (await readdir(staging)).length > 0;
  } catch {
    return true;
  }
}

export async function sweepCrashDumps(
  options: CrashDumpSweepOptions,
): Promise<CrashDumpSweepResult> {
  const root = resolve(options.crashDumpsDir);
  const unfinished = await hasUnfinishedCrashpadDumps(root);
  const listing = await listCrashDumpFiles(root);
  const listed = listing.filePaths.length;
  let discardedForeign = 0;
  let deletedByRetention = 0;
  let errors = listing.errors;
  let complete = listing.complete && !unfinished;

  const remove = async (
    filePath: string,
  ): Promise<'deleted' | 'gone' | 'failed'> => {
    if (!isInsideCrashDumpsRoot(root, filePath)) {
      errors += 1;
      return 'failed';
    }
    try {
      await unlink(filePath);
      return 'deleted';
    } catch (error) {
      if (isMissingFileError(error)) {
        complete = false;
        return 'gone';
      }
      errors += 1;
      return 'failed';
    }
  };

  const dumps: ListedDump[] = [];
  for (const filePath of listing.filePaths) {
    let stats: Stats;
    try {
      stats = await lstat(filePath);
    } catch (error) {
      if (!isMissingFileError(error)) errors += 1;
      complete = false;
      continue;
    }
    if (!stats.isFile()) {
      complete = false;
      continue;
    }

    let verdict: CrashDumpSweepVerdict = 'process';
    if (options.classify !== undefined) {
      try {
        verdict = await options.classify(filePath);
      } catch {
        errors += 1;
        verdict = 'process';
      }
    }
    if (verdict === 'discard') {
      if ((await remove(filePath)) === 'deleted') discardedForeign += 1;
      continue;
    }
    dumps.push({ filePath, mtimeMs: stats.mtimeMs });
  }

  const cutoff = Date.now() - CRASH_DUMP_MAX_AGE_MS;
  const fresh: ListedDump[] = [];
  for (const dump of dumps) {
    if (dump.mtimeMs >= cutoff) {
      fresh.push(dump);
      continue;
    }
    if ((await remove(dump.filePath)) === 'deleted') deletedByRetention += 1;
  }

  fresh.sort(
    (left, right) =>
      right.mtimeMs - left.mtimeMs ||
      left.filePath.localeCompare(right.filePath),
  );
  let kept = 0;
  for (const [index, dump] of fresh.entries()) {
    if (index < CRASH_DUMP_MAX_KEPT) {
      kept += 1;
      options.onKept?.(dump.filePath, dump.mtimeMs);
      continue;
    }
    if ((await remove(dump.filePath)) === 'deleted') deletedByRetention += 1;
  }

  return {
    listed,
    discardedForeign,
    deletedByRetention,
    kept,
    errors,
    complete: complete && errors === 0,
  };
}

export async function sweepStartupCrashDumps(options: {
  readonly crashDumpsDir: string;
  readonly classify?: CrashDumpSweepOptions['classify'];
  readonly policy: () => MainCrashCapturePolicy;
  readonly receipts: {
    read(): Promise<ReadonlySet<string>>;
    save(receipts: ReadonlySet<string>): void;
  };
  readonly report: (
    dumpPaths: readonly string[],
    onDelivered: (dumpName: string) => void,
  ) => Promise<boolean>;
}): Promise<Omit<CrashDumpSweepResult, 'complete'>> {
  const retained: string[] = [];
  const { complete, ...counts } = await sweepCrashDumps({
    crashDumpsDir: options.crashDumpsDir,
    classify: options.classify,
    onKept: (filePath): void => {
      retained.push(filePath);
    },
  });
  if (counts.listed === 0 && counts.errors === 0) return counts;

  try {
    if (options.policy() !== 'allow') return counts;
    const known = await options.receipts.read();
    const retainedNames = new Set(
      retained.map((filePath) => basename(filePath).toLowerCase()),
    );
    const delivered = new Set(
      complete ? [...known].filter((name) => retainedNames.has(name)) : known,
    );
    const pending = retained.filter(
      (filePath) => !delivered.has(basename(filePath).toLowerCase()),
    );
    let needsPrune = delivered.size !== known.size;
    await options.report(pending, (name): void => {
      delivered.add(name);
      options.receipts.save(delivered);
      needsPrune = false;
    });
    if (needsPrune) options.receipts.save(delivered);
  } catch {}
  return counts;
}
