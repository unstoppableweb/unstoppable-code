import { constants, type BigIntStats } from 'node:fs';
import {
  lstat,
  open,
  readdir,
  realpath,
  type FileHandle,
} from 'node:fs/promises';
import { extname, isAbsolute, join, resolve, sep } from 'node:path';
import {
  CORE_WORKSPACE_PROMPT_FILE_ERROR_CODES,
  CORE_WORKSPACE_PROMPT_FILE_MAX_CONTENT_LENGTH,
  type CanopyErrorKind,
  type CoreWorkspacePromptFileReadParams,
  type CoreWorkspacePromptFileReadResult,
} from '@canopy/protocol/canopy-core';
import {
  APP_ADVISOR_PROJECT_ID,
  isBotProjectId,
  isReservedProjectId,
  STANDALONE_CHAT_PROJECT_ID,
} from '@canopy/protocol/chat-targets';
import type { PlatformOperatingSystem } from '../../platform/platform-services';
import { CanopyOperationError } from '../../runtime/errors';
import { parseFrontmatterAndBody } from '../catalog/frontmatter';
import { IdentifierValidationError, validateId } from '../identifiers';
import { isErrnoException } from '../type-guards';
import { readNodeW5File } from '../w5/file-store';
import { createW5RecordImageReaders } from '../w5/record-image-repositories';
import { resolveCoworkWorkspaceRoot } from './cowork-attachments';
import { workspaceTextItemsFolder } from './workspace-text-item-paths';

const MAX_ATTEMPTS = 3;
const MAX_FILE_BYTES = 4 * CORE_WORKSPACE_PROMPT_FILE_MAX_CONTENT_LENGTH;
const OPEN_FLAGS =
  constants.O_RDONLY |
  (constants.O_NOFOLLOW ?? 0) |
  (constants.O_NONBLOCK ?? 0);

export interface DaemonWorkspacePromptFileIo {
  open(path: string, flags: number): Promise<FileHandle>;
}

export interface DaemonWorkspacePromptFileReaderOptions {
  readonly dataRoot: string;
  readonly platform?: PlatformOperatingSystem;
  readonly coworkManagedDirName: string;
  readonly customBotHome?: (projectId: string) => Promise<string>;
  readonly io?: DaemonWorkspacePromptFileIo;
}

interface PromptFolder {
  readonly root: string;
  readonly folder: string;
  readonly links: 'none' | 'inside-folder' | 'inside-root';
}

function refusal(
  kind: CanopyErrorKind,
  code: keyof typeof CORE_WORKSPACE_PROMPT_FILE_ERROR_CODES,
  message: string,
  cause?: unknown,
): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind,
      code: CORE_WORKSPACE_PROMPT_FILE_ERROR_CODES[code],
      message,
      retry: { kind: code === 'changed' ? 'same_request' : 'never' },
    },
    cause,
  );
}

function outsideFolder(): CanopyOperationError {
  return refusal(
    'permission_denied',
    'outsideFolder',
    'Prompt path is outside the project prompts directory',
  );
}

function notFound(cause?: unknown): CanopyOperationError {
  return refusal(
    'not_found',
    'notFound',
    'The prompt file was not found.',
    cause,
  );
}

function ownerUnavailable(cause?: unknown): CanopyOperationError {
  return refusal(
    'failed_precondition',
    'ownerUnavailable',
    'The owner of this prompt is not available.',
    cause,
  );
}

function fileFailure(error: unknown): unknown {
  if (error instanceof CanopyOperationError || !isErrnoException(error))
    return error;
  if (error.code === 'ENOENT' || error.code === 'ENOTDIR')
    return notFound(error);
  if (error.code === 'EACCES' || error.code === 'EPERM')
    return refusal(
      'failed_precondition',
      'unreadable',
      'The prompt file could not be read.',
      error,
    );
  if (error.code === 'ELOOP') return outsideFolder();
  return error;
}

function isStrictlyInside(parent: string, child: string): boolean {
  return child.startsWith(parent.endsWith(sep) ? parent : `${parent}${sep}`);
}

function namesInside(folder: string, path: string): readonly string[] {
  if (
    !isAbsolute(path) ||
    path.includes('\0') ||
    resolve(path) !== path ||
    !isStrictlyInside(folder, path)
  )
    throw outsideFolder();
  return path.slice(folder.length + 1).split(sep);
}

async function assertExactNames(
  folder: string,
  names: readonly string[],
): Promise<void> {
  let current = folder;
  for (const name of names) {
    if (!(await readdir(current)).includes(name)) throw notFound();
    current = join(current, name);
  }
}

function isSameFile(left: BigIntStats, right: BigIntStats): boolean {
  if (left.dev !== right.dev || left.ino !== right.ino) return false;
  return (
    left.ino !== 0n ||
    (left.size === right.size && left.mtimeNs === right.mtimeNs)
  );
}

async function readBounded(handle: FileHandle): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  while (size <= MAX_FILE_BYTES) {
    const chunk = Buffer.allocUnsafe(64 * 1024);
    const { bytesRead } = await handle.read(chunk, 0, chunk.length, size);
    if (bytesRead === 0) break;
    chunks.push(chunk.subarray(0, bytesRead));
    size += bytesRead;
  }
  return Buffer.concat(chunks, size);
}

function tooLarge(): CanopyOperationError {
  return refusal(
    'failed_precondition',
    'tooLarge',
    'The prompt file is too large.',
  );
}

