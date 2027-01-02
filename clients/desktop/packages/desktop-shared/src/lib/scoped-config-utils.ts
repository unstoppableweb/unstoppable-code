export function compareIndexedNames(
  left: string,
  right: string,
  getIndex: (value: string) => number,
): number {
  const leftIndex = getIndex(left);
  const rightIndex = getIndex(right);

  if (leftIndex >= 0 && rightIndex >= 0) {
    return leftIndex - rightIndex;
  }
  if (leftIndex >= 0) {
    return -1;
  }
  if (rightIndex >= 0) {
    return 1;
  }

  return left.localeCompare(right);
}

export { titleCaseIdentifier } from '@canopy/protocol/scripts';

export { parseWorkspaceRepoScopedValue } from '@canopy/execution-engine/lib/script-keys';
