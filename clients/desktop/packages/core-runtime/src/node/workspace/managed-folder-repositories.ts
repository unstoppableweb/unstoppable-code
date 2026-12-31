import type { Dirent } from 'node:fs';
import { lstat, readdir, realpath, stat } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  MANAGED_FOLDER_PATH_MAX_LENGTH,
  MANAGED_FOLDER_REPOSITORIES_MAX,
  type ManagedFolderReview,
} from '@canopy/protocol/remote-control/shell/project-deletion-discard';
import { errnoCode } from '../worktree/discard-paths';
import type { WorkspaceManifestRead } from './read-formats';

export interface ManagedFolderSearchLimits {
  readonly durationMs: number;
  readonly entries: number;
  readonly repositories: number;
}

export const MANAGED_FOLDER_SEARCH_LIMITS: ManagedFolderSearchLimits = {
  durationMs: 10_000,
  entries: 2_000_000,
  repositories: MANAGED_FOLDER_REPOSITORIES_MAX,
};

const CONCURRENT_FOLDER_READS = 2;
const UNDECODED_NAME = '\uFFFD';

interface WaitingFolderRead {
  readonly path: string;
  readonly start: () => void;
}

const runningReads = new Set<string>();
const blockedReads = new Set<string>();
const waitingReads: WaitingFolderRead[] = [];

function startWaitingReads(): void {
  for (
    let next = 0;
    next < waitingReads.length && runningReads.size < CONCURRENT_FOLDER_READS;
  ) {
    const { path, start } = waitingReads[next];
    if (runningReads.has(path)) {
      next += 1;
      continue;
    }
    waitingReads.splice(next, 1);
    runningReads.add(path);
    start();
  }
}

function endRead(path: string): void {
  runningReads.delete(path);
  blockedReads.delete(path);
  startWaitingReads();
}

function isInside(root: string, path: string): boolean {
  const inner = relative(root, path);
  return inner !== '..' && !inner.startsWith(`..${sep}`) && !isAbsolute(inner);
}

function isMissing(error: unknown): boolean {
  const code = errnoCode(error);
  return code === 'ENOENT' || code === 'ENOTDIR';
}

async function isStillFolder(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch (error) {
    return !isMissing(error);
  }
}

function isGitDirectoryName(name: string): boolean {
  return name.toLowerCase() === '.git';
}

function isRepository(entries: readonly Dirent[]): boolean {
  let head = false;
  let objects = false;
  let refs = false;
  for (const entry of entries) {
    if (isGitDirectoryName(entry.name)) return true;
    const name = entry.name.toLowerCase();
    if (name === 'head') head = true;
    else if (name === 'objects') objects = true;
    else if (name === 'refs') refs = true;
  }
  return head && objects && refs;
}

