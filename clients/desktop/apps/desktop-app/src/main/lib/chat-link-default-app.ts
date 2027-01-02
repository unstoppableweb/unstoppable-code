import { realpath as realpathCallback } from 'node:fs';
import { lstat, realpath } from 'node:fs/promises';
import { promisify } from 'node:util';
import { basename, isAbsolute } from 'node:path';
import { app, type BrowserWindow, type MessageBoxOptions } from 'electron';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import { decodeTranscriptLink } from '@canopy/core-runtime/node';
import {
  CHAT_LINK_DOCUMENT_FILENAME,
  hasHiddenCharacter,
  supportedAppLink,
  type ChatLinkDefaultAppRequest,
  type ChatLinkDefaultAppResult,
} from '@canopy/desktop-shared/lib/default-app-links';
import { assertExternalFileOpenAllowed } from './external-file-open';
import { getFileBrowserRoots } from './file-browser-roots';
import { isPairedComputerId } from '@canopy/protocol/authority-qualified-id';
import { webCoreLocalId } from '../../shared/web-core-scope';
import { WorkflowChatScopeAccessError } from '../pipeline-editor/workflow-scope-access';
import { logMainProcessError } from './main-process-logging';
import { openExternalGuarded, openPathGuarded } from './open-external';
import { isPathInside, isWindowsNetworkOrDevicePath } from './path-safety';
import { isWritableScope } from './read-only-scope';
import { validateId } from './validation';

const MAX_HREF_LENGTH = 4096;

const realpathNative = promisify(realpathCallback.native);

const MISSING = { kind: 'missing' } satisfies ChatLinkDefaultAppResult;
const NOT_ALLOWED = { kind: 'not-allowed' } satisfies ChatLinkDefaultAppResult;
const FAILED: ChatLinkDefaultAppResult = { kind: 'failed' };

type FolderTarget = {
  readonly kind: 'folder';
  readonly path: string;
  readonly sourcePath: string;
};

type FileTarget = { readonly kind: 'document'; readonly path: string };

interface FolderRevealNative {
  readonly parentWindow: Pick<BrowserWindow, 'isDestroyed'>;
  readonly confirmReveal: (
    options: MessageBoxOptions,
  ) => Promise<{ readonly response: number }>;
  readonly revealItem: (path: string) => void;
}

const FILE_MANAGER_NAME = {
  darwin: 'Finder',
  win32: 'File Explorer',
  linux: 'Files',
};

function isMissingFileError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error.code === 'ENOENT' || error.code === 'ENOTDIR')
  );
}

async function classifyFileTarget(
  request: ChatLinkDefaultAppRequest,
): Promise<FolderTarget | FileTarget | typeof MISSING | typeof NOT_ALLOWED> {
  const link = decodeTranscriptLink(request.href);
  if (
    !link.ok ||
    !link.absolute ||
    !isAbsolute(link.path) ||
    isWindowsNetworkOrDevicePath(link.path)
  )
    return NOT_ALLOWED;

  try {
    const path = await realpathNative(link.path);
    if (isWindowsNetworkOrDevicePath(path)) return NOT_ALLOWED;
    const target = await lstat(path);
    if (target.isDirectory()) {
      if (
        hasHiddenCharacter(path) ||
        !(await isOpenAllowedByScope(request, path))
      )
        return NOT_ALLOWED;
      return { kind: 'folder', path, sourcePath: link.path };
    }
    if (!target.isFile() || !CHAT_LINK_DOCUMENT_FILENAME.test(basename(path)))
      return NOT_ALLOWED;
    return { kind: 'document', path };
  } catch (error) {
    if (isMissingFileError(error)) return MISSING;
    throw error;
  }
}

async function isInsideChatFolder(
  request: ChatLinkDefaultAppRequest,
  real: string,
): Promise<boolean> {
  const { roots } = await getFileBrowserRoots(
    request.projectId,
    request.worktreeId,
  );
  const realRoots = await Promise.all(
    roots.map((root) =>
      realpath(root.absolutePath).catch((error: unknown) => {
        if (isMissingFileError(error)) return null;
        throw error;
      }),
    ),
  );
  return realRoots.some((root) => root !== null && isPathInside(root, real));
}

async function isOpenAllowedByScope(
  request: ChatLinkDefaultAppRequest,
  real: string,
): Promise<boolean> {
  if (!isWritableScope(request.projectId)) return false;
  try {
    await assertExternalFileOpenAllowed({
      absolutePath: real,
      projectId: request.projectId,
      worktreeId: request.worktreeId,
    });
    return true;
  } catch (error) {
    if (error instanceof WorkflowChatScopeAccessError) return false;
    throw error;
  }
}

