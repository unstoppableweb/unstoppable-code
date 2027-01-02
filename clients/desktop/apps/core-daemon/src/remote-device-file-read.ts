import { Buffer } from 'node:buffer';
import { realpath, stat } from 'node:fs/promises';
import { basename, dirname, join, relative } from 'node:path';
import {
  CanopyOperationError,
  canopyCancelledError,
  type CanopyHandlerContext,
} from '@canopy/core-runtime';
import {
  filesystemFileReadError,
  resolveFilesystemScopeFile,
  type FilesystemScopeDependencies,
} from '@canopy/core-runtime/node';
import {
  namesOfSecretFile,
  readAgentSecretFolderPresence,
  type AgentSecretFolderPresence,
  type SecretPresence,
} from '@canopy/core-runtime/node/agent/secrets';
import {
  GitRepositoryReadError,
  type GitChildEnvironment,
  type GitRepositoryReadInvocation,
  type GitRepositoryReader,
} from '@canopy/core-runtime/node/git';
import { settingsOnlyInOldFile } from '@canopy/core-runtime/node/user-environment';
import {
  savedValuesToFind,
  type SavedSecretValues,
} from '@canopy/core-runtime/node/vault/saved-secret-values';
import {
  WORKER_FILESYSTEM_FILE_READ_MAX_BYTES,
  WORKER_FILESYSTEM_QUERY_DEFINITIONS,
  WorkerFilesystemFileReadParamsSchema,
  type CanopyWorkspaceScope,
  type WorkerFilesystemFileReadParams,
  type WorkerFilesystemFileReadResult,
} from '@canopy/protocol/canopy-core';
import { createSavedFieldScreen } from './remote-device-saved-fields';
import { heldInText } from './remote-device-secrets';

export interface RemoteDeviceFileReadSource {
  vaultPaths(): readonly string[];
  vaultValues(signal: AbortSignal): Promise<ReadonlyMap<string, string>>;
  recordedValues(): Promise<SecretPresence>;
  isSecretFile(params: WorkerFilesystemFileReadParams): Promise<boolean>;
  matchesLastCommit(
    params: WorkerFilesystemFileReadParams,
    text: string,
    signal: AbortSignal,
  ): Promise<boolean>;
}

export type RemoteDeviceFileRead = (
  forward: (params: unknown, context: CanopyHandlerContext) => unknown,
  params: unknown,
  context: CanopyHandlerContext,
) => Promise<WorkerFilesystemFileReadResult>;

const GIT_TIMEOUT_MS = 30_000;
const REPOSITORY_OVERRIDE =
  /^GIT_(?:DIR|WORK_TREE|COMMON_DIR|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|CONFIG_COUNT|CONFIG_PARAMETERS)$/i;

const unchecked = (): CanopyOperationError =>
  new CanopyOperationError({
    kind: 'unavailable',
    message: "This computer can't check this file for secrets right now.",
    retry: { kind: 'never' },
  });

const withheld = (): CanopyOperationError =>
  new CanopyOperationError({
    kind: 'permission_denied',
    message: 'This file may hold a secret, so it is not shown here.',
    retry: { kind: 'never' },
  });

const textOnly = (): CanopyOperationError =>
  new CanopyOperationError({
    kind: 'failed_precondition',
    message: 'Only text files are shown here.',
    retry: { kind: 'never' },
  });

const uncommitted = (): CanopyOperationError =>
  new CanopyOperationError({
    kind: 'failed_precondition',
    message: 'Only files that match the last commit are shown here.',
    retry: { kind: 'never' },
  });

const checked = async <T>(read: () => Promise<T>): Promise<T> => {
  try {
    return await read();
  } catch (error) {
    throw error instanceof CanopyOperationError ? error : unchecked();
  }
};

const RESULT =
  WORKER_FILESYSTEM_QUERY_DEFINITIONS['worker.filesystem.file.read'].result;

function cut(text: string, maxBytes: number): string {
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.length <= maxBytes) return text;
  let end = maxBytes;
  while (end > 0 && ((bytes[end] ?? 0) & 0xc0) === 0x80) end -= 1;
  return bytes.subarray(0, end).toString('utf8');
}

