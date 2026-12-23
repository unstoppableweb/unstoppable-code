import { constants as bufferConstants } from 'node:buffer';
import { createHash, randomUUID } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import {
  copyFile,
  link,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readlink,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  unlink,
  type FileHandle,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, sep, win32 } from 'node:path';
import { ORCHESTRATOR_LABEL } from '@canopy/protocol';
import { APP_ADVISOR_PROJECT_ID } from '@canopy/protocol/chat-targets';
import { fsyncDirectory } from '../chat/storage/directory-sync';
import { renameReplacing } from '../rename-replacing';
import { createSerialQueue } from '../w5/file-store';
import {
  createRelativeAliasExclusive,
  EDITABLE_INSTRUCTION_ALIAS_RULES,
  InstructionCounterpartCopyError,
  instructionFileErrorCode,
  resolveProjectInstructionFile,
  UnsupportedInstructionLayoutError,
} from '../workspace/instruction-files';

export type AppAdvisorInstructionFileName = 'AGENTS.md' | 'CLAUDE.md';

const NAMES: readonly AppAdvisorInstructionFileName[] = [
  'AGENTS.md',
  'CLAUDE.md',
];

const NOFOLLOW = constants.O_NOFOLLOW ?? 0;
const NONBLOCK = constants.O_NONBLOCK ?? 0;

export class AppAdvisorInstructionsChangedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AppAdvisorInstructionsChangedError';
  }
}

export function defaultAppAdvisorClaudeMdContent(
  projectConfigDirName: string,
): string {
  return [
    `This project is the home for ${ORCHESTRATOR_LABEL} conversations.`,
    "Generated outputs (files you create) go directly in this folder's root unless the user names a different location.",
    `Durable notes, reusable prompt snippets, and user-provided attachments live under ${projectConfigDirName}/notes, ${projectConfigDirName}/prompts, and ${projectConfigDirName}/attachments.`,
    'Archived chat history lives outside this folder and is not browsable here.',
  ].join(' ');
}

export interface AppAdvisorInstructionLoadResult {
  readonly content: string;
  readonly revision: string;
}

export interface AppAdvisorInstructionSaveRequest {
  readonly content: string;
  readonly revision: string;
}

export interface AppAdvisorInstructionsStoreOptions {
  /** Canonical daemon data root. */
  readonly dataRoot: string;
  /** Primary brand project config dir name (e.g. `.canopy`). */
  readonly projectConfigDirName: string;
  /** Host platform supplied by `PlatformServices.os`; defaults to `'linux'`. */
  readonly platform?: NodeJS.Platform;
  /** Directory flush callback; defaults to platform `syncDirectory`. */
  readonly syncDirectory?: (directoryPath: string) => Promise<void>;
  /** Best-effort warning sink for non-fatal directory flush failures. */
  readonly warn?: (message: string, error?: unknown) => void;
  /** Test seam invoked after re-observation, immediately before the first save write. */
  readonly beforeFirstWrite?: () => Promise<void> | void;
  /**
   * Optional test-only seam invoked right after persisting the copy-save
   * receipt (`instruction-save.json`) and before writing `AGENTS.md`.
   */
  readonly beforeMirrorWrite?: () => Promise<void> | void;
}

export interface AppAdvisorInstructionsStore {
  readonly homeDir: string;
  readonly instructionSavePath: string;
  scaffold(checkNotEnded?: () => void): Promise<void>;
  load(checkNotEnded?: () => void): Promise<AppAdvisorInstructionLoadResult>;
  save(
    request: AppAdvisorInstructionSaveRequest,
    checkNotEnded?: () => void,
  ): Promise<string>;
}

type Entry = { stats: Stats; bytes?: Buffer; link?: string };
type Observation = {
  rootStat: Stats | undefined;
  response: {
    content: string;
    fileName: AppAdvisorInstructionFileName;
    layout: 'alias' | 'mirrors' | 'divergent' | 'create-counterpart';
    revision: string;
  };
  entries: Record<AppAdvisorInstructionFileName, Entry | undefined>;
};

type WriteProgress = {
  before: Buffer;
  offset: number;
  truncated: boolean;
  revision?: string;
};

type InstructionCounterpartCreation =
  | { method: 'copy' }
  | { method: 'symlink' | 'hard-link'; stats: Stats };

function identity(stats: Stats): string {
  return [
    stats.dev,
    stats.ino,
    stats.nlink,
    stats.mode,
    stats.size,
    stats.mtimeMs,
    stats.ctimeMs,
  ].join(':');
}

function sameInode(first: Stats, second: Stats): boolean {
  return first.dev === second.dev && first.ino === second.ino;
}

async function optionalLstat(path: string): Promise<Stats | undefined> {
  try {
    return await lstat(path);
  } catch (error) {
    if (instructionFileErrorCode(error) === 'ENOENT') return undefined;
    throw error;
  }
}

/**
 * Verifies Canopy-owned container directories beneath `dataRoot` are not
 * symbolic links (never inspects ancestors above `dataRoot`, such as `/var`
 * -> `/private/var` on macOS).
 */
export async function assertAppAdvisorDirsLinkFree(
  paths: readonly string[],
): Promise<void> {
  for (const dirPath of paths) {
    const entry = await optionalLstat(dirPath);
    if (!entry) continue;
    if (entry.isSymbolicLink() || !entry.isDirectory()) {
      throw new UnsupportedInstructionLayoutError(
        'The instructions folder must be a real directory.',
      );
    }
  }
}

