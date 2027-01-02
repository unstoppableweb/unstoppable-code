import { lstat } from 'node:fs/promises';
import { join } from 'node:path';

export const LEGACY_WORKTREE_CHECKOUTS_DIR = 'worktrees';
export const SPOTLIGHT_EXCLUDED_WORKTREE_CHECKOUTS_DIR = 'worktrees.noindex';

export const WORKTREE_CHECKOUT_ROOT_DIRS: readonly string[] = Object.freeze([
  LEGACY_WORKTREE_CHECKOUTS_DIR,
  SPOTLIGHT_EXCLUDED_WORKTREE_CHECKOUTS_DIR,
]);

export function isWorktreeCheckoutRootDir(name: string | undefined): boolean {
  return (
    name === LEGACY_WORKTREE_CHECKOUTS_DIR ||
    name === SPOTLIGHT_EXCLUDED_WORKTREE_CHECKOUTS_DIR
  );
}

export const WORKTREE_CHECKOUT_ROOT_MANIFEST_KEY = 'worktreeCheckoutRoot';

export type RecordedWorktreeCheckoutRoot =
  typeof SPOTLIGHT_EXCLUDED_WORKTREE_CHECKOUTS_DIR;

export function worktreeCheckoutRootOfManifest(document: unknown): string {
  return (
    recordedWorktreeCheckoutRoot(document) ?? LEGACY_WORKTREE_CHECKOUTS_DIR
  );
}

export function worktreeCheckoutsRootOf(
  dataRoot: string,
  workspaceId: string,
  manifest: unknown,
): string {
  return join(
    dataRoot,
    'workspaces',
    workspaceId,
    worktreeCheckoutRootOfManifest(manifest),
  );
}

export function worktreeCheckoutPathOf(
  dataRoot: string,
  workspaceId: string,
  manifest: unknown,
  checkoutName: string,
): string {
  return join(
    worktreeCheckoutsRootOf(dataRoot, workspaceId, manifest),
    checkoutName,
  );
}

export function recordedWorktreeCheckoutRoot(
  document: unknown,
): RecordedWorktreeCheckoutRoot | undefined {
  if (typeof document !== 'object' || document === null) return undefined;
  return Reflect.get(document, WORKTREE_CHECKOUT_ROOT_MANIFEST_KEY) ===
    SPOTLIGHT_EXCLUDED_WORKTREE_CHECKOUTS_DIR
    ? SPOTLIGHT_EXCLUDED_WORKTREE_CHECKOUTS_DIR
    : undefined;
}

export function initialWorktreeCheckoutRoot(
  platform: string | null,
  existing: {
    readonly legacyRootPresent: boolean;
    readonly spotlightExcludedRootPresent: boolean;
  },
): RecordedWorktreeCheckoutRoot | undefined {
  if (existing.legacyRootPresent) return undefined;
  return existing.spotlightExcludedRootPresent || platform === 'darwin'
    ? SPOTLIGHT_EXCLUDED_WORKTREE_CHECKOUTS_DIR
    : undefined;
}

function isAbsentPathError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const code: unknown = Reflect.get(error, 'code');
  return code === 'ENOENT' || code === 'ENOTDIR';
}

export async function entryPresent(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    return !isAbsentPathError(error);
  }
}

export async function initialWorktreeCheckoutRootIn(
  workspaceDir: string,
  platform: string | null,
): Promise<RecordedWorktreeCheckoutRoot | undefined> {
  const [legacyRootPresent, spotlightExcludedRootPresent] = await Promise.all([
    entryPresent(join(workspaceDir, LEGACY_WORKTREE_CHECKOUTS_DIR)),
    entryPresent(join(workspaceDir, SPOTLIGHT_EXCLUDED_WORKTREE_CHECKOUTS_DIR)),
  ]);
  return initialWorktreeCheckoutRoot(platform, {
    legacyRootPresent,
    spotlightExcludedRootPresent,
  });
}