export function createRemoteDeviceFileRead(
  source: RemoteDeviceFileReadSource,
): RemoteDeviceFileRead {
  return async (forward, params, context) => {
    const asked = WorkerFilesystemFileReadParamsSchema.parse(params);
    const vaultValues = (): Promise<ReadonlyMap<string, string>> =>
      checked(() => source.vaultValues(context.signal));
    if ((await checked(() => source.recordedValues())) !== 'absent')
      throw unchecked();
    if (await checked(() => source.isSecretFile(asked))) throw withheld();
    const before = await vaultValues();
    const read = RESULT.parse(
      await forward(
        { ...asked, maxBytes: WORKER_FILESYSTEM_FILE_READ_MAX_BYTES },
        context,
      ),
    );
    if (read.encoding !== 'utf8' || read.contentKind === 'unsupported')
      throw textOnly();
    if (read.truncated) throw filesystemFileReadError('tooLarge');
    if (read.returnedBytes !== read.sizeBytes)
      throw filesystemFileReadError('invalidState');
    if (read.content.includes('\uFFFD')) throw textOnly();
    const pinned =
      read.catalogRevision === undefined
        ? asked
        : { ...asked, catalogRevision: read.catalogRevision };
    const again = RESULT.parse(
      await forward({ ...pinned, maxBytes: 1 }, context),
    );
    if (again.version !== read.version)
      throw filesystemFileReadError('invalidState');
    const committed = await checked(() =>
      source.matchesLastCommit(pinned, read.content, context.signal),
    );
    const after = await vaultValues();
    if ((await checked(() => source.recordedValues())) !== 'absent')
      throw unchecked();
    if (await checked(() => source.isSecretFile(pinned))) throw withheld();
    if (context.signal.aborted) throw canopyCancelledError();
    const { anywhere, words } = savedValuesToFind([...before, ...after]);
    const held = heldInText(read.content, anywhere);
    if (held === 'terminal_codes') throw textOnly();
    if (held === 'secret' || words?.test(read.content)) throw withheld();
    if (!committed) throw uncommitted();
    const shown = createSavedFieldScreen(anywhere)(
      read.content,
      read.content,
      true,
    );
    const content = cut(shown, asked.maxBytes);
    return {
      fileRootId: read.fileRootId,
      relativePath: read.relativePath,
      name: read.name,
      contentKind: read.contentKind,
      encoding: 'utf8',
      content,
      sizeBytes: read.sizeBytes,
      returnedBytes: Buffer.byteLength(content, 'utf8'),
      truncated: content !== shown,
      modifiedAt: read.modifiedAt,
      version: read.version,
      ...(read.catalogRevision !== undefined && {
        catalogRevision: read.catalogRevision,
      }),
    };
  };
}

export interface RemoteDeviceFileTarget {
  readonly canonical: string;
  readonly dev: number;
  readonly ino: number;
}

export interface RegisteredSecretFileIo {
  realpath(path: string): Promise<string>;
  stat(path: string): Promise<{ readonly dev: number; readonly ino: number }>;
}

const NODE_IO: RegisteredSecretFileIo = {
  realpath: (path) => realpath(path),
  stat: (path) => stat(path),
};

interface FileIdentity {
  readonly path: string;
  readonly dev?: number;
  readonly ino?: number;
}

const missing = (error: unknown): boolean => {
  const code: unknown =
    typeof error === 'object' && error !== null
      ? Reflect.get(error, 'code')
      : undefined;
  return code === 'ENOENT' || code === 'ENOTDIR';
};

async function wouldBe(
  path: string,
  io: RegisteredSecretFileIo,
): Promise<string> {
  const rest: string[] = [];
  for (let at = path; dirname(at) !== at; at = dirname(at)) {
    rest.unshift(basename(at));
    try {
      return join(await io.realpath(dirname(at)), ...rest);
    } catch (error) {
      if (!missing(error)) throw unchecked();
    }
  }
  return path;
}

async function registeredIdentity(
  path: string,
  io: RegisteredSecretFileIo,
): Promise<FileIdentity> {
  let resolved: string;
  try {
    resolved = await io.realpath(path);
  } catch (error) {
    if (missing(error)) return { path: await wouldBe(path, io) };
    throw unchecked();
  }
  const stats = await io.stat(resolved).catch((error: unknown) => {
    if (missing(error)) return null;
    throw unchecked();
  });
  return stats
    ? { path: resolved, dev: stats.dev, ino: stats.ino }
    : { path: resolved };
}

export async function matchesRegisteredSecretFile(
  target: RemoteDeviceFileTarget,
  registeredPaths: readonly string[],
  io: RegisteredSecretFileIo = NODE_IO,
): Promise<boolean> {
  const names = namesOfSecretFile(target.canonical);
  for (const path of registeredPaths) {
    const registered = await registeredIdentity(path, io);
    if (names.includes(registered.path)) return true;
    if (registered.dev === target.dev && registered.ino === target.ino)
      return true;
  }
  return false;
}

