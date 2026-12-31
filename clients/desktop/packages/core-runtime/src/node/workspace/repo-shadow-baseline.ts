import { createHash } from 'node:crypto';
import { readFile, realpath } from 'node:fs/promises';
import { join, relative, isAbsolute, sep } from 'node:path';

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
