import { isSafeCodexInlineImage } from '@canopy/agent-transcript/lib/codex-tool-images';
import { classifyError } from '@canopy/protocol/app-errors/classification';
import { open, realpath, stat, writeFile } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { type Stats } from 'node:fs';
import {
  decodedPreviewKind,
  documentPreviewMaxBytes,
} from '@canopy/protocol/document-preview';
import { FileSaveConflictError } from '@canopy/protocol/file-save-conflict';
import { FileSaveValidationError } from '@canopy/protocol/file-image-save';
import { createImageFile, decodeImageSave } from '../lib/create-image-file';
import { basename, extname, isAbsolute, join, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  BrowserWindow,
  dialog,
  nativeImage,
  shell,
  type IpcMainInvokeEvent,
} from 'electron';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import type { ChatImageBlockReadRequest } from '@canopy/desktop-shared/types';
import { isLiveChatOfTask } from '../remote-control/host/live-chat-query';
import {
  pairedChatRequest,
  readChatForPairedComputer,
} from '../remote-control/host/paired-chat-access';
import { cutPairedImage } from '../remote-control/host/paired-chat-fields';
import { storedMessageId } from '../remote-control/host/paired-message-ids';
import { PIPELINE_EDITOR_PROJECT_ID } from '@canopy/desktop-shared/types';
import type {
  FileDocumentBytesRequest,
  FileDocumentBytesResponse,
  FileContentRequest,
  FileContentResponse,
  FileReferenceResolveRequest,
  FileReferenceResolveResponse,
  FilePreviewRequest,
  FilePreviewResponse,
  OpenExternalFileRequest,
  SaveFileContentRequest,
  SaveFileContentResponse,
  ShowFilesWorkspaceTarget,
  ShowInFinderRequest,
  WorkflowAttachmentPreviewRequest,
  WorkflowAttachmentPreviewResponse,
} from '@canopy/desktop-shared/types';
import { getCodexRuntimeService } from '../codex/runtime-service';
import { getFileBrowserRoots } from '../lib/file-browser-roots';
import {
  openRegularFileForRead,
  readUpTo,
  type AuthorizedRegularFile,
} from '../lib/authorized-file-open';
import { assertExternalFileOpenAllowed } from '../lib/external-file-open';
import { openExternalGuarded } from '../lib/open-external';
import { openChatLinkInDefaultApp } from '../lib/chat-link-default-app';
import { isOwnAppWindowMainFrame } from '../bots/local-person-sender';
import type { ChatLinkDefaultAppResult } from '@canopy/desktop-shared/lib/default-app-links';
import { isPathInside, isWindowsNetworkOrDevicePath } from '../lib/path-safety';
import {
  getWorktreeAttachmentsDir,
  getWorkspaceWorktreeAttachmentsDir,
  getWorkspaceWorktreeRepoDir,
} from '../lib/paths';
import { resolveWorktreeCwd } from '../lib/resolve-worktree';
import {
  assertWorkflowChatScopeAccess,
  assertWorkflowDataPathReadable,
  isWorkflowChatScope,
  selectedWorkflowSelectionRevisionNow,
  WorkflowChatScopeAccessError,
} from '../pipeline-editor/workflow-scope-access';
import {
  remoteBridgeCommitGuard,
  resolveRemoteBridgeSender,
} from '../remote-control/host/bridge-window';
import { readWorkflowArchiveAttachmentOnDaemon } from '../canopy-runtime/daemon-chat-stored-attachments';
import { isDaemonRoutableWindowSender } from '../canopy-runtime/daemon-routable-caller';
import {
  validateAbsolutePath,
  validateId,
  validateMessageAnchorId,
} from '../lib/validation';
import { assertWritableScope } from '../lib/read-only-scope';
import { getWorkspaceType } from '../lib/workspace-registry';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import {
  WORKER_FILESYSTEM_GRANTS,
  WORKER_FILESYSTEM_PATH_PREVIEW_READ_ERROR_CODES,
  type CanopyCallerDescriptor,
  type WorkerFilesystemPathPreview,
} from '@canopy/protocol/canopy-core';
import { classifyFileContentKind } from '@canopy/core-runtime/node';
import type { DesktopCanopyDispatcher } from '../canopy-runtime/desktop-runtime';
import { toLegacyFileSaveError } from '../canopy-runtime/worker-filesystem-mutation-adapter';
import { legacyOperationError } from '../canopy-runtime/daemon-error-carrier';
import { legacyFilesReadUnavailable } from '../canopy-runtime/daemon-files-route';
import { legacyDocumentBytesReadUnavailable } from '../canopy-runtime/daemon-document-bytes-route';
import { readPathPreviewOnDaemon } from '../canopy-runtime/daemon-path-preview-route';
import { canonicalFileContent } from '@canopy/desktop-shared/file-content-projection';
import type { DesktopIpcCallerResolver } from './file-tree';
import { registerIpcHandler } from './register';
import {
  isWorkspaceNotFoundError,
  readWorkspaceConfigForIpc,
  type WorkspaceReadIpcOptions,
} from './workspace-reads';
import {
  secretSafeView,
  secretViewFileHoldsSecrets,
  SecretViewHiddenError,
  SecretViewUnavailableError,
} from '../agent-secrets/view-redaction';
import type {
  Screened,
  SecretSafeReply,
} from '../agent-secrets/secret-safe-view';
import { guardBotEntry, guardStoredBotPath } from '../bots/bot-entry-guard';
import { AGENT_SECRET_VALUE_MAX_LENGTH } from '@canopy/protocol/agent-secrets';
import {
  REMOTE_CONTROL_FILE_READ_RANGE_MAX_FILE_BYTES,
  RemoteControlFileReadRangeRequestSchema,
  type RemoteControlFileReadRangeReply,
} from '@canopy/protocol/remote-control/file-read-range';

