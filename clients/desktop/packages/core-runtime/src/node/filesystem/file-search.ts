import { randomBytes } from 'node:crypto';
import { realpath, stat } from 'node:fs/promises';
import { basename, join, relative, resolve } from 'node:path';
import picomatch from 'picomatch';
import {
  matchSearchGlob,
  parseSearchGlob,
  WORKER_FILESYSTEM_SEARCH_DEFAULT_LIMIT,
  type SearchGlob,
  type WorkerFilesystemSearchMatch,
  type WorkerFilesystemSearchParams,
  type WorkerFilesystemSearchPurpose,
  type WorkerFilesystemSearchResult,
} from '@canopy/protocol/canopy-core';
import {
  CanopyOperationError,
  canopyDeadlineExceededError,
} from '../../runtime/errors';
import {
  isDefaultIgnoredPath,
  readDirectoryEntries,
  sortDirectoryEntries,
  type FileSystemReadBoundary,
} from './directory-reader';
import type { FileGlobMatcher, FileIndexingMatchPolicy } from './file-indexing';
import type { FilesystemRoot } from './root-catalog';

/** One walked file. `absolutePath` is host-local and never leaves the host. */
export interface IndexedFile {
  relativePath: string;
  filename: string;
  absolutePath: string;
}

export type FileIndexMatcher = Pick<
  FileGlobMatcher,
  'isIndexExcluded' | 'isTraversalDeferred'
>;

export interface FileIndexWalkOptions {
  readonly matcher: FileIndexMatcher;
  readonly readBoundary?: FileSystemReadBoundary;
}

export interface FileIndexPageOptions {
  /** A file the walk yields but the page does not count, such as a query miss. */
  readonly accept?: (file: IndexedFile) => boolean;
  /**
   * Whether `file` still fits the page, asked for every matching file. A
   * file that does not fit ends a nonempty page and starts the next one; an
   * empty page takes it anyway, so a page never stalls.
   */
  readonly fits?: (file: IndexedFile) => boolean;
  readonly signal?: AbortSignal;
}

export interface FileIndexPage {
  files: IndexedFile[];
  /** Nothing is left to visit; otherwise the walk continues on the next call. */
  exhausted: boolean;
}

/** A resumable index walk: pages concatenate to one uninterrupted walk. */
export interface FileIndexWalk {
  next(limit: number, options?: FileIndexPageOptions): Promise<FileIndexPage>;
}

type WalkEntry = Awaited<ReturnType<typeof readDirectoryEntries>>[number] & {
  name: string;
};

interface WalkFrame {
  readonly entries: readonly WalkEntry[];
  index: number;
}

function isMissingError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    Reflect.get(error, 'code') === 'ENOENT'
  );
}

/** The longest a walk works without giving the event loop a turn. */
const WALK_SLICE_MS = 25;

/**
 * The file index walk the desktop composed in `lib/file-system-listing.ts`,
 * as an explicit stack so a page can stop and resume. Each directory is read
 * once, when the walk reaches it: entries sort directories first, then by
 * `localeCompare`. Excluded directories and symlinked directories are never
 * entered, a directory whose real path was already visited is skipped, and
 * so is one whose real path is no longer inside the root's (swapped for a
 * link while the walk was paused).
 * Directories the matcher defers are walked after everything else, in the
 * order they were found. A page is full at `limit` files, and it reports a
 * remainder whenever any entry or deferred directory is left unvisited, even
 * one that yields no file.
 */
