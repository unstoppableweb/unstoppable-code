/// <reference lib="es2021.weakref" />
import { randomBytes } from 'node:crypto';
import { realpath, stat } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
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
  listDirectoryEntries,
  sortDirectoryEntries,
  type DirectoryEntryListing,
  type FileSystemReadBoundary,
} from './directory-reader';
import type { FileGlobMatcher, FileIndexingMatchPolicy } from './file-indexing';
import type { FilesystemRoot } from './root-catalog';
import type { MemoryComponentReading } from '../heap-guard/memory-components';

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
  readonly accept?: (file: IndexedFile) => boolean;
  readonly fits?: (file: IndexedFile) => boolean;
  readonly signal?: AbortSignal;
}

export interface FileIndexPage {
  files: IndexedFile[];
  exhausted: boolean;
}

export interface FileIndexWalk {
  next(limit: number, options?: FileIndexPageOptions): Promise<FileIndexPage>;
}

type WalkEntry = DirectoryEntryListing['entries'][number] & {
  name: string;
};

type DirectoryStep = 'skip' | 'defer' | 'enter';

interface ListedDirectory {
  readonly entries: readonly WalkEntry[];
  readonly steps: Array<DirectoryStep | undefined>;
}

interface WalkFrame extends ListedDirectory {
  index: number;
}

interface ReadAheadListing {
  readonly realDirectory: string;
  readonly version: string;
  readonly entries: readonly WalkEntry[];
}

interface DirectoryRead {
  readonly listing: Promise<ReadAheadListing | undefined>;
  listed: ListedDirectory | undefined;
  done: boolean;
  held: number;
  readonly claim: { claimed: boolean };
}

function isMissingError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    Reflect.get(error, 'code') === 'ENOENT'
  );
}

function isNotDirectoryError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    Reflect.get(error, 'code') === 'ENOTDIR'
  );
}

function ignoreRejection(): void {}

const WALK_SLICE_MS = 25;
const WALK_READ_CONCURRENCY = 4;
const WALK_LOOKAHEAD_ENTRIES = 64;
const WALK_READS_AHEAD = 64;
const WALK_READ_AHEAD_ENTRY_BUDGET = 20_000;
const WALK_READ_AHEAD_MAX_LISTING = 5_000;

