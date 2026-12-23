import type { Stats } from 'node:fs';
import { lstat, open, realpath, stat } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import {
  LIVE_SHARE_HOST_ERROR_CODES,
  type CanopyWorkspaceScope,
  type LiveShareHostDirectoryEntry,
  type LiveShareHostFileWatchItem,
  type LiveShareHostScope,
  type LiveShareRangeReadResult,
  type WorkerFilesystemFileReadResult,
  type WorkerFilesystemWatchItem,
} from '@canopy/protocol/canopy-core';
import {
  LIVE_SHARE_FILE_READ_MAX_BYTES,
  LIVE_SHARE_RANGE_CHECK_MARGIN_BYTES,
  liveShareRangeFileKind,
  liveShareRangeFileMaxBytes,
  liveSharePathWithheldReason,
  type LiveShareWithheldFileReason,
} from '@canopy/protocol/live-share';
import { redactSecrets } from '@canopy/protocol/secret-redaction';
import { CanopyOperationError } from '../../runtime/errors';
import type {
  CanopyHandlerContext,
  CanopyStreamSink,
} from '../../runtime/types';
import type { FilesystemFileReadIo } from '../filesystem/file-reader';
import type { ReadOnlyDirectoryInputs } from '../filesystem/read-only-directory-inputs';
import { isSafeFilesystemRelativePath } from '../filesystem/relative-path';
import type {
  FilesystemRoot,
  FilesystemRootCatalog,
} from '../filesystem/root-catalog';
import {
  listFilesystemScopeDirectory,
  readFilesystemScopeFile,
  readFilesystemScopeFileRange,
} from '../filesystem/scope-queries';
import {
  readFilesystemScope,
  readRecordedWorkEntryIds,
  readRecordedWorktreeIds,
} from '../filesystem/scope-reader';
import type { FilesystemScopeResolver } from '../filesystem/scope-resolver';
import type { WorkerFilesystemWatchHandler } from '../filesystem/watch-stream';

/**
 * A live-share viewer's file access (CAN-10120, D7, D13): the trusted
 * `worker.filesystem.*` scope readers for the admitted entry only, wrapped
 * so a viewer never reaches:
 * - a credential-shaped path or app data (`.git`, the managed Cowork
 *   folder), by name, in listings, reads and change notices;
 * - anything outside the one root it names: the resolved path, parent
 *   folder links included, must stay inside that root's real path, so a
 *   link into another root or out of the workspace is refused;
 * - a file with more than one hard link, which may be a copy of a file
 *   elsewhere;
 * - more than 5 MiB of one file.
 * The link and hard-link checks apply to listings and reads. Change notices
 * are filtered by name only: they carry a path and a kind, never content,
 * and reading a path they name is still refused.
 * Paths are root-relative only; no host path crosses. `secretSafeView`
 * applies on the host transport before anything is sent.
 */

type FileRootKind =
  | 'git-repo'
  | 'workspace-root'
  | 'attachments'
  | 'standalone';

export interface LiveShareFileScopeIo {
  stat(this: void, path: string): Promise<{ isFile(): boolean; nlink: number }>;
  realpath(this: void, path: string): Promise<string>;
}

export interface LiveShareFileScopeOptions {
  readonly resolveScope: FilesystemScopeResolver;
  readonly directoryInputs: ReadOnlyDirectoryInputs;
  /** The trusted worker watch over the same scope resolver. */
  readonly watch: WorkerFilesystemWatchHandler;
  /** The build's managed Cowork folder name, such as `.canopy`. */
  readonly coworkManagedDirName: string;
  readonly io?: LiveShareFileScopeIo;
  /** The trusted reader's own file access; observed to verify what it read. */
  readonly readIo?: FilesystemFileReadIo;
}

