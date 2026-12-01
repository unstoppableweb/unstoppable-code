import { createHash } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { dirname, extname, isAbsolute, join, relative, sep } from 'node:path';
import type { SharedArtifactSource } from '@canopy/protocol/shared-artifacts';
import { SHARED_CONTAINER_VIEWER_PROJECT_ID } from '@canopy/desktop-shared/types';
import {
  MAX_SHARED_ARTIFACT_BYTES,
  MAX_SHARED_ARTIFACT_TITLE_LENGTH,
  SHARED_ARTIFACT_SITE_ENTRY_PATH,
  isSharedArtifactMediaTypeForKind,
  sharedArtifactKindForFileName,
  type SharedArtifactKind,
} from '@canopy/protocol/shared-artifacts';
import { SHARED_ARTIFACT_ERROR_CODES } from '@canopy/protocol/canopy-core';
import { AGENT_VISUAL_STRIPPED_HTTP_EQUIV } from '@canopy/ui-shared/lib/agent-visual-html';
import { stripHttpEquivMetaTags } from '@canopy/ui-shared/lib/strip-http-equiv-meta';
import {
  getAuthorizedFileRoots,
  openAuthorizedRegularFile,
} from '../lib/authorized-file-open';
import { validateId, validateMessageAnchorId } from '../lib/validation';
import {
  imageMime,
  inlineVisualImages,
  isVisualText,
} from '../canopy-tools/prepare-visual-html';
import { resolveRemoteControlFileTarget } from '../services/files-service';
import {
  findSharedArtifactVisual,
  readSharedArtifactVisual,
} from './chat-visuals';
import { sharedArtifactFailure } from './hosted-client';
import { htmlDocumentTitle } from './page-title';
import {
  canonicalFolderRelativePath,
  confirmWorkspaceFolderSource,
  prepareWorkspaceFolder,
  resolveWorkspaceFolder,
} from './prepare-site';

/**
 * Shared artifact preparation in main (CAN-8018, T3 and T4). The renderer
 * sends a {@link SharedArtifactSource} locator; main resolves it, reads the
 * bytes once, prepares them per kind and refuses anything it cannot publish
 * before any network call.
 *
 * Preparation is for correctness (inlined images) and defense in depth
 * (http-equiv meta stripping), not a trust boundary: the server stores what
 * it is sent and the viewer's sandbox is what keeps HTML and SVG inert.
 */

/** Where an entry for this source lives in the source index. */
export interface ResolvedSharedArtifactSource {
  readonly scope: { readonly projectId: string; readonly worktreeId: string };
  readonly sourceKey: string;
  /** The kind the source would publish as, known before reading it. */
  readonly kind: SharedArtifactKind;
}

export interface PreparedSharedArtifact {
  readonly kind: SharedArtifactKind;
  /** Bare lower-case type, accepted for `kind`. */
  readonly mediaType: string;
  readonly bytes: Buffer;
  readonly sha256: string;
  /**
   * A site's entry page as prepared, for its poster (CAN-8231). Never sent:
   * the poster is captured from it in main.
   */
  readonly posterHtml?: string;
}

const unsupported = (): Error =>
  sharedArtifactFailure(
    'invalid_argument',
    SHARED_ARTIFACT_ERROR_CODES.unsupportedContent,
  );
const tooLarge = (): Error =>
  sharedArtifactFailure(
    'failed_precondition',
    SHARED_ARTIFACT_ERROR_CODES.tooLarge,
  );

/** The sniffed type an image extension must agree with. */
const IMAGE_EXTENSION_TYPES: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
};

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function decodeUtf8(bytes: Buffer): string | undefined {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return undefined;
  }
}

function finish(
  kind: SharedArtifactKind,
  mediaType: string,
  bytes: Buffer,
): PreparedSharedArtifact {
  if (bytes.byteLength < 1) throw unsupported();
  if (bytes.byteLength > MAX_SHARED_ARTIFACT_BYTES) throw tooLarge();
  if (!isSharedArtifactMediaTypeForKind(kind, mediaType)) throw unsupported();
  return { kind, mediaType, bytes, sha256: sha256(bytes) };
}

