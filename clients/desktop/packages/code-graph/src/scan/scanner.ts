import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { canonicalRelativePath } from '../ids';
import { grammarForPath } from '../grammars/registry';
import { nonCodeExtractorForPath } from '../extract/extractor-registry';
import { isMissingPathError, isResourceExhaustionError } from '../io-failure';

const execFileAsync = promisify(execFile);

export interface ScannedSourceFile {
  relativePath: string;
  absolutePath: string;
  sizeBytes: number;
  mtimeNs: string;
}

export const CODE_GRAPH_DEFAULT_IGNORED_DIRECTORIES: readonly string[] = [
  'node_modules',
  '.git',
  'dist',
  'out',
  'build',
  'coverage',
  '.cache',
  '.next',
];

export function computeContentHash(content: string | Buffer): string {
  return createHash('sha256').update(content).digest('hex');
}

async function statScanned(
  rootPath: string,
  relativePath: string,
): Promise<ScannedSourceFile | null> {
  const absolutePath = path.join(rootPath, relativePath);
  try {
    const stats = await fs.lstat(absolutePath, { bigint: true });
    if (!stats.isFile()) {
      return null;
    }
    return {
      relativePath: canonicalRelativePath(relativePath),
      absolutePath,
      sizeBytes: Number(stats.size),
      mtimeNs: String(stats.mtimeNs),
    };
  } catch (error) {
    if (isMissingPathError(error)) return null;
    throw error;
  }
}

function isWithinIgnoredDirectory(relativePath: string): boolean {
  return relativePath
    .split('/')
    .some((segment) =>
      CODE_GRAPH_DEFAULT_IGNORED_DIRECTORIES.includes(segment),
    );
}

async function enumerateViaGit(rootPath: string): Promise<string[]> {
  const { stdout } = await execFileAsync(
    'git',
    [
      '-C',
      rootPath,
      'ls-files',
      '--cached',
      '--others',
      '--exclude-standard',
      '-z',
    ],
    { maxBuffer: 128 * 1024 * 1024, timeout: 30_000 },
  );
  return stdout.split('\0').filter((entry) => entry.length > 0);
}

async function enumerateViaWalk(rootPath: string): Promise<string[]> {
  const results: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const absolute = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!CODE_GRAPH_DEFAULT_IGNORED_DIRECTORIES.includes(entry.name)) {
          await walk(absolute);
        }
      } else if (entry.isFile()) {
        results.push(path.relative(rootPath, absolute));
      }
    }
  };
  await walk(rootPath);
  return results;
}

export interface EnumerateSourceFilesOptions {
  onDisposition?: (
    path: string,
    disposition: 'eligible' | 'unsupported' | 'excluded',
  ) => void;
  customExtensions?: readonly string[];
  onUnreadable?: (relativePath: string) => void;
}

function matchesCustomExtension(
  relativePath: string,
  customExtensions: readonly string[] | undefined,
): boolean {
  if (customExtensions === undefined || customExtensions.length === 0) {
    return false;
  }
  const lower = relativePath.toLowerCase();
  return customExtensions.some((extension) => lower.endsWith(extension));
}

export async function enumerateSourceFiles(
  rootPath: string,
  options?: EnumerateSourceFilesOptions,
): Promise<ScannedSourceFile[]> {
  let listed: string[];
  try {
    listed = await enumerateViaGit(rootPath);
  } catch {
    listed = await enumerateViaWalk(rootPath);
  }
  const candidates: string[] = [];
  for (const entry of Array.from(new Set(listed)).sort()) {
    const relativePath = canonicalRelativePath(entry);
    const disposition = isWithinIgnoredDirectory(relativePath)
      ? 'excluded'
      : grammarForPath(relativePath) !== undefined ||
          nonCodeExtractorForPath(relativePath) !== undefined ||
          matchesCustomExtension(relativePath, options?.customExtensions)
        ? 'eligible'
        : 'unsupported';
    options?.onDisposition?.(relativePath, disposition);
    if (disposition === 'eligible') candidates.push(relativePath);
  }
  const outcomes = await mapWithConcurrency(
    candidates,
    SCAN_STAT_CONCURRENCY,
    async (relativePath): Promise<StatOutcome> => {
      try {
        return { entry: await statScanned(rootPath, relativePath) };
      } catch (error) {
        return { error };
      }
    },
  );
  const scanned: ScannedSourceFile[] = [];
  for (const [index, relativePath] of candidates.entries()) {
    const outcome = outcomes[index];
    if ('error' in outcome) {
      if (isResourceExhaustionError(outcome.error) || !options?.onUnreadable)
        throw outcome.error;
      options.onUnreadable(relativePath);
      continue;
    }
    if (outcome.entry !== null) {
      scanned.push(outcome.entry);
    }
  }
  scanned.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
  return scanned;
}

const SCAN_STAT_CONCURRENCY = 64;

type StatOutcome = { entry: ScannedSourceFile | null } | { error: unknown };

export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  work: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const lane = async (): Promise<void> => {
    while (next < items.length) {
      const index = next++;
      results[index] = await work(items[index], index);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(Math.max(1, limit), items.length) }, lane),
  );
  return results;
}

export interface CodeGraphFileWorkPlan {
  toParse: ScannedSourceFile[];
  toRemove: string[];
  unchanged: number;
}

export function planFileWork(
  scanned: readonly ScannedSourceFile[],
  existing: readonly {
    relativePath: string;
    sizeBytes: number;
    mtimeNs: string;
  }[],
  options: { forceFullReparse: boolean },
): CodeGraphFileWorkPlan {
  const existingByPath = new Map(
    existing.map((entry) => [entry.relativePath, entry]),
  );
  const scannedPaths = new Set(scanned.map((entry) => entry.relativePath));
  const toParse: ScannedSourceFile[] = [];
  let unchanged = 0;
  for (const entry of scanned) {
    const prior = existingByPath.get(entry.relativePath);
    const statMatches =
      prior !== undefined &&
      prior.sizeBytes === entry.sizeBytes &&
      prior.mtimeNs === entry.mtimeNs;
    if (statMatches && !options.forceFullReparse) {
      unchanged += 1;
    } else {
      toParse.push(entry);
    }
  }
  const toRemove = existing
    .map((entry) => entry.relativePath)
    .filter((relativePath) => !scannedPaths.has(relativePath))
    .sort();
  return { toParse, toRemove, unchanged };
}
