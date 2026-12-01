/**
 * `filePath`'s path inside `rootPath`: '' for the root itself,
 * null when it is outside. Windows drive and UNC roots compare without case.
 */
export function pathInsideRoot(
  filePath: string,
  rootPath: string,
): string | null {
  const caseInsensitive =
    /^[a-z]:[\\/]/i.test(rootPath) ||
    rootPath.startsWith('\\\\') ||
    rootPath.startsWith('//');
  const normalize = (value: string): string =>
    (caseInsensitive ? value.replace(/\\/g, '/') : value).replace(/\/+$/, '');
  const normalizedFilePath = normalize(filePath);
  const root = normalize(rootPath);
  const comparableFilePath = caseInsensitive
    ? normalizedFilePath.toLowerCase()
    : normalizedFilePath;
  const comparableRoot = caseInsensitive ? root.toLowerCase() : root;
  if (comparableFilePath === comparableRoot) return '';
  const prefix = `${root}/`;
  const comparablePrefix = `${comparableRoot}/`;
  return comparableFilePath.startsWith(comparablePrefix)
    ? normalizedFilePath.slice(prefix.length)
    : null;
}

/**
 * The innermost of `roots` that holds `filePath`, and the path inside it
 * ('' for the root itself), or undefined when none does. The file viewer
 * opens a file under this root, and every share surface (the in-app
 * browser's `file:` page, chat file chips, changed-file cards) names the
 * file by it, so they all read the same share state (CAN-8241).
 */
export function innermostRootOf<Root extends { readonly absolutePath: string }>(
  filePath: string,
  roots: readonly Root[],
): { readonly root: Root; readonly relativePath: string } | undefined {
  let best: { readonly root: Root; readonly relativePath: string } | undefined;
  for (const root of roots) {
    const relativePath = pathInsideRoot(filePath, root.absolutePath);
    if (relativePath === null) continue;
    if (
      best === undefined ||
      root.absolutePath.length > best.root.absolutePath.length
    )
      best = { root, relativePath };
  }
  return best;
}
