import {
  close as nodeCloseDescriptor,
  constants,
  createReadStream as nodeCreateReadStream,
  open as nodeOpenDescriptor,
  read as nodeReadDescriptor,
  type Dirent,
  type Stats,
} from 'node:fs';
import type * as NodeFs from 'node:fs';
import {
  copyFile as nodeCopyFile,
  lstat as nodeLstat,
  mkdir as nodeMkdir,
  mkdtemp as nodeMkdtemp,
  open as nodeOpen,
  opendir as nodeOpendir,
  readFile as nodeReadFile,
  readdir as nodeReaddir,
  realpath as nodeRealpath,
  rename as nodeRename,
  rm as nodeRm,
  rmdir as nodeRmdir,
  stat as nodeStat,
  unlink as nodeUnlink,
  writeFile as nodeWriteFile,
} from 'node:fs/promises';
import type * as NodeFsPromises from 'node:fs/promises';
import {
  dirname,
  isAbsolute,
  join,
  parse,
  relative,
  resolve,
  sep,
} from 'node:path';
import { ChatScopePathEscapeError } from '../host/workspace/chat-scope-paths';

const STORAGE_SEGMENTS: ReadonlySet<string> = new Set([
  'chat-storage-v2',
  'chat-storage-manifests',
]);
const MAX_CAUSE_DEPTH = 8;
const NO_FOLLOW = constants.O_NOFOLLOW ?? 0;

const TRANSIENT_CONFINEMENT_FS_ERROR_CODES = new Set([
  'EACCES',
  'EAGAIN',
  'EBUSY',
  'EIO',
  'EMFILE',
  'ENFILE',
  'EPERM',
]);

export class DerivedChatStorageConfinementTransientError extends Error {
  readonly code: string | undefined;
  readonly #fsCause: unknown;
  constructor(cause: unknown) {
    super(
      'Transient filesystem error while verifying chat storage confinement.',
    );
    this.name = 'DerivedChatStorageConfinementTransientError';
    this.code = transientCodeOf(cause);
    this.#fsCause = cause;
  }
  get fsCause(): unknown {
    return this.#fsCause;
  }
}

export function errorCodeOf(error: unknown): unknown {
  return typeof error === 'object' && error !== null
    ? Reflect.get(error, 'code')
    : undefined;
}

function transientCodeOf(error: unknown): string | undefined {
  const code = errorCodeOf(error);
  return typeof code === 'string' &&
    TRANSIENT_CONFINEMENT_FS_ERROR_CODES.has(code)
    ? code
    : undefined;
}

export function isTransientConfinementFsError(error: unknown): boolean {
  return transientCodeOf(error) !== undefined;
}

export function confinementErrorIn(
  error: unknown,
):
  | ChatScopePathEscapeError
  | DerivedChatStorageConfinementTransientError
  | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH; depth += 1) {
    if (
      current instanceof ChatScopePathEscapeError ||
      current instanceof DerivedChatStorageConfinementTransientError
    )
      return current;
    if (!(current instanceof Error)) return undefined;
    current = Reflect.get(current, 'cause');
  }
  return undefined;
}

export function isConfinementError(error: unknown): boolean {
  return confinementErrorIn(error) !== undefined;
}

export function rethrowConfinementError(error: unknown): void {
  if (isConfinementError(error)) throw error;
}

export function isStrictlyInside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return !(
    rel === '' ||
    rel === '.' ||
    rel === '..' ||
    rel.startsWith(`..${sep}`) ||
    rel.startsWith('../') ||
    rel.startsWith('..\\') ||
    isAbsolute(rel)
  );
}

