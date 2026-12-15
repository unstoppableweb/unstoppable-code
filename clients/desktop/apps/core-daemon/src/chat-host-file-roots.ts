import { lstat, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { CanopyOperationError } from '@canopy/core-runtime';
import {
  readFilesystemScope,
  type FilesystemScopeResolver,
} from '@canopy/core-runtime/node';

/**
 * File references of daemon chats (CAN-9199 B2-B, SECURITY): a file tab's
 * `fileRef` and a create's `seedFileRef` name a file as a root id from the
 * scope's file-root catalog plus a portable relative path. The daemon turns
 * one into a host path only when it stays inside its root:
 *
 * - The relative path is checked again here (no absolute path, drive letter,
 *   backslash, NUL, empty, `.` or `..` segment), whatever the wire accepted.
 * - A root the catalog does not list is refused `invalid_argument`; without
 *   a composed catalog every reference is refused.
 * - The joined path must stay inside the root, and so must the real path of
 *   its nearest existing ancestor: a symlink out of the root is refused
 *   `permission_denied`, as Electron main's `resolveFileRef` refuses it.
 *
 * Every refusal carries a fixed message, never a host path.
 */

type ScopeKey = { readonly projectId: string; readonly worktreeId: string };

/** The scope's file-root catalog, as `worker.filesystem.roots.list` lists it. */
export interface DaemonChatFileRoots {
  /**
   * The root's directory, absolute or relative to the daemon data root, or
   * null when the scope lists no such root.
   */
  resolveFileRoot(
    scope: ScopeKey,
    fileRootId: string,
  ): string | null | Promise<string | null>;
  /**
   * The scope's listed attachments root, found by kind rather than id (a
   * repository named `attachments` renames it), or null when none is listed
   * (CAN-9199 attachment previews).
   */
  resolveAttachmentsRoot?(scope: ScopeKey): Promise<string | null>;
}

/** The daemon's `worker.filesystem` root catalog as the chat host's file roots. */
export function daemonChatFileRoots(
  resolveScope: FilesystemScopeResolver,
): DaemonChatFileRoots {
  return {
    resolveFileRoot: async ({ projectId, worktreeId }, fileRootId) => {
      const scope = { workspaceId: projectId, worktreeId };
      const catalog = await readFilesystemScope(
        scope,
        await resolveScope(scope, 'roots'),
      );
      return catalog.byId.get(fileRootId)?.absolutePath ?? null;
    },
    resolveAttachmentsRoot: async ({ projectId, worktreeId }) => {
      const scope = { workspaceId: projectId, worktreeId };
      const catalog = await readFilesystemScope(
        scope,
        await resolveScope(scope, 'roots'),
      );
      return (
        catalog.roots.find((root) => root.kind === 'attachments')
          ?.absolutePath ?? null
      );
    },
  };
}

/**
 * A chat turn's working directory for the agent host (CAN-9909 G0-3a): the
 * scope's listed root, as launch gate 4 binds it, never its attachments
 * root; null otherwise. The host checks it is a real directory.
 */
export function daemonChatTurnCwd(
  roots: DaemonChatFileRoots,
): (
  scope: { readonly workspaceId: string; readonly worktreeId: string },
  cwdRootId: string,
) => Promise<string | null> {
  return async ({ workspaceId, worktreeId }, cwdRootId) => {
    const scope = { projectId: workspaceId, worktreeId };
    const path = await roots.resolveFileRoot(scope, cwdRootId);
    if (!path || path === (await roots.resolveAttachmentsRoot?.(scope)))
      return null;
    return path;
  };
}

export interface DaemonChatFileRef {
  readonly fileRootId: string;
  readonly relativePath: string;
}

function refused(
  kind: 'invalid_argument' | 'permission_denied' | 'capability_unavailable',
  message: string,
  reason: string,
): CanopyOperationError {
  return new CanopyOperationError({
    kind,
    message,
    details: { reason },
    retry: { kind: 'never' },
  });
}

function escapes(from: string, to: string): boolean {
  const path = relative(from, to);
  return path === '..' || path.startsWith(`..${sep}`) || isAbsolute(path);
}

/** The real path of the path or, when it does not exist, its nearest existing ancestor. */
async function realPathOfNearestAncestor(path: string): Promise<string> {
  let candidate = path;
  for (;;) {
    try {
      return await realpath(candidate);
    } catch (error) {
      if ((error as { code?: unknown }).code !== 'ENOENT') throw error;
      // A dangling symlink exists but has no real path: refuse it.
      const exists = await lstat(candidate).then(
        () => true,
        () => false,
      );
      const parent = dirname(candidate);
      if (exists || parent === candidate) throw error;
      candidate = parent;
    }
  }
}

/** Resolves a file reference to its host path inside its root, or refuses. */
export async function resolveConfinedChatFile(
  dataRoot: string,
  roots: DaemonChatFileRoots | undefined,
  scope: ScopeKey,
  ref: DaemonChatFileRef,
): Promise<string> {
  const segments = ref.relativePath.split('/');
  if (
    /[\\\0]/.test(ref.relativePath) ||
    /^[A-Za-z]:/.test(ref.relativePath) ||
    segments.some((part) => part === '' || part === '.' || part === '..')
  )
    throw refused(
      'invalid_argument',
      'Invalid chat file reference.',
      'file_ref_invalid',
    );
  if (!roots)
    throw refused(
      'capability_unavailable',
      'The file roots of this chat are not available on this daemon.',
      'file_roots_uncomposed',
    );
  let root: string | null;
  try {
    root = await roots.resolveFileRoot(scope, ref.fileRootId);
  } catch {
    root = null;
  }
  if (typeof root !== 'string' || root.length === 0 || root.includes('\0'))
    throw refused(
      'invalid_argument',
      'Unknown chat file root.',
      'file_root_unknown',
    );
  const base = resolve(dataRoot, root);
  const path = resolve(base, ...segments);
  let inside = !escapes(base, path) && path !== base;
  if (inside) {
    try {
      inside = !escapes(
        await realpath(base),
        await realPathOfNearestAncestor(path),
      );
    } catch {
      inside = false;
    }
  }
  if (!inside)
    throw refused(
      'permission_denied',
      'Chat file path escapes its root.',
      'file_ref_escape',
    );
  return path;
}