function stripMeta(html: string): Buffer {
  return Buffer.from(
    stripHttpEquivMetaTags(html, AGENT_VISUAL_STRIPPED_HTTP_EQUIV),
    'utf8',
  );
}

/** A title within the protocol's bound, or undefined when nothing is left. */
export function sharedArtifactDefaultTitle(name: string): string | undefined {
  const bounded = name.trim().slice(0, MAX_SHARED_ARTIFACT_TITLE_LENGTH);
  // The bound counts UTF-16 units; never keep half of a surrogate pair.
  const trimmed = bounded.replace(/[\uD800-\uDBFF]$/u, '').trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

// ---------------------------------------------------------------- chat visual

type ChatVisualSource = Extract<SharedArtifactSource, { type: 'chatVisual' }>;

/** Runs the shared id validators, refusing as `invalid_argument`. */
function validated(check: () => void): void {
  try {
    check();
  } catch {
    throw sharedArtifactFailure('invalid_argument');
  }
}

function validateChatVisualSource(source: ChatVisualSource): void {
  validated(() => {
    validateId(source.projectId, 'projectId');
    validateId(source.worktreeId, 'worktreeId');
    validateId(source.chatId, 'chatId');
    validateMessageAnchorId(source.messageId, 'messageId');
    validateMessageAnchorId(source.toolUseId, 'toolUseId');
  });
  // Another person's shared folder is not this person's to publish.
  if (source.projectId === SHARED_CONTAINER_VIEWER_PROJECT_ID)
    throw unsupported();
}

/** Raw bytes per read; the visual read port takes at most 1 MiB at a time. */
const VISUAL_READ_CHUNK = 1024 * 1024;

async function prepareChatVisual(
  source: ChatVisualSource,
): Promise<PreparedSharedArtifact> {
  const scope = { projectId: source.projectId, worktreeId: source.worktreeId };
  const found = await findSharedArtifactVisual(scope, source.chatId, {
    messageId: source.messageId,
    toolUseId: source.toolUseId,
  });
  if (!found) throw sharedArtifactFailure('not_found');
  const { reference } = found;
  // Stripping only shrinks the document, so refuse before reading it.
  if (reference.byteLength > MAX_SHARED_ARTIFACT_BYTES) throw tooLarge();
  const chunks: Buffer[] = [];
  let offset = 0;
  while (offset < reference.byteLength) {
    let read: Buffer;
    try {
      read = await readSharedArtifactVisual({
        scope,
        chatId: source.chatId,
        visual: found,
        offset,
        limit: Math.min(VISUAL_READ_CHUNK, reference.byteLength - offset),
      });
    } catch {
      throw sharedArtifactFailure('unavailable');
    }
    if (read.byteLength < 1) throw sharedArtifactFailure('unavailable');
    chunks.push(read);
    offset += read.byteLength;
  }
  const stored = Buffer.concat(chunks, offset);
  if (sha256(stored) !== reference.sha256)
    throw sharedArtifactFailure('unavailable');
  const html = decodeUtf8(stored);
  if (html === undefined) throw unsupported();
  // Images were inlined when the visual was shown (at most 4 MiB).
  return finish('html', 'text/html', stripMeta(html));
}

// ------------------------------------------------------------- workspace file

type WorkspaceFileSource = Extract<
  SharedArtifactSource,
  { type: 'workspaceFile' }
>;

interface ResolvedWorkspaceFile {
  readonly rootReal: string;
  readonly rootId: string;
  readonly relativePath: string;
  readonly absolutePath: string;
  readonly kind: SharedArtifactKind;
}

async function resolveWorkspaceFile(
  source: WorkspaceFileSource,
): Promise<ResolvedWorkspaceFile> {
  validated(() => {
    validateId(source.projectId, 'projectId');
    validateId(source.worktreeId, 'worktreeId');
  });
  // Another person's shared folder is not this person's to publish.
  if (source.projectId === SHARED_CONTAINER_VIEWER_PROJECT_ID)
    throw unsupported();
  let target: Awaited<ReturnType<typeof resolveRemoteControlFileTarget>>;
  try {
    target = await resolveRemoteControlFileTarget({
      projectId: source.projectId,
      worktreeId: source.worktreeId,
      ...(source.repoId === undefined ? {} : { repoId: source.repoId }),
      ...(source.fileRootLocalId === undefined
        ? {}
        : { fileRootLocalId: source.fileRootLocalId }),
      relativePath: source.relativePath,
    });
  } catch {
    // An unknown root, an ambiguous one, or a path with `..` segments.
    throw sharedArtifactFailure('not_found');
  }
  if (!target.relativePath) throw unsupported();
  const kind = sharedArtifactKindForFileName(target.relativePath);
  if (!kind) throw unsupported();
  return {
    rootReal: target.rootReal,
    rootId: target.root.repoId,
    relativePath: target.relativePath,
    absolutePath: target.joinedAbsolutePath,
    kind,
  };
}

/**
 * Reads at most `MAX_SHARED_ARTIFACT_BYTES + 1` bytes of a file confined to
 * `rootReal` (symlinks resolved, then rechecked), refusing an oversized file
 * by its stat and again by the read, since it can grow in between.
 */
async function readConfinedFile(
  file: ResolvedWorkspaceFile,
): Promise<{ bytes: Buffer; absolutePath: string }> {
  let opened: Awaited<ReturnType<typeof openAuthorizedRegularFile>>;
  try {
    opened = await openAuthorizedRegularFile(file.absolutePath, {
      paths: [file.rootReal],
    });
  } catch {
    throw sharedArtifactFailure('not_found');
  }
  try {
    if (opened.fileStat.size > MAX_SHARED_ARTIFACT_BYTES) throw tooLarge();
    const chunks: Buffer[] = [];
    let size = 0;
    while (size <= MAX_SHARED_ARTIFACT_BYTES) {
      const chunk = Buffer.allocUnsafe(
        Math.min(64 * 1024, MAX_SHARED_ARTIFACT_BYTES + 1 - size),
      );
      const { bytesRead } = await opened.fileHandle.read(
        chunk,
        0,
        chunk.length,
        null,
      );
      if (bytesRead === 0) break;
      chunks.push(chunk.subarray(0, bytesRead));
      size += bytesRead;
    }
    if (size > MAX_SHARED_ARTIFACT_BYTES) throw tooLarge();
    if (size === 0) throw unsupported();
    return {
      bytes: Buffer.concat(chunks, size),
      absolutePath: opened.absolutePath,
    };
  } finally {
    await opened.fileHandle.close();
  }
}

async function prepareWorkspaceFile(
  source: WorkspaceFileSource,
): Promise<PreparedSharedArtifact> {
  const file = await resolveWorkspaceFile(source);
  const { bytes, absolutePath } = await readConfinedFile(file);
  const extension = extname(file.relativePath).toLowerCase();
  switch (file.kind) {
    case 'html': {
      const decoded = decodeUtf8(bytes);
      if (decoded === undefined) throw unsupported();
      const html = decoded.replace(/^﻿/, '');
      if (!isVisualText(html) || html.length === 0) throw unsupported();
      // Images resolve relative to the file and only inside the worktree's
      // authorized roots: a reference outside them fails the document
      // rather than pulling a local file into the artifact. Remote and
      // `data:` references are left as written; main fetches nothing.
      const roots = await getAuthorizedFileRoots({
        projectId: source.projectId,
        worktreeId: source.worktreeId,
      });
      const inlined = await inlineVisualImages(
        html,
        {
          scope: {
            projectId: source.projectId,
            worktreeId: source.worktreeId,
          },
          cwd: dirname(absolutePath),
        },
        {
          unresolved: 'error',
          maxPreparedBytes: MAX_SHARED_ARTIFACT_BYTES,
          roots,
        },
      );
      if (!inlined.ok)
        throw inlined.reason === 'tooLarge' ? tooLarge() : unsupported();
      return finish('html', 'text/html', stripMeta(inlined.value.html));
    }
    case 'markdown': {
      const text = decodeUtf8(bytes);
      if (text === undefined || !isVisualText(text)) throw unsupported();
      return finish('markdown', 'text/markdown', bytes);
    }
    case 'image': {
      const sniffed = imageMime(bytes);
      if (!sniffed || sniffed !== IMAGE_EXTENSION_TYPES[extension])
        throw unsupported();
      // The upload route accepts SVG only as valid UTF-8 and answers any
      // other refusal with the same 422 as a changed source, so refuse it
      // here rather than surface it as `conflict`.
      if (sniffed === 'image/svg+xml' && decodeUtf8(bytes) === undefined)
        throw unsupported();
      return finish('image', sniffed, bytes);
    }
    case 'pdf': {
      if (bytes.subarray(0, 5).toString('latin1') !== '%PDF-')
        throw unsupported();
      return finish('pdf', 'application/pdf', bytes);
    }
    // No file extension maps to a site; sites publish from folders.
    case 'site':
      throw unsupported();
  }
}

/**
 * The file's path inside its root with symlinks resolved, `/`-separated, so
 * one file reached through a symlinked directory or by its own path keys the
 * same index entry. A file that does not resolve inside the root keeps its
 * requested path; preparing it is refused anyway.
 */
async function canonicalRelativePath(
  file: ResolvedWorkspaceFile,
): Promise<string> {
  let real: string;
  try {
    real = await realpath(file.absolutePath);
  } catch {
    return file.relativePath;
  }
  const inside = relative(file.rootReal, real);
  if (
    inside.length === 0 ||
    inside === '..' ||
    inside.startsWith(`..${sep}`) ||
    isAbsolute(inside)
  )
    return file.relativePath;
  return inside.split(sep).join('/');
}

// ---------------------------------------------------------------------- entry

/**
 * Validates and resolves a locator without reading its content: the source
 * index key and the kind it publishes as. Throws a typed failure.
 */
export async function resolveSharedArtifactSource(
  source: SharedArtifactSource,
): Promise<ResolvedSharedArtifactSource> {
  if (source.type === 'chatVisual') {
    validateChatVisualSource(source);
    return {
      scope: { projectId: source.projectId, worktreeId: source.worktreeId },
      sourceKey: JSON.stringify([
        'chatVisual',
        source.chatId,
        source.messageId,
        source.toolUseId,
      ]),
      kind: 'html',
    };
  }
  if (source.type === 'workspaceFolder') {
    // A folder and its own `index.html` are different sources, so one
    // folder can back an `html` artifact and a `site` artifact.
    const folder = await resolveWorkspaceFolder(source);
    return {
      scope: { projectId: source.projectId, worktreeId: source.worktreeId },
      sourceKey: JSON.stringify([
        'workspaceFolder',
        folder.rootId,
        canonicalFolderRelativePath(folder),
      ]),
      kind: 'site',
    };
  }
  const file = await resolveWorkspaceFile(source);
  return {
    scope: { projectId: source.projectId, worktreeId: source.worktreeId },
    sourceKey: JSON.stringify([
      'workspaceFile',
      file.rootId,
      await canonicalRelativePath(file),
    ]),
    kind: file.kind,
  };
}

/**
 * The locator a source index key was made from (CAN-8227): the inverse of
 * `resolveSharedArtifactSource`'s `sourceKey`, with the key's root as the
 * file root hint. Null for a key it doesn't recognize. The locator is
 * resolved and checked again when it is published, like any other.
 */
export function sharedArtifactSourceFromIndexKey(
  scope: { readonly projectId: string; readonly worktreeId: string },
  sourceKey: string,
): SharedArtifactSource | null {
  let parts: unknown;
  try {
    parts = JSON.parse(sourceKey);
  } catch {
    return null;
  }
  if (
    !Array.isArray(parts) ||
    !parts.every((part): part is string => typeof part === 'string')
  )
    return null;
  const { projectId, worktreeId } = scope;
  const [type, ...rest] = parts;
  if (type === 'chatVisual' && rest.length === 3) {
    const [chatId = '', messageId = '', toolUseId = ''] = rest;
    return {
      type: 'chatVisual',
      projectId,
      worktreeId,
      chatId,
      messageId,
      toolUseId,
    };
  }
  if (
    (type === 'workspaceFile' || type === 'workspaceFolder') &&
    rest.length === 2
  ) {
    const [repoId = '', relativePath = ''] = rest;
    return { type, projectId, worktreeId, repoId, relativePath };
  }
  return null;
}

/** Reads `source` once and prepares it for upload. Throws a typed failure. */
export async function prepareSharedArtifactSource(
  source: SharedArtifactSource,
): Promise<PreparedSharedArtifact> {
  if (source.type === 'chatVisual') {
    validateChatVisualSource(source);
    return prepareChatVisual(source);
  }
  if (source.type === 'workspaceFolder') return prepareWorkspaceFolder(source);
  return prepareWorkspaceFile(source);
}

/**
 * Confirms a workspace file source names a readable regular file inside its
 * root (symlinks resolved) with a supported kind, without reading it.
 */
export async function confirmWorkspaceFileSource(
  source: Extract<SharedArtifactSource, { type: 'workspaceFile' }>,
): Promise<SharedArtifactKind> {
  const file = await resolveWorkspaceFile(source);
  let opened: Awaited<ReturnType<typeof openAuthorizedRegularFile>>;
  try {
    opened = await openAuthorizedRegularFile(file.absolutePath, {
      paths: [file.rootReal],
    });
  } catch {
    throw sharedArtifactFailure('not_found');
  }
  await opened.fileHandle.close();
  return file.kind;
}

/** How much of a page is searched for its `<title>`, which sits in `<head>`. */
const PAGE_TITLE_SCAN_BYTES = 64 * 1024;

/** The start of a regular file confined to `confinedTo`, decoded as UTF-8. */
async function readPageStart(
  absolutePath: string,
  confinedTo: string,
): Promise<string> {
  let opened: Awaited<ReturnType<typeof openAuthorizedRegularFile>>;
  try {
    opened = await openAuthorizedRegularFile(absolutePath, {
      paths: [confinedTo],
    });
  } catch {
    throw sharedArtifactFailure('not_found');
  }
  try {
    const buffer = Buffer.alloc(PAGE_TITLE_SCAN_BYTES);
    let size = 0;
    while (size < buffer.length) {
      const { bytesRead } = await opened.fileHandle.read(
        buffer,
        size,
        buffer.length - size,
        null,
      );
      if (bytesRead === 0) break;
      size += bytesRead;
    }
    // Not fatal: a character cut at the end of the scan decodes as U+FFFD,
    // after any title.
    return new TextDecoder('utf-8').decode(buffer.subarray(0, size));
  } finally {
    await opened.fileHandle.close();
  }
}

/**
 * The `<title>` of the page a source shares (CAN-8219): an HTML file, or a
 * site folder's `index.html`. Null for any other kind, for a chat visual
 * (ShowVisual titled it) and for a page without a usable title, so the
 * caller keeps the file or folder name. Throws a typed failure when the
 * source doesn't resolve.
 */
export async function readSharedArtifactPageTitle(
  source: SharedArtifactSource,
): Promise<string | null> {
  if (source.type === 'chatVisual') return null;
  let page: { readonly absolutePath: string; readonly confinedTo: string };
  if (source.type === 'workspaceFolder') {
    const folder = await confirmWorkspaceFolderSource(source);
    page = {
      absolutePath: join(folder.folderReal, SHARED_ARTIFACT_SITE_ENTRY_PATH),
      confinedTo: folder.folderReal,
    };
  } else {
    const file = await resolveWorkspaceFile(source);
    if (file.kind !== 'html') return null;
    page = { absolutePath: file.absolutePath, confinedTo: file.rootReal };
  }
  const title = htmlDocumentTitle(
    await readPageStart(page.absolutePath, page.confinedTo),
  );
  return title === undefined
    ? null
    : (sharedArtifactDefaultTitle(title) ?? null);
}