export async function findManagedFolderRepositories({
  dataDir,
  projectDir,
  listed,
  signal,
  limits = MANAGED_FOLDER_SEARCH_LIMITS,
}: {
  readonly dataDir: string;
  readonly projectDir: string;
  readonly listed: readonly string[];
  readonly signal?: AbortSignal;
  readonly limits?: ManagedFolderSearchLimits;
}): Promise<ManagedFolderReview> {
  const found = new Set<string>();
  const reading = new Set<string>();
  const waiting = new Set<WaitingFolderRead>();
  let search: ManagedFolderReview['search'] = 'complete';
  let seen = 0;
  let stopped = false;

  const review = (): ManagedFolderReview => ({
    repositories: [...found].sort().map((path) => ({ path })),
    search,
  });
  const unreadable = (): void => {
    if (search === 'complete') search = 'unreadable';
  };
  const add = (folder: string): void => {
    const path = relative(projectDir, folder).split(sep).join('/') || '.';
    if (found.has(path)) return;
    if (path.length > MANAGED_FOLDER_PATH_MAX_LENGTH) unreadable();
    else if (found.size >= limits.repositories) search = 'limit';
    else found.add(path);
  };
  const read = async (
    path: string,
    visit: () => Promise<void>,
  ): Promise<void> => {
    if (
      blockedReads.has(path) ||
      blockedReads.size >= CONCURRENT_FOLDER_READS
    ) {
      search = 'limit';
      return;
    }
    await new Promise<void>((start) => {
      const turn: WaitingFolderRead = {
        path,
        start: () => {
          waiting.delete(turn);
          reading.add(path);
          start();
        },
      };
      waiting.add(turn);
      waitingReads.push(turn);
      startWaitingReads();
    });
    try {
      await visit();
    } catch (error) {
      if (!isMissing(error) || (await isStillFolder(path))) unreadable();
    } finally {
      reading.delete(path);
      endRead(path);
    }
  };

  const readListed = (path: string): Promise<void> =>
    read(path, async () => {
      const realDataDir = await realpath(dataDir);
      if (!isInside(dataDir, path) && !isInside(realDataDir, path)) return;
      const target = resolve(
        dataDir,
        relative(realDataDir, await realpath(path)),
      );
      if (!isInside(dataDir, target)) return;
      if (isRepository(await readdir(target, { withFileTypes: true })))
        add(target);
    });

  const walk = async (): Promise<void> => {
    const folders: string[] = [];
    const visit = (folder: string): Promise<void> =>
      read(folder, async () => {
        const entries = await readdir(folder, { withFileTypes: true });
        if (stopped) return;
        seen += entries.length;
        if (isRepository(entries)) add(folder);
        for (const entry of entries)
          if (entry.isDirectory() && !isGitDirectoryName(entry.name)) {
            if (entry.name.includes(UNDECODED_NAME)) unreadable();
            folders.push(join(folder, entry.name));
          }
      });
    await read(dataDir, async () => {
      if ((await lstat(dataDir)).isDirectory()) folders.push(dataDir);
    });
    let next = 0;
    let active = 0;
    await new Promise<void>((done) => {
      const advance = (): void => {
        while (
          !stopped &&
          active < CONCURRENT_FOLDER_READS &&
          next < folders.length
        ) {
          if (seen >= limits.entries) {
            search = 'limit';
            next = folders.length;
            break;
          }
          active += 1;
          void visit(folders[next++]).then(() => {
            active -= 1;
            advance();
          });
        }
        if (active === 0) done();
      };
      advance();
    });
  };

  let interrupt = (): void => undefined;
  const interrupted = new Promise<void>((settle) => {
    interrupt = settle;
  });
  const stop = (): void => {
    for (const path of reading) blockedReads.add(path);
    for (const turn of waiting)
      waitingReads.splice(waitingReads.indexOf(turn), 1);
    waiting.clear();
    search = 'limit';
    stopped = true;
    interrupt();
  };
  signal?.throwIfAborted();
  signal?.addEventListener('abort', stop, { once: true });
  const timer = setTimeout(stop, limits.durationMs);
  try {
    await Promise.race([
      Promise.all([...listed.map(readListed), walk()]),
      interrupted,
    ]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', stop);
  }
  signal?.throwIfAborted();
  return review();
}

export async function reviewManagedFolder({
  dataDir,
  indexedType,
  manifest,
  signal,
}: {
  readonly dataDir: string;
  readonly indexedType: string | undefined;
  readonly manifest: WorkspaceManifestRead;
  readonly signal?: AbortSignal;
}): Promise<ManagedFolderReview | undefined> {
  if (manifest.authority === 'unreadable')
    return indexedType === undefined
      ? { repositories: [], search: 'unreadable' }
      : undefined;
  const { type, externalPath, folderPath, repos }: Record<string, unknown> =
    manifest.authority === 'ok' ? manifest.document : {};
  if ((indexedType ?? type) !== 'cowork') return undefined;
  if (typeof externalPath === 'string' || typeof folderPath === 'string')
    return { repositories: [], search: 'complete' };
  return findManagedFolderRepositories({
    dataDir,
    projectDir: join(dataDir, 'home'),
    listed: Array.isArray(repos)
      ? repos.flatMap((repo: unknown) =>
          typeof repo === 'object' &&
          repo !== null &&
          'repoPath' in repo &&
          typeof repo.repoPath === 'string'
            ? [repo.repoPath]
            : [],
        )
      : [],
    ...(signal && { signal }),
  });
}
