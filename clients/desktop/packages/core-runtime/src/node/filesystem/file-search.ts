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

type WalkEntry = DirectoryEntryListing['entries'][number] & {
  name: string;
};

/** What the walk does at a directory entry, decided once per entry. */
type DirectoryStep = 'skip' | 'defer' | 'enter';

/** A directory listing and the steps decided for its entries so far. */
interface ListedDirectory {
  readonly entries: readonly WalkEntry[];
  readonly steps: Array<DirectoryStep | undefined>;
}

interface WalkFrame extends ListedDirectory {
  index: number;
}

/** A listing read ahead, tied to the directory it was read from. */
interface ReadAheadListing {
  /** The real path the guard approved before and after the listing. */
  readonly realDirectory: string;
  /** The directory's version when it was listed; see `directoryVersion`. */
  readonly version: string;
  readonly entries: readonly WalkEntry[];
}

/** A directory read ahead of the walk, consumed when the walk reaches it. */
interface DirectoryRead {
  /** Undefined when the walk must list the directory in order instead. */
  readonly listing: Promise<ReadAheadListing | undefined>;
  /** The listing once read, so the lookahead can read below it too. */
  listed: ListedDirectory | undefined;
  /** Whether the read has settled. */
  done: boolean;
  /** Entries this read holds against the page's read-ahead budget. */
  held: number;
  /** Set once the walk takes the read to enter its directory. */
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

/** The longest a walk works without giving the event loop a turn. */
const WALK_SLICE_MS = 25;
/**
 * Directory reads a walk keeps in flight ahead of itself; the walk's own
 * in-order read, when it has to make one, comes on top.
 */
const WALK_READ_CONCURRENCY = 4;
/**
 * Directory entries one lookahead pass considers, in walk order: it bounds
 * both the pass's work and how many listings wait ahead of the walk.
 */
const WALK_LOOKAHEAD_ENTRIES = 64;
/** Reads a page keeps ahead of the walk, in flight or listed but not entered. */
const WALK_READS_AHEAD = 64;
/** Entries a page's read-ahead listings may hold at once, waiting for entry. */
const WALK_READ_AHEAD_ENTRY_BUDGET = 20_000;
/** A listing larger than this is never held; the walk lists it in order. */
const WALK_READ_AHEAD_MAX_LISTING = 5_000;

/** One running page: its reads ahead start, and list, only while it is open. */
interface WalkPage {
  open: boolean;
  readonly signal: AbortSignal | undefined;
}

/**
 * The file index walk the desktop composed in `lib/file-system-listing.ts`,
 * as an explicit stack so a page can stop and resume. The walk enters each
 * directory once, in order: entries sort directories first, then by
 * `localeCompare`. Excluded directories and symlinked directories are never
 * entered, a directory whose real path was already visited is skipped, and
 * so is one whose real path is no longer inside the root's (swapped for a
 * link while the walk was paused).
 * Directories the matcher defers are walked after everything else, in the
 * order they were found. A page is full at `limit` files, and it reports a
 * remainder whenever any entry or deferred directory is left unvisited, even
 * one that yields no file.
 * While a page runs, a bounded lookahead resolves and lists the next
 * directories the walk will enter, below ones it has already read too; the
 * walk still consumes them in order, and redoes a failed one when it gets
 * there, so only a failure the in-order read also hits surfaces. A page's
 * reads end with it: once it returns or is cancelled they start no listing,
 * and the next page reads every directory again, so its real-path check runs
 * after the pause. A page does not wait for reads it no longer needs; they
 * still count against the walk's reads in flight until they settle, so a walk
 * never has more than that many reads ahead outstanding, across pages too,
 * plus its own in-order read.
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
  // The running page's reads ahead, by directory path; none between pages.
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
      // The walk's first directory is its root.
      realRoot ??= realDirectory;
      // A directory resolving anywhere but the path it was queued under has
      // a link at some level below the root, swapped in while the walk was
      // paused, or is a symlinked directory: skip it.
      // shortcut: it can still be swapped between this check and its readdir; names stay inside the authorized root, so upgrade to an openat walk if exclusions ever become an authority boundary.
      if (realDirectory !== join(realRoot, relative(rootPath, directory)))
        return undefined;
      return realDirectory;
    } catch (error) {
      if (isMissingError(error)) return undefined;
      throw error instanceof Error ? error : new Error(String(error));
    }
  }

  /** A directory's entries, unsorted, and whether any followed a link. */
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
    // A listing is read and walked within one phase, so its steps hold.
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
      // A page that ended or was cancelled meanwhile lists nothing more; the
      // walk lists this directory in order if it still gets here.
      if (!owner.open || owner.signal?.aborted === true || !version)
        return undefined;
      const listed = await readListing(directory, owner.signal);
      // A listing too large to hold for later is dropped before it is sorted,
      // unless the walk already took this read to enter the directory now.
      // A listing taken through a link swapped in meanwhile is never kept,
      // nor one that followed links of its own, listed or dropped: a link's
      // target can change without changing the directory, so those are
      // classified again in order.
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
    // The walk awaits it when it gets there; a page that ends first drops
    // it, so its failure must not surface on its own.
    const settled = listing.then((value) => {
      // A read left over from an ended page holds nothing against the next.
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

  /**
   * Starts reads for the directories the walk enters next, in the order it
   * enters them: the rest of each frame, top first, descending into any
   * listing already read ahead, then (once deferring is over) the deferred
   * directories.
   */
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
    // Whether the pass may go on past this listing.
    const visitListing = (listed: ListedDirectory, from: number): boolean => {
      for (let index = from; index < listed.entries.length; index += 1) {
        if (budget <= 0 || readsInFlight >= WALK_READ_CONCURRENCY) return false;
        const entry = listed.entries[index];
        // Directories sort first.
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
    // Whether the read ahead was still in flight when this entry began.
    const pending = read !== undefined && !read.done;
    // The real-path guard runs here, in walk order, for every directory, at
    // once: a directory that is gone is skipped without waiting for a read
    // ahead of it still in flight. That read's listing is used only if it
    // came from the directory the guard approves, unchanged since: the same
    // real path and version.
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
    // A read that was still in flight may have finished after that version
    // was taken, so a change landing in between is caught by taking it again.
    const settledVersion =
      ahead && pending ? await directoryVersion(directory) : version;
    const reused =
      ahead?.realDirectory === realDirectory &&
      ahead.version === version &&
      ahead.version === settledVersion
        ? ahead
        : undefined;
    // A read ahead that is not reused may have settled after the guard ran,
    // for one, after a link was swapped in, so the guard runs again before
    // the walk lists the directory itself.
    if (!reused && read && (await resolveDirectory(directory)) === undefined)
      return;
    // A page cancelled while that guard ran starts no listing.
    signal?.throwIfAborted();
    let entries: readonly WalkEntry[];
    if (reused) {
      entries = reused.entries;
    } else {
      try {
        entries = await listDirectory(directory, signal);
      } catch (error) {
        // A directory replaced by a file since its parent was listed: the
        // walk skips it, as it skips one that is gone.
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

  /**
   * A read ahead's listing, or undefined when the walk must list in order: the
   * read failed, found no directory inside the root, listed nothing (a
   * readdir that hits a briefly missing directory lists nothing too), held a
   * link, or saw the directory resolve elsewhere after listing it.
   */
  async function settledRead(
    read: DirectoryRead,
  ): Promise<ReadAheadListing | undefined> {
    try {
      return await read.listing;
    } catch {
      return undefined;
    }
  }

  /**
   * A directory's dev, inode, mode and modification and change times, or
   * undefined when it cannot be read. Adding, removing or renaming an entry
   * changes its modification time, and a permission change its change time
   * and mode, so an unchanged version means the same listing would be read.
   * A read boundary's sealed tree never changes and is never followed through
   * a link, so its version is constant.
   */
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
        // Reads left over predate the pause; the next page reads those
        // directories again, so their real paths are checked after it.
        current.open = false;
        page = undefined;
        reads.clear();
        heldEntries = 0;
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
/** Paused walks one paired Remote Control device keeps (CAN-10850). */
export const FILESYSTEM_SEARCH_REMOTE_DEVICE_MAX_WALKS = 4;
/** Paused walks any other caller keeps: a quarter of the pool (CAN-10850). */
export const FILESYSTEM_SEARCH_MAX_OWNER_WALKS = 64;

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
