const CHILD_PREFIX = 'workspace/repos/';
const CHILD_MOUNT = /^workspace\/repos\/[a-z0-9][a-z0-9-]*$/;
const ROOT_MOUNT = 'workspace';
const SIBLING_NAME = /^[A-Za-z0-9._-]{1,100}$/;
const RESERVED_SIBLING_NAMES: ReadonlySet<string> = new Set([
  'workspace',
  'repos',
  'bootstrap',
]);

export type CloudWorktreeCombineSourceLayout =
  | 'rooted'
  | 'rootless'
  | 'siblings'
  | 'unknown';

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

export const SUPPORTED_SOURCE_LAYOUTS: readonly CloudWorktreeCombineSourceLayout[] =
  ['rooted', 'rootless', 'siblings'];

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