interface WalkPage {
  open: boolean;
  readonly signal: AbortSignal | undefined;
}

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
  const reads = new Map<string, DirectoryRead>();
  let readsInFlight = 0;
  let heldEntries = 0;
  let page: WalkPage | undefined;

  async function resolveDirectory(
    directory: string,
  ): Promise<string | undefined> {
    try {
      if (readBoundary) {
        await readBoundary.assertDirectory(rootPath, directory);
        return resolve(directory);
      }
      const realDirectory = await realpath(directory);
      realRoot ??= realDirectory;
      if (realDirectory !== join(realRoot, relative(rootPath, directory)))
        return undefined;
      return realDirectory;
    } catch (error) {
      if (isMissingError(error)) return undefined;
      throw error instanceof Error ? error : new Error(String(error));
    }
  }

  async function readListing(
    directory: string,
    signal: AbortSignal | undefined,
  ): Promise<{ entries: WalkEntry[]; followedLinks: boolean }> {
    const listed = await listDirectoryEntries(
      rootPath,
      directory,
      root.excludedDescendantRoots,
      readBoundary,
      signal,
    );
    return {
      entries: listed.entries.map((entry) => ({
        ...entry,
        name: entry.entry.name,
      })),
      followedLinks: listed.followedLinks,
    };
  }

  async function listDirectory(
    directory: string,
    signal: AbortSignal | undefined,
  ): Promise<readonly WalkEntry[]> {
    return sortDirectoryEntries((await readListing(directory, signal)).entries);
  }

  function directoryStep(
    listed: ListedDirectory,
    index: number,
    entry: WalkEntry,
  ): DirectoryStep {
    const known = listed.steps[index];
    if (known !== undefined) return known;
    const step: DirectoryStep =
      entry.isSymlink ||
      matcher.isIndexExcluded(entry.relativePath, 'directory')
        ? 'skip'
        : !deferredPhase &&
            matcher.isTraversalDeferred?.(entry.relativePath) === true
          ? 'defer'
          : 'enter';
    listed.steps[index] = step;
    return step;
  }

  function readAhead(owner: WalkPage, directory: string): DirectoryRead {
    readsInFlight += 1;
    const claim = { claimed: false };
    const listing = (async (): Promise<ReadAheadListing | undefined> => {
      const realDirectory = await resolveDirectory(directory);
      if (realDirectory === undefined) return undefined;
      const version = await directoryVersion(directory);
      if (!owner.open || owner.signal?.aborted === true || !version)
        return undefined;
      const listed = await readListing(directory, owner.signal);
      if (
        listed.entries.length === 0 ||
        (listed.entries.length > WALK_READ_AHEAD_MAX_LISTING &&
          !claim.claimed) ||
        listed.followedLinks ||
        (await resolveDirectory(directory)) !== realDirectory
      )
        return undefined;
      return {
        realDirectory,
        version,
        entries: sortDirectoryEntries(listed.entries),
      };
    })();
    const read: DirectoryRead = {
      listing,
      listed: undefined,
      done: false,
      held: 0,
      claim,
    };
    const settled = listing.then((value) => {
      if (value && reads.get(directory) === read) {
        read.listed = { entries: value.entries, steps: [] };
        read.held = value.entries.length;
        heldEntries += read.held;
      }
    }, ignoreRejection);
    void settled.then(() => {
      read.done = true;
      readsInFlight -= 1;
      lookAhead();
    });
    reads.set(directory, read);
    return read;
  }

  function lookAhead(): void {
    const owner = page;
    if (
      !owner?.open ||
      owner.signal?.aborted === true ||
      readsInFlight >= WALK_READ_CONCURRENCY
    )
      return;
    let budget = WALK_LOOKAHEAD_ENTRIES;
    const visit = (directory: string): boolean => {
      budget -= 1;
      const known = reads.get(directory);
      if (
        !known &&
        (reads.size >= WALK_READS_AHEAD ||
          heldEntries >= WALK_READ_AHEAD_ENTRY_BUDGET)
      )
        return false;
      const read = known ?? readAhead(owner, directory);
      return (
        read.listed === undefined ||
        (budget > 0 && visitListing(read.listed, 0))
      );
    };
    const visitListing = (listed: ListedDirectory, from: number): boolean => {
      for (let index = from; index < listed.entries.length; index += 1) {
        if (budget <= 0 || readsInFlight >= WALK_READ_CONCURRENCY) return false;
        const entry = listed.entries[index];
        if (entry === undefined || entry.kind !== 'directory') return true;
        if (directoryStep(listed, index, entry) !== 'enter') {
          budget -= 1;
          continue;
        }
        if (!visit(entry.absolutePath)) return false;
      }
      return true;
    };
    for (let depth = frames.length - 1; depth >= 0; depth -= 1) {
      const frame = frames[depth];
      if (frame && !visitListing(frame, frame.index)) return;
    }
    if (!deferredPhase) return;
    for (let index = deferredIndex; index < deferred.length; index += 1) {
      const directory = deferred[index];
      if (budget <= 0 || readsInFlight >= WALK_READ_CONCURRENCY) return;
      if (directory !== undefined && !visit(directory)) return;
    }
  }

  async function enter(directory: string, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    const read = reads.get(directory);
    reads.delete(directory);
    if (read) {
      heldEntries -= read.held;
      read.claim.claimed = true;
    }
    const pending = read !== undefined && !read.done;
    const [realDirectory, version] = await Promise.all([
      resolveDirectory(directory),
      read ? directoryVersion(directory) : undefined,
    ]);
    if (realDirectory === undefined) return;
    signal?.throwIfAborted();
    if (visited.has(realDirectory)) return;
    visited.add(realDirectory);
    const ahead = read && (await settledRead(read));
    signal?.throwIfAborted();
    const settledVersion =
      ahead && pending ? await directoryVersion(directory) : version;
    const reused =
      ahead?.realDirectory === realDirectory &&
      ahead.version === version &&
      ahead.version === settledVersion
        ? ahead
        : undefined;
    if (!reused && read && (await resolveDirectory(directory)) === undefined)
      return;
    signal?.throwIfAborted();
    let entries: readonly WalkEntry[];
    if (reused) {
      entries = reused.entries;
    } else {
      try {
        entries = await listDirectory(directory, signal);
      } catch (error) {
        if (isNotDirectoryError(error)) return;
        throw error;
      }
    }
    frames.push({
      entries,
      index: 0,
      steps: (reused && read?.listed?.steps) ?? [],
    });
    lookAhead();
  }

  async function settledRead(
    read: DirectoryRead,
  ): Promise<ReadAheadListing | undefined> {
    try {
      return await read.listing;
    } catch {
      return undefined;
    }
  }

  async function directoryVersion(
    directory: string,
  ): Promise<string | undefined> {
    if (readBoundary) return 'sealed';
    try {
      const found = await stat(directory, { bigint: true });
      return found.isDirectory()
        ? `${found.dev}:${found.ino}:${found.mode}:${found.mtimeNs}:${found.ctimeNs}`
        : undefined;
    } catch {
      return undefined;
    }
  }

  async function nextPage(
    limit: number,
    pageOptions: FileIndexPageOptions,
  ): Promise<FileIndexPage> {
    const { accept, fits, signal } = pageOptions;
    const files: IndexedFile[] = [];
    if (!started) {
      started = true;
      await enter(rootPath, signal);
    }
    lookAhead();
    let sliceStarted = performance.now();
    for (;;) {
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
          const step = directoryStep(frame, frame.index - 1, entry);
          if (step === 'skip') continue;
          if (step === 'defer') {
            deferred.push(entry.absolutePath);
            continue;
          }
          await enter(entry.absolutePath, signal);
          continue;
        }
        if (matcher.isIndexExcluded(entry.relativePath, 'file')) continue;
        const file: IndexedFile = {
          relativePath: entry.relativePath,
          filename: entry.name,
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
  }

  return {
    async next(limit, pageOptions = {}): Promise<FileIndexPage> {
      const current: WalkPage = { open: true, signal: pageOptions.signal };
      page = current;
      try {
        return await nextPage(limit, pageOptions);
      } finally {
        current.open = false;
        page = undefined;
        reads.clear();
        heldEntries = 0;
      }
    },
  };
}

