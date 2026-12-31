import { constants, type Stats } from 'node:fs';
import {
  lstat,
  mkdir,
  open,
  opendir,
  realpath,
  rmdir,
  unlink,
  type FileHandle,
} from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import { posix } from 'node:path';
import { KeyedAsyncLock } from './keyed-async-lock';
import { logMainProcessError } from './main-process-logging';

interface CopyLimits {
  readonly depth: number;
  readonly entries: number;
  readonly files: number;
  readonly bytes: number;
}
const LIMITS: CopyLimits = {
  depth: 4,
  entries: 2000,
  files: 500,
  bytes: 64 * 1024 * 1024,
};
const LIFETIME_MS = 60 * 60 * 1000;
const STAGE_NAME = /^(\d{13})-([0-9a-f]{16})$/;
const locks = new KeyedAsyncLock();
const WEB_ASSET_EXTENSIONS = new Set([
  '.html',
  '.htm',
  '.css',
  '.js',
  '.mjs',
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.svg',
  '.ico',
  '.avif',
  '.woff',
  '.woff2',
  '.ttf',
  '.otf',
  '.mp4',
  '.webm',
  '.mp3',
  '.ogg',
  '.wav',
]);

interface Counts {
  files: number;
  bytes: number;
  entries: number;
}
export class SnapPageTooLargeError extends Error {
  constructor(
    readonly limit: keyof CopyLimits,
    readonly counts: Readonly<Counts>,
  ) {
    super(
      `Snap page copy limit: ${limit}; files=${counts.files}, bytes=${counts.bytes}, entries=${counts.entries}`,
    );
    this.name = 'SnapPageTooLargeError';
  }
}
export interface SnapPageStagingOptions {
  readonly source?: SnapPageSource;
  readonly home?: string;
  readonly now?: () => number;
  readonly uid?: number;
  readonly limits?: Partial<CopyLimits>;
  readonly copyEntry?: (
    relativePath: string,
    copy: () => Promise<void>,
  ) => Promise<void>;
  readonly handoff?: (stagedPath: string) => Promise<void>;
}
interface SelectedFile {
  relative: string;
  info: Stats;
}
interface Scan {
  files: SelectedFile[];
  directories: Map<string, Stats>;
  counts: Counts;
}

function sameDirectory(a: Stats, b: Stats): boolean {
  return (
    b.isDirectory() &&
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.birthtimeMs === b.birthtimeMs
  );
}
function sameFile(a: Stats, b: Stats): boolean {
  return (
    b.isFile() &&
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.mtimeMs === b.mtimeMs &&
    a.ctimeMs === b.ctimeMs
  );
}
function missing(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'ENOENT'
  );
}
function checkLimit(
  limit: keyof CopyLimits,
  value: number,
  limits: CopyLimits,
  counts: Counts,
): void {
  if (value > limits[limit])
    throw new SnapPageTooLargeError(limit, { ...counts });
}
async function scanPage(
  source: Directory,
  pageName: string,
  limits: CopyLimits,
  handles: Directory[],
  stagingRootPath: string,
): Promise<Scan> {
  const result: Scan = {
    files: [],
    directories: new Map(),
    counts: { files: 0, bytes: 0, entries: 0 },
  };
  const walk = async (
    directory: Directory,
    relative: string,
    depth: number,
  ): Promise<void> => {
    await verifyDirectory(directory);
    result.directories.set(relative, directory.info);
    const entries = await opendir(descriptorPath(directory));
    for await (const entry of entries) {
      await verifyDirectory(directory);
      result.counts.entries += 1;
      checkLimit('entries', result.counts.entries, limits, result.counts);
      const name = posix.join(relative, entry.name);
      const isPage = name === pageName;
      if (
        !isPage &&
        (entry.name.startsWith('.') || entry.name === 'node_modules')
      )
        continue;
      const current = await lstat(childPath(directory, entry.name));
      if (current.isDirectory()) {
        // Retained copies must not enter the source scan before their sweep.
        if (posix.join(directory.path, entry.name) === stagingRootPath)
          continue;
        checkLimit('depth', depth + 1, limits, result.counts);
        const start = handles.length;
        try {
          const child = await openDirectory(
            posix.join(directory.path, entry.name),
            entry.name,
            handles,
            directory,
          );
          if (!sameDirectory(current, child.info))
            throw new Error('Snap page source directory changed.');
          await walk(child, name, depth + 1);
        } finally {
          await closeDirectories(handles.splice(start));
        }
      } else if (
        current.isFile() &&
        (isPage || WEB_ASSET_EXTENSIONS.has(posix.extname(name).toLowerCase()))
      ) {
        result.counts.files += 1;
        result.counts.bytes += current.size;
        checkLimit('files', result.counts.files, limits, result.counts);
        checkLimit('bytes', result.counts.bytes, limits, result.counts);
        result.files.push({ relative: name, info: current });
      }
    }
    await verifyDirectory(directory);
  };
  await walk(source, '', 0);
  if (!result.files.some((file) => file.relative === pageName))
    throw new Error('Snap page is not a regular file.');
  return result;
}