type FileContentKind = FilePreviewResponse['kind'];

const VIDEO_FRAME_SIZE = { width: 96, height: 96 };

const IMAGE_MIME_MAP: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.bmp': 'image/bmp',
};

const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_FULL_TEXT_BYTES = 5 * 1024 * 1024;
const MAX_EDIT_TEXT_BYTES = MAX_FULL_TEXT_BYTES;

function classifyExtension(absolutePath: string): FileContentKind {
  return classifyFileContentKind(absolutePath);
}

function previewReadFailure({
  errorCode,
  message,
}: Extract<WorkerFilesystemPathPreview, { kind: 'failed' }>): Error {
  const native = Object.assign(new Error(message), { code: errorCode });
  if (
    errorCode !== 'ENOENT' &&
    errorCode !== 'ENOTDIR' &&
    errorCode !== 'EISDIR'
  )
    return native;
  const local = new Error(message);
  Object.defineProperty(local, 'cause', { value: native });
  return classifyError(local, 'external.state_changed');
}

async function readTextSlice(
  absolutePath: string,
  maxBytes: number,
): Promise<string> {
  const fh = await open(absolutePath, 'r');
  try {
    return await readTextSliceFromHandle(fh, maxBytes);
  } finally {
    await fh.close();
  }
}

async function readTextSliceFromHandle(
  fileHandle: FileHandle,
  maxBytes: number,
): Promise<string> {
  const buffer = Buffer.alloc(maxBytes);
  const { bytesRead } = await fileHandle.read(buffer, 0, maxBytes, 0);
  const slice = buffer.subarray(0, bytesRead);
  if (slice.includes(0)) {
    return '';
  }
  return slice.toString('utf8');
}

function documentViewKind(absolutePath: string): 'bytes' | 'decoded' {
  return decodedPreviewKind(absolutePath) === null ? 'bytes' : 'decoded';
}

function buildUnsupportedResponse(
  filename: string,
  sizeBytes: number,
  modifiedAtMs: number,
): FilePreviewResponse {
  return {
    kind: 'unsupported',
    content: '',
    filename,
    sizeBytes,
    truncated: false,
    modifiedAtMs,
  };
}