export function createFileIndexWalk(
  root: Pick<FilesystemRoot, 'absolutePath' | 'excludedDescendantRoots'>,
  options: FileIndexWalkOptions,
): FileIndexWalk {
  const rootPath = root.absolutePath;
  const { matcher, readBoundary } = options;
  const frames: WalkFrame[] = [];
  const deferred: string[] = [];
  const visited = new Set<string>();
  let realRoot: string | undefined;
  let started = false;
  let deferredPhase = false;
  let deferredIndex = 0;

  async function enter(directory: string, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    let realDirectory: string;
    try {
      if (readBoundary) {
        await readBoundary.assertDirectory(rootPath, directory);
        realDirectory = resolve(directory);
      } else {
        realDirectory = await realpath(directory);
        // The walk's first directory is its root.
        realRoot ??= realDirectory;
        // A directory resolving anywhere but the path it was queued under has
        // a link at some level below the root, swapped in while the walk was
        // paused, or is a symlinked directory: skip it.
        // shortcut: it can still be swapped between this check and its readdir; names stay inside the authorized root, so upgrade to an openat walk if exclusions ever become an authority boundary.
        if (realDirectory !== join(realRoot, relative(rootPath, directory)))
          return;
      }
    } catch (error) {
      if (isMissingError(error)) return;
      throw error instanceof Error ? error : new Error(String(error));
    }
    signal?.throwIfAborted();
    if (visited.has(realDirectory)) return;
    visited.add(realDirectory);
    const entries = await readDirectoryEntries(
      rootPath,
      directory,
      root.excludedDescendantRoots,
      readBoundary,
      signal,
    );
    frames.push({
      entries: sortDirectoryEntries(
        entries.map((entry) => ({ ...entry, name: entry.entry.name })),
      ),
      index: 0,
    });
  }

  return {
    async next(limit, pageOptions = {}): Promise<FileIndexPage> {
      const { accept, fits, signal } = pageOptions;
      const files: IndexedFile[] = [];
      if (!started) {
        started = true;
        await enter(rootPath, signal);
      }
      let sliceStarted = performance.now();
      for (;;) {
        // Matching a directory's files runs synchronously: without a turn,
        // a large one would hold the event loop past the request's deadline
        // and abort (CAN-8946).
        if (performance.now() - sliceStarted > WALK_SLICE_MS) {
          await new Promise<void>((resume) => setImmediate(resume));
          signal?.throwIfAborted();
          sliceStarted = performance.now();
        }
        const frame = frames[frames.length - 1];
        if (frame) {
          const entry = frame.entries[frame.index];
          if (entry === undefined) {
            frames.pop();
            continue;
          }
          if (files.length >= limit) return { files, exhausted: false };
          frame.index += 1;
          if (entry.kind === 'directory') {
            if (
              entry.isSymlink ||
              matcher.isIndexExcluded(entry.relativePath, 'directory')
            )
              continue;
            if (
              !deferredPhase &&
              matcher.isTraversalDeferred?.(entry.relativePath) === true
            ) {
              deferred.push(entry.absolutePath);
              continue;
            }
            await enter(entry.absolutePath, signal);
            continue;
          }
          if (matcher.isIndexExcluded(entry.relativePath, 'file')) continue;
          const file: IndexedFile = {
            relativePath: entry.relativePath,
            filename: basename(entry.absolutePath),
            absolutePath: entry.absolutePath,
          };
          if (accept && !accept(file)) continue;
          if (fits && !fits(file) && files.length > 0) {
            frame.index -= 1;
            return { files, exhausted: false };
          }
          files.push(file);
          continue;
        }
        deferredPhase = true;
        const directory = deferred[deferredIndex];
        if (directory === undefined) return { files, exhausted: true };
        if (files.length >= limit) return { files, exhausted: false };
        deferredIndex += 1;
        await enter(directory, signal);
      }
    },
  };
}

/** One whole walk, stopped after `maxEntries` files (the explorer cap). */
export async function walkFileIndex(
  root: Pick<FilesystemRoot, 'absolutePath' | 'excludedDescendantRoots'>,
  options: FileIndexWalkOptions,
  maxEntries = Number.POSITIVE_INFINITY,
): Promise<{ files: IndexedFile[]; truncated: boolean }> {
  const page = await createFileIndexWalk(root, options).next(maxEntries);
  return { files: page.files, truncated: !page.exhausted };
}

/**
 * Ignore status for a whole-root index from one listing of the root's
 * ignored untracked paths (`git ls-files --others --ignored --exclude-standard
 * --directory -z`), instead of a `check-ignore` test per file, which takes
 * minutes in a large repository. A path is ignored when it is listed or lies
 * under a listed directory (an entry ending in `/`). An absent listing marks
 * nothing. A failed one marks the default ignore list instead and calls
 * `onIgnoreStateUnknown`.
 */
