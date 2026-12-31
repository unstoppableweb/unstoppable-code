import { createHash } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import {
  copyFile,
  link,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readlink,
  rm,
  stat,
  symlink,
  type FileHandle,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type {
  CoreCoworkInstructionFileName,
  CoreCoworkInstructionsLoadResult,
  CoreCoworkInstructionsSaveResult,
} from '@canopy/protocol/canopy-core';
import {
  createRelativeAliasExclusive,
  EDITABLE_INSTRUCTION_ALIAS_RULES,
  InstructionCounterpartCopyError,
  instructionFileErrorCode,
  isDirectInstructionAlias,
  resolveProjectInstructionFile,
  UnsupportedInstructionLayoutError,
} from './instruction-files';
import {
  assertExternalCoworkRoot,
  CoworkFolderMissingError,
  filesystemErrorCode,
  prepareExternalCoworkDirectory,
} from './cowork-folder';

export { CoworkFolderMissingError, UnsupportedInstructionLayoutError };

const NAMES: readonly CoreCoworkInstructionFileName[] = [
  'AGENTS.md',
  'CLAUDE.md',
];

export class CoworkInstructionsChangedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CoworkInstructionsChangedError';
  }
}

interface Entry {
  stats: Stats;
  bytes?: Buffer;
  link?: string;
}

interface Observation {
  rootStat: Stats | undefined;
  response: CoreCoworkInstructionsLoadResult;
  entries: Record<CoreCoworkInstructionFileName, Entry | undefined>;
}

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

async function optionalStat(path: string): Promise<Stats | undefined> {
  try {
    return await lstat(path);
  } catch (error) {
    if (instructionFileErrorCode(error) === 'ENOENT') return undefined;
    throw error;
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
    const file = await open(staged, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      if (!(await file.readFile()).equals(snapshot.bytes)) {
        throw new Error('The instruction source changed while pairing.');
      }
    } finally {
      await file.close();
    }
    const live = await open(source, constants.O_RDONLY | constants.O_NOFOLLOW);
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
  primary: CoreCoworkInstructionFileName,
  platform: NodeJS.Platform,
  sourceSnapshot?: { bytes: Buffer; stats: Stats },
): Promise<void> {
  const counterpart = join(
    dir,
    primary === 'AGENTS.md' ? 'CLAUDE.md' : 'AGENTS.md',
  );
  await createRelativeAliasExclusive(counterpart, primary, platform, {
    symlink: (target, path) => symlink(target, path),
    hardLink: (source, path) => link(source, path),
    copyFileExclusive: (source, destination) =>
      sourceSnapshot
        ? copyObservedFileExclusive(source, destination, sourceSnapshot)
        : copyFile(source, destination, constants.COPYFILE_EXCL),
  });
}

async function openObservedFile(
  root: string,
  name: CoreCoworkInstructionFileName,
  entry: Entry | undefined,
): Promise<FileHandle> {
  const flags =
    constants.O_RDWR |
    constants.O_NOFOLLOW |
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
      throw new CoworkInstructionsChangedError(
        'The instruction file changed. Reload the folder before saving.',
      );
    }
    throw error;
  }
  try {
    if (entry && identity(await file.stat()) !== identity(entry.stats)) {
      throw new CoworkInstructionsChangedError(
        'The instruction file changed. Reload the folder before saving.',
      );
    }
    return file;
  } catch (error) {
    await file.close();
    throw error;
  }
}

async function writeInstructionBytes(
  file: FileHandle,
  bytes: Buffer,
): Promise<void> {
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
  }
  await file.truncate(bytes.length);
  await file.sync();
}

async function writeObservedFile(
  root: string,
  name: CoreCoworkInstructionFileName,
  entry: Entry | undefined,
  content: string,
  writing: () => void,
): Promise<void> {
  if (entry?.bytes?.toString('utf8') === content) return;
  const file = await openObservedFile(root, name, entry);
  try {
    writing();
    await writeInstructionBytes(file, Buffer.from(content, 'utf8'));
  } finally {
    await file.close();
  }
}

function conflictResult(): CoreCoworkInstructionsSaveResult {
  return {
    status: 'conflict',
    reloadRequired: true,
    message:
      'The instructions folder changed. Reload it before saving. Your edits have not been saved.',
  };
}