export function liveShareWithheld(
  reason: LiveShareWithheldFileReason,
): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'permission_denied',
    code: LIVE_SHARE_HOST_ERROR_CODES.withheld,
    message: "This file isn't shared.",
    details: { reason },
    retry: { kind: 'never' },
  });
}

/** A range read whose file changed since the viewer's first chunk. */
function liveShareFileChanged(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    code: LIVE_SHARE_HOST_ERROR_CODES.fileChanged,
    message: 'The file changed while it was being read.',
    retry: { kind: 'never' },
  });
}

/** A range read of a file range reads don't serve (text, say). */
function liveShareRangeUnsupported(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    code: LIVE_SHARE_HOST_ERROR_CODES.rangeUnsupported,
    message: 'This file is not read in ranges.',
    retry: { kind: 'never' },
  });
}

function workspaceScope(scope: LiveShareHostScope): CanopyWorkspaceScope {
  return { workspaceId: scope.projectId, worktreeId: scope.entryId };
}

function inside(root: string, target: string): boolean {
  const rel = relative(root, target);
  return (
    rel === '' ||
    (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
  );
}

function errorCode(error: unknown): unknown {
  return typeof error === 'object' && error !== null && 'code' in error
    ? error.code
    : undefined;
}

/** The path the trusted reader opened, and its handle's `fstat`. */
interface ReadObservation {
  openedPath: string | null;
  opened: Stats | null;
}

/**
 * The reader's io, recording the path it opens (its own resolved path for
 * the file) and the `fstat` of that handle, so the checks run on the file
 * actually read rather than on an earlier look at its path.
 */
function observingReadIo(
  base: FilesystemFileReadIo,
  seen: ReadObservation,
): FilesystemFileReadIo {
  return {
    realpath: (path) => base.realpath(path),
    lstat: (path) => base.lstat(path),
    open: async (path, flags) => {
      if (seen.openedPath !== null) throw new Error('One file per read.');
      seen.openedPath = path;
      const handle = await base.open(path, flags);
      try {
        seen.opened = await handle.stat();
      } catch (error) {
        await handle.close();
        throw error;
      }
      return handle;
    },
  };
}

/**
 * File text with secret-shaped values redacted, as transcript text is: a
 * credential in an ordinarily named file is still masked. Bytes are left to
 * the host's recorded-secret check. A changed text no longer matches the
 * file's digest, so the digest is dropped.
 */
function redactedText(
  result: WorkerFilesystemFileReadResult,
): WorkerFilesystemFileReadResult {
  if (result.encoding !== 'utf8') return result;
  const content = redactSecrets(result.content);
  if (content === result.content) return result;
  const redacted: WorkerFilesystemFileReadResult = { ...result, content };
  delete redacted.sha256;
  return redacted;
}

function project(item: WorkerFilesystemWatchItem): LiveShareHostFileWatchItem {
  return {
    kind: item.kind,
    relativePath: item.relativePath,
    previousRelativePath: item.previousRelativePath,
    version: item.version,
    occurredAt: item.occurredAt,
  };
}

export interface LiveShareFileScope {
  roots(scope: LiveShareHostScope): Promise<{
    roots: { fileRootId: string; name: string; kind: FileRootKind }[];
  }>;
  directory(
    scope: LiveShareHostScope,
    fileRootId: string,
    relativePath: string,
    signal: AbortSignal,
  ): Promise<{
    entries: LiveShareHostDirectoryEntry[];
    withheld: Partial<Record<LiveShareWithheldFileReason, number>>;
  }>;
  read(
    scope: LiveShareHostScope,
    fileRootId: string,
    relativePath: string,
  ): Promise<WorkerFilesystemFileReadResult>;
  /**
   * One chunk of a PDF, Office file or video, with `read`'s checks
   * (CAN-10565). With `expect`, a file of another size or modification
   * time answers `fileChanged`.
   */
  readRange(
    scope: LiveShareHostScope,
    request: {
      fileRootId: string;
      relativePath: string;
      offset: number;
      length: number;
      expect?: { sizeBytes: number; mtimeMs: number };
    },
  ): Promise<LiveShareRangeReadResult>;
  watch(
    scope: LiveShareHostScope,
    fileRootId: string,
    cursor: Parameters<WorkerFilesystemWatchHandler>[0]['cursor'],
    context: CanopyHandlerContext,
    sink: CanopyStreamSink<LiveShareHostFileWatchItem>,
  ): Promise<(() => void) | void>;
  /** Whether the shared entry still exists on this computer. */
  exists(scope: LiveShareHostScope): Promise<boolean>;
  /**
   * Whether the shared entry is definitely gone (CAN-10738): missing from
   * its workspace's present, fully read worktree or work entry list. False
   * when it exists or its records can't be read now (an absent index,
   * manifest or list reads as unknown, never as gone), so a workspace that
   * is itself deleted is never swept.
   */
  entryGone(scope: LiveShareHostScope): Promise<boolean>;
  /**
   * The content root and relative path of one of the owner's own paths
   * (CAN-10565), or null when a viewer may not read it: outside every
   * content root, withheld by name, escaping its root or hard linked.
   * The owner's layout names files by path; viewers get only this.
   */
  locate(
    scope: LiveShareHostScope,
    absolutePath: string,
  ): Promise<{ fileRootId: string; relativePath: string } | null>;
}

export function createLiveShareFileScope(
  options: LiveShareFileScopeOptions,
): LiveShareFileScope {
  const io: LiveShareFileScopeIo = options.io ?? { stat, realpath };
  const readIo: FilesystemFileReadIo = options.readIo ?? {
    realpath: (path) => realpath(path),
    lstat: (path) => lstat(path),
    open: (path, flags) => open(path, flags),
  };

  // The managed Cowork folder is withheld for both kinds: the kind comes
  // from the owner's Share request, and app data must not depend on it.
  const withheldByName = (
    relativePath: string,
  ): LiveShareWithheldFileReason | null =>
    relativePath === ''
      ? null
      : liveSharePathWithheldReason(relativePath, options.coworkManagedDirName);

  /**
   * Whether a root holds the entry's own content: a repository, a
   * workspace folder or a Cowork workspace. App data a viewer never sees,
   * by name or by id, is decided from the catalog's structure, never from
   * folder names: an attachments root, and a standalone root that another
   * root sets aside or contains (the Cowork notes and prompts).
   */
  const isContentRoot = (
    catalog: FilesystemRootCatalog,
    root: FilesystemRoot,
  ): boolean => {
    if (root.kind === 'attachments') return false;
    if (root.kind !== 'standalone') return true;
    // Set aside by another root, or inside one at all: either is app data.
    return !catalog.roots.some(
      (other) =>
        other !== root &&
        (other.excludedDescendantRoots.includes(root.absolutePath) ||
          inside(other.absolutePath, root.absolutePath)),
    );
  };

  /** The root's real path, from the trusted catalog; content roots only. */
  const rootPath = async (
    scope: LiveShareHostScope,
    fileRootId: string,
    operation: 'directory' | 'file',
  ): Promise<string> => {
    const catalog = await readFilesystemScope(
      workspaceScope(scope),
      await options.resolveScope(workspaceScope(scope), operation),
      operation,
    );
    const root = catalog.byId.get(fileRootId);
    if (!root || !isContentRoot(catalog, root))
      throw new CanopyOperationError({
        kind: 'not_found',
        code: `worker.filesystem.${operation}.notFound`,
        message: 'That folder is not shared.',
        retry: { kind: 'never' },
      });
    return io.realpath(root.absolutePath);
  };

  /**
   * The checks that need the disk: the resolved path stays inside this one
   * root, its real name is not withheld either, and a file has one link.
   */
  const checkOnDisk = async (
    scope: LiveShareHostScope,
    root: string,
    relativePath: string,
    expectFile: boolean,
  ): Promise<LiveShareWithheldFileReason | null> => {
    let resolved: string;
    try {
      resolved = await io.realpath(join(root, relativePath));
    } catch (error) {
      // Missing: the reader answers not found itself. Anything else (a link
      // loop, no permission) is withheld rather than left to the reader.
      if (errorCode(error) === 'ENOENT') return null;
      return 'symlink-escaping';
    }
    return checkResolved(scope, root, resolved, expectFile);
  };

  const checkResolved = async (
    scope: LiveShareHostScope,
    root: string,
    resolved: string,
    expectFile: boolean,
  ): Promise<LiveShareWithheldFileReason | null> => {
    if (!inside(root, resolved)) return 'symlink-escaping';
    const byName = withheldByName(
      relative(root, resolved).split(sep).join('/'),
    );
    if (byName !== null) return byName;
    if (expectFile) {
      const info = await io.stat(resolved).catch(() => null);
      if (info?.isFile() && info.nlink > 1) return 'hard-link';
    }
    return null;
  };

  const requireSafePath = (relativePath: string): void => {
    if (
      relativePath.includes('\0') ||
      (relativePath !== '' && !isSafeFilesystemRelativePath(relativePath))
    )
      throw liveShareWithheld('symlink-escaping');
  };

  /**
   * Runs one trusted read with every viewer check (D7): a safe relative
   * path whose name isn't withheld, in a content root, on disk inside that
   * root, then the same checks again on the path the reader resolved and
   * the handle it read, so a link swapped in after the first look is
   * refused. The reader opens exactly one file through the observed io.
   */
  async function verifiedRead<Result>(
    scope: LiveShareHostScope,
    fileRootId: string,
    relativePath: string,
    reader: (readerIo: {
      dependencies: Awaited<ReturnType<FilesystemScopeResolver>>;
      io: FilesystemFileReadIo;
    }) => Promise<Result>,
  ): Promise<Result> {
    requireSafePath(relativePath);
    const named = withheldByName(relativePath);
    if (named !== null) throw liveShareWithheld(named);
    const root = await rootPath(scope, fileRootId, 'file');
    const onDisk = await checkOnDisk(scope, root, relativePath, true);
    if (onDisk !== null) throw liveShareWithheld(onDisk);
    const seen: ReadObservation = { openedPath: null, opened: null };
    const result = await reader({
      dependencies: await options.resolveScope(workspaceScope(scope), 'file'),
      io: observingReadIo(readIo, seen),
    });
    if (seen.openedPath === null || seen.opened === null)
      throw liveShareWithheld('symlink-escaping');
    if (seen.opened.nlink > 1) throw liveShareWithheld('hard-link');
    // The root itself is never a file a viewer reads.
    if (seen.openedPath === root) throw liveShareWithheld('symlink-escaping');
    const resolved = await checkResolved(scope, root, seen.openedPath, false);
    if (resolved !== null) throw liveShareWithheld(resolved);
    // The handle is the file at this path: the reader refuses a handle whose
    // dev and ino differ from an lstat of the path it opened, checked again
    // after resolving that path a second time (`filesystem/file-reader.ts`).
    return result;
  }

  return {
    roots: async (scope) => {
      // One catalog read: the content roots, in catalog order.
      const catalog = await readFilesystemScope(
        workspaceScope(scope),
        await options.resolveScope(workspaceScope(scope), 'roots'),
      );
      return {
        roots: catalog.roots
          .filter((root) => isContentRoot(catalog, root))
          .map((root) => ({
            fileRootId: root.id,
            name: root.name,
            kind: root.kind,
          })),
      };
    },
    directory: async (scope, fileRootId, relativePath, signal) => {
      requireSafePath(relativePath);
      const named = withheldByName(relativePath);
      if (named !== null) throw liveShareWithheld(named);
      const root = await rootPath(scope, fileRootId, 'directory');
      const folder = await checkOnDisk(scope, root, relativePath, false);
      if (folder !== null) throw liveShareWithheld(folder);
      const listing = await listFilesystemScopeDirectory(
        { scope: workspaceScope(scope), fileRootId, relativePath },
        await options.resolveScope(workspaceScope(scope), 'directory'),
        await options.directoryInputs.readOptions(signal),
      );
      signal.throwIfAborted();
      const withheld: Partial<Record<LiveShareWithheldFileReason, number>> = {};
      const entries: LiveShareHostDirectoryEntry[] = [];
      // The disk checks run a few at a time; the listing keeps its order.
      const reasons: (LiveShareWithheldFileReason | null)[] = [];
      for (let start = 0; start < listing.entries.length; start += 16) {
        signal.throwIfAborted();
        reasons.push(
          ...(await Promise.all(
            listing.entries
              .slice(start, start + 16)
              .map((entry) =>
                Promise.resolve(withheldByName(entry.relativePath)).then(
                  (named) =>
                    named ??
                    (entry.isSymlink || entry.kind === 'file'
                      ? checkOnDisk(
                          scope,
                          root,
                          entry.relativePath,
                          entry.kind === 'file',
                        )
                      : null),
                ),
              ),
          )),
        );
      }
      for (const [index, entry] of listing.entries.entries()) {
        const reason = reasons[index] ?? null;
        if (reason !== null) {
          withheld[reason] = (withheld[reason] ?? 0) + 1;
          continue;
        }
        entries.push({
          name: entry.name,
          relativePath: entry.relativePath,
          kind: entry.kind,
          isIgnored: entry.isIgnored,
          isSymlink: entry.isSymlink,
          hasChildren: entry.hasChildren,
        });
      }
      return { entries, withheld };
    },
    read: async (scope, fileRootId, relativePath) =>
      redactedText(
        await verifiedRead(scope, fileRootId, relativePath, (readerIo) =>
          readFilesystemScopeFile(
            {
              scope: workspaceScope(scope),
              fileRootId,
              relativePath,
              maxBytes: LIVE_SHARE_FILE_READ_MAX_BYTES,
            },
            readerIo.dependencies,
            { io: readerIo.io },
          ),
        ),
      ),
    readRange: async (scope, request) => {
      const { fileRootId, relativePath, offset, length, expect } = request;
      // Only files the viewer renders from bytes: text never skips its
      // redaction. Checked by name first, and again on the name read.
      const named = liveShareRangeFileKind(relativePath);
      if (named === null) throw liveShareRangeUnsupported();
      // Nothing past the most a viewer reads of its kind (25 MiB a
      // document, 100 MiB a video); the first chunk still tells the size.
      if (offset >= liveShareRangeFileMaxBytes(named.kind))
        throw liveShareWithheld('oversized');
      // The chunk with a margin either side, from one handle, so the
      // owner's computer checks for recorded secrets across the chunk's
      // edges wherever the viewer puts them.
      const windowStart = Math.max(
        0,
        offset - LIVE_SHARE_RANGE_CHECK_MARGIN_BYTES,
      );
      const read = await verifiedRead(
        scope,
        fileRootId,
        relativePath,
        (readerIo) =>
          readFilesystemScopeFileRange(
            {
              scope: workspaceScope(scope),
              fileRootId,
              relativePath,
              offset: windowStart,
              length:
                offset -
                windowStart +
                length +
                LIVE_SHARE_RANGE_CHECK_MARGIN_BYTES,
            },
            readerIo.dependencies,
            { io: readerIo.io },
          ),
      );
      const served = liveShareRangeFileKind(read.name);
      if (served === null) throw liveShareRangeUnsupported();
      if (
        expect !== undefined &&
        (expect.sizeBytes !== read.sizeBytes || expect.mtimeMs !== read.mtimeMs)
      )
        throw liveShareFileChanged();
      const chunk = read.bytes.subarray(
        offset - windowStart,
        offset - windowStart + length,
      );
      return {
        sizeBytes: read.sizeBytes,
        mtimeMs: read.mtimeMs,
        offset,
        kind: served.kind,
        mediaType: served.mediaType,
        encoding: 'base64',
        content: chunk.toString('base64'),
        window: { offset: windowStart, content: read.bytes.toString('base64') },
      };
    },
    watch: async (scope, fileRootId, cursor, context, sink) => {
      // Only a content root is watched; anything else is not shared.
      await rootPath(scope, fileRootId, 'directory');
      const shown = (item: WorkerFilesystemWatchItem): boolean =>
        withheldByName(item.relativePath) === null &&
        (item.previousRelativePath === null ||
          withheldByName(item.previousRelativePath) === null);
      const filtered: CanopyStreamSink<WorkerFilesystemWatchItem> = {
        buffered: () => sink.buffered?.() ?? 0,
        emit: (item, onCursorAssigned) =>
          shown(item) ? sink.emit(project(item), onCursorAssigned) : null,
        emitAt: (at, item) =>
          shown(item) ? sink.emitAt(at, project(item)) : null,
        end: (outcome, error) => sink.end(outcome, error),
        endAt: (at, outcome, error) => sink.endAt(at, outcome, error),
      };
      return options.watch(
        {
          scope: workspaceScope(scope),
          fileRootId,
          subject: 'tree',
          ...(cursor !== undefined && { cursor }),
        },
        context,
        filtered,
      );
    },
    locate: async (scope, absolutePath) => {
      if (!isAbsolute(absolutePath) || absolutePath.includes('\0')) return null;
      const catalog = await readFilesystemScope(
        workspaceScope(scope),
        await options.resolveScope(workspaceScope(scope), 'file'),
        'file',
      );
      let resolved: string;
      try {
        resolved = await io.realpath(absolutePath);
      } catch {
        return null;
      }
      // The innermost content root holding the file names it.
      let best: { id: string; real: string } | null = null;
      for (const root of catalog.roots) {
        if (!isContentRoot(catalog, root)) continue;
        const real = await io.realpath(root.absolutePath).catch(() => null);
        if (real === null || real === resolved || !inside(real, resolved))
          continue;
        if (best === null || real.length > best.real.length)
          best = { id: root.id, real };
      }
      if (best === null) return null;
      const relativePath = relative(best.real, resolved).split(sep).join('/');
      if (!isSafeFilesystemRelativePath(relativePath)) return null;
      if (withheldByName(relativePath) !== null) return null;
      const reason = await checkResolved(scope, best.real, resolved, true);
      return reason === null ? { fileRootId: best.id, relativePath } : null;
    },
    exists: async (scope) => {
      try {
        await readFilesystemScope(
          workspaceScope(scope),
          await options.resolveScope(workspaceScope(scope), 'roots'),
        );
        return true;
      } catch (error) {
        if (
          error instanceof CanopyOperationError &&
          error.payload.kind === 'not_found'
        )
          return false;
        throw error;
      }
    },
    entryGone: async (scope) => {
      // A Cowork workspace's legacy `home` selector is never a registered
      // row, so the list can't say it is gone.
      if (scope.kind === 'coworkEntry' && scope.entryId === 'home')
        return false;
      const workspace = workspaceScope(scope);
      try {
        const dependencies = await options.resolveScope(workspace, 'roots');
        // Gone only from a list that is present and read in full; a
        // missing workspace, manifest or list reads as unknown.
        const ids =
          scope.kind === 'worktree'
            ? await readRecordedWorktreeIds(scope.projectId, dependencies)
            : await readRecordedWorkEntryIds(scope.projectId, dependencies);
        return Array.isArray(ids) && !ids.includes(scope.entryId);
      } catch {
        return false;
      }
    },
  };
}