export async function readIgnoredPathMatcher(
  list: (() => Promise<readonly string[]>) | null,
  onIgnoreStateUnknown?: () => void,
): Promise<(relativePath: string) => boolean> {
  if (!list) return () => false;
  let entries: readonly string[];
  try {
    entries = await list();
  } catch {
    onIgnoreStateUnknown?.();
    return isDefaultIgnoredPath;
  }
  if (entries.length === 0) return () => false;
  const ignored = new Set(entries);
  return (relativePath) => {
    if (ignored.has(relativePath)) return true;
    for (
      let separator = relativePath.indexOf('/');
      separator !== -1;
      separator = relativePath.indexOf('/', separator + 1)
    ) {
      if (ignored.has(relativePath.slice(0, separator + 1))) return true;
    }
    return false;
  };
}

/** Which matcher a search walks with. */
export type FilesystemSearchPurpose = WorkerFilesystemSearchPurpose;

/** A root a search walks: the host-private catalog fields it needs. */
export type FilesystemSearchRoot = Pick<
  FilesystemRoot,
  'id' | 'absolutePath' | 'gitAware' | 'excludedDescendantRoots'
>;

/** What one search walk reads with, composed by its host per request. */
export interface FilesystemSearchInputs {
  /** The matcher for the request's `purpose`. */
  readonly matcher: FileIndexMatcher;
  /** Case rule for `include` and `exclude`, the host's indexing policy. */
  readonly policy: FileIndexingMatchPolicy;
  readonly readBoundary?: FileSystemReadBoundary;
  /**
   * Ignored untracked paths under a Git-aware root, as `git ls-files
   * --others --ignored --exclude-standard --directory -z` lists them. Absent
   * marks nothing ignored; a rejection marks the default ignore list and
   * sets `ignoreStateUnknown` on the result.
   */
  readonly listIgnoredPathEntries?: (
    root: string,
  ) => Promise<readonly string[]>;
}

export interface FilesystemSearchHost {
  /**
   * Resolves the root and inputs. Runs for every page, so a cursor's page
   * meets the same root checks as a new walk, and its root must not change.
   */
  resolve(): Promise<{
    root: FilesystemSearchRoot;
    inputs: FilesystemSearchInputs;
  }>;
  /** A cursor continues only under the catalog revision it started under. */
  readonly revision?: string;
  /** The JSON-encoded page budget of a framed binding; unset in process. */
  readonly maxResultBytes?: number;
  readonly signal?: AbortSignal;
  /** The request's deadline (epoch ms): a page that ends past it keeps no cursor. */
  readonly deadlineAt?: number;
  /** The caller a walk belongs to: only the same owner resumes its cursor. */
  readonly owner?: string;
  /** Paused walks kept per owner; past it, the owner's own oldest goes. */
  readonly maxOwnerWalks?: number;
}

/** A matched walk entry, for host projections that need its local path. */
export interface FilesystemSearchFile extends IndexedFile {
  isIgnored: boolean;
}

export interface FilesystemSearchPage {
  readonly result: WorkerFilesystemSearchResult;
  /** Each match's walk entry, in match order. */
  readonly files: readonly FilesystemSearchFile[];
}

export interface FilesystemSearchEngine {
  search(
    params: WorkerFilesystemSearchParams,
    host: FilesystemSearchHost,
  ): Promise<FilesystemSearchPage>;
  /** Ends an unfinished walk a client will not continue. */
  release(cursor: string): void;
  /** Ends every paused walk of `owner`, a caller that is gone. */
  releaseOwner(owner: string): void;
}

export interface FilesystemSearchEngineOptions {
  /** Open walks kept for their cursors; the least recently used go first. */
  readonly maxOpenWalks?: number;
  /** A cursor expires this long after its page was returned. */
  readonly cursorIdleMs?: number;
  readonly now?: () => number;
}

export const FILESYSTEM_SEARCH_MAX_OPEN_WALKS = 256;
export const FILESYSTEM_SEARCH_CURSOR_IDLE_MS = 60_000;

/**
 * Room for the page's envelope, `nextCursor` and `catalogRevision`. The match
 * schema's path bound keeps one match under 400 KiB encoded, so a page's
 * first match, which `fits` never refuses, stays inside a framed budget.
 */
const PAGE_ENVELOPE_BYTES = 4 * 1024;
/** A match's keys, punctuation, `kind` and `isIgnored`. */
const MATCH_OVERHEAD_BYTES = 96;

type FilesystemSearchFailure =
  | 'notFound'
  | 'modeUnavailable'
  | 'cursorExpired'
  | 'cursorMismatch';