export async function walkFileIndex(
  root: Pick<FilesystemRoot, 'absolutePath' | 'excludedDescendantRoots'>,
  options: FileIndexWalkOptions,
  maxEntries = Number.POSITIVE_INFINITY,
): Promise<{ files: IndexedFile[]; truncated: boolean }> {
  const page = await createFileIndexWalk(root, options).next(maxEntries);
  return { files: page.files, truncated: !page.exhausted };
}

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

export type FilesystemSearchPurpose = WorkerFilesystemSearchPurpose;

export type FilesystemSearchRoot = Pick<
  FilesystemRoot,
  'id' | 'absolutePath' | 'gitAware' | 'excludedDescendantRoots'
>;

export interface FilesystemSearchInputs {
  readonly matcher: FileIndexMatcher;
  readonly policy: FileIndexingMatchPolicy;
  readonly readBoundary?: FileSystemReadBoundary;
  readonly listIgnoredPathEntries?: (
    root: string,
  ) => Promise<readonly string[]>;
}

export interface FilesystemSearchHost {
  resolve(): Promise<{
    root: FilesystemSearchRoot;
    inputs: FilesystemSearchInputs;
  }>;
  readonly revision?: string;
  readonly maxResultBytes?: number;
  readonly signal?: AbortSignal;
  readonly deadlineAt?: number;
  readonly owner?: string;
  readonly maxOwnerWalks?: number;
}

export interface FilesystemSearchFile extends IndexedFile {
  isIgnored: boolean;
}

export interface FilesystemSearchPage {
  readonly result: WorkerFilesystemSearchResult;
  readonly files: readonly FilesystemSearchFile[];
}

export interface FilesystemSearchEngine {
  search(
    params: WorkerFilesystemSearchParams,
    host: FilesystemSearchHost,
  ): Promise<FilesystemSearchPage>;
  release(cursor: string): void;
  releaseOwner(owner: string): void;
}

export interface FilesystemSearchEngineOptions {
  readonly maxOpenWalks?: number;
  readonly cursorIdleMs?: number;
  readonly now?: () => number;
}

export const FILESYSTEM_SEARCH_MAX_OPEN_WALKS = 256;
export const FILESYSTEM_SEARCH_CURSOR_IDLE_MS = 60_000;
export const FILESYSTEM_SEARCH_REMOTE_DEVICE_MAX_WALKS = 4;
export const FILESYSTEM_SEARCH_MAX_OWNER_WALKS = 64;

const PAGE_ENVELOPE_BYTES = 4 * 1024;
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
  return picomatch(patterns, { dot: true, nocase: !policy.caseSensitive });
}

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
  readonly rootIdentity: string | undefined;
  readonly walk: FileIndexWalk;
  readonly accept: ((file: IndexedFile) => boolean) | undefined;
  readonly isIgnored: (relativePath: string) => boolean;
  readonly ignoreStateUnknown: boolean;
  touchedAt: number;
}

const walkMaps = new Set<WeakRef<Map<string, OpenWalk>>>();
export function fileIndexMemoryReading(): MemoryComponentReading {
  let items = 0;
  for (const ref of walkMaps) {
    const walks = ref.deref();
    if (walks) items += walks.size;
    else walkMaps.delete(ref);
  }
  return { bytes: 0, items };
}

function countedWalks(): Map<string, OpenWalk> {
  const walks = new Map<string, OpenWalk>();
  walkMaps.add(new WeakRef(walks));
  return walks;
}

export function createFilesystemSearchEngine(
  options: FilesystemSearchEngineOptions = {},
): FilesystemSearchEngine {
  const maxOpenWalks = options.maxOpenWalks ?? FILESYSTEM_SEARCH_MAX_OPEN_WALKS;
  const idleMs = options.cursorIdleMs ?? FILESYSTEM_SEARCH_CURSOR_IDLE_MS;
  const now = options.now ?? Date.now;
  const open = countedWalks();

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
        const { root, inputs } = await host.resolve();
        host.signal?.throwIfAborted();
        if (
          root.id !== walk.root.id ||
          root.absolutePath !== walk.root.absolutePath
        )
          throw filesystemSearchError('cursorMismatch');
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
