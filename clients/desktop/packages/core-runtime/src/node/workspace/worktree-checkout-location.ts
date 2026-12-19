import { lstat } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * Where an app-managed worktree checkout lives inside its workspace directory
 * (`{dataDir}/workspaces/{workspaceId}/`).
 *
 * Checkouts were always created under `worktrees/`. A code workspace created
 * on macOS records `worktreeCheckoutRoot: "worktrees.noindex"` in its
 * `workspace.json` and keeps every checkout under `worktrees.noindex/`:
 * Spotlight skips a directory whose name ends in `.noindex` together with
 * everything below it, so the churn of builds, installs and Git operations in
 * a checkout is not indexed. (A `.metadata_never_index` file is no longer
 * honored for subfolders on current macOS, and a Spotlight Privacy exclusion
 * needs the user.)
 *
 * The root is a per-workspace fact chosen once, when the manifest is first
 * written, and never rewritten: the field is deliberately outside
 * `WORKSPACE_MANIFEST_KEYS`, so every manifest write keeps the stored value.
 * A manifest without the field, including every workspace created before
 * this change and every workspace created on another platform, keeps
 * `worktrees/`. Nothing moves an existing checkout; moving a workspace's
 * checkouts is a separate migration.
 */

export const LEGACY_WORKTREE_CHECKOUTS_DIR = 'worktrees';
export const SPOTLIGHT_EXCLUDED_WORKTREE_CHECKOUTS_DIR = 'worktrees.noindex';

/** Every directory that can hold a workspace's worktree checkouts. */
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

/** The `workspace.json` field that records a workspace's checkout root. */
export const WORKTREE_CHECKOUT_ROOT_MANIFEST_KEY = 'worktreeCheckoutRoot';

/** The only value the manifest field takes; any other value reads as absent. */
export type RecordedWorktreeCheckoutRoot =
  typeof SPOTLIGHT_EXCLUDED_WORKTREE_CHECKOUTS_DIR;

/**
 * The checkout root a manifest document records: `worktrees.noindex` only for
 * that exact stored value, otherwise `worktrees`.
 */
export function worktreeCheckoutRootOfManifest(document: unknown): string {
  return (
    recordedWorktreeCheckoutRoot(document) ?? LEGACY_WORKTREE_CHECKOUTS_DIR
  );
}

/**
 * A workspace's checkouts root, `<dataRoot>/workspaces/<id>/<recorded root>`:
 * where a worktree add places its checkout and where a create records it
 * (CAN-10304), so the two cannot drift.
 */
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

/** A worktree's checkout folder, `<checkouts root>/<checkout name>`. */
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

/** The stored field value, when it is the one value this version knows. */
export function recordedWorktreeCheckoutRoot(
  document: unknown,
): RecordedWorktreeCheckoutRoot | undefined {
  if (typeof document !== 'object' || document === null) return undefined;
  return Reflect.get(document, WORKTREE_CHECKOUT_ROOT_MANIFEST_KEY) ===
    SPOTLIGHT_EXCLUDED_WORKTREE_CHECKOUTS_DIR
    ? SPOTLIGHT_EXCLUDED_WORKTREE_CHECKOUTS_DIR
    : undefined;
}

/**
 * The root a code workspace whose manifest is written for the first time
 * records on `platform`, given which checkout roots already exist in its
 * directory. An existing `worktrees/` records nothing, so its checkouts keep
 * resolving; an existing `worktrees.noindex/` alone keeps that root (a
 * manifest recreated over its checkouts, on any platform); otherwise only
 * macOS records `worktrees.noindex`. `undefined` means no field. `platform`
 * is the host operating system from the platform boundary (`null` for an
 * unsupported host).
 */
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

/** Errors that prove a path is absent; any other probe failure does not. */
function isAbsentPathError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const code: unknown = Reflect.get(error, 'code');
  return code === 'ENOENT' || code === 'ENOTDIR';
}

/** Whether a path exists; an absence the probe cannot prove counts as present. */
export async function entryPresent(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    return !isAbsentPathError(error);
  }
}

/**
 * {@link initialWorktreeCheckoutRoot} for the workspace directory
 * `workspaceDir`, probing which checkout roots it already holds.
 */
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