export function filesystemSearchError(
  reason: FilesystemSearchFailure,
): CanopyOperationError {
  const code: `worker.filesystem.search.${FilesystemSearchFailure}` = `worker.filesystem.search.${reason}`;
  switch (reason) {
    case 'notFound':
      return new CanopyOperationError({
        kind: 'not_found',
        code,
        message: 'The selected filesystem root does not exist.',
        retry: { kind: 'never' },
      });
    case 'modeUnavailable':
      return new CanopyOperationError({
        kind: 'capability_unavailable',
        code,
        message: 'Only name search is available.',
        retry: { kind: 'never' },
      });
    case 'cursorExpired':
      return new CanopyOperationError({
        kind: 'not_found',
        code,
        message: 'The search cursor expired. Start the search again.',
        retry: { kind: 'never' },
      });
    case 'cursorMismatch':
      return new CanopyOperationError({
        kind: 'invalid_argument',
        code,
        message: 'The search cursor belongs to a different search.',
        retry: { kind: 'never' },
      });
  }
}

/** A continuation's cursor is already spent, so it can only start again. */
function poolFull(continuation: boolean): CanopyOperationError {
  return new CanopyOperationError(
    continuation
      ? {
          kind: 'resource_exhausted',
          message:
            'Too many searches are paused on this computer. Start the search again.',
          retry: { kind: 'never' },
        }
      : {
          kind: 'resource_exhausted',
          message: 'Too many searches are paused on this computer. Try again.',
          retry: { kind: 'same_request', delayMs: 1_000 },
        },
  );
}

/** A directory's filesystem identity, or undefined when it is missing. */
async function directoryIdentity(path: string): Promise<string | undefined> {
  try {
    const found = await stat(path);
    return found.isDirectory() ? `${found.dev}:${found.ino}` : undefined;
  } catch {
    return undefined;
  }
}

function revisionConflict(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'conflict',
    code: 'worker.filesystem.search.revisionConflict',
    message: 'Filesystem roots changed. Refresh the roots and retry.',
    retry: { kind: 'after_refresh', resource: 'filesystem-roots' },
  });
}