interface Directory {
  readonly handle: FileHandle;
  readonly info: Stats;
  readonly path: string;
  readonly parent?: Directory;
  readonly name: string;
}

// Linux procfs resolves the held directory descriptor, not its replaceable
// pathname. Only the descriptor link is followed; every child open is no-follow.
function childPath(directory: Directory, name: string): string {
  if (!name || name === '.' || name === '..' || name.includes('/'))
    throw new Error('Invalid snap staging child name.');
  return `/proc/self/fd/${directory.handle.fd}/${name}`;
}
function descriptorPath(directory: Directory): string {
  return `/proc/self/fd/${directory.handle.fd}`;
}
async function verifyDirectory(directory: Directory): Promise<void> {
  if (directory.parent) await verifyDirectory(directory.parent);
  const current = await lstat(
    directory.parent
      ? childPath(directory.parent, directory.name)
      : directory.path,
  );
  if (!sameDirectory(directory.info, current))
    throw new Error('Snap page staging directory changed.');
}
// Linux O_PATH, which Node does not export. A path handle needs only search
// permission on the directory; listing reopens it through procfs, which checks
// read permission there. It can't fchmod, so created directories open for read.
const O_PATH = 0o10000000;

async function openDirectory(
  path: string,
  name: string,
  handles: Directory[],
  parent?: Directory,
  access: 'search' | 'read' = 'search',
): Promise<Directory> {
  if (parent) await verifyDirectory(parent);
  const anchoredPath = parent ? childPath(parent, name) : path;
  const info = await lstat(anchoredPath);
  const handle = await open(
    anchoredPath,
    (access === 'search' ? O_PATH : constants.O_RDONLY) |
      constants.O_DIRECTORY |
      constants.O_NOFOLLOW,
  );
  try {
    if (!sameDirectory(info, await handle.stat()))
      throw new Error('Snap page staging directory changed.');
    const directory: Directory = { handle, info, parent, name, path };
    handles.push(directory);
    return directory;
  } catch (error) {
    await handle.close();
    throw error;
  }
}
async function createDirectory(
  parent: Directory,
  name: string,
  mode: number,
  handles: Directory[],
): Promise<Directory> {
  await verifyDirectory(parent);
  await mkdir(childPath(parent, name), { mode });
  const directory = await openDirectory(
    posix.join(parent.path, name),
    name,
    handles,
    parent,
    'read',
  );
  await directory.handle.chmod(mode);
  await verifyDirectory(directory);
  return directory;
}
async function closeDirectories(handles: Directory[]): Promise<void> {
  const failures: unknown[] = [];
  while (handles.length) {
    const directory = handles.pop();
    if (!directory) break;
    try {
      await directory.handle.close();
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length)
    throw new AggregateError(
      failures,
      'Failed to close snap page directories.',
    );
}
export interface SnapPageSource {
  readonly page: string;
  readonly info: Stats;
  readonly ancestors: ReadonlyArray<{
    readonly path: string;
    readonly info: Stats;
  }>;
}

export async function captureSnapPageSource(
  absolutePath: string,
): Promise<SnapPageSource> {
  const page = await realpath(absolutePath);
  const ancestors: Array<{ path: string; info: Stats }> = [];
  let path = '/';
  ancestors.push({ path, info: await lstat(path) });
  for (const name of posix.dirname(page).split('/').filter(Boolean)) {
    path = posix.join(path, name);
    ancestors.push({ path, info: await lstat(path) });
  }
  const source: SnapPageSource = { page, ancestors, info: await lstat(page) };
  await verifySnapPageSource(source);
  return source;
}

async function openSnapPageSource(
  source: SnapPageSource,
  handles: Directory[],
): Promise<Directory> {
  let directory: Directory | undefined;
  for (const ancestor of source.ancestors) {
    directory = await openDirectory(
      ancestor.path,
      posix.basename(ancestor.path),
      handles,
      directory,
    );
    if (!sameDirectory(ancestor.info, directory.info))
      throw new Error('Snap page source ancestor changed.');
  }
  if (!directory || directory.path !== posix.dirname(source.page))
    throw new Error('Invalid snap page source.');
  await verifySourcePage(source, directory);
  return directory;
}

async function verifySourcePage(
  source: SnapPageSource,
  directory: Directory,
): Promise<void> {
  await verifyDirectory(directory);
  const input = await open(
    childPath(directory, posix.basename(source.page)),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    if (!sameFile(source.info, await input.stat()))
      throw new Error('Snap page source file changed.');
    await verifyDirectory(directory);
  } finally {
    await input.close();
  }
}

export async function verifySnapPageSource(
  source: SnapPageSource,
): Promise<void> {
  const handles: Directory[] = [];
  try {
    await openSnapPageSource(source, handles);
  } finally {
    await closeDirectories(handles);
  }
}

async function stagingRoot(
  home: string,
  snapName: string,
  uid: number,
  create: boolean,
  handles: Directory[],
): Promise<Directory> {
  if (!posix.isAbsolute(home)) throw new Error('Invalid snap staging home.');
  let directory = await openDirectory('/', '', handles);
  for (const name of posix.normalize(home).split('/').filter(Boolean)) {
    directory = await openDirectory(
      posix.join(directory.path, name),
      name,
      handles,
      directory,
    );
  }
  if (directory.info.uid !== uid)
    throw new Error('Unsafe snap page staging home.');
  for (const [name, mode] of [
    ['snap', 0o700],
    [snapName, 0o755],
    ['common', 0o755],
    ['canopy-open', 0o700],
  ] as const) {
    let child: Directory;
    try {
      child = await openDirectory(
        posix.join(directory.path, name),
        name,
        handles,
        directory,
      );
    } catch (error) {
      if (!create || !missing(error)) throw error;
      child = await createDirectory(directory, name, mode, handles);
    }
    if (
      child.info.uid !== uid ||
      (name === 'canopy-open' &&
        ((await child.handle.stat()).mode & 0o777) !== 0o700)
    )
      throw new Error('Unsafe snap page staging directory.');
    directory = child;
  }
  return directory;
}
async function removeDirectory(
  directory: Directory,
  handles: Directory[],
): Promise<void> {
  await verifyDirectory(directory);
  const entries = await opendir(descriptorPath(directory));
  for await (const entry of entries) {
    await verifyDirectory(directory);
    const path = childPath(directory, entry.name);
    const info = await lstat(path);
    if (info.isDirectory()) {
      const start = handles.length;
      try {
        const child = await openDirectory(
          posix.join(directory.path, entry.name),
          entry.name,
          handles,
          directory,
        );
        if (!sameDirectory(info, child.info))
          throw new Error('Snap page cleanup directory changed.');
        await removeDirectory(child, handles);
      } finally {
        await closeDirectories(handles.splice(start));
      }
    } else if (info.isFile()) {
      await verifyDirectory(directory);
      // unlink removes only this directory entry, even if its leaf was swapped.
      await unlink(path);
    } else throw new Error('Unexpected snap page cleanup entry.');
  }
  await verifyDirectory(directory);
  if (!directory.parent) throw new Error('Cannot remove snap staging root.');
  // Unlike recursive rm, rmdir never traverses a replaced leaf.
  await rmdir(childPath(directory.parent, directory.name));
  await verifyDirectory(directory.parent);
}
async function removeStage(
  rootInfo: Stats,
  stageName: string,
  stageInfo: Stats,
  home: string,
  snapName: string,
  uid: number,
): Promise<void> {
  const handles: Directory[] = [];
  try {
    const root = await stagingRoot(home, snapName, uid, false, handles);
    if (!sameDirectory(rootInfo, root.info))
      throw new Error('Snap page cleanup root changed.');
    const stage = await openDirectory(
      posix.join(root.path, stageName),
      stageName,
      handles,
      root,
    );
    if (!sameDirectory(stageInfo, stage.info))
      throw new Error('Snap page cleanup directory changed.');
    await removeDirectory(stage, handles);
  } finally {
    await closeDirectories(handles);
  }
}
async function sweep(
  root: Directory,
  now: number,
  handles: Directory[],
): Promise<void> {
  const stages: Array<{ name: string; stamp: number; info: Stats }> = [];
  await verifyDirectory(root);
  const directory = await opendir(descriptorPath(root));
  for await (const entry of directory) {
    const match = STAGE_NAME.exec(entry.name);
    if (!match) continue;
    const info = await lstat(childPath(root, entry.name));
    if (info.isDirectory())
      stages.push({ name: entry.name, stamp: Number(match[1]), info });
  }
  stages.sort((a, b) => a.stamp - b.stamp || a.name.localeCompare(b.name));
  let remaining = stages.length;
  for (const entry of stages) {
    if (now - entry.stamp < LIFETIME_MS && remaining < 20) continue;
    const start = handles.length;
    try {
      const stage = await openDirectory(
        posix.join(root.path, entry.name),
        entry.name,
        handles,
        root,
      );
      if (!sameDirectory(entry.info, stage.info))
        throw new Error('Snap page sweep directory changed.');
      await removeDirectory(stage, handles);
      remaining -= 1;
    } catch (error) {
      logMainProcessError('Failed to sweep a staged snap browser page', error);
    } finally {
      await closeDirectories(handles.splice(start));
    }
  }
  await verifyDirectory(root);
  if (remaining >= 20)
    throw new Error('Snap page staging limit reached after cleanup.');
}

async function copySelected(
  source: Directory,
  destination: Directory,
  scan: Scan,
  limits: CopyLimits,
  options: SnapPageStagingOptions,
  handles: Directory[],
): Promise<void> {
  let bytes = 0;
  const files = new Map<string, SelectedFile[]>();
  for (const file of scan.files) {
    const parent = posix.dirname(file.relative);
    const siblings = files.get(parent) ?? [];
    siblings.push(file);
    files.set(parent, siblings);
  }
  const children = new Map<string, string[]>();
  for (const relative of scan.directories.keys()) {
    if (!relative) continue;
    const parent = posix.dirname(relative);
    const siblings = children.get(parent) ?? [];
    siblings.push(relative);
    children.set(parent, siblings);
  }
  const walk = async (
    inputDirectory: Directory,
    outputDirectory: Directory,
    relative: string,
  ): Promise<void> => {
    for (const file of files.get(relative || '.') ?? []) {
      const copy = async (): Promise<void> => {
        await verifyDirectory(inputDirectory);
        const path = childPath(inputDirectory, posix.basename(file.relative));
        const current = await lstat(path);
        checkLimit(
          'bytes',
          scan.counts.bytes + current.size - file.info.size,
          limits,
          {
            ...scan.counts,
            bytes: scan.counts.bytes + current.size - file.info.size,
          },
        );
        if (!sameFile(file.info, current))
          throw new Error('Snap page source file changed.');
        const input = await open(
          path,
          constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
        );
        try {
          const opened = await input.stat();
          checkLimit('bytes', bytes + opened.size, limits, {
            ...scan.counts,
            bytes: bytes + opened.size,
          });
          if (!sameFile(file.info, opened))
            throw new Error('Snap page source file changed.');
          await verifyDirectory(outputDirectory);
          const output = await open(
            childPath(outputDirectory, posix.basename(file.relative)),
            constants.O_WRONLY |
              constants.O_CREAT |
              constants.O_EXCL |
              constants.O_NOFOLLOW,
            0o600,
          );
          try {
            await output.chmod(0o600);
            const buffer = Buffer.alloc(64 * 1024);
            while (true) {
              const { bytesRead } = await input.read(
                buffer,
                0,
                buffer.length,
                null,
              );
              if (!bytesRead) break;
              checkLimit('bytes', bytes + bytesRead, limits, {
                ...scan.counts,
                bytes: bytes + bytesRead,
              });
              let offset = 0;
              while (offset < bytesRead) {
                const written = await output.write(
                  buffer,
                  offset,
                  bytesRead - offset,
                  null,
                );
                if (written.bytesWritten === 0)
                  throw new Error('Snap page copy made no progress.');
                offset += written.bytesWritten;
              }
              bytes += bytesRead;
            }
            if (
              !sameFile(opened, await input.stat()) ||
              !sameFile(opened, await lstat(path))
            )
              throw new Error('Snap page source file changed during copy.');
            await verifyDirectory(inputDirectory);
          } finally {
            await output.close();
          }
        } finally {
          await input.close();
        }
      };
      if (options.copyEntry) {
        let copied = false;
        await options.copyEntry(file.relative, async (): Promise<void> => {
          if (copied) throw new Error('Snap page copy repeated.');
          copied = true;
          await copy();
        });
        if (!copied) throw new Error('Snap page copy was skipped.');
      } else await copy();
    }
    for (const childRelative of children.get(relative || '.') ?? []) {
      const start = handles.length;
      try {
        const name = posix.basename(childRelative);
        const inputChild = await openDirectory(
          posix.join(inputDirectory.path, name),
          name,
          handles,
          inputDirectory,
        );
        const expected = scan.directories.get(childRelative);
        if (!expected || !sameDirectory(expected, inputChild.info))
          throw new Error('Snap page source directory changed.');
        const outputChild = await createDirectory(
          outputDirectory,
          name,
          0o700,
          handles,
        );
        await walk(inputChild, outputChild, childRelative);
      } finally {
        await closeDirectories(handles.splice(start));
      }
    }
    await verifyDirectory(inputDirectory);
    await verifyDirectory(outputDirectory);
  };
  await walk(source, destination, '');
}

export async function stageSnapBrowserPage(
  snapName: string,
  absolutePath: string,
  options: SnapPageStagingOptions = {},
): Promise<string> {
  if (
    !/^[a-z0-9](?:-?[a-z0-9])*$/.test(snapName) ||
    snapName.length > 40 ||
    !posix.isAbsolute(absolutePath)
  )
    throw new Error('Invalid snap page request.');
  const home = options.home ?? homedir();
  const uid = options.uid ?? process.getuid?.();
  if (uid === undefined)
    throw new Error('Snap page staging needs a Unix user.');
  const now = options.now ?? Date.now;
  const limits = { ...LIMITS, ...options.limits };
  const binding =
    options.source ??
    (await captureSnapPageSource(posix.normalize(absolutePath)));
  const page = binding.page;
  const rootPath = posix.join(home, 'snap', snapName, 'common/canopy-open');
  return locks.run(rootPath, async (): Promise<string> => {
    const sourceHandles: Directory[] = [];
    try {
      const source = await openSnapPageSource(binding, sourceHandles);
      // Scanning does not write, including when an oversized page is refused.
      const scan = await scanPage(
        source,
        posix.basename(page),
        limits,
        sourceHandles,
        rootPath,
      );
      await verifySourcePage(binding, source);
      const handles: Directory[] = [];
      try {
        const root = await stagingRoot(home, snapName, uid, true, handles);
        await sweep(root, now(), handles);
        const stamp = now();
        const stageName = `${stamp}-${randomBytes(8).toString('hex')}`;
        const stage = await createDirectory(root, stageName, 0o700, handles);
        const cleanup = async (): Promise<void> => {
          try {
            await removeStage(
              root.info,
              stageName,
              stage.info,
              home,
              snapName,
              uid,
            );
          } catch (error) {
            logMainProcessError(
              'Failed to remove a staged snap browser page',
              error,
            );
          }
        };
        try {
          await copySelected(source, stage, scan, limits, options, handles);
          await verifySourcePage(binding, source);
          await verifyDirectory(stage);
          const stagedPath = posix.join(stage.path, posix.basename(page));
          await options.handoff?.(stagedPath);
          const timer = setTimeout(
            () => {
              void locks.run(rootPath, cleanup);
            },
            Math.max(0, LIFETIME_MS - (now() - stamp)),
          );
          timer.unref();
          return stagedPath;
        } catch (error) {
          await closeDirectories(handles);
          await closeDirectories(sourceHandles);
          await cleanup();
          throw error;
        }
      } finally {
        await closeDirectories(handles);
      }
    } finally {
      await closeDirectories(sourceHandles);
    }
  });
}