export interface CoworkInstructionsRootResolution {
  readonly rootDir: string;
  readonly externalRoot: string | null;
}

export interface CoworkInstructionsStore {
  load(
    workspaceId: string,
    target: CoworkInstructionsRootResolution,
  ): Promise<CoreCoworkInstructionsLoadResult>;
  save(
    workspaceId: string,
    target: CoworkInstructionsRootResolution,
    request: { readonly content: string; readonly revision: string },
  ): Promise<CoreCoworkInstructionsSaveResult>;
}

/**
 * Portable Cowork instructions store (CLAUDE.md / AGENTS.md pair), matching
 * desktop main's byte-identical observation, revision-hash, no-follow write,
 * mirror/counterpart pairing, and external-folder presence checks.
 *
 * Host platform is supplied by `PlatformServices.os` (defaults to `'linux'`).
 */
export function createCoworkInstructionsStore(
  platform: NodeJS.Platform = 'linux',
): CoworkInstructionsStore {
  const epochs = new Map<string, number>();
  const queues = new Map<string, Promise<unknown>>();

  function serialize<T>(key: string, work: () => Promise<T>): Promise<T> {
    const previous = queues.get(key) ?? Promise.resolve();
    const current = previous.catch(() => undefined).then(work);
    queues.set(key, current);
    const cleanup = (): void => {
      if (queues.get(key) === current) queues.delete(key);
    };
    void current.then(cleanup, cleanup);
    return current;
  }

  async function observe(root: string): Promise<Observation> {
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
      const stats = await optionalStat(path);
      if (!stats) continue;
      if (!stats.isFile() && !stats.isSymbolicLink()) {
        throw new UnsupportedInstructionLayoutError(
          `${name} must be a regular file or a link to the other instruction file in this folder.`,
        );
      }
      entries[name] = { stats };
    }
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
          (await isDirectInstructionAlias(
            path,
            join(root, other),
            { readlink: () => Promise.resolve(linkTarget) },
            EDITABLE_INSTRUCTION_ALIAS_RULES,
          ));
        if (!matchesCounterpart) {
          throw new UnsupportedInstructionLayoutError(
            `Cannot edit ${name} through this symbolic link. Use a link to the other instruction file in the same folder.`,
          );
        }
        entry.link = linkTarget;
      } else {
        const file = await open(
          path,
          constants.O_RDONLY | constants.O_NOFOLLOW,
        );
        try {
          if (identity(await file.stat()) !== identity(entry.stats)) {
            throw new CoworkInstructionsChangedError(
              'The instructions changed while loading. Reload the folder.',
            );
          }
          entry.bytes = await file.readFile();
          if (identity(await file.stat()) !== identity(entry.stats)) {
            throw new CoworkInstructionsChangedError(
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
        readlink: (path) => Promise.resolve(observedEntry(path)?.link ?? ''),
        readText: (path) =>
          Promise.resolve(observedEntry(path)?.bytes?.toString('utf8') ?? ''),
        assertReadable: () => Promise.resolve(),
      },
      EDITABLE_INSTRUCTION_ALIAS_RULES,
    );
    const empty = !entries['AGENTS.md'] && !entries['CLAUDE.md'];
    const fileName: CoreCoworkInstructionFileName =
      empty || target.filePath === join(root, 'CLAUDE.md')
        ? 'CLAUDE.md'
        : 'AGENTS.md';
    const counterpart: CoreCoworkInstructionFileName =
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
        epochs.get(root) ?? 0,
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

  async function saveObservedInstructions(
    workspaceId: string,
    target: CoworkInstructionsRootResolution,
    root: string,
    observed: Observation,
    content: string,
  ): Promise<CoreCoworkInstructionsSaveResult> {
    const { fileName, layout } = observed.response;
    const counterpart: CoreCoworkInstructionFileName =
      fileName === 'AGENTS.md' ? 'CLAUDE.md' : 'AGENTS.md';
    const savedFiles: CoreCoworkInstructionFileName[] = [];
    let failedFile: CoreCoworkInstructionFileName = fileName;
    let stage: 'primary' | 'mirror' | 'counterpart' = 'primary';
    let mayHaveChanged = false;
    epochs.set(root, (epochs.get(root) ?? 0) + 1);
    try {
      if (target.externalRoot !== null) {
        await prepareExternalCoworkDirectory(
          workspaceId,
          target.externalRoot,
          root,
        );
      } else {
        await mkdir(root, { recursive: true });
      }
      await writeObservedFile(
        root,
        fileName,
        observed.entries[fileName],
        content,
        () => {
          mayHaveChanged = true;
        },
      );
      savedFiles.push(fileName);
      failedFile = counterpart;
      mayHaveChanged = false;
      if (layout === 'mirrors') {
        stage = 'mirror';
        const primary = observed.entries[fileName]?.stats;
        const mirror = observed.entries[counterpart]?.stats;
        if (
          !primary ||
          !mirror ||
          primary.dev !== mirror.dev ||
          primary.ino !== mirror.ino
        ) {
          await writeObservedFile(
            root,
            counterpart,
            observed.entries[counterpart],
            content,
            () => {
              mayHaveChanged = true;
            },
          );
        }
        savedFiles.push(counterpart);
      } else if (layout === 'create-counterpart') {
        stage = 'counterpart';
        await createInstructionCounterpartExclusive(root, fileName, platform);
      }
      return { status: 'saved' };
    } catch (error) {
      if (error instanceof InstructionCounterpartCopyError) {
        mayHaveChanged = true;
      }
      if (savedFiles.length === 0 && !mayHaveChanged) {
        if (error instanceof CoworkInstructionsChangedError) {
          return conflictResult();
        }
        throw error;
      }
      const message =
        stage === 'counterpart'
          ? mayHaveChanged
            ? `${fileName} was saved, but ${counterpart} could not be fully copied and may have changed. Reload the folder before saving again.`
            : `${fileName} was saved, but ${counterpart} could not be paired. Reload the folder before saving again.`
          : stage === 'mirror'
            ? `${fileName} was saved, but ${counterpart} could not be fully saved. Reload the folder before saving again.`
            : `${fileName} could not be fully saved and may have changed. Reload the folder before saving again.`;
      return {
        status: 'partial-save',
        reloadRequired: true,
        savedFiles,
        failedFile,
        stage,
        failedFileMayHaveChanged: mayHaveChanged,
        message,
      };
    }
  }

  return {
    async load(
      workspaceId: string,
      target: CoworkInstructionsRootResolution,
    ): Promise<CoreCoworkInstructionsLoadResult> {
      const root = resolve(target.rootDir);
      return serialize(workspaceId, async () => (await observe(root)).response);
    },

    async save(
      workspaceId: string,
      target: CoworkInstructionsRootResolution,
      request: { readonly content: string; readonly revision: string },
    ): Promise<CoreCoworkInstructionsSaveResult> {
      if (
        typeof request.content !== 'string' ||
        typeof request.revision !== 'string' ||
        !request.revision
      ) {
        throw new Error('Instructions and a loaded revision are required.');
      }
      const root = resolve(target.rootDir);
      return serialize(workspaceId, async () => {
        if (target.externalRoot !== null) {
          await assertExternalCoworkRoot(workspaceId, target.externalRoot);
        }
        try {
          let observed: Observation;
          try {
            observed = await observe(root);
          } catch (error) {
            if (
              error instanceof CoworkInstructionsChangedError ||
              error instanceof UnsupportedInstructionLayoutError ||
              ['ELOOP', 'ENOENT'].includes(
                instructionFileErrorCode(error) ?? '',
              )
            ) {
              return conflictResult();
            }
            throw error;
          }
          if (observed.response.revision !== request.revision) {
            return conflictResult();
          }
          return await saveObservedInstructions(
            workspaceId,
            target,
            root,
            observed,
            request.content,
          );
        } catch (error) {
          if (
            target.externalRoot !== null &&
            ['ENOENT', 'ENOTDIR'].includes(String(filesystemErrorCode(error)))
          ) {
            await assertExternalCoworkRoot(workspaceId, target.externalRoot);
          }
          throw error;
        }
      });
    },
  };
}