async function resolveRealPathConfined(
  entryPath: string,
  realScopeRoot: string,
): Promise<'ok' | 'vanished'> {
  let resolved: string;
  try {
    resolved = await nodeRealpath(entryPath);
  } catch (error) {
    if (errorCodeOf(error) === 'ENOENT') {
      try {
        const rechecked = await nodeLstat(entryPath);
        if (rechecked.isSymbolicLink()) throw new ChatScopePathEscapeError();
      } catch (recheckError) {
        if (errorCodeOf(recheckError) === 'ENOENT') return 'vanished';
        if (recheckError instanceof ChatScopePathEscapeError)
          throw recheckError;
        if (isTransientConfinementFsError(recheckError)) {
          throw new DerivedChatStorageConfinementTransientError(recheckError);
        }
        throw new ChatScopePathEscapeError();
      }
      return 'vanished';
    }
    if (isTransientConfinementFsError(error)) {
      throw new DerivedChatStorageConfinementTransientError(error);
    }
    throw new ChatScopePathEscapeError();
  }
  if (!isStrictlyInside(realScopeRoot, resolved)) {
    throw new ChatScopePathEscapeError();
  }
  return 'ok';
}

export async function assertNoSymlinkChain(
  baseDir: string,
  segments: readonly string[],
  finalKind: 'directory' | 'file',
  realScopeRoot: string,
): Promise<boolean> {
  let current = baseDir;
  for (let index = 0; index < segments.length; index += 1) {
    current = join(current, segments[index]);
    let stats: Awaited<ReturnType<typeof nodeLstat>>;
    try {
      stats = await nodeLstat(current);
    } catch (error) {
      if (errorCodeOf(error) === 'ENOENT') return false;
      if (isTransientConfinementFsError(error)) {
        throw new DerivedChatStorageConfinementTransientError(error);
      }
      throw new ChatScopePathEscapeError();
    }
    const expectDir = index < segments.length - 1 || finalKind === 'directory';
    if (
      stats.isSymbolicLink() ||
      (expectDir ? !stats.isDirectory() : !stats.isFile())
    ) {
      throw new ChatScopePathEscapeError();
    }
    const status = await resolveRealPathConfined(current, realScopeRoot);
    if (status === 'vanished') return false;
  }
  return true;
}

function storageRootOf(path: string): string | undefined {
  const segments = path.split(sep);
  const index = segments.findIndex((segment) => STORAGE_SEGMENTS.has(segment));
  return index < 1
    ? undefined
    : resolve(`${segments.slice(0, index).join(sep)}${sep}`);
}

function assertLexicallyPlain(path: unknown): asserts path is string {
  if (
    typeof path !== 'string' ||
    path.includes('\0') ||
    !isAbsolute(path) ||
    path.split(sep === '\\' ? /[/\\]/ : sep).includes('..')
  )
    throw new ChatScopePathEscapeError();
}

function componentsBelowRoot(
  path: unknown,
  root: string | undefined,
): string[] {
  assertLexicallyPlain(path);
  const target = resolve(path);
  const base = root ?? storageRootOf(target);
  if (base === undefined || !isStrictlyInside(base, target))
    throw new ChatScopePathEscapeError();
  const components: string[] = [];
  let current = base;
  for (const segment of relative(base, target).split(sep)) {
    current = join(current, segment);
    components.push(current);
  }
  return components;
}

function refuseCheckFailure(error: unknown): void {
  const code = errorCodeOf(error);
  if (code === 'ENOENT' || code === 'ENOTDIR') return;
  if (isTransientConfinementFsError(error))
    throw new DerivedChatStorageConfinementTransientError(error);
  throw new ChatScopePathEscapeError();
}

type ComponentLookup =
  | { readonly stats: Stats }
  | { readonly failure: unknown };

function lookUpComponent(path: string): Promise<ComponentLookup> {
  return nodeLstat(path).then(
    (stats) => ({ stats }),
    (failure: unknown) => ({ failure }),
  );
}

async function componentsExist(
  components: readonly string[],
): Promise<boolean> {
  for (const found of await Promise.all(components.map(lookUpComponent))) {
    if ('failure' in found) {
      refuseCheckFailure(found.failure);
      return false;
    }
    if (found.stats.isSymbolicLink()) throw new ChatScopePathEscapeError();
  }
  return true;
}

const MAX_FOLDER_DEPTH = 32;