async function resolvePromptFile(
  { root, folder, links }: PromptFolder,
  path: string,
): Promise<string> {
  const [realRoot, realFolder, realFile] = await Promise.all([
    realpath(root),
    realpath(folder),
    realpath(path),
  ]);
  if (
    !isStrictlyInside(realRoot, realFolder) ||
    !isStrictlyInside(realFolder, realFile) ||
    (links !== 'inside-root' && (realRoot !== root || realFolder !== folder)) ||
    (links === 'none' && realFile !== path)
  )
    throw outsideFolder();
  return realFile;
}

async function readPromptFile(
  promptFolder: PromptFolder,
  path: string,
  io: DaemonWorkspacePromptFileIo,
): Promise<string> {
  const names = namesInside(promptFolder.folder, path);
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
    const realFile = await resolvePromptFile(promptFolder, path);
    await assertExactNames(promptFolder.folder, names);
    if (extname(realFile).toLowerCase() !== '.md')
      throw refusal(
        'failed_precondition',
        'notMarkdown',
        'Prompt path must reference a Markdown file',
      );
    const named = await lstat(realFile, { bigint: true });
    if (!named.isFile())
      throw refusal(
        'failed_precondition',
        'notMarkdown',
        'Prompt path must reference a Markdown file',
      );
    let handle: FileHandle;
    try {
      handle = await io.open(realFile, OPEN_FLAGS);
    } catch (error) {
      if (
        isErrnoException(error) &&
        (error.code === 'ELOOP' || error.code === 'ENOENT')
      )
        continue;
      throw error;
    }
    try {
      const opened = await handle.stat({ bigint: true });
      const stillNamed =
        (await resolvePromptFile(promptFolder, path)) === realFile &&
        isSameFile(await lstat(realFile, { bigint: true }), opened);
      if (!stillNamed || !opened.isFile()) continue;
      const bytes = await readBounded(handle);
      if (bytes.length > MAX_FILE_BYTES) throw tooLarge();
      const { body } = parseFrontmatterAndBody(bytes.toString('utf8'));
      if (body.length > CORE_WORKSPACE_PROMPT_FILE_MAX_CONTENT_LENGTH)
        throw tooLarge();
      return body;
    } finally {
      await handle.close();
    }
  }
  throw refusal(
    'conflict',
    'changed',
    'The prompt file changed while it was being read.',
  );
}

export function createDaemonWorkspacePromptFileReader(
  options: DaemonWorkspacePromptFileReaderOptions,
): (
  params: CoreWorkspacePromptFileReadParams,
) => Promise<CoreWorkspacePromptFileReadResult> {
  const { dataRoot, platform, coworkManagedDirName } = options;
  const io = options.io ?? { open };
  const workspacesRoot = join(dataRoot, 'workspaces');
  const index = createW5RecordImageReaders({
    root: () => workspacesRoot,
    store: { read: readNodeW5File },
  }).index(() => undefined);

  const managed = (
    root: string,
    links: PromptFolder['links'],
  ): PromptFolder => ({
    root,
    folder: join(root, coworkManagedDirName, 'prompts'),
    links,
  });

  const promptFolderOf = async (workspaceId: string): Promise<PromptFolder> => {
    if (workspaceId === APP_ADVISOR_PROJECT_ID)
      return managed(
        join(dataRoot, 'app-workspaces', APP_ADVISOR_PROJECT_ID, 'home'),
        'inside-root',
      );
    if (isBotProjectId(workspaceId)) {
      if (!options.customBotHome) throw ownerUnavailable();
      let home: string;
      try {
        home = await options.customBotHome(workspaceId);
      } catch (error) {
        throw ownerUnavailable(error);
      }
      return managed(home, 'none');
    }
    if (!platform || isReservedProjectId(workspaceId)) throw ownerUnavailable();
    const cowork = await resolveCoworkWorkspaceRoot(
      dataRoot,
      workspaceId,
      platform,
    );
    if (cowork.kind === 'cowork')
      return managed(
        cowork.externalRoot ?? join(workspacesRoot, cowork.workspaceId, 'home'),
        'inside-root',
      );
    if (cowork.workspaceId === STANDALONE_CHAT_PROJECT_ID)
      return managed(
        join(workspacesRoot, STANDALONE_CHAT_PROJECT_ID, 'home'),
        'inside-root',
      );
    const stored = await index.readStored();
    if (stored.authority === 'unreadable')
      throw new CanopyOperationError({
        kind: 'unavailable',
        message: 'The workspace list cannot be read right now. Try again.',
        retry: { kind: 'same_request' },
      });
    const folder = workspaceTextItemsFolder(dataRoot, workspaceId, 'prompt');
    if (folder === null || !stored.entries.some(({ id }) => id === workspaceId))
      throw ownerUnavailable();
    return {
      root: join(workspacesRoot, workspaceId),
      folder,
      links: 'inside-folder',
    };
  };

  return async ({ workspaceId, path }) => {
    try {
      validateId(workspaceId, 'projectId');
    } catch (error) {
      if (error instanceof IdentifierValidationError)
        throw new CanopyOperationError({
          kind: 'invalid_argument',
          message: error.message,
          retry: { kind: 'never' },
        });
      throw error;
    }
    const promptFolder = await promptFolderOf(workspaceId);
    try {
      return { content: await readPromptFile(promptFolder, path, io) };
    } catch (error) {
      throw fileFailure(error);
    }
  };
}
