import { createHash } from 'node:crypto';
import { readFile, realpath } from 'node:fs/promises';
import { join, relative, isAbsolute, sep } from 'node:path';

/*
 * Where a workspace's source config is read from, as Electron main's
 * `getBaselineReadPath` decides it, read-only: a completed `repo_shadows`
 * checkout when one exists for the reference repo, else the repo itself.
 * Electron main owns `repo_shadows`; nothing here creates, refreshes or
 * writes a shadow.
 */

/** Resolves a configured source path to its reference checkout. */
export type ReferenceRepoRoot = (sourceRepoPath: string) => Promise<string>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isShadowMeta(
  value: unknown,
): value is { repoPath: string; lastSyncAt: string } {
  return (
    isRecord(value) &&
    value.version === 1 &&
    typeof value.repoPath === 'string' &&
    typeof value.defaultBranch === 'string' &&
    typeof value.lastSyncAt === 'string'
  );
}

/** The reference checkout, or the configured path when it can't resolve. */
export async function referenceRepoRoot(
  sourceRepoPath: string,
  repoRoot: ReferenceRepoRoot | undefined,
): Promise<string> {
  if (!repoRoot) return sourceRepoPath;
  try {
    const root = await repoRoot(sourceRepoPath);
    return root.length > 0 ? root : sourceRepoPath;
  } catch {
    return sourceRepoPath;
  }
}

function repoShadowsRoot(dataRoot: string): string {
  return join(dataRoot, 'repo-shadows');
}

/** A completed `repo_shadows` checkout, else the reference repo; never refreshed here. */
export async function shadowBaselineReadPath(
  dataRoot: string,
  repoRoot: string,
): Promise<string> {
  const shadowDir = join(
    repoShadowsRoot(dataRoot),
    createHash('sha256').update(repoRoot).digest('hex').slice(0, 16),
  );
  let meta: unknown;
  try {
    meta = JSON.parse(await readFile(join(shadowDir, 'meta.json'), 'utf8'));
  } catch {
    meta = undefined;
  }
  if (isShadowMeta(meta) && meta.repoPath === repoRoot) {
    const syncedAt = Date.parse(meta.lastSyncAt);
    if (Number.isFinite(syncedAt) && syncedAt > 0)
      return join(shadowDir, 'checkout');
  }
  return repoRoot;
}

function isMissingFileError(error: unknown): boolean {
  return isRecord(error) && error.code === 'ENOENT';
}

/**
 * `shadowBaselineReadPath`, with a shadow checkout's real path kept inside
 * the data root's shadows folder. Null when it resolves outside it.
 */
export async function confinedShadowBaselineReadPath(
  dataRoot: string,
  repoRoot: string,
): Promise<string | null> {
  const path = await shadowBaselineReadPath(dataRoot, repoRoot);
  if (path === repoRoot) return path;
  let shadows: string;
  let resolved: string;
  try {
    [shadows, resolved] = await Promise.all([
      realpath(repoShadowsRoot(dataRoot)),
      realpath(path),
    ]);
  } catch (error) {
    // A checkout removed since its meta was read reads as an empty folder.
    if (isMissingFileError(error)) return path;
    throw error;
  }
  const inside = relative(shadows, resolved);
  return inside.length > 0 &&
    !isAbsolute(inside) &&
    inside !== '..' &&
    !inside.startsWith(`..${sep}`)
    ? resolved
    : null;
}