export async function assertFolderHoldsNoLinks(
  folder: string,
  remainingDepth = MAX_FOLDER_DEPTH,
): Promise<void> {
  if (remainingDepth < 0) throw new ChatScopePathEscapeError();
  if (!(await componentsExist(componentsBelowRoot(folder, dirname(folder)))))
    return;
  let entries: Dirent[];
  try {
    entries = await nodeReaddir(folder, { withFileTypes: true });
  } catch (error) {
    refuseCheckFailure(error);
    return;
  }
  for (const entry of entries)
    if (entry.isDirectory())
      await assertFolderHoldsNoLinks(
        join(folder, entry.name),
        remainingDepth - 1,
      );
    else if (!entry.isFile()) throw new ChatScopePathEscapeError();
}

const OPEN_FLAGS: ReadonlyMap<unknown, number> = new Map([
  ['r', constants.O_RDONLY],
  ['r+', constants.O_RDWR],
  ['w', constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC],
  ['w+', constants.O_RDWR | constants.O_CREAT | constants.O_TRUNC],
  [
    'wx',
    constants.O_WRONLY |
      constants.O_CREAT |
      constants.O_TRUNC |
      constants.O_EXCL,
  ],
  [
    'wx+',
    constants.O_RDWR | constants.O_CREAT | constants.O_TRUNC | constants.O_EXCL,
  ],
  ['a', constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND],
  ['a+', constants.O_RDWR | constants.O_CREAT | constants.O_APPEND],
  [
    'ax',
    constants.O_WRONLY |
      constants.O_CREAT |
      constants.O_APPEND |
      constants.O_EXCL,
  ],
  [
    'ax+',
    constants.O_RDWR |
      constants.O_CREAT |
      constants.O_APPEND |
      constants.O_EXCL,
  ],
]);

function withoutFollowing(flags: unknown, fallback: string): number {
  const requested = flags ?? fallback;
  const known =
    typeof requested === 'number' ? requested : OPEN_FLAGS.get(requested);
  if (known === undefined)
    throw new TypeError('Unsupported open flag for chat storage');
  return known | NO_FOLLOW;
}

function withFileFlag(options: unknown, fallback: string): object {
  if (typeof options === 'string')
    return { encoding: options, flag: withoutFollowing(undefined, fallback) };
  if (typeof options !== 'object' || options === null)
    return { flag: withoutFollowing(undefined, fallback) };
  return {
    ...options,
    flag: withoutFollowing(Reflect.get(options, 'flag'), fallback),
  };
}

function replaceArgument(
  index: number,
  replacement: (value: unknown) => unknown,
): (args: readonly unknown[]) => unknown[] {
  return (args) => {
    const next = [...args];
    next[index] = replacement(args[index]);
    return next;
  };
}

async function refuseChangedPath(
  error: unknown,
  checks: ReadonlyArray<readonly string[]>,
  everyPathExisted: boolean,
): Promise<void> {
  const code = errorCodeOf(error);
  if (code === 'ELOOP') throw new ChatScopePathEscapeError();
  if (code === 'ENOENT' && everyPathExisted)
    for (const components of checks) await componentsExist(components);
}

function confined<F extends (...args: never[]) => Promise<unknown>>(
  live: () => F,
  root: string | undefined,
  pathCount: 1 | 2 = 1,
  prepare: (args: readonly unknown[]) => readonly unknown[] = (args) => args,
): F {
  return new Proxy(live(), {
    apply: async (_target, _self, args: unknown[]): Promise<unknown> => {
      const checks = Array.from({ length: pathCount }, (_, index) =>
        componentsBelowRoot(args[index], root),
      );
      let everyPathExisted = true;
      for (const components of checks)
        if (!(await componentsExist(components))) everyPathExisted = false;
      const prepared = prepare(args);
      try {
        const result: unknown = await Reflect.apply(
          live(),
          undefined,
          prepared,
        );
        return result;
      } catch (error) {
        await refuseChangedPath(error, checks, everyPathExisted);
        throw error;
      }
    },
  });
}

function openDescriptor(path: string): Promise<number> {
  return new Promise((resolveOpen, rejectOpen) => {
    nodeOpenDescriptor(path, constants.O_RDONLY | NO_FOLLOW, (error, fd) => {
      if (error) rejectOpen(error);
      else resolveOpen(fd);
    });
  });
}

