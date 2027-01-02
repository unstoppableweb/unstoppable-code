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
import { writeHiddenRanges } from '../agent/secrets/whole-value-redaction';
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
  readonly watch: WorkerFilesystemWatchHandler;
  readonly coworkManagedDirName: string;
  readonly io?: LiveShareFileScopeIo;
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

function liveShareFileChanged(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    code: LIVE_SHARE_HOST_ERROR_CODES.fileChanged,
    message: 'The file changed while it was being read.',
    retry: { kind: 'never' },
  });
}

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

interface ReadObservation {
  openedPath: string | null;
  opened: Stats | null;
}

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
    unredacted?: true,
  ): Promise<WorkerFilesystemFileReadResult>;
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
  exists(scope: LiveShareHostScope): Promise<boolean>;
  entryGone(scope: LiveShareHostScope): Promise<boolean>;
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

  const withheldByName = (
    relativePath: string,
  ): LiveShareWithheldFileReason | null =>
    relativePath === ''
      ? null
      : liveSharePathWithheldReason(relativePath, options.coworkManagedDirName);

  const isContentRoot = (
    catalog: FilesystemRootCatalog,
    root: FilesystemRoot,
  ): boolean => {
    if (root.kind === 'attachments') return false;
    if (root.kind !== 'standalone') return true;
    return !catalog.roots.some(
      (other) =>
        other !== root &&
        (other.excludedDescendantRoots.includes(root.absolutePath) ||
          inside(other.absolutePath, root.absolutePath)),
    );
  };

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
    if (seen.openedPath === root) throw liveShareWithheld('symlink-escaping');
    const resolved = await checkResolved(scope, root, seen.openedPath, false);
    if (resolved !== null) throw liveShareWithheld(resolved);
    return result;
  }

  return {
    roots: async (scope) => {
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
    read: async (scope, fileRootId, relativePath, unredacted) => {
      const result = await verifiedRead(
        scope,
        fileRootId,
        relativePath,
        (readerIo) =>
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
      );
      if (!unredacted) return redactedText(result);
      if (result.encoding !== 'utf8') return result;
      return { ...result, hiddenRanges: writeHiddenRanges(result.content) };
    },
    readRange: async (scope, request) => {
      const { fileRootId, relativePath, offset, length, expect } = request;
      const named = liveShareRangeFileKind(relativePath);
      if (named === null) throw liveShareRangeUnsupported();
      if (offset >= liveShareRangeFileMaxBytes(named.kind))
        throw liveShareWithheld('oversized');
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
      if (scope.kind === 'coworkEntry' && scope.entryId === 'home')
        return false;
      const workspace = workspaceScope(scope);
      try {
        const dependencies = await options.resolveScope(workspace, 'roots');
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
