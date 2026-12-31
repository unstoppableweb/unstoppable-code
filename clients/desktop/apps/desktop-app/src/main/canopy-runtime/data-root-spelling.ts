import { resolve, sep } from 'node:path';

export function windowSpelledPath(
  path: string,
  canonicalDataRoot: string,
  displayDataRoot: string,
): string {
  const displayRoot = resolve(displayDataRoot);
  if (path === canonicalDataRoot) return displayRoot;
  return path.startsWith(`${canonicalDataRoot}${sep}`)
    ? `${displayRoot}${path.slice(canonicalDataRoot.length)}`
    : path;
}