export async function writeFileAtomicallyDurably(
  targetPath: string,
  content: string | Uint8Array,
  options: {
    readonly mode: number;
    readonly platform: NodeJS.Platform;
    readonly tempPrefix: string;
    readonly syncDirectory?: (directoryPath: string) => Promise<void>;
    readonly warn?: (message: string, error?: unknown) => void;
    /** Runs before each rename attempt, with the staged file's path. */
    readonly beforeRename?: (stagedPath: string) => void | Promise<void>;
  },
): Promise<void> {
  const parent = dirname(targetPath);
  await mkdir(parent, { recursive: true });
  const tempPath = join(parent, `${options.tempPrefix}${randomUUID()}.tmp`);
  let renamed = false;
  try {
    const handle = await open(
      tempPath,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
      options.mode,
    );
    try {
      await handle.writeFile(content);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await renameReplacing(tempPath, targetPath, {
      platform: options.platform,
      rename: async (from, to) => {
        await options.beforeRename?.(from);
        await rename(from, to);
      },
    });
    renamed = true;
  } finally {
    if (!renamed) {
      await rm(tempPath, { force: true }).catch(() => undefined);
    }
  }
  try {
    if (options.syncDirectory) {
      await options.syncDirectory(parent);
    } else {
      await fsyncDirectory(parent);
    }
  } catch (error) {
    options.warn?.(
      '[storage] Store file installed, but its folder flush failed',
      error,
    );
  }
}

function assertManagedInstructionLinks(
  agents: Stats | undefined,
  claude: Stats | undefined,
): void {
  const limit =
    agents?.isFile() && claude?.isFile() && sameInode(agents, claude) ? 2 : 1;
  if (
    (agents?.isFile() && agents.nlink > limit) ||
    (claude?.isFile() && claude.nlink > limit)
  ) {
    throw new UnsupportedInstructionLayoutError(
      'An instruction file has a hard link outside the instructions pair.',
    );
  }
}

/** Windows must inspect link components before any lookup that follows them. */
async function inspectWindowsInstructionTarget(
  root: string,
  linkTarget: string,
): Promise<{ path: string; stats: Stats | undefined }> {
  const refuse = (): never => {
    throw new UnsupportedInstructionLayoutError(
      `The instruction link must stay within the ${ORCHESTRATOR_LABEL} home.`,
    );
  };
  const target = linkTarget.replace(/\//g, '\\');
  const home = root.replace(/\//g, '\\').replace(/\\+$/, '');
  let relativeTarget = target;
  if (win32.isAbsolute(target)) {
    if (target.startsWith('\\\\')) refuse();
    const targetHome = target.slice(0, home.length);
    const suffix = target.slice(home.length);
    if (targetHome.toLowerCase() !== home.toLowerCase()) refuse();
    if (!suffix) relativeTarget = '.';
    else if (suffix.startsWith('\\')) relativeTarget = suffix.slice(1);
    else refuse();

    let canonical = root;
    let alternate = targetHome;
    while (targetHome !== home && dirname(canonical) !== canonical) {
      const parent = dirname(canonical);
      const alternateName = win32.basename(alternate);
      if (alternateName !== basename(canonical)) {
        const differentlyCased = await lstat(join(parent, alternateName), {
          bigint: true,
        });
        const expected = await lstat(canonical, { bigint: true });
        if (
          differentlyCased.dev !== expected.dev ||
          differentlyCased.ino !== expected.ino
        ) {
          refuse();
        }
      }
      canonical = parent;
      alternate = win32.dirname(alternate);
    }
  }
  const segments = relativeTarget.split('\\').filter(Boolean);
  let path = root;
  for (const [index, segment] of segments.entries()) {
    if (segment === '.') continue;
    if (segment === '..') {
      if (path === root) refuse();
      path = dirname(path);
      continue;
    }
    if (segment.includes(':') || /[. ]$/.test(segment)) refuse();
    path = join(path, segment);
    if (index < segments.length - 1) {
      const directory = await lstat(path);
      if (!directory.isDirectory() || directory.isSymbolicLink()) refuse();
    }
  }
  const stats = await optionalLstat(path);
  if (stats?.isSymbolicLink()) refuse();
  return { path, stats };
}

async function managedAliasReachesCounterpart(
  path: string,
  counterpart: string,
  target: Entry | undefined,
  linkTarget: string,
  platform: NodeJS.Platform,
): Promise<boolean> {
  const name = basename(counterpart);
  const windows = platform === 'win32';
  const targetName = windows
    ? win32.basename(linkTarget)
    : basename(linkTarget);
  if (!linkTarget.endsWith(targetName)) return false;
  const root = dirname(path);
  const rawTarget = isAbsolute(linkTarget)
    ? linkTarget
    : `${root}${sep}${linkTarget}`;
  try {
    if (windows) {
      const inspected = await inspectWindowsInstructionTarget(root, linkTarget);
      if (dirname(inspected.path) !== root) return false;
      if (!target) return inspected.path === counterpart && !inspected.stats;
      return Boolean(
        targetName.toLowerCase() === name.toLowerCase() &&
        inspected.stats?.isFile() &&
        sameInode(inspected.stats, target.stats),
      );
    }
    if (targetName !== name) {
      if (!target || targetName.toLowerCase() !== name.toLowerCase()) {
        return false;
      }
      const direct = await lstat(rawTarget);
      return (
        direct.isFile() &&
        sameInode(direct, target.stats) &&
        sameInode(await stat(dirname(rawTarget)), await stat(root)) &&
        sameInode(await stat(path), target.stats)
      );
    }
    if (target) {
      return (
        sameInode(await stat(path), target.stats) &&
        (await realpath(path)) === (await realpath(counterpart))
      );
    }
    return (await realpath(dirname(rawTarget))) === (await realpath(root));
  } catch (error) {
    if (
      ['ENOENT', 'ENOTDIR', 'ELOOP'].includes(
        instructionFileErrorCode(error) ?? '',
      )
    ) {
      return false;
    }
    throw error;
  }
}

async function physicalTargetIsInHome(
  root: string,
  target: string,
): Promise<boolean> {
  const home = await stat(root, { bigint: true });
  let directory = target;
  while (true) {
    const ancestor = await stat(directory, { bigint: true });
    if (ancestor.dev === home.dev && ancestor.ino === home.ino) return true;
    const parent = dirname(directory);
    if (parent === directory) return false;
    directory = parent;
  }
}

async function openObservedFile(
  root: string,
  name: AppAdvisorInstructionFileName,
  entry: Entry | undefined,
): Promise<FileHandle> {
  const flags =
    constants.O_RDWR |
    NOFOLLOW |
    (entry ? 0 : constants.O_CREAT | constants.O_EXCL);
  let file: FileHandle;
  try {
    file = await open(join(root, name), flags, 0o666);
  } catch (error) {
    if (
      ['EEXIST', 'ELOOP', 'ENOENT'].includes(
        instructionFileErrorCode(error) ?? '',
      )
    ) {
      throw new AppAdvisorInstructionsChangedError(
        'The instruction file changed. Reload the folder before saving.',
      );
    }
    throw error;
  }
  try {
    if (entry && identity(await file.stat()) !== identity(entry.stats)) {
      throw new AppAdvisorInstructionsChangedError(
        'The instruction file changed. Reload the folder before saving.',
      );
    }
    return file;
  } catch (error) {
    await file.close();
    throw error;
  }
}

async function matchesInstructionBytes(
  file: FileHandle,
  expected: Buffer,
): Promise<boolean> {
  const observed = await file.stat();
  if (observed.size !== expected.length) return false;
  const buffer = Buffer.alloc(Math.min(expected.length, 64 * 1024));
  let position = 0;
  while (position < expected.length) {
    const { bytesRead } = await file.read(
      buffer,
      0,
      Math.min(buffer.length, expected.length - position),
      position,
    );
    if (
      bytesRead === 0 ||
      !buffer
        .subarray(0, bytesRead)
        .equals(expected.subarray(position, position + bytesRead))
    ) {
      return false;
    }
    position += bytesRead;
  }
  return identity(await file.stat()) === identity(observed);
}

async function writeInstructionBytes(
  file: FileHandle,
  bytes: Buffer,
  mode?: WriteProgress | 'replace',
): Promise<void> {
  const progress = typeof mode === 'object' ? mode : undefined;
  let offset = 0;
  while (offset < bytes.length) {
    const result = await file.write(
      bytes,
      offset,
      bytes.length - offset,
      offset,
    );
    if (result.bytesWritten === 0) {
      throw new Error('The instruction file could not be written.');
    }
    offset += result.bytesWritten;
    if (progress) {
      progress.offset = offset;
      delete progress.revision;
      progress.revision = identity(await file.stat());
    }
  }
  if (progress) {
    const previousTail = progress.before.subarray(bytes.length);
    if (previousTail.length) {
      const expected = Buffer.concat([bytes, previousTail]);
      if (!(await matchesInstructionBytes(file, expected))) {
        throw new AppAdvisorInstructionsChangedError(
          'The instructions changed during the save. Reload the folder.',
        );
      }
      await file.truncate(bytes.length);
    }
  } else if (mode === 'replace') {
    await file.truncate(bytes.length);
  }
  if (progress) {
    progress.truncated = true;
    delete progress.revision;
    progress.revision = identity(await file.stat());
  }
  await file.sync();
}

async function restoreInstructionBytes(
  file: FileHandle,
  before: Buffer,
  after: Buffer,
  progress: WriteProgress,
): Promise<string | undefined> {
  if (progress.offset === 0 && !progress.truncated) return;
  const expected = progress.truncated
    ? after
    : Buffer.concat([
        after.subarray(0, progress.offset),
        before.subarray(progress.offset),
      ]);
  const observed = identity(await file.stat());
  if (
    observed !== progress.revision ||
    !(await matchesInstructionBytes(file, expected)) ||
    identity(await file.stat()) !== observed
  ) {
    throw new AppAdvisorInstructionsChangedError(
      'The instructions changed during the save. Reload the folder.',
    );
  }
  const restoring: WriteProgress = {
    before: expected,
    offset: 0,
    truncated: false,
  };
  await writeInstructionBytes(file, before, restoring);
  return restoring.revision;
}

function matchesRestoredEntry(
  before: Entry | undefined,
  after: Entry | undefined,
  restoredIdentity: string | undefined,
): boolean {
  return Boolean(
    before &&
    after &&
    sameInode(before.stats, after.stats) &&
    before.stats.mode === after.stats.mode &&
    before.stats.nlink === after.stats.nlink &&
    before.link === after.link &&
    identity(after.stats) === (restoredIdentity ?? identity(before.stats)) &&
    (!before.bytes || after.bytes?.equals(before.bytes)),
  );
}

function copySaveReceipt(
  root: Stats,
  primary: Stats,
  mirror: Stats,
  before: Buffer,
  after: Buffer,
): string {
  return JSON.stringify([
    2,
    [root.dev, root.ino, root.birthtimeMs],
    [primary.birthtimeMs, identity(primary)],
    identity(mirror),
    createHash('sha256').update(before).digest('hex'),
    createHash('sha256').update(after).digest('hex'),
  ]);
}

async function hasCopySaveReceipt(
  path: string,
  expected: string,
): Promise<boolean> {
  let file: FileHandle;
  try {
    file = await open(path, constants.O_RDONLY | NOFOLLOW | NONBLOCK);
  } catch (error) {
    if (
      ['ENOENT', 'ELOOP', 'EACCES', 'EPERM'].includes(
        instructionFileErrorCode(error) ?? '',
      )
    ) {
      return false;
    }
    throw error;
  }
  try {
    const stats = await file.stat();
    return (
      stats.isFile() &&
      stats.nlink === 1 &&
      (await matchesInstructionBytes(file, Buffer.from(expected)))
    );
  } finally {
    await file.close();
  }
}

async function copyObservedFileExclusive(
  source: string,
  destination: string,
  snapshot: { bytes: Buffer; stats: Stats },
): Promise<void> {
  const staging = await mkdtemp(join(tmpdir(), 'canopy-instructions-'));
  const assertSource = (current: Stats): void => {
    const expected = snapshot.stats;
    if (
      !current.isFile() ||
      current.dev !== expected.dev ||
      current.ino !== expected.ino ||
      current.size !== expected.size ||
      current.ctimeMs !== expected.ctimeMs ||
      current.mtimeMs !== expected.mtimeMs
    ) {
      throw new Error('The instruction source changed while pairing.');
    }
  };
  try {
    const staged = join(staging, 'copy-source');
    assertSource(await lstat(source));
    await copyFile(source, staged, constants.COPYFILE_EXCL);
    const file = await open(staged, constants.O_RDONLY | NOFOLLOW);
    try {
      if (!(await file.readFile()).equals(snapshot.bytes)) {
        throw new Error('The instruction source changed while pairing.');
      }
    } finally {
      await file.close();
    }
    const live = await open(source, constants.O_RDONLY | NOFOLLOW);
    try {
      assertSource(await live.stat());
      if (!(await live.readFile()).equals(snapshot.bytes)) {
        throw new Error('The instruction source changed while pairing.');
      }
      assertSource(await lstat(source));
      await copyFile(staged, destination, constants.COPYFILE_EXCL);
    } finally {
      await live.close();
    }
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

async function createInstructionCounterpartExclusive(
  dir: string,
  primary: AppAdvisorInstructionFileName,
  platform: NodeJS.Platform,
  sourceSnapshot: { bytes: Buffer; stats: Stats },
): Promise<InstructionCounterpartCreation> {
  const counterpart = join(
    dir,
    primary === 'AGENTS.md' ? 'CLAUDE.md' : 'AGENTS.md',
  );
  const method = await createRelativeAliasExclusive(
    counterpart,
    primary,
    platform,
    {
      symlink: (target, path) => symlink(target, path),
      hardLink: (source, path) => link(source, path),
      copyFileExclusive: (source, destination) =>
        copyObservedFileExclusive(source, destination, sourceSnapshot),
    },
    { allowWindowsCompatibilityFallback: true },
  );
  if (method === 'copy') return { method };
  const entry = await lstat(counterpart);
  const matchesCreated =
    method === 'symlink'
      ? entry.isSymbolicLink() && (await readlink(counterpart)) === primary
      : entry.isFile() &&
        entry.dev === sourceSnapshot.stats.dev &&
        entry.ino === sourceSnapshot.stats.ino;
  if (!matchesCreated) {
    throw new Error('The instruction counterpart changed while pairing.');
  }
  return { method, stats: entry };
}

function managedInstructionBytesDiffer({ entries }: Observation): boolean {
  const agents = entries['AGENTS.md']?.bytes;
  const claude = entries['CLAUDE.md']?.bytes;
  return agents !== undefined && claude !== undefined && !agents.equals(claude);
}

/**
 * Single-writer store for Orchestrator (App Advisor) managed instructions
 * (`app_advisor_home/{AGENTS.md,CLAUDE.md}` + `app_advisor_instruction_save`).
 * Lifted faithfully from Electron main's `app-advisor-workspace.ts` and
 * `chat-project-instructions.ts` for byte-identical behavior across macOS,
 * Linux, and Windows.
 */
export function createAppAdvisorInstructionsStore(
  options: AppAdvisorInstructionsStoreOptions,
): AppAdvisorInstructionsStore {
  const platform = options.platform ?? 'linux';
  const appWorkspacesRoot = join(options.dataRoot, 'app-workspaces');
  const appAdvisorDir = join(appWorkspacesRoot, APP_ADVISOR_PROJECT_ID);
  const homeDir = join(appAdvisorDir, 'home');
  const instructionSavePath = join(appAdvisorDir, 'instruction-save.json');
  const defaultContent = defaultAppAdvisorClaudeMdContent(
    options.projectConfigDirName,
  );
  const serialize = createSerialQueue();
  const managedRevisionSession = randomUUID();
  let recoveredManagedRevision: { physical: string; draft: string } | undefined;

  const managedDraftRevision = (physical: string): string =>
    recoveredManagedRevision?.physical === physical
      ? recoveredManagedRevision.draft
      : physical;

  const writeReceipt = (receipt: string): Promise<void> =>
    writeFileAtomicallyDurably(instructionSavePath, receipt, {
      mode: 0o600,
      platform,
      tempPrefix: '.instruction-save-',
      syncDirectory: options.syncDirectory,
      warn: options.warn,
    });

  async function ensureHomeDirs(checkNotEnded?: () => void): Promise<void> {
    const managedRoot = join(homeDir, options.projectConfigDirName);
    await assertAppAdvisorDirsLinkFree([
      appWorkspacesRoot,
      appAdvisorDir,
      homeDir,
      managedRoot,
      join(managedRoot, 'notes'),
      join(managedRoot, 'prompts'),
      join(managedRoot, 'attachments'),
    ]);
    checkNotEnded?.();
    await Promise.all([
      mkdir(homeDir, { recursive: true }),
      mkdir(join(managedRoot, 'notes'), { recursive: true }),
      mkdir(join(managedRoot, 'prompts'), { recursive: true }),
      mkdir(join(managedRoot, 'attachments'), { recursive: true }),
    ]);
  }

  async function observe(root: string): Promise<Observation> {
    await assertAppAdvisorDirsLinkFree([
      appWorkspacesRoot,
      appAdvisorDir,
      homeDir,
    ]);
    let rootStat: Stats | undefined;
    try {
      rootStat = await stat(root);
      if (!rootStat.isDirectory()) {
        throw new UnsupportedInstructionLayoutError(
          'The instructions folder must be a directory.',
        );
      }
    } catch (error) {
      if (instructionFileErrorCode(error) !== 'ENOENT') throw error;
    }
    const entries: Observation['entries'] = {
      'AGENTS.md': undefined,
      'CLAUDE.md': undefined,
    };
    for (const name of NAMES) {
      const path = join(root, name);
      const stats = await optionalLstat(path);
      if (!stats) continue;
      if (!stats.isFile() && !stats.isSymbolicLink()) {
        throw new UnsupportedInstructionLayoutError(
          `${name} must be a regular file or a link to the other instruction file in this folder.`,
        );
      }
      entries[name] = { stats };
    }
    assertManagedInstructionLinks(
      entries['AGENTS.md']?.stats,
      entries['CLAUDE.md']?.stats,
    );
    for (const name of NAMES) {
      const entry = entries[name];
      if (!entry) continue;
      const path = join(root, name);
      if (entry.stats.isSymbolicLink()) {
        const other = name === 'AGENTS.md' ? 'CLAUDE.md' : 'AGENTS.md';
        const target = entries[other];
        const linkTarget = await readlink(path);
        const matchesCounterpart =
          !target?.stats.isSymbolicLink() &&
          (await managedAliasReachesCounterpart(
            path,
            join(root, other),
            target,
            linkTarget,
            platform,
          ));
        if (!matchesCounterpart) {
          throw new UnsupportedInstructionLayoutError(
            `Cannot edit ${name} through this symbolic link. Use a link to the other instruction file in the same folder.`,
          );
        }
        entry.link = linkTarget;
      } else {
        const file = await open(path, constants.O_RDONLY | NOFOLLOW);
        try {
          if (identity(await file.stat()) !== identity(entry.stats)) {
            throw new AppAdvisorInstructionsChangedError(
              'The instructions changed while loading. Reload the folder.',
            );
          }
          entry.bytes = await file.readFile();
          if (identity(await file.stat()) !== identity(entry.stats)) {
            throw new AppAdvisorInstructionsChangedError(
              'The instructions changed while loading. Reload the folder.',
            );
          }
        } finally {
          await file.close();
        }
      }
    }
    const observedEntry = (path: string): Entry | undefined =>
      path === join(root, 'AGENTS.md')
        ? entries['AGENTS.md']
        : entries['CLAUDE.md'];
    const target = await resolveProjectInstructionFile(
      root,
      {
        lstat: (path) => {
          const entry = observedEntry(path);
          return entry
            ? Promise.resolve(entry.stats)
            : Promise.reject(
                Object.assign(new Error('Missing instruction file'), {
                  code: 'ENOENT',
                }),
              );
        },
        readlink: (path) => {
          const link = observedEntry(path)?.link;
          if (link === undefined) return Promise.resolve('');
          const counterpart =
            path === join(root, 'AGENTS.md') ? 'CLAUDE.md' : 'AGENTS.md';
          return Promise.resolve(counterpart);
        },
        readText: (path) =>
          Promise.resolve(observedEntry(path)?.bytes?.toString('utf8') ?? ''),
        assertReadable: () => Promise.resolve(),
      },
      EDITABLE_INSTRUCTION_ALIAS_RULES,
    );
    const empty = !entries['AGENTS.md'] && !entries['CLAUDE.md'];
    const fileName: AppAdvisorInstructionFileName =
      empty || target.filePath === join(root, 'CLAUDE.md')
        ? 'CLAUDE.md'
        : 'AGENTS.md';
    const counterpart: AppAdvisorInstructionFileName =
      fileName === 'AGENTS.md' ? 'CLAUDE.md' : 'AGENTS.md';
    const layout =
      entries[counterpart]?.link !== undefined
        ? 'alias'
        : target.mirrorPath
          ? 'mirrors'
          : entries[counterpart]
            ? 'divergent'
            : 'create-counterpart';
    const hash = createHash('sha256').update(
      JSON.stringify([
        root,
        rootStat ? [rootStat.dev, rootStat.ino] : null,
        managedRevisionSession,
      ]),
    );
    for (const name of NAMES) {
      const entry = entries[name];
      hash.update(
        JSON.stringify([
          name,
          entry ? identity(entry.stats) : null,
          entry?.link,
        ]),
      );
      if (entry?.bytes) hash.update(entry.bytes);
    }
    for (const name of NAMES) {
      const path = join(root, name);
      const earlier = entries[name];
      const current = await optionalLstat(path);
      const other: AppAdvisorInstructionFileName =
        name === 'AGENTS.md' ? 'CLAUDE.md' : 'AGENTS.md';
      if (
        (earlier && identity(earlier.stats)) !==
          (current && identity(current)) ||
        (earlier?.link !== undefined &&
          ((await readlink(path)) !== earlier.link ||
            !(await managedAliasReachesCounterpart(
              path,
              join(root, other),
              entries[other],
              earlier.link,
              platform,
            ))))
      ) {
        throw new AppAdvisorInstructionsChangedError(
          'The instructions changed while loading. Reload the folder.',
        );
      }
    }
    if (!rootStat || !sameInode(rootStat, await stat(root))) {
      throw new AppAdvisorInstructionsChangedError(
        'The instructions folder changed. Reload the folder.',
      );
    }
    return {
      rootStat,
      entries,
      response: {
        content: entries[fileName]?.bytes?.toString('utf8') ?? '',
        fileName,
        layout,
        revision: hash.digest('hex'),
      },
    };
  }

  async function verifySavedManagedPair(
    root: string,
    observed: Observation,
    savedBytes: Buffer,
    layout = observed.response.layout,
  ): Promise<Observation> {
    const saved = await observe(root);
    const samePair = NAMES.every((name): boolean => {
      const before = observed.entries[name];
      const after = saved.entries[name];
      return Boolean(
        before &&
        after &&
        sameInode(before.stats, after.stats) &&
        before.link === after.link,
      );
    });
    if (
      !observed.rootStat ||
      !saved.rootStat ||
      !sameInode(observed.rootStat, saved.rootStat) ||
      !samePair ||
      saved.response.layout !== layout ||
      saved.response.fileName !== observed.response.fileName ||
      !saved.entries[observed.response.fileName]?.bytes?.equals(savedBytes) ||
      (layout === 'mirrors' &&
        !saved.entries['CLAUDE.md']?.bytes?.equals(savedBytes))
    ) {
      throw new AppAdvisorInstructionsChangedError(
        'The instructions changed during the save. Reload the folder.',
      );
    }
    return saved;
  }

  async function observeClosedManagedPair(
    root: string,
    verified: Observation,
    written: readonly Stats[],
  ): Promise<Observation> {
    if (platform !== 'win32') return verified;
    const closed = await observe(root);
    if (
      !verified.rootStat ||
      !closed.rootStat ||
      !sameInode(verified.rootStat, closed.rootStat) ||
      !NAMES.every((name) => {
        const before = verified.entries[name];
        const after = closed.entries[name];
        if (!before) return after === undefined;
        if (!after) return false;
        if (!written.some((stats) => sameInode(stats, before.stats))) {
          return matchesRestoredEntry(before, after, undefined);
        }
        return (
          sameInode(before.stats, after.stats) &&
          before.stats.birthtimeMs === after.stats.birthtimeMs &&
          before.stats.mode === after.stats.mode &&
          before.stats.nlink === after.stats.nlink &&
          before.link === after.link &&
          before.bytes !== undefined &&
          after.bytes !== undefined &&
          before.bytes.equals(after.bytes)
        );
      })
    ) {
      throw new AppAdvisorInstructionsChangedError(
        'The instructions changed. Reload the folder.',
      );
    }
    return closed;
  }

  async function recoverManagedCopySave(
    root: string,
    observed: Observation,
    checkNotEnded?: () => void,
  ): Promise<Observation> {
    const primary = observed.entries['CLAUDE.md'];
    const mirror = observed.entries['AGENTS.md'];
    const after = primary?.bytes;
    const before = mirror?.bytes;
    if (
      !observed.rootStat ||
      !primary ||
      !mirror ||
      !after ||
      !before ||
      before.equals(after) ||
      !(await hasCopySaveReceipt(
        instructionSavePath,
        copySaveReceipt(
          observed.rootStat,
          primary.stats,
          mirror.stats,
          before,
          after,
        ),
      ))
    ) {
      return observed;
    }

    const file = await openObservedFile(root, 'AGENTS.md', mirror);
    const progress: WriteProgress = { before, offset: 0, truncated: false };
    let outcome:
      | { recovered: Observation }
      | { cause: unknown; restored?: Observation };
    try {
      const current = await observe(root);
      if (current.response.revision !== observed.response.revision) {
        throw new AppAdvisorInstructionsChangedError(
          'Reload the folder before saving.',
        );
      }
      // Recheck lease/deadline right before the first recovery mutation. Once
      // the recovery write begins, it either completes or rolls back cleanly.
      checkNotEnded?.();
      await writeInstructionBytes(file, after, progress);
      outcome = {
        recovered: await verifySavedManagedPair(
          root,
          observed,
          after,
          'mirrors',
        ),
      };
    } catch (error) {
      const restoredIdentity = await restoreInstructionBytes(
        file,
        before,
        after,
        progress,
      );
      outcome = { cause: error };
      if (restoredIdentity) {
        const restored = await observe(root).catch(() => undefined);
        if (
          restored?.rootStat &&
          sameInode(observed.rootStat, restored.rootStat) &&
          matchesRestoredEntry(
            primary,
            restored.entries['CLAUDE.md'],
            undefined,
          ) &&
          matchesRestoredEntry(
            mirror,
            restored.entries['AGENTS.md'],
            restoredIdentity,
          )
        ) {
          outcome.restored = restored;
        }
      }
    } finally {
      await file.close();
    }
    if ('recovered' in outcome) {
      const recovered = await observeClosedManagedPair(
        root,
        outcome.recovered,
        [mirror.stats],
      );
      await unlink(instructionSavePath).catch(() => undefined);
      return recovered;
    }
    const restored =
      outcome.restored &&
      (await observeClosedManagedPair(root, outcome.restored, [
        mirror.stats,
      ]).catch(() => undefined));
    const restoredMirror = restored?.entries['AGENTS.md'];
    if (restored?.rootStat && restoredMirror) {
      await writeReceipt(
        copySaveReceipt(
          restored.rootStat,
          primary.stats,
          restoredMirror.stats,
          before,
          after,
        ),
      );
    }
    throw outcome.cause;
  }

  async function syncObservedManagedPair(
    root: string,
    initial: Observation,
    checkNotEnded?: () => void,
  ): Promise<AppAdvisorInstructionLoadResult> {
    let observed = initial;
    const { fileName, layout } = observed.response;
    const counterpart: AppAdvisorInstructionFileName =
      fileName === 'AGENTS.md' ? 'CLAUDE.md' : 'AGENTS.md';
    const primary = observed.entries[fileName];
    const alias = observed.entries[counterpart];
    if (layout === 'divergent' || managedInstructionBytesDiffer(observed)) {
      return {
        content: observed.entries['CLAUDE.md']?.bytes?.toString('utf8') ?? '',
        revision: observed.response.revision,
      };
    }

    let expected = primary;
    if (!expected) {
      checkNotEnded?.();
      const file = await openObservedFile(root, fileName, undefined);
      try {
        const bytes = Buffer.from(defaultContent, 'utf8');
        await writeInstructionBytes(file, bytes);
        if (!(await matchesInstructionBytes(file, bytes))) {
          throw new AppAdvisorInstructionsChangedError(
            'The instructions changed while creating the default file.',
          );
        }
        expected = { stats: await file.stat(), bytes };
      } finally {
        await file.close();
      }
      if (layout === 'create-counterpart') {
        const closed = await observeClosedManagedPair(
          root,
          {
            ...observed,
            entries: { ...observed.entries, [fileName]: expected },
          },
          [expected.stats],
        );
        expected = closed.entries[fileName];
      }
    }
    let createdCounterpart: InstructionCounterpartCreation | undefined;
    if (layout === 'create-counterpart') {
      if (!expected?.bytes) {
        throw new AppAdvisorInstructionsChangedError(
          'Reload the folder before pairing.',
        );
      }
      if (!primary) {
        // Default primary was just created; pair it now so we don't leave a
        // half-created pair. When primary already existed, fence before the
        // first mutation.
      } else {
        checkNotEnded?.();
      }
      try {
        createdCounterpart = await createInstructionCounterpartExclusive(
          root,
          fileName,
          platform,
          { bytes: expected.bytes, stats: expected.stats },
        );
      } catch (error) {
        if (error instanceof InstructionCounterpartCopyError) {
          throw Object.assign(error, { cause: error.copyError });
        }
        throw error;
      }
    }

    if (!primary || layout === 'create-counterpart') {
      const paired = await observe(root);
      const pairedPrimary = paired.entries[fileName];
      const pairedAlias = paired.entries[counterpart];
      if (
        (paired.response.layout !== 'alias' &&
          paired.response.layout !== 'mirrors') ||
        (layout === 'create-counterpart' &&
          (!createdCounterpart ||
            !pairedAlias ||
            (createdCounterpart.method === 'copy'
              ? paired.response.layout !== 'mirrors'
              : identity(createdCounterpart.stats) !==
                identity(pairedAlias.stats)))) ||
        (alias &&
          (!pairedAlias ||
            !sameInode(alias.stats, pairedAlias.stats) ||
            alias.link !== pairedAlias.link)) ||
        !expected ||
        !pairedPrimary ||
        !sameInode(pairedPrimary.stats, expected.stats) ||
        !expected.bytes ||
        !pairedPrimary.bytes?.equals(expected.bytes) ||
        (paired.response.layout === 'mirrors' &&
          !pairedAlias?.bytes?.equals(expected.bytes))
      ) {
        throw new AppAdvisorInstructionsChangedError(
          'The instructions changed. Reload the folder before saving.',
        );
      }
      observed = paired;
    }
    const { content, revision } = observed.response;
    return { content, revision: managedDraftRevision(revision) };
  }

  async function saveManagedPair(
    root: string,
    observed: Observation,
    content: string,
    checkNotEnded?: () => void,
  ): Promise<string> {
    const isCopyPair = observed.response.layout === 'mirrors';
    const fileName: AppAdvisorInstructionFileName = isCopyPair
      ? 'CLAUDE.md'
      : observed.response.fileName;
    const primaryEntry = observed.entries[fileName];
    const mirrorEntry = isCopyPair ? observed.entries['AGENTS.md'] : undefined;
    const before = primaryEntry?.bytes;
    if (!before || (isCopyPair && !mirrorEntry?.bytes?.equals(before))) {
      throw new AppAdvisorInstructionsChangedError(
        'Reload the folder before saving.',
      );
    }
    const after =
      !isCopyPair && before.toString('utf8') === content
        ? before
        : Buffer.from(content, 'utf8');
    if (before.equals(after)) {
      return (await verifySavedManagedPair(root, observed, after)).response
        .revision;
    }
    const primary = await openObservedFile(root, fileName, primaryEntry);
    let mirror: FileHandle | undefined;
    const written: Stats[] = [];
    let outcome:
      | { saved: Observation }
      | { cause: unknown; restored?: Observation };
    try {
      if (mirrorEntry && !sameInode(primaryEntry.stats, mirrorEntry.stats)) {
        mirror = await openObservedFile(root, 'AGENTS.md', mirrorEntry);
      }
      const current = await observe(root);
      if (
        current.response.revision !== observed.response.revision ||
        identity(await primary.stat()) !== identity(primaryEntry.stats)
      ) {
        throw new AppAdvisorInstructionsChangedError(
          'Reload the folder before saving.',
        );
      }
      const primaryProgress: WriteProgress = {
        before,
        offset: 0,
        truncated: false,
      };
      const mirrorProgress: WriteProgress = {
        before,
        offset: 0,
        truncated: false,
      };
      // Final lease/cancellation/deadline fence immediately before the first
      // in-place byte write. Once the primary write starts, the pair either
      // commits atomically (with the v2 copy receipt) or rolls back cleanly.
      await options.beforeFirstWrite?.();
      checkNotEnded?.();
      try {
        await writeInstructionBytes(primary, after, primaryProgress);
        const rootStat = observed.rootStat;
        if (mirror && mirrorEntry && rootStat) {
          const primaryStats = await primary.stat();
          const primaryVersion = identity(primaryStats);
          const mirrorVersion = identity(mirrorEntry.stats);
          const mirrorHandle = mirror;
          const verifyCopyPaths = async (): Promise<void> => {
            if (
              identity(await primary.stat()) !== primaryVersion ||
              identity(await lstat(join(root, fileName))) !== primaryVersion ||
              identity(await mirrorHandle.stat()) !== mirrorVersion ||
              identity(await lstat(join(root, 'AGENTS.md'))) !==
                mirrorVersion ||
              !sameInode(rootStat, await stat(root))
            ) {
              throw new AppAdvisorInstructionsChangedError(
                'The instructions changed during the save. Reload the folder.',
              );
            }
          };
          if (
            primaryVersion !== primaryProgress.revision ||
            !(await matchesInstructionBytes(primary, after))
          ) {
            throw new AppAdvisorInstructionsChangedError(
              'The instructions changed during the save. Reload the folder.',
            );
          }
          await verifyCopyPaths();
          await writeReceipt(
            copySaveReceipt(
              rootStat,
              primaryStats,
              mirrorEntry.stats,
              before,
              after,
            ),
          );
          await options.beforeMirrorWrite?.();
          await verifyCopyPaths();
          await writeInstructionBytes(mirrorHandle, after, mirrorProgress);
        }
        outcome = {
          saved: await verifySavedManagedPair(root, observed, after),
        };
        written.push(primaryEntry.stats);
        if (mirror && mirrorEntry) written.push(mirrorEntry.stats);
      } catch (error) {
        const [primaryRollback, mirrorRollback] = await Promise.allSettled([
          restoreInstructionBytes(primary, before, after, primaryProgress),
          mirror &&
            restoreInstructionBytes(mirror, before, after, mirrorProgress),
        ]);
        outcome = { cause: error };
        if (
          primaryRollback.status === 'fulfilled' &&
          mirrorRollback.status === 'fulfilled'
        ) {
          const restored = await observe(root).catch(() => undefined);
          if (
            observed.rootStat &&
            restored?.rootStat &&
            sameInode(observed.rootStat, restored.rootStat) &&
            NAMES.every((name) => {
              const entry = observed.entries[name];
              return matchesRestoredEntry(
                entry,
                restored.entries[name],
                entry && sameInode(entry.stats, primaryEntry.stats)
                  ? primaryRollback.value
                  : mirrorRollback.value,
              );
            })
          ) {
            outcome.restored = restored;
            if (primaryRollback.value) written.push(primaryEntry.stats);
            if (mirrorRollback.value && mirrorEntry) {
              written.push(mirrorEntry.stats);
            }
          }
        }
      }
    } finally {
      try {
        await mirror?.close();
      } finally {
        await primary.close();
      }
    }
    if ('saved' in outcome) {
      const saved = await observeClosedManagedPair(
        root,
        outcome.saved,
        written,
      );
      if (mirror) await unlink(instructionSavePath).catch(() => undefined);
      return saved.response.revision;
    }
    const restored =
      outcome.restored &&
      (await observeClosedManagedPair(root, outcome.restored, written).catch(
        () => undefined,
      ));
    if (restored) {
      recoveredManagedRevision = {
        physical: restored.response.revision,
        draft: managedDraftRevision(observed.response.revision),
      };
      if (mirror) await unlink(instructionSavePath).catch(() => undefined);
    }
    const message = restored
      ? "Couldn't save the instructions. Try saving again."
      : 'The instruction save could not be fully restored. Reload the folder.';
    throw Object.assign(new Error(message), { cause: outcome.cause });
  }

  return {
    homeDir,
    instructionSavePath,

    scaffold: (checkNotEnded) =>
      serialize(async () => {
        checkNotEnded?.();
        await ensureHomeDirs(checkNotEnded);
        const entries = await Promise.all(
          NAMES.map((name) => optionalLstat(join(homeDir, name))),
        );
        assertManagedInstructionLinks(entries[0], entries[1]);
        if (entries[0]?.isSymbolicLink()) {
          const alias = join(homeDir, 'AGENTS.md');
          let target: string | undefined;
          try {
            if (platform === 'win32') {
              const inspected = await inspectWindowsInstructionTarget(
                homeDir,
                await readlink(alias),
              );
              assertManagedInstructionLinks(inspected.stats, undefined);
            } else {
              target = await realpath(alias);
              const effective = await stat(alias);
              if (
                !(await physicalTargetIsInHome(homeDir, target)) ||
                !sameInode(effective, await stat(target))
              ) {
                throw new UnsupportedInstructionLayoutError(
                  `The agent instructions link resolves outside the ${ORCHESTRATOR_LABEL} home.`,
                );
              }
              assertManagedInstructionLinks(effective, undefined);
            }
          } catch (error) {
            const code = instructionFileErrorCode(error);
            if (
              target === undefined &&
              (code === 'EACCES' || code === 'EPERM')
            ) {
              return;
            }
            if (!['ENOENT', 'ENOTDIR', 'ELOOP'].includes(code ?? '')) {
              throw error;
            }
          }
        }
        if (entries.every(Boolean)) return;
        if (
          entries.some(
            (entry) =>
              entry?.isFile() && entry.size > bufferConstants.MAX_STRING_LENGTH,
          )
        ) {
          return;
        }
        let observed: Observation;
        try {
          observed = await observe(homeDir);
        } catch (error) {
          const code = instructionFileErrorCode(error);
          if (
            error instanceof UnsupportedInstructionLayoutError ||
            code === 'ERR_FS_FILE_TOO_LARGE' ||
            code === 'ERR_STRING_TOO_LONG' ||
            ((code === 'EACCES' || code === 'EPERM') &&
              entries.some((entry) => entry?.isFile()))
          ) {
            return;
          }
          throw error;
        }
        await syncObservedManagedPair(homeDir, observed, checkNotEnded);
      }),

    load: (checkNotEnded) =>
      serialize(async () => {
        checkNotEnded?.();
        await ensureHomeDirs(checkNotEnded);
        const observed = await observe(homeDir);
        return syncObservedManagedPair(
          homeDir,
          await recoverManagedCopySave(homeDir, observed, checkNotEnded),
          checkNotEnded,
        );
      }),

    save: ({ content, revision }, checkNotEnded) =>
      serialize(async () => {
        checkNotEnded?.();
        const observed = await observe(homeDir);
        if (managedDraftRevision(observed.response.revision) !== revision) {
          throw new AppAdvisorInstructionsChangedError(
            'The instructions changed. Reload them before saving.',
          );
        }
        const { layout } = observed.response;
        if (layout === 'divergent' || managedInstructionBytesDiffer(observed)) {
          throw new UnsupportedInstructionLayoutError(
            'AGENTS.md and CLAUDE.md contain different instructions. Reconcile them before editing.',
          );
        }
        if (layout === 'create-counterpart') {
          throw new AppAdvisorInstructionsChangedError(
            'Reload the instructions before saving.',
          );
        }
        checkNotEnded?.();
        const savedRevision = await saveManagedPair(
          homeDir,
          observed,
          content,
          checkNotEnded,
        );
        if (savedRevision !== observed.response.revision) {
          recoveredManagedRevision = undefined;
        }
        return managedDraftRevision(savedRevision);
      }),
  };
}