function recordedObjectsOnly(
  environment: Readonly<Record<string, string | undefined>>,
): GitChildEnvironment {
  const kept: Record<string, string> = {};
  for (const [name, value] of Object.entries(environment))
    if (value !== undefined) kept[name] = value;
  return { ...kept, GIT_NO_REPLACE_OBJECTS: '1' };
}

const noCommittedCopy = (error: GitRepositoryReadError): boolean =>
  error.code === 'output_limit' ||
  (error.exitCode === 128 && !error.lazyFetchBlocked);

async function isCommittedText(
  path: string,
  text: string,
  git: GitRepositoryReader,
  invocation: GitRepositoryReadInvocation,
): Promise<boolean> {
  const directory = dirname(path);
  const top = await git
    .read({ kind: 'toplevel', directory }, directory, invocation)
    .catch((error: unknown) => {
      if (error instanceof GitRepositoryReadError && error.notGitRepository)
        return null;
      throw error;
    });
  if (top === null) return false;
  const root = top.replace(/\r?\n$/, '');
  const blob = await git
    .readBlob?.(
      {
        kind: 'blob-content',
        revision: 'HEAD',
        filePath: relative(root, path),
        maxBytes: WORKER_FILESYSTEM_FILE_READ_MAX_BYTES,
        truncateAtMaxBytes: false,
      },
      root,
      invocation,
    )
    .catch((error: unknown) => {
      if (error instanceof GitRepositoryReadError && noCommittedCopy(error))
        return null;
      throw error;
    });
  return blob?.data.equals(Buffer.from(text, 'utf8')) === true;
}

export function createDaemonRemoteDeviceFileReadSource(options: {
  readonly dataRoot: string;
  readonly secureDataRoot: string;
  readonly git: () => GitRepositoryReader | undefined;
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly vault: SavedSecretValues;
  readonly resolveScope: (
    scope: CanopyWorkspaceScope,
  ) => Promise<FilesystemScopeDependencies>;
}): RemoteDeviceFileReadSource {
  const { dataRoot, secureDataRoot, git, vault, resolveScope } = options;
  const environment = recordedObjectsOnly(options.environment);
  const overridden = Object.keys(options.environment).some((name) =>
    REPOSITORY_OVERRIDE.test(name),
  );
  const target = async (
    params: WorkerFilesystemFileReadParams,
  ): Promise<RemoteDeviceFileTarget> =>
    resolveFilesystemScopeFile(params, await resolveScope(params.scope));
  return {
    vaultPaths: () => vault.paths(),
    vaultValues: async (signal) => {
      if (await settingsOnlyInOldFile({ dataRoot, secureDataRoot }))
        throw unchecked();
      return vault.values(signal);
    },
    matchesLastCommit: async (params, text, signal) => {
      const { canonical } = await target(params);
      const reader = git();
      if (!reader || overridden) throw unchecked();
      const limit = AbortSignal.any([
        signal,
        AbortSignal.timeout(GIT_TIMEOUT_MS),
      ]);
      return isCommittedText(canonical, text, reader, {
        signal: limit,
        environment,
      });
    },
    recordedValues: async () =>
      (await readAgentSecretFolderPresence({ dataRoot })).values,
    isSecretFile: (params) =>
      secretFileOnLastSnapshot(
        () => target(params),
        () => readAgentSecretFolderPresence({ dataRoot }),
      ),
  };
}

export async function secretFileOnLastSnapshot(
  lookup: () => Promise<RemoteDeviceFileTarget>,
  snapshot: () => Promise<AgentSecretFolderPresence>,
  match: (
    target: RemoteDeviceFileTarget,
    paths: readonly string[],
  ) => Promise<boolean> = matchesRegisteredSecretFile,
): Promise<boolean> {
  const target = await lookup();
  const seen = registeredIn(await snapshot());
  if (seen.length === 0) return false;
  if (await match(target, seen)) return true;
  const again = registeredIn(await snapshot());
  if (again.join('\n') !== seen.join('\n')) throw unchecked();
  return false;
}

function registeredIn(presence: AgentSecretFolderPresence): readonly string[] {
  if (presence.values !== 'absent') throw unchecked();
  if (presence.secretFiles === 'unknown') throw unchecked();
  return presence.secretFiles;
}
