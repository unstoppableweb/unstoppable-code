// ---------------------------------------------------------------------------
// Add repository: the source layouts a combine can append to (Task 5).
// Pure, so the allow-list and the mount-path computation are tested alone.
// Mirrors Core's `appendedWorkspaceMountPlan` (agentic-core 51afe5c9).
// ---------------------------------------------------------------------------

const CHILD_PREFIX = 'workspace/repos/';
/** `workspace/repos/<id>`, a child checkout's directory under /vercel/sandbox. */
const CHILD_MOUNT = /^workspace\/repos\/[a-z0-9][a-z0-9-]*$/;
const ROOT_MOUNT = 'workspace';
const SIBLING_NAME = /^[A-Za-z0-9._-]{1,100}$/;
/** Names Core refuses for a sibling: the workspace, its repos/ tree, a reserved runtime path. */
const RESERVED_SIBLING_NAMES: ReadonlySet<string> = new Set([
  'workspace',
  'repos',
  'bootstrap',
]);

/**
 * How a worktree's checkouts sit under /vercel/sandbox: `rooted` (a
 * multi-repository manifest: the root at `workspace`, children at
 * `workspace/repos/<id>`), `rootless` (a combination: every checkout at
 * `workspace/repos/<id>`), `siblings` (single-repository projects: each
 * checkout at `<name>`), or `unknown`.
 */
export type CloudWorktreeCombineSourceLayout =
  | 'rooted'
  | 'rootless'
  | 'siblings'
  | 'unknown';

/** A `<name>` Core accepts as a sibling checkout: no dot name, no reserved one. */
export function isCloudWorktreeSiblingName(name: string): boolean {
  return (
    SIBLING_NAME.test(name) &&
    !name.startsWith('.') &&
    !RESERVED_SIBLING_NAMES.has(name)
  );
}

export function cloudWorktreeCombineSourceLayout(
  mountPaths: readonly string[],
): CloudWorktreeCombineSourceLayout {
  if (mountPaths.length === 0) return 'unknown';
  if (mountPaths.includes(ROOT_MOUNT)) {
    const others = mountPaths.filter((path) => path !== ROOT_MOUNT);
    return others.length === mountPaths.length - 1 &&
      others.every((path) => CHILD_MOUNT.test(path))
      ? 'rooted'
      : 'unknown';
  }
  if (mountPaths.every((path) => CHILD_MOUNT.test(path))) return 'rootless';
  if (mountPaths.every(isCloudWorktreeSiblingName)) return 'siblings';
  return 'unknown';
}

/** The layouts Core can append to (agentic-core 51afe5c9). */
export const SUPPORTED_SOURCE_LAYOUTS: readonly CloudWorktreeCombineSourceLayout[] =
  ['rooted', 'rootless', 'siblings'];

/**
 * Where an added repository mounts in a source of `layout`, given its
 * destination row and the paths already taken; null when none fits.
 * - `rooted` / `rootless`: the destination row's `workspace/repos/<id>`.
 * - `siblings`: `<repoName>` (else the row's child id), suffixed `-2`, `-3`…
 *   until free. Taken names compare case-insensitively so two checkouts never
 *   differ by case alone. Deterministic for the same rows in the same order.
 */
export function additionMountPath(
  layout: CloudWorktreeCombineSourceLayout,
  repository: { readonly subdirectoryName: string; readonly repoName: string },
  taken: ReadonlySet<string>,
): string | null {
  if (!SUPPORTED_SOURCE_LAYOUTS.includes(layout)) return null;
  const child = CHILD_MOUNT.test(repository.subdirectoryName)
    ? repository.subdirectoryName
    : null;
  if (layout !== 'siblings') {
    return child !== null && !taken.has(child) ? child : null;
  }
  const base = isCloudWorktreeSiblingName(repository.repoName)
    ? repository.repoName
    : child?.slice(CHILD_PREFIX.length);
  if (base === undefined) return null;
  const used = new Set([...taken].map((path) => path.toLowerCase()));
  // At most `taken.size` candidates are used, so this always finds one.
  for (let index = 1; index <= taken.size + 2; index += 1) {
    const suffix = index === 1 ? '' : `-${index}`;
    const candidate = `${base.slice(0, 100 - suffix.length)}${suffix}`;
    if (
      isCloudWorktreeSiblingName(candidate) &&
      !used.has(candidate.toLowerCase())
    ) {
      return candidate;
    }
  }
  return null;
}
