import { realpath as realpathCallback } from 'node:fs';
import { lstat, realpath, stat } from 'node:fs/promises';
import { promisify } from 'node:util';
import { basename } from 'node:path';
import { app } from 'electron';
import { decodeTranscriptLink } from '@canopy/core-runtime/node';
import { isPathInside } from '@canopy/core-runtime/node/path-safety';
import {
  CHAT_LINK_DOCUMENT_FILENAME,
  supportedAppLink,
  type ChatLinkDefaultAppRequest,
  type ChatLinkDefaultAppResult,
} from '@canopy/desktop-shared/lib/default-app-links';
import { assertExternalFileOpenAllowed } from './external-file-open';
import { getFileBrowserRoots } from './file-browser-roots';
import { isPairedComputerId } from '@canopy/protocol/authority-qualified-id';
import { webCoreLocalId } from '../../shared/web-core-scope';
import { logMainProcessError } from './main-process-logging';
import { openExternalGuarded, openPathGuarded } from './open-external';
import { validateId } from './validation';

const MAX_HREF_LENGTH = 4096;

// The native form resolves a Windows mapped drive to its network share.
const realpathNative = promisify(realpathCallback.native);

const MISSING: ChatLinkDefaultAppResult = { kind: 'missing' };
const NOT_ALLOWED: ChatLinkDefaultAppResult = { kind: 'not-allowed' };
const FAILED: ChatLinkDefaultAppResult = { kind: 'failed' };

function isMissingFileError(error: unknown): boolean {
  return (
    error instanceof Error &&
    'code' in error &&
    (error.code === 'ENOENT' || error.code === 'ENOTDIR')
  );
}

/**
 * The real path of the document a chat link names, or why it can't open.
 * The link is decoded as transcript links are everywhere else (percent
 * encoding, `file:` URLs, no network or device paths), and only an absolute
 * path qualifies: a relative one belongs to the chat's folder, which the
 * in-app viewer already opens.
 */
async function documentForLink(
  href: string,
): Promise<{ readonly path: string } | ChatLinkDefaultAppResult> {
  const link = decodeTranscriptLink(href);
  if (!link.ok || !link.absolute) return NOT_ALLOWED;
  let real: string;
  try {
    real = await realpathNative(link.path);
  } catch (error) {
    if (isMissingFileError(error)) return MISSING;
    throw error;
  }
  // A mapped drive or link can resolve to a network share; only this
  // computer's own disks open.
  if (/^[\\/]{2}/.test(real)) return NOT_ALLOWED;
  // The file that opens decides, not the link's spelling: a `.md` link to a
  // script or an app opens nothing.
  if (!CHAT_LINK_DOCUMENT_FILENAME.test(basename(real))) return NOT_ALLOWED;
  if (!(await stat(real)).isFile()) return NOT_ALLOWED;
  return { path: real };
}

/**
 * Whether a real path is inside one of the chat's own folders. The in-app
 * viewer opens those; one it couldn't open there is not an outside
 * deliverable, so it never gets Open in default app.
 */
async function isInsideChatFolder(
  request: ChatLinkDefaultAppRequest,
  real: string,
): Promise<boolean> {
  const { roots } = await getFileBrowserRoots(
    request.projectId,
    request.worktreeId,
  );
  const realRoots = await Promise.all(
    roots.map((root) => realpath(root.absolutePath).catch(() => null)),
  );
  return realRoots.some((root) => root !== null && isPathInside(root, real));
}

/**
 * The file viewer's own checks for Open with default application: a
 * writable scope, an absolute path, and never workflow assistant storage.
 * They don't confine the file to the chat's roots, since a document outside
 * them is the point. Their refusals are policy, not failures, so they answer
 * not-allowed.
 */
async function isOpenAllowedByScope(
  request: ChatLinkDefaultAppRequest,
  real: string,
): Promise<boolean> {
  try {
    await assertExternalFileOpenAllowed({
      absolutePath: real,
      projectId: request.projectId,
      worktreeId: request.worktreeId,
    });
    return true;
  } catch {
    return false;
  }
}

async function openDocument(
  request: ChatLinkDefaultAppRequest,
): Promise<ChatLinkDefaultAppResult> {
  const document = await documentForLink(request.href);
  if (!('path' in document)) return document;
  if (await isInsideChatFolder(request, document.path)) return FAILED;
  if (!(await isOpenAllowedByScope(request, document.path))) return NOT_ALLOWED;
  if (request.intent === 'check') return { kind: 'available' };
  // Narrow the window between the check and the launch: the real path must
  // still be a regular file, not a link swapped in since.
  if (!(await lstat(document.path)).isFile()) return NOT_ALLOWED;
  await openPathGuarded(document.path);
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
  if (
    typeof href !== 'string' ||
    href.length === 0 ||
    href.length > MAX_HREF_LENGTH ||
    typeof projectId !== 'string' ||
    typeof worktreeId !== 'string' ||
    (intent !== 'check' && intent !== 'open')
  )
    throw new Error('Invalid chat link request');
  validateId(projectId, 'projectId');
  validateId(worktreeId, 'worktreeId');
  return { href, projectId, worktreeId, intent };
}

/**
 * Checks, or opens, a chat link in this computer's default app (CAN-10318):
 * a document outside the chat's folder, or a supported app link such as
 * `obsidian://open`. Only a person's click in the chat sends `open`; agent
 * output alone never reaches this. Anything else answers why it can't open.
 */
export async function openChatLinkInDefaultApp(
  rawRequest: unknown,
): Promise<ChatLinkDefaultAppResult> {
  const request = parseRequest(rawRequest);
  // A paired computer's or a cloud task's links name files and apps
  // somewhere else, so nothing opens here for them.
  if (
    isPairedComputerId(request.projectId) ||
    webCoreLocalId(request.worktreeId) !== null
  )
    return NOT_ALLOWED;
  const appLink = supportedAppLink(request.href);
  try {
    return appLink === null
      ? await openDocument(request)
      : await openAppLink(appLink, request.intent);
  } catch (error) {
    logMainProcessError('Failed to open a chat link in its default app', error);
    return FAILED;
  }
}