async function openConfinedDescriptor(
  path: unknown,
  root: string | undefined,
): Promise<number> {
  assertLexicallyPlain(path);
  const components = componentsBelowRoot(path, root);
  const existed = await componentsExist(components);
  try {
    return await openDescriptor(path);
  } catch (error) {
    await refuseChangedPath(error, [components], existed);
    throw error;
  }
}

function confinedReadStream(
  root: string | undefined,
): typeof NodeFs.createReadStream {
  const files = {
    open: (
      path: unknown,
      _flags: unknown,
      _mode: unknown,
      done: (error: unknown, fd?: number) => void,
    ): void => {
      openConfinedDescriptor(path, root).then((fd) => done(null, fd), done);
    },
    read: nodeReadDescriptor,
    close: nodeCloseDescriptor,
  };
  return new Proxy(nodeCreateReadStream, {
    apply: (_target, _self, [path, options]: unknown[]): unknown =>
      Reflect.apply(nodeCreateReadStream, undefined, [
        path,
        {
          ...(typeof options === 'string' ? { encoding: options } : {}),
          ...(typeof options === 'object' ? options : {}),
          fs: files,
        },
      ]),
  });
}

async function truncateWithoutFollowing(
  path: string,
  length = 0,
): Promise<void> {
  const handle = await nodeOpen(path, constants.O_RDWR | NO_FOLLOW);
  try {
    await handle.truncate(length);
  } finally {
    await handle.close();
  }
}

export interface ConfinedFs extends Pick<
  typeof NodeFsPromises,
  | 'copyFile'
  | 'lstat'
  | 'mkdir'
  | 'mkdtemp'
  | 'open'
  | 'opendir'
  | 'readFile'
  | 'readdir'
  | 'rename'
  | 'rm'
  | 'rmdir'
  | 'stat'
  | 'unlink'
  | 'writeFile'
> {
  readonly createReadStream: typeof NodeFs.createReadStream;
  readonly truncate: (path: string, length?: number) => Promise<void>;
}

function createConfinedFs(root: string | undefined): ConfinedFs {
  return {
    copyFile: confined(() => nodeCopyFile, root, 2),
    createReadStream: confinedReadStream(root),
    lstat: confined(() => nodeLstat, root),
    mkdir: confined(() => nodeMkdir, root),
    mkdtemp: confined(() => nodeMkdtemp, root),
    open: confined(
      () => nodeOpen,
      root,
      1,
      replaceArgument(1, (flags) => withoutFollowing(flags, 'r')),
    ),
    opendir: confined(() => nodeOpendir, root),
    readFile: confined(
      () => nodeReadFile,
      root,
      1,
      replaceArgument(1, (options) => withFileFlag(options, 'r')),
    ),
    readdir: confined(() => nodeReaddir, root),
    rename: confined(() => nodeRename, root, 2),
    rm: confined(() => nodeRm, root),
    rmdir: confined(() => nodeRmdir, root),
    stat: confined(() => nodeStat, root),
    truncate: confined(() => truncateWithoutFollowing, root),
    unlink: confined(() => nodeUnlink, root),
    writeFile: confined(
      () => nodeWriteFile,
      root,
      1,
      replaceArgument(2, (options) => withFileFlag(options, 'w')),
    ),
  };
}

export function confinedFsAt(root: string): ConfinedFs {
  assertLexicallyPlain(root);
  return createConfinedFs(resolve(root));
}

export function confinedFsFor(storageDirectory: string): ConfinedFs {
  assertLexicallyPlain(storageDirectory);
  const directory = resolve(storageDirectory);
  if (directory === parse(directory).root) throw new ChatScopePathEscapeError();
  return createConfinedFs(storageRootOf(directory) ?? dirname(directory));
}

export async function assertPathConfined(
  path: string,
  root?: string,
): Promise<boolean> {
  if (root !== undefined) assertLexicallyPlain(root);
  return componentsExist(
    componentsBelowRoot(path, root === undefined ? undefined : resolve(root)),
  );
}

export const {
  copyFile,
  createReadStream,
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
} = createConfinedFs(undefined);