function buildMissingResponse(filename: string): FileContentResponse {
  return {
    kind: 'missing',
    content: '',
    filename,
    sizeBytes: 0,
    truncated: false,
    modifiedAtMs: 0,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function getErrorCode(error: unknown): string | undefined {
  if (!isRecord(error)) {
    return undefined;
  }
  const code = error.code;
  return typeof code === 'string' ? code : undefined;
}

function isPathInsideRoot(resolvedPath: string, rootPath: string): boolean {
  return (
    resolvedPath === rootPath || resolvedPath.startsWith(`${rootPath}${sep}`)
  );
}

async function resolveAllowedShowInFinderPath(
  request: ShowInFinderRequest,
): Promise<string> {
  validateAbsolutePath(request.absolutePath, 'absolutePath');
  if (isWindowsNetworkOrDevicePath(request.absolutePath)) {
    throw new Error(
      'Invalid absolutePath: network and device paths are not allowed',
    );
  }

  const { projectId, worktreeId } = request;
  const hasProjectId = projectId !== undefined;
  const hasWorktreeId = worktreeId !== undefined;
  if (hasProjectId !== hasWorktreeId) {
    throw new Error(
      'Invalid file-manager scope: projectId and worktreeId must be provided together',
    );
  }
  if (!hasProjectId || !hasWorktreeId) {
    return request.absolutePath;
  }

  validateId(projectId, 'projectId');
  validateId(worktreeId, 'worktreeId');
  const resolvedTarget = await realpath(request.absolutePath);
  const { roots } = await getFileBrowserRoots(projectId, worktreeId);
  for (const root of roots) {
    try {
      const resolvedRoot = await realpath(root.absolutePath);
      if (isPathInside(resolvedRoot, resolvedTarget)) {
        return resolvedTarget;
      }
    } catch {}
  }

  throw new Error(
    'Invalid absolutePath: target must be inside the active worktree',
  );
}

function createFileUrlFromAbsolutePath(pathValue: string): URL {
  return pathToFileURL(pathValue, {
    windows:
      /^[a-zA-Z]:[\\/]/.test(pathValue) ||
      pathValue.startsWith('\\\\') ||
      pathValue.startsWith('//'),
  });
}

async function resolveTranscriptFileReference(
  dispatcher: FilePreviewDispatcher,
  resolveCaller: DesktopIpcCallerResolver,
  event: IpcMainInvokeEvent,
  request: FileReferenceResolveRequest,
): Promise<FileReferenceResolveResponse> {
  const { canonicalResult, legacyResult } =
    await dispatcher.queryLinkResolveForLegacyIpc(
      {
        scope: {
          workspaceId: request.projectId,
          worktreeId: request.worktreeId,
        },
        mode: 'transcript',
        href: request.href,
      },
      { caller: resolveCaller(event) },
      { sender: event.sender },
    );
  if (!legacyResult || !canonicalResult) return null;
  return {
    ...legacyResult,
    canonical: {
      fileRootId: canonicalResult.fileRootId,
      relativePath: canonicalResult.relativePath,
      name: canonicalResult.name,
      kind: canonicalResult.kind,
    },
  };
}

async function resolveFileReference(
  dispatcher: FilePreviewDispatcher,
  resolveCaller: DesktopIpcCallerResolver,
  event: IpcMainInvokeEvent,
  request: FileReferenceResolveRequest,
): Promise<FileReferenceResolveResponse> {
  if (request.mode === 'transcript')
    return resolveTranscriptFileReference(
      dispatcher,
      resolveCaller,
      event,
      request,
    );
  const { legacyResult } = await dispatcher.queryLinkResolveForLegacyIpc(
    {
      scope: { workspaceId: request.projectId, worktreeId: request.worktreeId },
      mode: 'markdown',
      href: request.href,
      baseFilePath: request.baseFilePath,
    },
    { caller: resolveCaller(event) },
    { sender: event.sender },
  );
  return legacyResult;
}

async function openCodexGeneratedImage(
  absolutePath: string,
): Promise<AuthorizedRegularFile> {
  const { codexHome } = await getCodexRuntimeService().getCanonicalState();
  const root = await realpath(join(codexHome, 'generated_images'));
  return openRegularFileForRead(absolutePath, { paths: [root] });
}

const IMAGE_READ_SLOTS = 4;
const IMAGE_READ_WAITERS = 256;
const IMAGE_READ_WAIT_MS = 20_000;
let imageReads = 0;
const imageReadQueue: Array<() => void> = [];

async function takeImageRead(): Promise<(() => void) | undefined> {
  if (imageReads < IMAGE_READ_SLOTS) imageReads += 1;
  else if (imageReadQueue.length >= IMAGE_READ_WAITERS) return;
  else if (
    !(await new Promise<boolean>((resolve) => {
      const admit = (): void => (clearTimeout(timer), resolve(true));
      const timer = setTimeout(() => {
        imageReadQueue.splice(imageReadQueue.indexOf(admit), 1);
        resolve(false);
      }, IMAGE_READ_WAIT_MS);
      imageReadQueue.push(admit);
    }))
  )
    return;
  return () => {
    const next = imageReadQueue.shift();
    if (next) next();
    else imageReads -= 1;
  };
}

type ImageBlockReply = { dataUrl: string } | { busy: true } | null;

async function readChatImageBlock(
  dispatcher: FilePreviewDispatcher,
  caller: ReturnType<DesktopIpcCallerResolver>,
  request: ChatImageBlockReadRequest,
  live = (): Promise<boolean> => isLiveChatOfTask(request),
): Promise<ImageBlockReply> {
  if (!(await live())) return null;
  const { legacyResult: page } =
    await dispatcher.queryChatTranscriptBlocksForLegacyIpc(
      {
        scope: {
          workspaceId: request.projectId,
          worktreeId: request.worktreeId,
          chatId: request.chatId,
        },
        messageId: request.messageId,
        firstBlockOrdinal: request.blockOrdinal,
        limit: 1,
      },
      { caller },
    );
  const block = page.blocks[0];
  if (
    page.messageId !== request.messageId ||
    page.firstBlockOrdinal !== request.blockOrdinal ||
    block?.type !== 'image'
  )
    return null;
  if (block.path === '')
    return isSafeCodexInlineImage(block.dataUrl) && (await live())
      ? { dataUrl: block.dataUrl }
      : null;
  const release = await takeImageRead();
  if (release === undefined) return { busy: true };
  const opened = await openCodexGeneratedImage(block.path).catch(
    (error: unknown) => {
      release();
      throw error;
    },
  );
  try {
    if (classifyExtension(opened.absolutePath) !== 'image') return null;
    const content = await readImageContent(
      opened.absolutePath,
      basename(opened.absolutePath),
      opened.fileStat.size,
      opened.fileStat.mtimeMs,
      opened.fileHandle,
    );
    if (content.kind !== 'image') return null;
    await secretSafeView({
      kind: 'bytes',
      bytes: content.content,
      paths: [block.path, opened.absolutePath],
    });
    return (await live()) ? { dataUrl: content.content } : null;
  } finally {
    try {
      await opened.fileHandle.close();
    } finally {
      release();
    }
  }
}

async function buildAllowedSaveRoots(
  projectId: string,
  worktreeId: string,
  workspaceRead?: WorkspaceReadIpcOptions,
): Promise<string[]> {
  const workspaceType = getWorkspaceType(projectId);
  if (workspaceType === 'multi-repo') {
    let repos: ReadonlyArray<{ readonly id: string }> = [];
    try {
      const config = await readWorkspaceConfigForIpc(
        projectId,
        'ipc-file-preview',
        workspaceRead,
      );
      repos = config.repos;
    } catch (error) {
      if (!isWorkspaceNotFoundError(error)) throw toLegacyFileSaveError(error);
    }
    const roots: string[] = [
      resolveWorktreeCwd(projectId, worktreeId),
      ...repos.map((repo) =>
        getWorkspaceWorktreeRepoDir(projectId, worktreeId, repo.id),
      ),
    ];
    roots.push(getWorkspaceWorktreeAttachmentsDir(projectId, worktreeId));
    return roots;
  }

  return [
    resolveWorktreeCwd(projectId, worktreeId),
    getWorktreeAttachmentsDir(projectId, worktreeId),
  ];
}

async function ensureFileIsWithinAllowedRoots(
  absolutePath: string,
  allowedRoots: string[],
): Promise<string> {
  let resolvedFilePath: string;
  try {
    resolvedFilePath = await realpath(absolutePath);
  } catch (error) {
    if (getErrorCode(error) === 'ENOENT') {
      throw new Error(`Cannot save non-existent file: ${absolutePath}`);
    }
    throw error instanceof Error ? error : new Error(String(error));
  }

  for (const rootPath of allowedRoots) {
    let resolvedRootPath: string;
    try {
      resolvedRootPath = await realpath(rootPath);
    } catch {
      continue;
    }

    if (isPathInsideRoot(resolvedFilePath, resolvedRootPath)) {
      return resolvedFilePath;
    }
  }

  throw new Error(`Cannot save file outside allowed worktree roots`);
}

async function readImageContent(
  absolutePath: string,
  filename: string,
  sizeBytes: number,
  modifiedAtMs: number,
  fileHandle?: FileHandle,
): Promise<FilePreviewResponse> {
  const extension = extname(absolutePath).toLowerCase();
  if (sizeBytes > MAX_IMAGE_BYTES) {
    return buildUnsupportedResponse(filename, sizeBytes, modifiedAtMs);
  }
  const handle = fileHandle ?? (await open(absolutePath, 'r'));
  let data: Buffer;
  try {
    data = await readUpTo(handle, MAX_IMAGE_BYTES + 1);
  } finally {
    if (!fileHandle) await handle.close();
  }
  if (data.length > MAX_IMAGE_BYTES) {
    return buildUnsupportedResponse(filename, sizeBytes, modifiedAtMs);
  }
  const mime = IMAGE_MIME_MAP[extension] ?? 'application/octet-stream';
  const dataUrl = `data:${mime};base64,${data.toString('base64')}`;
  return {
    kind: 'image',
    content: dataUrl,
    filename,
    sizeBytes,
    truncated: false,
    modifiedAtMs,
  };
}

async function readVideoFrame(
  resolvedPath: string,
  filename: string,
  sizeBytes: number,
  modifiedAtMs: number,
): Promise<FilePreviewResponse> {
  try {
    const image = await nativeImage.createThumbnailFromPath(
      resolvedPath,
      VIDEO_FRAME_SIZE,
    );
    if (image.isEmpty()) {
      return buildUnsupportedResponse(filename, sizeBytes, modifiedAtMs);
    }
    return {
      kind: 'image',
      content: image.toDataURL(),
      filename,
      sizeBytes,
      truncated: false,
      modifiedAtMs,
    };
  } catch {
    return buildUnsupportedResponse(filename, sizeBytes, modifiedAtMs);
  }
}

async function readTextContent(
  absolutePath: string,
  filename: string,
  sizeBytes: number,
  modifiedAtMs: number,
  kind: 'text' | 'markdown' | 'html',
  maxBytes: number,
  fileHandle?: FileHandle,
): Promise<FilePreviewResponse> {
  const text = fileHandle
    ? await readTextSliceFromHandle(fileHandle, maxBytes)
    : await readTextSlice(absolutePath, maxBytes);
  if (text === '' && sizeBytes > 0) {
    return buildUnsupportedResponse(filename, sizeBytes, modifiedAtMs);
  }
  return {
    kind,
    content: text,
    filename,
    sizeBytes,
    truncated: sizeBytes > maxBytes,
    modifiedAtMs,
  };
}

export function rethrowLegacyFileReadError(error: unknown): never {
  const outage =
    legacyFilesReadUnavailable(error) ??
    legacyDocumentBytesReadUnavailable(error);
  if (outage) throw outage;
  if (error instanceof CanopyOperationError) {
    if (error.runtimeCause instanceof Error) throw error.runtimeCause;
    throw legacyOperationError(error);
  }
  throw error;
}

type FilePreviewDispatcher = Pick<
  DesktopCanopyDispatcher,
  | 'query'
  | 'queryFileContentForLegacyIpc'
  | 'queryDocumentBytesForLegacyIpc'
  | 'queryDocumentBytesChunkForLegacyIpc'
  | 'queryLinkResolveForLegacyIpc'
  | 'saveTextFileForLegacyIpc'
  | 'queryChatTranscriptBlocksForLegacyIpc'
>;

type FileOnlyContentRequest = Omit<FileContentRequest, 'absolutePath'> & {
  absolutePath?: undefined;
};

async function readScopedFileContent(
  dispatcher: FilePreviewDispatcher,
  resolveCaller: DesktopIpcCallerResolver,
  event: IpcMainInvokeEvent,
  request: FileContentRequest | FileOnlyContentRequest,
  target: ShowFilesWorkspaceTarget,
): Promise<FileContentResponse> {
  validateId(target.projectId, 'projectId');
  validateId(target.worktreeId, 'worktreeId');
  try {
    const { canonicalResult, legacyResult } =
      await dispatcher.queryFileContentForLegacyIpc(
        {
          scope: {
            workspaceId: target.projectId,
            worktreeId: target.worktreeId,
          },
          ...(request.absolutePath !== undefined && {
            absolutePath: request.absolutePath,
          }),
          ...(request.file && {
            file: {
              fileRootId: request.file.fileRootId,
              relativePath: request.file.relativePath,
            },
          }),
        },
        { caller: resolveCaller(event) },
        { sender: event.sender },
      );
    return request.file && canonicalResult
      ? { ...legacyResult, canonical: canonicalFileContent(canonicalResult) }
      : legacyResult;
  } catch (error) {
    return rethrowLegacyFileReadError(error);
  }
}

const RANGE_SECRET_SCREEN_MARGIN_BYTES = 9 * AGENT_SECRET_VALUE_MAX_LENGTH;

async function readScopedFileRange(
  dispatcher: FilePreviewDispatcher,
  resolveCaller: DesktopIpcCallerResolver,
  event: IpcMainInvokeEvent,
  input: unknown,
): Promise<SecretSafeReply<RemoteControlFileReadRangeReply>> {
  const parsed = RemoteControlFileReadRangeRequestSchema.safeParse(input);
  if (!parsed.success) throw new Error('Invalid file range request');
  const request = parsed.data;
  const target = request.workspaceTarget;
  validateAbsolutePath(request.absolutePath, 'absolutePath');
  validateId(target.projectId, 'projectId');
  validateId(target.worktreeId, 'worktreeId');
  await assertWorkflowDataPathReadable(
    await realpath(request.absolutePath).catch(() => request.absolutePath),
  );
  const windowStart = Math.max(
    0,
    request.offset - RANGE_SECRET_SCREEN_MARGIN_BYTES,
  );
  const lead = request.offset - windowStart;
  let outcome;
  try {
    outcome = await dispatcher.queryDocumentBytesChunkForLegacyIpc(
      {
        scope: {
          workspaceId: target.projectId,
          worktreeId: target.worktreeId,
        },
        absolutePath: request.absolutePath,
        offset: windowStart,
        maxChunkBytes: lead + request.length + RANGE_SECRET_SCREEN_MARGIN_BYTES,
        maxFileBytes: REMOTE_CONTROL_FILE_READ_RANGE_MAX_FILE_BYTES,
        ...(request.version !== undefined && {
          expectedVersion: request.version,
        }),
      },
      { caller: resolveCaller(event) },
      { sender: event.sender },
    );
  } catch (error) {
    return rethrowLegacyFileReadError(error);
  }
  if (outcome.status === 'missing') return { kind: 'missing' };
  if (outcome.status === 'changed') return { kind: 'changed' };
  if (outcome.status === 'too-large')
    return { kind: 'too-large', maxBytes: outcome.maxBytes };
  const { result } = outcome;
  const window = Buffer.from(result.data, 'base64');
  if (result.offset !== windowStart || window.byteLength !== result.bytesRead)
    throw new Error('The file range read returned an unexpected chunk');
  if (request.offset > result.sizeBytes)
    throw new Error('Invalid offset: past the end of the file');
  const paths = [
    ...new Set(
      [outcome.canonicalPath, request.absolutePath].filter(
        (candidate): candidate is string => candidate !== undefined,
      ),
    ),
  ];
  const range = window.subarray(lead, lead + request.length);
  let content: Screened<string>;
  try {
    await secretSafeView({ kind: 'bytes', bytes: window, paths });
    const text = window.toString('utf8');
    const screened = await secretSafeView({
      kind: 'text',
      text,
      cut: false,
      paths,
    });
    if (screened.text !== text) return { kind: 'hidden' };
    const { bytes } = await secretSafeView({
      kind: 'bytes',
      bytes: range.toString('base64'),
    });
    content = bytes;
  } catch (error) {
    if (error instanceof SecretViewHiddenError) return { kind: 'hidden' };
    throw error;
  }
  return {
    kind: 'bytes',
    content,
    offset: request.offset,
    returnedBytes: range.byteLength,
    sizeBytes: result.sizeBytes,
    version: result.version,
  };
}

export async function readLocalFileContent(
  absolutePath: string,
): Promise<FileContentResponse> {
  let fileStat: Stats;
  try {
    fileStat = await stat(absolutePath);
  } catch (error) {
    if (getErrorCode(error) === 'ENOENT')
      return buildMissingResponse(basename(absolutePath));
    throw error;
  }
  const filename = basename(absolutePath);
  const kind = classifyExtension(absolutePath);
  if (kind === 'unsupported')
    return buildUnsupportedResponse(filename, fileStat.size, fileStat.mtimeMs);
  if (kind === 'image')
    return readImageContent(
      absolutePath,
      filename,
      fileStat.size,
      fileStat.mtimeMs,
    );
  return readTextContent(
    absolutePath,
    filename,
    fileStat.size,
    fileStat.mtimeMs,
    kind,
    MAX_FULL_TEXT_BYTES,
  );
}

async function viewedFilePath(request: {
  absolutePath?: string;
  workspaceTarget?: { projectId: string; worktreeId: string };
  file?: { fileRootId: string; relativePath: string };
}): Promise<string> {
  const target = request.workspaceTarget;
  if (!request.file || !target) {
    if (request.absolutePath === undefined)
      throw new SecretViewUnavailableError();
    return request.absolutePath;
  }
  const { roots } = await getFileBrowserRoots(
    target.projectId,
    target.worktreeId,
  );
  const fileRoot = roots.find(
    (root) => root.repoId === request.file?.fileRootId,
  );
  if (!fileRoot) throw new SecretViewUnavailableError();
  return join(fileRoot.absolutePath, ...request.file.relativePath.split('/'));
}

function withSecretSafeView<
  Event,
  Request extends {
    absolutePath?: string;
    workspaceTarget?: { projectId: string; worktreeId: string };
    file?: { fileRootId: string; relativePath: string };
  },
  Response extends { kind: string; content: string; truncated?: boolean },
>(
  handler: (
    event: Event,
    request: Request,
    noteReadFrom: (path: string) => void,
  ) => Promise<Response>,
): (
  event: Event,
  request: Request,
) => Promise<Response & { content: Screened<string> }> {
  return async (event, request) => {
    const readFrom: string[] = [];
    const response = await handler(event, request, (path) => {
      readFrom.push(path);
    });
    if (!response.content) return { ...response, content: '' };
    const viewed = await viewedFilePath(request);
    const paths = [
      ...new Set(
        [viewed, request.absolutePath, ...readFrom].filter(
          (path): path is string => path !== undefined,
        ),
      ),
    ];
    if (
      response.kind !== 'text' &&
      response.kind !== 'markdown' &&
      response.kind !== 'html'
    ) {
      const { bytes } = await secretSafeView({
        kind: 'bytes',
        bytes: response.content,
        paths,
      });
      return { ...response, content: bytes };
    }
    const { text } = await secretSafeView({
      kind: 'text',
      text: response.content,
      cut: response.truncated === true,
      paths,
    });
    return { ...response, content: text };
  };
}

interface FilePreviewAsker {
  readonly sender: IpcMainInvokeEvent['sender'];
  readonly resolveCaller: () => CanopyCallerDescriptor;
}

export function readFilePreview(
  request: FilePreviewRequest,
  asker: FilePreviewAsker,
): Promise<SecretSafeReply<FilePreviewResponse>> {
  return withSecretSafeView(
    (
      _event: null,
      preview: FilePreviewRequest,
      noteReadFrom: (path: string) => void,
    ) => readAbsoluteFilePreview(preview, asker, noteReadFrom),
  )(null, request);
}

async function readAbsoluteFilePreview(
  request: FilePreviewRequest,
  { sender, resolveCaller }: FilePreviewAsker,
  noteReadFrom: (path: string) => void,
): Promise<FilePreviewResponse> {
  if (
    !request ||
    typeof request.absolutePath !== 'string' ||
    !isAbsolute(request.absolutePath)
  )
    throw classifyError(
      new Error('Invalid absolutePath: must be an absolute path'),
      'input.not_accepted',
    );
  const { absolutePath } = request;
  const { resolvedPath, preview } = await readPathPreviewOnDaemon(
    {
      path: absolutePath,
      ...(request.videoFrame === true && { videoFrame: true }),
    },
    { caller: resolveCaller(), sender },
  ).catch((error: unknown) => {
    if (
      error instanceof CanopyOperationError &&
      error.payload.code ===
        WORKER_FILESYSTEM_PATH_PREVIEW_READ_ERROR_CODES.changed
    )
      throw classifyError(
        legacyOperationError(error),
        'external.state_changed',
      );
    return rethrowLegacyFileReadError(error);
  });
  await assertWorkflowDataPathReadable(resolvedPath);
  noteReadFrom(resolvedPath);
  if (preview.kind === 'failed') throw previewReadFailure(preview);
  const filename = basename(absolutePath);
  const { sizeBytes, modifiedAtMs } = preview;
  switch (preview.kind) {
    case 'video':
      return readVideoFrame(resolvedPath, filename, sizeBytes, modifiedAtMs);
    case 'unsupported':
      return buildUnsupportedResponse(filename, sizeBytes, modifiedAtMs);
    case 'image':
      return {
        kind: 'image',
        content: `data:${preview.mediaType};base64,${preview.data}`,
        filename,
        sizeBytes,
        truncated: false,
        modifiedAtMs,
      };
    default:
      return {
        kind: preview.kind,
        content: preview.text,
        filename,
        sizeBytes,
        truncated: preview.truncated,
        modifiedAtMs,
      };
  }
}

export function registerFilePreviewHandlers(
  dispatcher: FilePreviewDispatcher,
  resolveCaller: DesktopIpcCallerResolver,
  appWindows: () => readonly (BrowserWindow | null)[] = () => [],
): void {
  registerIpcHandler(
    IPC_CHANNELS.fileReferenceResolve,
    async (
      event,
      request: FileReferenceResolveRequest,
    ): Promise<FileReferenceResolveResponse> => {
      validateId(request.projectId, 'projectId');
      validateId(request.worktreeId, 'worktreeId');
      return resolveFileReference(dispatcher, resolveCaller, event, request);
    },
  );

  registerIpcHandler(
    IPC_CHANNELS.fileShowInFinder,
    async (_event, request: ShowInFinderRequest): Promise<void> => {
      if (request.projectId) assertWritableScope(request.projectId);
      const allowedPath = await resolveAllowedShowInFinderPath(request);
      shell.showItemInFolder(allowedPath);
    },
  );

  registerIpcHandler(
    IPC_CHANNELS.fileOpenExternal,
    async (_event, request: OpenExternalFileRequest): Promise<void> => {
      await assertExternalFileOpenAllowed(request);
      const fileUrl = createFileUrlFromAbsolutePath(request.absolutePath);
      await openExternalGuarded(fileUrl.toString());
    },
  );

  registerIpcHandler(
    IPC_CHANNELS.chatLinkOpenInDefaultApp,
    async (event, request: unknown): Promise<ChatLinkDefaultAppResult> => {
      if (
        resolveRemoteBridgeSender(event.sender) !== null ||
        !isOwnAppWindowMainFrame(event, appWindows())
      )
        throw new Error('Chat links open only from an app window');
      const parentWindow = BrowserWindow.fromWebContents(event.sender);
      return openChatLinkInDefaultApp(
        request,
        parentWindow === null
          ? null
          : {
              parentWindow,
              confirmReveal: (options) =>
                dialog.showMessageBox(parentWindow, options),
              revealItem: (path) => shell.showItemInFolder(path),
            },
      );
    },
  );

  registerIpcHandler(
    IPC_CHANNELS.fileReadPreview,
    async (
      event,
      request: FilePreviewRequest | WorkflowAttachmentPreviewRequest,
    ): Promise<
      SecretSafeReply<FilePreviewResponse | WorkflowAttachmentPreviewResponse>
    > => {
      const target = request?.workflowAttachment;
      if (target === undefined)
        return readFilePreview(request, {
          sender: event.sender,
          resolveCaller: () => resolveCaller(event),
        });
      const caller = resolveCaller(event);
      if (
        !isDaemonRoutableWindowSender(caller, event.sender.id) ||
        !target ||
        !isWorkflowChatScope(PIPELINE_EDITOR_PROJECT_ID, target.worktreeId)
      )
        throw new WorkflowChatScopeAccessError();
      try {
        const result = await dispatcher.query(
          'core.chat.attachmentPreview.read',
          {
            scope: {
              workspaceId: PIPELINE_EDITOR_PROJECT_ID,
              worktreeId: target.worktreeId,
              chatId: target.chatId,
            },
            messageId: target.messageId,
            path: request.absolutePath,
          },
          { caller },
        );
        const { bytes } = await secretSafeView({
          kind: 'bytes',
          bytes: `data:${result.mediaType};base64,${result.data}`,
          paths: [request.absolutePath],
        });
        return {
          kind: 'image',
          content: bytes,
          filename: '',
          sizeBytes: result.byteLength,
          truncated: false,
          modifiedAtMs: 0,
        };
      } catch (error) {
        if (!(error instanceof CanopyOperationError)) throw error;
        const { code, kind, retry } = error.payload;
        if (
          code === 'core.chat.attachmentPreview.read.unsupportedType' ||
          code === 'core.chat.attachmentPreview.read.tooLarge'
        ) {
          return { kind: 'unsupported' };
        }
        if (kind === 'unavailable' && retry.kind === 'same_request')
          return { kind: 'busy' };
        throw error;
      }
    },
  );

  registerIpcHandler(
    IPC_CHANNELS.fileReadDocumentBytes,
    async (
      event,
      request: FileDocumentBytesRequest,
    ): Promise<SecretSafeReply<FileDocumentBytesResponse>> => {
      if (request.workflowArchiveAttachment !== undefined) {
        if (resolveRemoteBridgeSender(event.sender) !== null)
          throw new WorkflowChatScopeAccessError();
        const { chatId, messageId } = request.workflowArchiveAttachment;
        const scope = request.workspaceTarget;
        validateId(scope.projectId, 'projectId');
        validateId(scope.worktreeId, 'worktreeId');
        validateId(chatId, 'chatId');
        if (
          typeof messageId !== 'string' ||
          !messageId ||
          messageId.length > 512
        )
          throw new WorkflowChatScopeAccessError();
        validateAbsolutePath(request.absolutePath, 'absolutePath');
        const revision = selectedWorkflowSelectionRevisionNow();
        const attachment = await readWorkflowArchiveAttachmentOnDaemon(
          { ...scope, chatId },
          messageId,
          request.absolutePath,
        );
        if (!attachment) return { status: 'missing' };
        const { bytes, filename } = attachment;
        await assertWorkflowChatScopeAccess(scope.projectId, scope.worktreeId);
        const screened = await secretSafeView({
          kind: documentViewKind(request.absolutePath),
          bytes: Uint8Array.from(bytes),
          paths: [request.absolutePath],
        });
        if (selectedWorkflowSelectionRevisionNow() !== revision)
          throw new WorkflowChatScopeAccessError();
        return {
          status: 'ready',
          bytes: screened.bytes,
          filename,
          sizeBytes: bytes.byteLength,
          modifiedAtMs: 0,
        };
      }
      validateAbsolutePath(request.absolutePath, 'absolutePath');
      const target = request.workspaceTarget;
      if (!target)
        throw new Error('A project target is required for a scoped file read');
      validateId(target.projectId, 'projectId');
      validateId(target.worktreeId, 'worktreeId');
      await assertWorkflowDataPathReadable(
        await realpath(request.absolutePath).catch(() => request.absolutePath),
      );
      const maxBytes = documentPreviewMaxBytes(request.absolutePath);
      let outcome;
      try {
        outcome = await dispatcher.queryDocumentBytesForLegacyIpc(
          {
            scope: {
              workspaceId: target.projectId,
              worktreeId: target.worktreeId,
            },
            absolutePath: request.absolutePath,
            maxFileBytes: maxBytes,
          },
          { caller: resolveCaller(event) },
          { sender: event.sender },
        );
      } catch (error) {
        return rethrowLegacyFileReadError(error);
      }
      if (outcome.status !== 'ready') return outcome;
      const paths = [
        ...new Set(
          [outcome.canonicalPath, request.absolutePath].filter(
            (candidate): candidate is string => candidate !== undefined,
          ),
        ),
      ];
      const screened = await secretSafeView({
        kind: documentViewKind(request.absolutePath),
        bytes: outcome.bytes,
        paths,
      });
      return {
        status: 'ready',
        bytes: screened.bytes,
        filename: outcome.filename,
        sizeBytes: outcome.sizeBytes,
        modifiedAtMs: outcome.modifiedAtMs,
      };
    },
  );

  registerIpcHandler(
    IPC_CHANNELS.fileReadRange,
    (
      event,
      request: unknown,
    ): Promise<SecretSafeReply<RemoteControlFileReadRangeReply>> =>
      readScopedFileRange(dispatcher, resolveCaller, event, request),
  );

  registerIpcHandler(
    IPC_CHANNELS.fileReadContent,
    withSecretSafeView(
      async (
        event,
        request: FileContentRequest | FileOnlyContentRequest,
      ): Promise<FileContentResponse> => {
        const target = request.workspaceTarget;
        const requestPath = request.absolutePath;
        if (requestPath === undefined) {
          if (request.file && target && request.allowedRoot === undefined)
            return readScopedFileContent(
              dispatcher,
              resolveCaller,
              event,
              request,
              target,
            );
          throw new Error('Invalid absolutePath: must be an absolute path');
        }
        validateAbsolutePath(requestPath, 'absolutePath');
        if (
          request.allowedRoot !== 'codex-generated-images' &&
          request.workspaceTarget
        ) {
          return readScopedFileContent(
            dispatcher,
            resolveCaller,
            event,
            request,
            request.workspaceTarget,
          );
        }
        let absolutePath = await guardStoredBotPath(requestPath);
        let fileHandle: FileHandle | undefined;
        let fileStat: Stats;
        try {
          if (request.allowedRoot === 'codex-generated-images') {
            const opened = await openCodexGeneratedImage(absolutePath);
            absolutePath = opened.absolutePath;
            fileHandle = opened.fileHandle;
            fileStat = opened.fileStat;
          } else {
            await assertWorkflowDataPathReadable(
              await realpath(absolutePath).catch(() => absolutePath),
            );
            fileStat = await stat(absolutePath);
          }
        } catch (error) {
          if (getErrorCode(error) === 'ENOENT') {
            return buildMissingResponse(basename(absolutePath));
          }
          throw error;
        }

        try {
          const filename = basename(absolutePath);
          const sizeBytes = fileStat.size;
          const modifiedAtMs = fileStat.mtimeMs;
          const kind = classifyExtension(absolutePath);

          if (kind === 'unsupported') {
            return buildUnsupportedResponse(filename, sizeBytes, modifiedAtMs);
          }

          if (kind === 'image') {
            return await readImageContent(
              absolutePath,
              filename,
              sizeBytes,
              modifiedAtMs,
              fileHandle,
            );
          }

          return await readTextContent(
            absolutePath,
            filename,
            sizeBytes,
            modifiedAtMs,
            kind,
            MAX_FULL_TEXT_BYTES,
            fileHandle,
          );
        } catch (error) {
          if (getErrorCode(error) === 'ENOENT') {
            return buildMissingResponse(basename(absolutePath));
          }
          throw error;
        } finally {
          await fileHandle?.close();
        }
      },
    ),
  );

  registerIpcHandler(
    IPC_CHANNELS.fileSaveContent,
    async (
      event,
      request: SaveFileContentRequest,
    ): Promise<SaveFileContentResponse> => {
      let caller: CanopyCallerDescriptor;
      try {
        caller = resolveCaller(event);
      } catch (error) {
        throw toLegacyFileSaveError(error);
      }
      const { withWorkspaceTargetRuntimeStartReservation } =
        await import('../lib/workspace-target-exclusion');
      return withWorkspaceTargetRuntimeStartReservation(
        request.projectId,
        request.worktreeId,
        async () => {
          validateId(request.projectId, 'projectId');
          validateId(request.worktreeId, 'worktreeId');
          assertWritableScope(request.projectId);
          validateAbsolutePath(request.absolutePath, 'absolutePath');
          await guardBotEntry(request.projectId, [request.absolutePath]);

          if (request.createOnly === true || request.encoding === 'base64') {
            const bytes = decodeImageSave(request);
            const roots = await buildAllowedSaveRoots(
              request.projectId,
              request.worktreeId,
              { dispatcher, caller },
            );
            const { touchWorkspaceTarget } =
              await import('../lib/workspace-activity');
            return createImageFile(request, bytes, roots, () =>
              touchWorkspaceTarget(request.projectId, request.worktreeId),
            );
          }
          if (
            (request.encoding !== undefined && request.encoding !== 'utf8') ||
            (request.createOnly !== undefined && request.createOnly !== false)
          ) {
            throw new FileSaveValidationError('Invalid file save options.');
          }

          const kind = classifyExtension(request.absolutePath);
          if (kind === 'image' || kind === 'unsupported') {
            throw new Error('Only text-based files can be edited');
          }

          if (
            Buffer.byteLength(request.content, 'utf8') > MAX_EDIT_TEXT_BYTES
          ) {
            throw new Error('File content exceeds the 5 MB save limit');
          }

          if (request.content.includes('\0')) {
            throw new Error('File content cannot contain null bytes');
          }

          const allowedRoots = await buildAllowedSaveRoots(
            request.projectId,
            request.worktreeId,
            { dispatcher, caller },
          );
          const resolvedSavePath = await ensureFileIsWithinAllowedRoots(
            request.absolutePath,
            allowedRoots,
          );

          const currentStat = await stat(resolvedSavePath);
          if (
            currentStat.isFile() &&
            (await secretViewFileHoldsSecrets(
              resolvedSavePath,
              request.content,
            ))
          ) {
            throw new Error(
              'This file holds secrets an agent was given, so it can only be edited outside the app.',
            );
          }
          if (
            typeof request.expectedModifiedAtMs === 'number' &&
            Math.abs(currentStat.mtimeMs - request.expectedModifiedAtMs) > 1
          ) {
            throw new FileSaveConflictError();
          }

          const saved = await dispatcher.saveTextFileForLegacyIpc(
            {
              projectId: request.projectId,
              worktreeId: request.worktreeId,
              realPath: resolvedSavePath,
              content: request.content,
              expectedVersion: `${currentStat.size}:${Math.round(currentStat.mtimeMs)}`,
            },
            {
              caller: { ...caller, grants: [WORKER_FILESYSTEM_GRANTS.write] },
            },
            {
              sender: event.sender,
              mayCommit: remoteBridgeCommitGuard(event.sender),
            },
          );
          if (saved !== 'unrouted')
            return { filename: basename(request.absolutePath), ...saved };
          const { touchWorkspaceTarget } =
            await import('../lib/workspace-activity');
          await touchWorkspaceTarget(request.projectId, request.worktreeId);
          await writeFile(resolvedSavePath, request.content, 'utf8');
          const savedStat = await stat(resolvedSavePath);
          return {
            filename: basename(request.absolutePath),
            sizeBytes: savedStat.size,
            modifiedAtMs: savedStat.mtimeMs,
          };
        },
      );
    },
  );

  registerIpcHandler<[ChatImageBlockReadRequest], ImageBlockReply>(
    IPC_CHANNELS.chatReadImageBlock,
    async (event, request) => {
      validateId(request.projectId, 'projectId');
      validateId(request.worktreeId, 'worktreeId');
      validateId(request.chatId, 'chatId');
      validateMessageAnchorId(request.messageId, 'messageId');
      if (
        !Number.isSafeInteger(request.blockOrdinal) ||
        request.blockOrdinal < 0
      )
        return null;
      try {
        const paired = pairedChatRequest(
          event.sender,
          () => resolveCaller(event),
          'image',
        );
        if (!paired)
          return await readChatImageBlock(
            dispatcher,
            resolveCaller(event),
            request,
          );
        return await readChatForPairedComputer({
          request: paired,
          chat: request,
          liveOnly: true,
          read: (caller) =>
            readChatImageBlock(
              dispatcher,
              caller,
              { ...request, messageId: storedMessageId(request.messageId) },
              () => Promise.resolve(true),
            ),
          cut: cutPairedImage,
        });
      } catch {
        return null;
      }
    },
  );
}