function jsonBytes(value: string): number {
  return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

function sortedScope(
  scope: WorkerFilesystemSearchParams['scope'],
): Array<[string, unknown]> {
  return Object.entries(scope).sort(([left], [right]) =>
    left < right ? -1 : left > right ? 1 : 0,
  );
}

/** Everything a cursor must repeat except `limit` and `maxBytesPerMatch`. */
function searchIdentity(
  params: WorkerFilesystemSearchParams,
  owner: string | undefined,
): string {
  return JSON.stringify([
    owner ?? null,
    sortedScope(params.scope),
    params.fileRootId,
    params.mode,
    params.query,
    params.purpose ?? 'mentions',
    params.include ?? [],
    params.exclude ?? [],
  ]);
}

function globFilter(
  globs: readonly string[] | undefined,
  policy: FileIndexingMatchPolicy,
): ((relativePath: string) => boolean) | null {
  const patterns = (globs ?? []).filter((glob) => glob.length > 0);
  if (patterns.length === 0) return null;
  const bounded = patterns.map(parseSearchGlob);
  if (bounded.every((glob): glob is SearchGlob => glob !== null))
    return (relativePath) =>
      bounded.some((glob) =>
        matchSearchGlob(glob, relativePath, policy.caseSensitive),
      );
  // shortcut: picomatch-only syntax (braces, extglobs) still compiles to a
  // regex that can backtrack; only local, trusted callers can send it, since
  // the remote route refuses it (CAN-8946). Move them to the bounded grammar
  // when a local caller starts taking patterns from untrusted input.
  return picomatch(patterns, { dot: true, nocase: !policy.caseSensitive });
}

/** `query`, `include` and `exclude` over a walked file's root-relative path. */
function matchFilter(
  params: WorkerFilesystemSearchParams,
  policy: FileIndexingMatchPolicy,
): ((file: IndexedFile) => boolean) | undefined {
  const query = params.query.toLowerCase();
  const include = globFilter(params.include, policy);
  const exclude = globFilter(params.exclude, policy);
  if (query === '' && !include && !exclude) return undefined;
  return (file) =>
    (query === '' || file.relativePath.toLowerCase().includes(query)) &&
    (!include || include(file.relativePath)) &&
    !exclude?.(file.relativePath);
}

/**
 * Walks Git-ignored directories after everything else, as the explorer
 * already does for dependency trees, so a capped index reaches the files
 * the repository tracks before generated or cached trees.
 */
export function deferIgnoredDirectories(
  matcher: FileIndexMatcher,
  isIgnored: (relativePath: string) => boolean,
): FileIndexMatcher {
  return {
    isIndexExcluded: (relativePath, kind) =>
      matcher.isIndexExcluded(relativePath, kind),
    isTraversalDeferred: (relativePath) =>
      matcher.isTraversalDeferred?.(relativePath) === true ||
      isIgnored(`${relativePath}/`),
  };
}

interface OpenWalk {
  readonly identity: string;
  readonly owner: string | undefined;
  readonly revision: string | undefined;
  readonly root: FilesystemSearchRoot;
  /** The root directory's `dev:ino` when the walk began, if it existed. */
  readonly rootIdentity: string | undefined;
  readonly walk: FileIndexWalk;
  readonly accept: ((file: IndexedFile) => boolean) | undefined;
  readonly isIgnored: (relativePath: string) => boolean;
  readonly ignoreStateUnknown: boolean;
  touchedAt: number;
}

/**
 * `worker.filesystem.search` in `name` mode over one root: the desktop file
 * index walk, paged. A page that ends before the walk does returns a
 * single-use cursor to the same paused walk (its visited set, deferred
 * directories and ignore listing), so every page of one search concatenates
 * to exactly one uninterrupted walk. Open walks live in memory only.
 */
export function createFilesystemSearchEngine(
  options: FilesystemSearchEngineOptions = {},
): FilesystemSearchEngine {
  const maxOpenWalks = options.maxOpenWalks ?? FILESYSTEM_SEARCH_MAX_OPEN_WALKS;
  const idleMs = options.cursorIdleMs ?? FILESYSTEM_SEARCH_CURSOR_IDLE_MS;
  const now = options.now ?? Date.now;
  const open = new Map<string, OpenWalk>();

  const expired = (walk: OpenWalk, at: number): boolean =>
    at - walk.touchedAt > idleMs;

  function keep(
    walk: OpenWalk,
    maxOwnerWalks: number | undefined,
    continuation: boolean,
  ): string {
    const at = now();
    for (const [cursor, entry] of Array.from(open))
      if (expired(entry, at)) open.delete(cursor);
    if (walk.owner !== undefined && maxOwnerWalks !== undefined) {
      // A capped owner makes room only among its own walks, oldest first,
      // and never takes another caller's place in a full pool.
      const owned = Array.from(open).filter(
        ([, entry]) => entry.owner === walk.owner,
      );
      const excess = Math.max(
        0,
        owned.length - maxOwnerWalks + 1,
        open.size - maxOpenWalks + 1,
      );
      for (const [cursor] of owned.slice(0, excess)) open.delete(cursor);
      if (open.size >= maxOpenWalks) throw poolFull(continuation);
    } else {
      for (const [cursor] of Array.from(open)) {
        if (open.size < maxOpenWalks) break;
        open.delete(cursor);
      }
    }
    const cursor = `fs1.${randomBytes(24).toString('base64url')}`;
    walk.touchedAt = at;
    open.set(cursor, walk);
    return cursor;
  }

  function take(cursor: string, identity: string): OpenWalk {
    const walk = open.get(cursor);
    if (!walk || expired(walk, now())) {
      open.delete(cursor);
      throw filesystemSearchError('cursorExpired');
    }
    if (walk.identity !== identity)
      throw filesystemSearchError('cursorMismatch');
    open.delete(cursor);
    return walk;
  }

  async function begin(
    params: WorkerFilesystemSearchParams,
    host: FilesystemSearchHost,
    identity: string,
  ): Promise<OpenWalk> {
    const { root, inputs } = await host.resolve();
    host.signal?.throwIfAborted();
    const rootIdentity = await directoryIdentity(root.absolutePath);
    const list = inputs.listIgnoredPathEntries;
    let ignoreStateUnknown = false;
    const isIgnored = await readIgnoredPathMatcher(
      root.gitAware && list
        ? (): Promise<readonly string[]> => list(root.absolutePath)
        : null,
      () => {
        ignoreStateUnknown = true;
      },
    );
    return {
      identity,
      owner: host.owner,
      revision: host.revision,
      root,
      rootIdentity,
      walk: createFileIndexWalk(root, {
        matcher: deferIgnoredDirectories(inputs.matcher, isIgnored),
        ...(inputs.readBoundary && { readBoundary: inputs.readBoundary }),
      }),
      accept: matchFilter(params, inputs.policy),
      isIgnored,
      ignoreStateUnknown,
      touchedAt: now(),
    };
  }

  return {
    async search(params, host): Promise<FilesystemSearchPage> {
      if (params.mode !== 'name')
        throw filesystemSearchError('modeUnavailable');
      const identity = searchIdentity(params, host.owner);
      let walk: OpenWalk;
      if (params.cursor === undefined) {
        walk = await begin(params, host, identity);
      } else {
        walk = take(params.cursor, identity);
        if (walk.revision !== host.revision) throw revisionConflict();
        // The resolver (and the guards it runs) decides every page, not only
        // the first; a refusal here drops the walk, which take() removed.
        const { root, inputs } = await host.resolve();
        host.signal?.throwIfAborted();
        if (
          root.id !== walk.root.id ||
          root.absolutePath !== walk.root.absolutePath
        )
          throw filesystemSearchError('cursorMismatch');
        // A root built from its path can be gone, or be another directory
        // recreated at the same path; either way its buffered names are stale.
        try {
          if (inputs.readBoundary)
            await inputs.readBoundary.assertDirectory(
              root.absolutePath,
              root.absolutePath,
            );
          const current = await stat(root.absolutePath);
          if (
            !current.isDirectory() ||
            `${current.dev}:${current.ino}` !== walk.rootIdentity
          )
            throw filesystemSearchError('notFound');
        } catch (error) {
          // A missing root, or one under a parent that is now a file.
          if (
            isMissingError(error) ||
            (typeof error === 'object' &&
              error !== null &&
              Reflect.get(error, 'code') === 'ENOTDIR')
          )
            throw filesystemSearchError('notFound');
          throw error;
        }
        host.signal?.throwIfAborted();
      }
      const limit = params.limit ?? WORKER_FILESYSTEM_SEARCH_DEFAULT_LIMIT;
      let budget =
        host.maxResultBytes === undefined
          ? undefined
          : host.maxResultBytes - PAGE_ENVELOPE_BYTES;
      const fileRootIdBytes = jsonBytes(params.fileRootId);
      const page = await walk.walk.next(limit, {
        ...(walk.accept && { accept: walk.accept }),
        ...(budget !== undefined && {
          fits: (file: IndexedFile): boolean => {
            if (budget === undefined) return true;
            budget -=
              MATCH_OVERHEAD_BYTES +
              fileRootIdBytes +
              jsonBytes(file.relativePath) +
              jsonBytes(file.filename);
            return budget >= 0;
          },
        }),
        ...(host.signal && { signal: host.signal }),
      });
      // A request that ended meanwhile keeps no cursor nobody will receive,
      // even one past its deadline whose timer has not fired yet: the
      // dispatcher refuses that page on the same clock. Only synchronous
      // mapping runs between the two checks, so a page that crosses the
      // deadline there leaves its cursor to expire idle.
      host.signal?.throwIfAborted();
      if (
        !page.exhausted &&
        host.deadlineAt !== undefined &&
        Date.now() >= host.deadlineAt
      )
        throw canopyDeadlineExceededError();
      const isIgnored = walk.isIgnored;
      const files: FilesystemSearchFile[] = [];
      const matches: WorkerFilesystemSearchMatch[] = [];
      for (const file of page.files) {
        const ignored = isIgnored(file.relativePath);
        files.push({ ...file, isIgnored: ignored });
        matches.push({
          fileRootId: params.fileRootId,
          path: file.relativePath,
          kind: 'file',
          name: file.filename,
          isIgnored: ignored,
        });
      }
      return {
        result: {
          matches,
          nextCursor: page.exhausted
            ? null
            : keep(walk, host.maxOwnerWalks, params.cursor !== undefined),
          truncated: !page.exhausted,
          ...(walk.ignoreStateUnknown && { ignoreStateUnknown: true }),
        },
        files,
      };
    },
    release(cursor): void {
      open.delete(cursor);
    },
    releaseOwner(owner): void {
      for (const [cursor, walk] of Array.from(open))
        if (walk.owner === owner) open.delete(cursor);
    },
  };
}