async function openDocument(
  request: ChatLinkDefaultAppRequest,
  path: string,
): Promise<ChatLinkDefaultAppResult> {
  if (await isInsideChatFolder(request, path)) return FAILED;
  if (!(await isOpenAllowedByScope(request, path))) return NOT_ALLOWED;
  if (request.intent === 'check') return { kind: 'available' };
  if (!(await lstat(path)).isFile()) return NOT_ALLOWED;
  await openPathGuarded(path);
  return { kind: 'opened' };
}

async function revealFolder(
  request: ChatLinkDefaultAppRequest,
  folder: FolderTarget,
  native: FolderRevealNative | null,
): Promise<ChatLinkDefaultAppResult> {
  if (native === null || native.parentWindow.isDestroyed()) return FAILED;

  const platform = hostOperatingSystem();
  const fileManager = platform === null ? null : FILE_MANAGER_NAME[platform];
  const showId = 1;
  const { response } = await native.confirmReveal({
    type: 'question',
    message:
      fileManager === null
        ? 'Show this folder?'
        : `Show this folder in ${fileManager}?`,
    detail: `This will show the folder in its parent folder.\n\n${folder.path}`,
    buttons: ['Cancel', `Show in ${fileManager ?? 'folder'}`],
    cancelId: 0,
    defaultId: showId,
    noLink: true,
  });
  if (response !== showId) return { kind: 'cancelled' };

  try {
    if ((await realpathNative(folder.sourcePath)) !== folder.path)
      return MISSING;
    if (!(await lstat(folder.path)).isDirectory()) return MISSING;
  } catch (error) {
    if (isMissingFileError(error)) return MISSING;
    throw error;
  }
  if (!(await isOpenAllowedByScope(request, folder.path))) return NOT_ALLOWED;
  if (native.parentWindow.isDestroyed()) return FAILED;
  native.revealItem(folder.path);
  return { kind: 'opened' };
}

async function openAppLink(
  link: string,
  intent: ChatLinkDefaultAppRequest['intent'],
): Promise<ChatLinkDefaultAppResult> {
  if (app.getApplicationNameForProtocol(link) === '')
    return { kind: 'no-handler' };
  if (intent === 'check') return { kind: 'available' };
  await openExternalGuarded(link);
  return { kind: 'opened' };
}

function parseRequest(request: unknown): ChatLinkDefaultAppRequest {
  if (typeof request !== 'object' || request === null)
    throw new Error('Invalid chat link request');
  const href: unknown = Reflect.get(request, 'href');
  const projectId: unknown = Reflect.get(request, 'projectId');
  const worktreeId: unknown = Reflect.get(request, 'worktreeId');
  const intent: unknown = Reflect.get(request, 'intent');
  const expectedKind: unknown = Reflect.get(request, 'expectedKind');
  if (
    typeof href !== 'string' ||
    href.length === 0 ||
    href.length > MAX_HREF_LENGTH ||
    typeof projectId !== 'string' ||
    typeof worktreeId !== 'string' ||
    (intent !== 'check' && intent !== 'open') ||
    (expectedKind !== undefined &&
      (intent !== 'open' || expectedKind !== 'folder'))
  )
    throw new Error('Invalid chat link request');
  return expectedKind === 'folder'
    ? { href, projectId, worktreeId, intent: 'open', expectedKind }
    : { href, projectId, worktreeId, intent };
}

export async function openChatLinkInDefaultApp(
  rawRequest: unknown,
  native: FolderRevealNative | null,
): Promise<ChatLinkDefaultAppResult> {
  const request = parseRequest(rawRequest);
  if (
    isPairedComputerId(request.projectId) ||
    webCoreLocalId(request.worktreeId) !== null
  )
    return NOT_ALLOWED;
  validateId(request.projectId, 'projectId');
  validateId(request.worktreeId, 'worktreeId');
  try {
    if (request.expectedKind === undefined) {
      const appLink = supportedAppLink(request.href);
      if (appLink !== null) return await openAppLink(appLink, request.intent);
    }
    const target = await classifyFileTarget(request);
    switch (target.kind) {
      case 'folder':
        if (request.intent === 'check') return { kind: 'folder' };
        if (request.expectedKind !== 'folder') return NOT_ALLOWED;
        return await revealFolder(request, target, native);
      case 'document':
        if (request.expectedKind === 'folder') return NOT_ALLOWED;
        return await openDocument(request, target.path);
      case 'missing':
      case 'not-allowed':
        return target;
    }
  } catch (error) {
    logMainProcessError('Failed to open a chat link in its default app', error);
    return FAILED;
  }
}
