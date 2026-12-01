// An agent-authored link as a cloud chat's sandbox workspace path (CAN-3172).
// Pure: the REST resolve route and the web core's worker.filesystem.link.resolve
// (CAN-5708) both classify links here, then probe the file through Core.
import { posix as path } from 'node:path';

/** Where a link points, before anything reads the sandbox. */
export type CloudFileLinkPath =
  | { readonly kind: 'path'; readonly relativePath: string }
  /** Names no workspace file: malformed, another scheme, or the root itself. */
  | { readonly kind: 'unsupported' }
  | { readonly kind: 'outside' };

/** The link's decoded path, or null when it names no local file. */
export function decodedLinkPath(
  href: string,
): { readonly absolute: boolean; readonly path: string } | null {
  const trimmed = href.trim();
  if (trimmed.length === 0 || trimmed.includes('\0')) return null;

  let encodedPath: string;
  if (trimmed.toLowerCase().startsWith('file:')) {
    let url: URL;
    try {
      url = new URL(trimmed);
    } catch {
      return null;
    }
    if (
      url.protocol !== 'file:' ||
      (url.hostname && url.hostname !== 'localhost')
    ) {
      return null;
    }
    encodedPath = url.pathname;
  } else {
    if (/^[a-z][a-z\d+.-]*:/i.test(trimmed) || trimmed.startsWith('//')) {
      return null;
    }
    encodedPath = trimmed.split('#', 1)[0]?.split('?', 1)[0] ?? '';
  }

  let decoded: string;
  try {
    decoded = decodeURIComponent(encodedPath);
  } catch {
    return null;
  }
  if (
    decoded.length === 0 ||
    decoded.includes('\0') ||
    decoded.includes('\\')
  ) {
    return null;
  }
  return { absolute: path.isAbsolute(decoded), path: decoded };
}

/**
 * The link as a path relative to the workspace whose absolute path the worker
 * reported; an absolute link elsewhere, or with no reported root, is outside.
 */
export function cloudFileLinkPath(
  href: string,
  workspaceAbsolutePath: string | undefined,
): CloudFileLinkPath {
  const link = decodedLinkPath(href);
  if (link === null) return { kind: 'unsupported' };

  let relativePath: string;
  if (link.absolute) {
    if (
      workspaceAbsolutePath === undefined ||
      !path.isAbsolute(workspaceAbsolutePath)
    ) {
      return { kind: 'outside' };
    }
    relativePath = path.relative(
      path.normalize(workspaceAbsolutePath),
      path.normalize(link.path),
    );
  } else {
    relativePath = path.normalize(link.path);
  }

  if (relativePath === '' || relativePath === '.')
    return { kind: 'unsupported' };
  if (
    relativePath === '..' ||
    relativePath.startsWith('../') ||
    path.isAbsolute(relativePath)
  ) {
    return { kind: 'outside' };
  }
  return { kind: 'path', relativePath };
}
