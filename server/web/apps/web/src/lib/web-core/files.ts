// ---------------------------------------------------------------------------
// Web core file reads (CAN-4159): `worker.filesystem.roots.list`,
// `.directory.list` and `.file.read` over a cloud chat's sandbox, and
// `.link.resolve` for transcript links, as the cloud file explorer follows
// them (CAN-5708), and `.search` in `name` mode over Core's live sandbox walk
// (CAN-5484, Core REG-3122), which keeps the catalog's walk order, ignore
// marks, purposes and single-use cursors.
//
// A read names its chat by `scope.chatId`; the chat must be the caller's, and
// its current sandbox binding decides which sandbox is read, exactly as the
// REST Files routes resolve it. The catalog mirrors the desktop's
// (`buildSingleRepoRootCatalog` / `buildMultiRepoRootCatalog`, CAN-5484): a
// single-repository worktree has its checkout, a multi-repository one the
// workspace root plus one Git-aware root per child checkout, which the
// workspace root's listings skip, and a Cowork chat the one opaque root
// `workspace`. Its revision fingerprints the binding and the root mapping, so
// a moved binding or checkout is a typed conflict. A read is non-waking
// unless `directory.list` or `file.read` asks to `wake` (CAN-6114), which
// wakes as the REST routes' `?wake=true` does: the wake proof, the chat
// resolved for `wake`, the work owner and spend gate, then the Core call
// under the worktree's execution claim. A sleeping sandbox otherwise is
// `failed_precondition` with `details.reason: 'sandbox_sleeping'`, the
// contract the web core's Git reads share (CAN-4158). Guests keep the REST
// routes: the web core has no guest
// principal. File writes and terminals resolve their roots through this
// catalog too (`readChatFileRoots`).
// ---------------------------------------------------------------------------

import 'server-only';
import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import {
  classifyFileContentKind,
  fileImageMediaType,
  WORKER_FILESYSTEM_QUERY_DEFINITIONS,
  type CanopyErrorPayload,
  type CanopyWorkspaceScope,
  type WorkerFilesystemDirectoryListParams,
  type WorkerFilesystemDirectoryListResult,
  type WorkerFilesystemFileReadParams,
  type WorkerFilesystemFileReadResult,
  type WorkerFilesystemLinkResolveParams,
  type WorkerFilesystemLinkResolveResult,
  type WorkerFilesystemRootsListParams,
  type WorkerFilesystemRootsListResult,
  type WorkerFilesystemSearchParams,
  type WorkerFilesystemSearchResult,
  WorkerFilesystemSearchResultSchema,
} from '@canopy/protocol/canopy-core';
import {
  type CloudSessionFileContent,
  type CloudSessionFileListing,
  isCloudSandboxNotAwakeCode,
  wakeAllowedFromDetails,
} from '@canopy/protocol/cloud-session';
import { BUILTIN_INDEX_GLOBS } from '@canopy/protocol/file-indexing';
import { isSafePortableRelativePath } from '@canopy/protocol/safe-relative-path';
import {
  WORKSPACE_ROOT_REPO_ID,
  WORKSPACE_ROOT_REPO_NAME,
} from '@canopy/protocol/ui-labels';
import type { CoreFacade } from '@/lib/agentic-core/core-facade';
import type {
  CoreSessionFileSearchPage,
  CoreSessionFileSearchRequest,
} from '@/lib/cloud/core-wire';
import {
  cloudFileLinkPath,
  decodedLinkPath,
} from '@/lib/cloud/cloud-file-link-path';
import type {
  CloudSessionFailure,
  CloudSessionResult,
} from '@/lib/cloud/cloud-session-sandbox-access';
import type { ChatSandboxTarget } from '@/lib/web-core/chat-sandbox-state';
import type { WebCoreSession } from '@/lib/web-core/connections';
import {
  defineWebCoreOperation,
  refuse,
  sandboxSleeping,
  unservedScope,
  wakeUnfunded,
  type WebCoreDomainOperation,
  type WebCoreError,
} from '@/lib/web-core/operations';
import { requireWakeProof } from '@/lib/web-core/wake-proof';

export const ROOT_ID = 'workspace';
/** shortcut: Core reads at most 1 MiB; a larger `maxBytes` truncates there until Core reads more. */
const MAX_READ_BYTES = 1024 * 1024;

type Namespace =
  | 'worker.filesystem.roots'
  | 'worker.filesystem.directory'
  | 'worker.filesystem.file'
  | 'worker.filesystem.link'
  | 'worker.filesystem.search';

/**
 * One root of a chat's catalog. Host-private: `path` is relative to the
 * sandbox workspace Core's file routes address ('' for the workspace itself),
 * as are the descendants its listings skip.
 */
export interface WebCoreFileRoot {
  readonly fileRootId: string;
  readonly name: string;
  readonly kind: 'git-repo' | 'workspace-root';
  readonly gitAware: boolean;
  readonly path: string;
  readonly excludedDescendantRoots: readonly string[];
}

/** A worktree checkout: its root id and name, and its directory under /vercel/sandbox. */
export interface WebCoreFileCheckout {
  readonly id: string;
  readonly name: string;
  readonly mountPath: string;
}

/** A Cowork chat's catalog: its sandbox workspace. */
const WORKSPACE_ROOT: WebCoreFileRoot = {
  fileRootId: ROOT_ID,
  name: 'Workspace',
  kind: 'workspace-root',
  gitAware: false,
  path: '',
  excludedDescendantRoots: [],
};

/**
 * Where Core's file routes see a mount: `workspace` is the workspace,
 * `workspace/<rest>` and a sibling `<name>` sit under it, as Core's
 * `canonicalWorkspaceMountPlan` maps them.
 */
function workspacePath(mountPath: string): string {
  return mountPath === 'workspace' ? '' : mountPath.replace(/^workspace\//, '');
}

/** The desktop's root catalog for a worktree's checkouts, root first. */
export function fileRootCatalog(
  checkouts: readonly WebCoreFileCheckout[],
): readonly WebCoreFileRoot[] {
  const repos = checkouts.map(
    (checkout): WebCoreFileRoot => ({
      fileRootId: checkout.id,
      name: checkout.name,
      kind: 'git-repo',
      gitAware: true,
      path: workspacePath(checkout.mountPath),
      excludedDescendantRoots: [],
    }),
  );
  if (repos.length === 0) return [WORKSPACE_ROOT];
  if (repos.length === 1) return repos;
  const children = repos.filter((repo) => repo.path !== '');
  return [
    {
      fileRootId: WORKSPACE_ROOT_REPO_ID,
      name: WORKSPACE_ROOT_REPO_NAME,
      kind: 'workspace-root',
      // A combination has no root checkout.
      gitAware: children.length < repos.length,
      path: '',
      excludedDescendantRoots: [
        'repos',
        ...children.map((child) => child.path),
      ],
    },
    ...children,
  ];
}

/** The workspace-relative path Core reads for `relativePath` in `root`; '.' is the workspace. */
export function corePath(root: WebCoreFileRoot, relativePath: string): string {
  return posix.join(root.path, relativePath);
}

/** The catalog root `fileRootId` names; the writes resolve theirs here too. */
export function fileRoot(
  roots: readonly WebCoreFileRoot[],
  fileRootId: string,
): WebCoreFileRoot | undefined {
  return roots.find((root) => root.fileRootId === fileRootId);
}

/**
 * Whether `relativePath` in `root` is at, inside or contains one of its
 * excluded descendant roots: writes refuse those, as the desktop's entry
 * guards do, so another root's files change only through that root.
 */
export function touchesExcludedRoot(
  root: WebCoreFileRoot,
  relativePath: string,
): boolean {
  const path = corePath(root, relativePath);
  return root.excludedDescendantRoots.some(
    (excluded) =>
      path === excluded ||
      path.startsWith(`${excluded}/`) ||
      excluded.startsWith(`${path}/`),
  );
}

/** Workspace-relative `path` relative to `root`, or null outside it: never sliced without the prefix check. */
function rootRelative(root: WebCoreFileRoot, path: string): string | null {
  if (path === root.path) return '';
  if (root.path === '') return path;
  return path.startsWith(`${root.path}/`)
    ? path.slice(root.path.length + 1)
    : null;
}

/** The innermost root holding workspace-relative `path`: a child checkout over the workspace. */
function innermostRoot(
  roots: readonly WebCoreFileRoot[],
  path: string,
): WebCoreFileRoot | undefined {
  return roots
    .filter((root) => root.path === '' || path.startsWith(`${root.path}/`))
    .sort((left, right) => right.path.length - left.path.length)[0];
}

/** The caller's chat, resolved to the sandbox its binding names. */
export interface WebCoreFilesSession {
  readonly accountId: string;
  readonly coreAgentSessionId: string;
  readonly key: string;
  readonly catalogRevision: string;
  readonly roots: readonly WebCoreFileRoot[];
  /**
   * Set only on a session resolved to wake, past the spend gate: runs a Core
   * call under the worktree's execution claim, and that call wakes.
   */
  readonly wake?: <T>(run: () => Promise<T>) => Promise<T>;
  /** The worktree's environment is gone: only its catalog (roots.list) answers. */
  readonly recoveryNeeded?: true;
  /** The sandbox the reads address, whose state they report (CAN-6766). */
  readonly sandbox?: ChatSandboxTarget | null;
}

/** The sandbox reads, answering the REST routes' failures. */
export interface WebCoreSandboxFiles {
  /** `wake` resolves the chat as REST's `?wake=true` does. */
  session(
    userId: number,
    chatId: string,
    wake?: boolean,
  ): Promise<CloudSessionResult<WebCoreFilesSession>>;
  list(
    session: WebCoreFilesSession,
    path: string,
  ): Promise<CloudSessionResult<CloudSessionFileListing>>;
  read(
    session: WebCoreFilesSession,
    path: string,
    limit: number,
  ): Promise<CloudSessionResult<CloudSessionFileContent>>;
  search(
    session: WebCoreFilesSession,
    request: CoreSessionFileSearchRequest,
  ): Promise<CloudSessionResult<CoreSessionFileSearchPage>>;
}

function notFound(namespace: Namespace, message: string): WebCoreError {
  return refuse('not_found', message, { code: `${namespace}.notFound` });
}

function invalidState(
  namespace: Namespace,
  message: string,
  details: CanopyErrorPayload['details'],
): WebCoreError {
  return refuse('failed_precondition', message, {
    code: `${namespace}.invalidState`,
    details,
    retry: { kind: 'after_refresh', resource: namespace },
  });
}

function outsideRoots(): WebCoreError {
  return refuse('not_found', 'The path is outside the workspace.', {
    code: 'worker.filesystem.file.outsideRoots',
  });
}

/** A REST failure as the catalog's typed error; anything else is internal. */
function failed(namespace: Namespace, failure: CloudSessionFailure): never {
  const { error } = failure.body;
  const code = typeof error === 'string' ? undefined : error.code;
  const details = typeof error === 'string' ? undefined : error.details;
  // Not awake: a stopping sandbox wakes; an expired or failed one waits for a
  // turn to restart it.
  if (isCloudSandboxNotAwakeCode(code))
    throw sandboxSleeping(
      namespace,
      code === 'SANDBOX_STOPPING' ||
        (code === 'SANDBOX_NOT_READY' && wakeAllowedFromDetails(details)),
      { cloudCode: code },
    );
  // The spend gate refused the wake.
  if (failure.status === 402 && typeof error !== 'string')
    throw wakeUnfunded(namespace, error);
  // Only search's refusals: its codes are outside the other reads' enums.
  if (namespace === 'worker.filesystem.search') searchFailed(code);
  if (code === 'PATH_OUTSIDE_WORKSPACE')
    throw namespace === 'worker.filesystem.file'
      ? outsideRoots()
      : notFound(namespace, 'The path is outside the workspace.');
  if (
    namespace === 'worker.filesystem.file' &&
    (code === 'PATH_IS_DIRECTORY' || code === 'PATH_NOT_FILE')
  )
    throw refuse('failed_precondition', 'The path is not a regular file.', {
      code: 'worker.filesystem.file.notRegularFile',
    });
  // A lost environment needs a Rebuild, which the worktree banner offers (or
  // shows running): no Wake.
  if (
    code === 'cloud-worktree-recovery-needed' ||
    code === 'cloud-worktree-recovery-in-progress'
  )
    throw sandboxSleeping(namespace, false, { cloudCode: 'SANDBOX_NOT_READY' });
  // 403: the chat's owner left the project's organization (REG-3091).
  if (failure.status === 404 || failure.status === 403)
    throw notFound(namespace, 'The chat or path does not exist.');
  if (failure.status === 409)
    throw invalidState(namespace, 'The chat sandbox changed.', {
      reason: 'sandbox_changed',
    });
  if (failure.status >= 500 || failure.status === 429)
    throw refuse('unavailable', 'The chat sandbox is unavailable.', {
      retry: { kind: 'same_request' },
    });
  // Typed, so the dispatcher answers this call instead of failing the POST.
  throw refuse(
    'internal',
    `Unexpected cloud files failure (${failure.status}).`,
  );
}

/** Core's file search refusals (REG-3122) as the catalog's codes; others pass. */
function searchFailed(code: string | undefined): void {
  const search = 'worker.filesystem.search';
  switch (code) {
    case 'FILE_SEARCH_CURSOR_EXPIRED':
      throw refuse('not_found', 'The search cursor expired; search again.', {
        code: `${search}.cursorExpired`,
      });
    case 'FILE_SEARCH_CURSOR_MISMATCH':
      throw refuse(
        'invalid_argument',
        'The cursor belongs to another search.',
        {
          code: `${search}.cursorMismatch`,
        },
      );
    case 'FILE_SEARCH_REVISION_CONFLICT':
      throw refuse('conflict', 'The file roots changed.', {
        code: `${search}.revisionConflict`,
        retry: { kind: 'after_refresh', resource: 'filesystem-roots' },
      });
    case 'FILE_SEARCH_ROOT_NOT_FOUND':
      throw notFound(search, 'The file root does not exist.');
    case 'FILE_SEARCH_DIRECTORY_UNREADABLE':
    case 'INVALID_INSPECTION_ROOT':
    case 'SYMLINK_ROOT_NOT_SUPPORTED':
      throw refuse('failed_precondition', 'The file root could not be read.', {
        code: `${search}.invalidState`,
      });
    case 'FILE_SEARCH_INVALID_GLOB':
      throw refuse('invalid_argument', 'A glob could not be compiled.');
    case 'FILE_SEARCH_FAILED':
      throw refuse('unavailable', 'The search failed.', {
        retry: { kind: 'same_request' },
      });
  }
}

function value<T>(namespace: Namespace, result: CloudSessionResult<T>): T {
  if (!result.ok) failed(namespace, result);
  return result.value;
}

/**
 * The chat the scope names; only a chat is served, since it already names
 * its sandbox.
 */
function scopedChat(
  session: WebCoreSession,
  scope: CanopyWorkspaceScope,
): string {
  const refused = unservedScope(session, scope, ['chatId'], ['chatId']);
  if (refused !== null) throw refused;
  if (scope.chatId === undefined) throw new Error('unservedScope requires it.');
  return scope.chatId;
}

/**
 * A resolved files session. A lost worktree's catalog still answers
 * roots.list, but every sandbox call is refused before Core with no Wake:
 * the worktree banner offers Rebuild.
 */
function servedSession(
  namespace: Namespace,
  result: CloudSessionResult<WebCoreFilesSession>,
): WebCoreFilesSession {
  const chat = value(namespace, result);
  if (chat.recoveryNeeded && namespace !== 'worker.filesystem.roots')
    throw sandboxSleeping(namespace, false, { cloudCode: 'SANDBOX_NOT_READY' });
  return chat;
}

async function rootSession(
  files: WebCoreSandboxFiles,
  session: WebCoreSession,
  namespace: Namespace,
  params: {
    readonly scope: CanopyWorkspaceScope;
    readonly fileRootId?: string;
    readonly catalogRevision?: string;
    readonly wake?: boolean;
  },
): Promise<WebCoreFilesSession> {
  const chatId = scopedChat(session, params.scope);
  const wake = params.wake === true;
  // Before anything is resolved, as the REST routes check it first.
  if (wake) requireWakeProof(session);
  const chat = servedSession(
    namespace,
    await files.session(session.user.id, chatId, wake),
  );
  checkRevision(namespace, chat, params.catalogRevision);
  return chat;
}

function checkRevision(
  namespace: Namespace,
  chat: WebCoreFilesSession,
  catalogRevision: string | undefined,
): void {
  // shortcut: checked before the read only; re-check after it if bindings move mid-read.
  if (catalogRevision !== undefined && catalogRevision !== chat.catalogRevision)
    throw refuse('conflict', 'The file roots changed.', {
      code: `${namespace}.revisionConflict`,
      retry: { kind: 'after_refresh', resource: 'filesystem-roots' },
    });
}

/** The root `fileRootId` names in the chat's catalog. */
function catalogRoot(
  namespace: Namespace,
  chat: WebCoreFilesSession,
  fileRootId: string,
): WebCoreFileRoot {
  const root = fileRoot(chat.roots, fileRootId);
  if (root === undefined) throw notFound(namespace, 'No such file root.');
  return root;
}

async function rootsList(
  files: WebCoreSandboxFiles,
  session: WebCoreSession,
  params: WorkerFilesystemRootsListParams,
): Promise<WorkerFilesystemRootsListResult> {
  const chat = await rootSession(
    files,
    session,
    'worker.filesystem.roots',
    params,
  );
  return {
    // `mountPath` lets a client reach the REST file routes from any root.
    roots: chat.roots.map(({ fileRootId, name, kind, path }) => ({
      fileRootId,
      name,
      kind,
      mountPath: path,
    })),
    catalogRevision: chat.catalogRevision,
  };
}

async function directoryList(
  files: WebCoreSandboxFiles,
  session: WebCoreSession,
  params: WorkerFilesystemDirectoryListParams,
): Promise<WorkerFilesystemDirectoryListResult> {
  const namespace = 'worker.filesystem.directory';
  const { relativePath } = params;
  if (relativePath !== '' && !isSafePortableRelativePath(relativePath))
    throw notFound(namespace, 'The path is outside the workspace.');
  const chat = await rootSession(files, session, namespace, params);
  const root = catalogRoot(namespace, chat, params.fileRootId);
  const listing = value(
    namespace,
    await files.list(chat, corePath(root, relativePath)),
  );
  return {
    entries: listing.entries.flatMap((entry) => {
      // As requested, not Core's canonical path: a symlinked folder lists
      // like a real one, as on the desktop.
      const entryPath = posix.join(relativePath, entry.name);
      // Listings hide `.git` and the root's excluded descendant roots, as the
      // desktop's do; `other` is neither kind.
      return entry.name === '.git' ||
        entry.type === 'other' ||
        root.excludedDescendantRoots.includes(corePath(root, entryPath))
        ? []
        : [
            {
              name: entry.name,
              relativePath: entryPath,
              // shortcut: Core does not stat a symlink's target, so every symlink lists as a file.
              kind: entry.type === 'directory' ? 'directory' : 'file',
              isIgnored: false,
              // The file index prunes dot entries.
              isIndexExcluded: entry.name.startsWith('.'),
              isSymlink: entry.type === 'symlink',
              hasChildren: entry.type === 'directory',
              // Core's stats as file.read names them, when Core has them.
              ...(entry.size === null ? {} : { sizeBytes: entry.size }),
              ...(entry.mtimeMs === null
                ? {}
                : { modifiedAt: new Date(entry.mtimeMs).toISOString() }),
            },
          ];
    }),
    truncated: listing.truncated,
    catalogRevision: chat.catalogRevision,
  };
}

async function fileRead(
  files: WebCoreSandboxFiles,
  session: WebCoreSession,
  params: WorkerFilesystemFileReadParams,
): Promise<WorkerFilesystemFileReadResult> {
  const namespace = 'worker.filesystem.file';
  if (!isSafePortableRelativePath(params.relativePath)) throw outsideRoots();
  const chat = await rootSession(files, session, namespace, params);
  // An excluded descendant reads through the workspace root too, as the catalog says.
  const root = catalogRoot(namespace, chat, params.fileRootId);
  const read = value(
    namespace,
    await files.read(
      chat,
      corePath(root, params.relativePath),
      Math.min(params.maxBytes, MAX_READ_BYTES),
    ),
  );
  // The resolved name, so a symlink reads as its target.
  const name = posix.basename(read.path);
  const bytes = Buffer.from(read.content, 'base64');
  const kind = classifyFileContentKind(name);
  const identity = {
    fileRootId: root.fileRootId,
    relativePath: params.relativePath,
    name,
    sizeBytes: read.size,
    modifiedAt: new Date(read.mtimeMs).toISOString(),
    version: `${read.size}:${Math.round(read.mtimeMs)}`,
    catalogRevision: chat.catalogRevision,
  };
  const unsupported = {
    ...identity,
    contentKind: 'unsupported',
    encoding: 'utf8',
    content: '',
    returnedBytes: 0,
    truncated: false,
  } as const;
  if (kind === 'unsupported') return unsupported;
  if (kind === 'image') {
    const mediaType = fileImageMediaType(name);
    return read.size > bytes.length || mediaType === undefined
      ? unsupported
      : {
          ...identity,
          contentKind: 'image',
          encoding: 'base64',
          content: read.content,
          mediaType,
          returnedBytes: bytes.length,
          truncated: false,
        };
  }
  if (bytes.includes(0) || (read.size > 0 && bytes.length === 0))
    return unsupported;
  return {
    ...identity,
    contentKind: kind,
    encoding: 'utf8',
    content: bytes.toString('utf8'),
    returnedBytes: bytes.length,
    truncated: read.size > bytes.length,
  };
}

/** The built-in index globs, as canopy's matcher builders apply them with default preferences. */
const BUILTIN_INDEX_PATTERNS = BUILTIN_INDEX_GLOBS.map((glob) => glob.pattern);

/**
 * A page's byte budget: the framed bindings' 7.5 MiB, as the daemon uses;
 * the web binding has no smaller cap. Core holds back the 4 KiB envelope
 * itself, as canopy's engine does.
 */
const SEARCH_MAX_RESULT_BYTES = 7_864_320;

/**
 * One page of the catalog's `name` search over one root, walked live in the
 * sandbox by Core. The web has no per-user indexing preferences, so
 * `mentions` excludes and `file-explorer` defers every built-in index glob,
 * as canopy's matcher builders do with default preferences. Glob matching is
 * case-sensitive, the Linux policy; Core always matches `query`
 * case-insensitively, as the REST index matches `q`. `maxBytesPerMatch` is
 * ignored: `name` mode returns no previews.
 */
async function search(
  files: WebCoreSandboxFiles,
  session: WebCoreSession,
  params: WorkerFilesystemSearchParams,
): Promise<WorkerFilesystemSearchResult> {
  const namespace = 'worker.filesystem.search';
  if (params.mode !== 'name')
    throw refuse('capability_unavailable', 'Only name search is served.', {
      code: `${namespace}.modeUnavailable`,
    });
  const chatId = scopedChat(session, params.scope);
  const chat = servedSession(
    namespace,
    await files.session(session.user.id, chatId),
  );
  const root = catalogRoot(namespace, chat, params.fileRootId);
  checkRevision(namespace, chat, params.catalogRevision);
  const excludeRoots = root.excludedDescendantRoots.flatMap((path) => {
    const relative = rootRelative(root, path);
    return relative === null || relative === '' ? [] : [relative];
  });
  const page = value(
    namespace,
    await files.search(chat, {
      root: root.path === '' ? '.' : root.path,
      ...(excludeRoots.length === 0 ? {} : { excludeRoots }),
      gitAware: root.gitAware,
      query: params.query,
      ...(params.include === undefined ? {} : { include: params.include }),
      ...(params.exclude === undefined ? {} : { exclude: params.exclude }),
      ...(params.purpose === 'file-explorer'
        ? { deferGlobs: BUILTIN_INDEX_PATTERNS }
        : { excludeGlobs: BUILTIN_INDEX_PATTERNS }),
      caseSensitive: true,
      limit: params.limit ?? 1000,
      maxResultBytes: SEARCH_MAX_RESULT_BYTES,
      // The fileRootId each match gains, so pages split where canopy's do.
      extraBytesPerMatch: Buffer.byteLength(JSON.stringify(root.fileRootId)),
      revision: chat.catalogRevision,
      ...(params.cursor === undefined ? {} : { cursor: params.cursor }),
    }),
  );
  return WorkerFilesystemSearchResultSchema.parse({
    matches: page.matches.map((match) => ({
      fileRootId: root.fileRootId,
      path: match.path,
      kind: 'file',
      name: match.name,
      isIgnored: match.isIgnored,
    })),
    nextCursor: page.nextCursor,
    truncated: page.truncated,
    catalogRevision: chat.catalogRevision,
  });
}

/** The catalog's transcript-mode decoding limit. */
const MAX_TRANSCRIPT_LINK_LENGTH = 4096;

function linkUnsupported(message: string): WebCoreError {
  return refuse('invalid_argument', message, {
    code: 'worker.filesystem.link.unsupported',
  });
}

function linkOutsideRoots(): WebCoreError {
  return refuse('not_found', 'The link is outside the workspace.', {
    code: 'worker.filesystem.link.outsideRoots',
  });
}

/**
 * A transcript link as the cloud file explorer follows it: decoded and placed
 * in the workspace by the cloud's own rules, then probed with a one-byte read.
 * Markdown links are relative to a document the cloud never resolves them
 * against, so that mode is not served.
 */
async function linkResolve(
  files: WebCoreSandboxFiles,
  session: WebCoreSession,
  params: WorkerFilesystemLinkResolveParams,
): Promise<WorkerFilesystemLinkResolveResult> {
  const namespace = 'worker.filesystem.link';
  if (params.mode !== 'transcript')
    throw refuse(
      'capability_unavailable',
      'Cloud chats resolve transcript links only.',
      {
        details: { unsupported: ['mode'] },
        retry: { kind: 'after_refresh', resource: 'core.runtime.manifest.get' },
      },
    );
  if (params.base !== undefined)
    throw linkUnsupported('A transcript link has no base.');
  const href = params.href.trim();
  // shortcut: a backslash names no file here, as the cloud reads it; read it as `/` if Windows-style links reach a sandbox.
  const decoded = decodedLinkPath(href);
  if (
    href.length > MAX_TRANSCRIPT_LINK_LENGTH ||
    /[\u0000-\u001f]/.test(href) ||
    decoded === null
  )
    throw linkUnsupported('The link names no workspace file.');
  if (!decoded.absolute && decoded.path.split('/').includes('..'))
    throw linkOutsideRoots();
  const chat = await rootSession(files, session, namespace, params);
  const workspace = value(namespace, await files.list(chat, '.'));
  const link = cloudFileLinkPath(href, workspace.absolutePath);
  if (link.kind === 'unsupported')
    throw linkUnsupported('The link names the workspace itself.');
  if (link.kind === 'outside') throw linkOutsideRoots();
  // A relative link is tried in every root, in catalog order, as the spec
  // places it: an agent writes it relative to its checkout, which in a
  // repository worktree need not be the workspace.
  const { relativePath: linked } = link;
  const candidates = decoded.absolute
    ? [linked]
    : [...new Set(chat.roots.map((root) => corePath(root, linked)))];
  const matches: { root: WebCoreFileRoot; path: string; name: string }[] = [];
  let inside = false;
  let notFile = false;
  let escaped = false;
  for (const path of candidates) {
    const root = innermostRoot(chat.roots, path);
    if (root === undefined) continue;
    inside = true;
    const read = await files.read(chat, path, 1);
    if (read.ok) {
      // The resolved name, so a symlink reads as its target.
      matches.push({ root, path, name: posix.basename(read.value.path) });
      continue;
    }
    const { error } = read.body;
    const code = typeof error === 'string' ? undefined : error.code;
    if (code === 'PATH_IS_DIRECTORY' || code === 'PATH_NOT_FILE')
      notFile = true;
    // The spelled path is inside; only a symlink can lead it out.
    else if (code === 'PATH_OUTSIDE_WORKSPACE') escaped = true;
    else if (code !== 'FILE_NOT_FOUND' && code !== 'PATH_NOT_FOUND')
      failed(namespace, read);
  }
  const [match, ...others] = matches;
  if (match === undefined) {
    if (!inside) throw linkOutsideRoots();
    if (notFile)
      throw linkUnsupported('The link names a directory or a special file.');
    if (escaped)
      throw refuse('not_found', 'The link leaves the workspace.', {
        code: 'worker.filesystem.link.symlinkEscape',
      });
    throw notFound(namespace, 'The linked file does not exist.');
  }
  if (others.length > 0)
    throw refuse(
      'failed_precondition',
      'The link matches a file in more than one root.',
      { code: 'worker.filesystem.link.ambiguous' },
    );

  const relativePath = rootRelative(match.root, match.path);
  if (relativePath === null) throw linkOutsideRoots();
  return {
    fileRootId: match.root.fileRootId,
    relativePath,
    name: match.name,
    kind: 'file',
    catalogRevision: chat.catalogRevision,
  };
}

/** The handlers by operation, for tests; the dispatcher uses the map below. */
export const WEB_CORE_FILE_HANDLERS = {
  rootsList,
  directoryList,
  fileRead,
  linkResolve,
  search,
};

/** Fingerprints the binding and roots: a different sandbox, lifecycle or mapping is a new catalog. */
function catalogRevision(parts: readonly unknown[]): string {
  return createHash('sha256')
    .update(JSON.stringify(['canopy.web-files', 1, ...parts]))
    .digest('hex')
    .slice(0, 32);
}

/**
 * A resolved chat's catalog, which reads, writes and terminals share: a
 * Cowork chat's workspace (no worktree), else its worktree's roots; null
 * when the worktree is not the caller's.
 */
export async function readChatFileRoots(
  userId: number,
  worktreeExternalId: string | null,
): Promise<readonly WebCoreFileRoot[] | null> {
  if (worktreeExternalId === null) return [WORKSPACE_ROOT];
  // Loaded lazily: these bring the persistence layer.
  const [{ readOwnedWorktreeRow }, { readCloudWorktreeChildNames }, ids] =
    await Promise.all([
      import('@/lib/cloud/cloud-worktree-store'),
      import('@/lib/cloud/cloud-repository-projection'),
      import('@/lib/cloud/cloud-repository-contracts'),
    ]);
  const row = await readOwnedWorktreeRow(userId, worktreeExternalId);
  if (row === null) return null;
  const count = row.repositories.length;
  // Only a multi-repository worktree reads its manifest's child names (REG-3023).
  const names =
    count > 1
      ? await readCloudWorktreeChildNames(worktreeExternalId)
      : new Map<string, string>();
  return fileRootCatalog(
    row.repositories.map((repository) => {
      // The worktree's own (retained) layout; a legacy row reads its project's.
      const mountPath =
        repository.mountPath ??
        repository.cloudWorkspaceRepository.subdirectoryName;
      const manifestId = ids.cloudRepositoryManifestId(mountPath, count);
      const { repoName } = repository.cloudWorkspaceRepository;
      const childName =
        names.get(ids.readCloudChildRepositoryId(mountPath) ?? '') ?? repoName;
      // The ids worker.git.* takes: the manifest id, else the row's.
      return {
        id: manifestId ?? repository.externalId,
        name: ids.cloudRepositoryDisplayName(manifestId, childName) ?? repoName,
        mountPath,
      };
    }),
  );
}

async function coreRead<T>(
  run: (core: CoreFacade) => Promise<T>,
): Promise<CloudSessionResult<T>> {
  // Loaded lazily: these bring the persistence layer.
  const [{ CoreApiError, getCoreFacade }, { codedCoreFailure }] =
    await Promise.all([
      import('@/lib/agentic-core/core-facade'),
      import('@/lib/cloud/cloud-session-sandbox-access'),
    ]);
  try {
    return { ok: true, value: await run(getCoreFacade()) };
  } catch (error) {
    // A waking call's claim refusals (REG-3022) are not Core errors.
    const { CloudWorktreeError } =
      await import('@/lib/cloud/cloud-worktree-errors');
    if (error instanceof CloudWorktreeError)
      return {
        ok: false,
        status: error.status,
        body: { error: { code: error.code, message: error.message } },
      };
    // codedCoreFailure rethrows a Core error without a code, such as a timeout.
    if (error instanceof CoreApiError && error.code === undefined)
      return {
        ok: false,
        status: error.status,
        body: { error: { code: 'CORE_UNAVAILABLE', message: error.message } },
      };
    return codedCoreFailure(error);
  }
}

/** A waking session's call under its claim; a non-waking read takes none, as in REST. */
function claimed<T>(
  session: WebCoreFilesSession,
  run: () => Promise<T>,
): Promise<T> {
  return session.wake === undefined ? run() : session.wake(run);
}

/**
 * A Core read whose outcome reports the sandbox's state (CAN-6766): a waking
 * read marks it waking, a success ready, a not-awake refusal by its code.
 */
async function observedRead<T>(
  session: WebCoreFilesSession,
  run: (core: CoreFacade) => Promise<T>,
): Promise<CloudSessionResult<T>> {
  const target = session.sandbox ?? null;
  if (target === null) return coreRead(run);
  const { observeSandboxCall } =
    await import('@/lib/web-core/chat-sandbox-state');
  return observeSandboxCall(
    target,
    session.wake !== undefined,
    () => coreRead(run),
    (result) =>
      result.ok
        ? undefined
        : typeof result.body.error === 'string'
          ? null
          : result.body.error.code,
  );
}

/** The Core-backed reads; exported for its wiring test. */
export const SANDBOX_FILES: WebCoreSandboxFiles = {
  async session(userId, chatId, wake = false) {
    const [access, { CloudWorktreeError }] = await Promise.all([
      import('@/lib/cloud/cloud-session-sandbox-access'),
      import('@/lib/cloud/cloud-worktree-errors'),
    ]);
    const intent = wake ? 'wake' : 'read';
    try {
      const chat = await access.currentSessionChat(userId, chatId, intent);
      if (!chat.ok) return chat;
      const owned = access.ownedFileSession(chat.value, intent);
      const key = access.sessionFileKey(undefined, owned.sandboxBinding);
      if (!key.ok) return access.failure(key.status, key.error);
      if (wake) {
        const refused = await access.wakeSpendabilityFailure(userId, owned);
        if (refused !== null) return refused;
      }
      const roots = await readChatFileRoots(userId, owned.worktreeExternalId);
      if (roots === null) return access.failure(404, 'chat not found');
      return {
        ok: true,
        value: {
          accountId: owned.accountId,
          coreAgentSessionId: owned.coreAgentSessionId,
          key: key.key,
          catalogRevision: catalogRevision([
            owned.sandboxBinding.key,
            owned.sandboxBinding.coreSandboxId,
            owned.worktreeExternalId,
            owned.lifecycleRevision,
            roots,
          ]),
          roots,
          ...(chat.value.worktree?.sandboxRecoveryNeededAt != null
            ? { recoveryNeeded: true as const }
            : {}),
          sandbox:
            owned.sandboxBinding.coreSandboxId === null
              ? null
              : {
                  accountId: owned.accountId,
                  workspaceId: chat.value.workspaceId,
                  sandboxId: owned.sandboxBinding.coreSandboxId,
                },
          ...(wake
            ? {
                wake: <T>(run: () => Promise<T>): Promise<T> =>
                  access.withSessionExecutionClaim({
                    userId,
                    chatId,
                    session: owned,
                    kind: 'files',
                    run,
                  }),
              }
            : {}),
        },
      };
    } catch (error) {
      if (!(error instanceof CloudWorktreeError)) throw error;
      return {
        ok: false,
        status: error.status,
        body: { error: { code: error.code, message: error.message } },
      };
    }
  },
  list: (session, path) =>
    observedRead(session, (core) =>
      claimed(session, () =>
        core.listSessionFiles(session.accountId, session.coreAgentSessionId, {
          path,
          depth: 0,
          limit: 2000,
          includeHidden: true,
          wake: session.wake !== undefined,
          key: session.key,
        }),
      ),
    ),
  read: (session, path, limit) =>
    observedRead(session, (core) =>
      claimed(session, () =>
        core.readSessionFile(session.accountId, session.coreAgentSessionId, {
          path,
          encoding: 'base64',
          limit,
          wake: session.wake !== undefined,
          key: session.key,
        }),
      ),
    ),
  search: (session, request) =>
    observedRead(session, (core) =>
      core.searchSessionFiles(session.accountId, session.coreAgentSessionId, {
        ...request,
        wake: false,
        key: session.key,
      }),
    ),
};

/** Binds a handler to the sandbox reads; the session is the connection's. */
function bind<Params, Result>(
  handler: (
    files: WebCoreSandboxFiles,
    session: WebCoreSession,
    params: Params,
  ) => Promise<Result>,
) {
  return ({
    session,
    params,
  }: {
    readonly session: WebCoreSession;
    readonly params: Params;
  }): Promise<Result> => handler(SANDBOX_FILES, session, params);
}

const FILESYSTEM = WORKER_FILESYSTEM_QUERY_DEFINITIONS;

export const WEB_CORE_FILE_OPERATIONS: Readonly<
  Record<string, WebCoreDomainOperation>
> = {
  'worker.filesystem.roots.list': defineWebCoreOperation(
    'worker.filesystem.roots.list',
    FILESYSTEM['worker.filesystem.roots.list'],
    bind(rootsList),
  ),
  'worker.filesystem.directory.list': defineWebCoreOperation(
    'worker.filesystem.directory.list',
    FILESYSTEM['worker.filesystem.directory.list'],
    bind(directoryList),
  ),
  'worker.filesystem.file.read': defineWebCoreOperation(
    'worker.filesystem.file.read',
    FILESYSTEM['worker.filesystem.file.read'],
    bind(fileRead),
  ),
  'worker.filesystem.link.resolve': defineWebCoreOperation(
    'worker.filesystem.link.resolve',
    FILESYSTEM['worker.filesystem.link.resolve'],
    bind(linkResolve),
  ),
  'worker.filesystem.search': defineWebCoreOperation(
    'worker.filesystem.search',
    FILESYSTEM['worker.filesystem.search'],
    bind(search),
  ),
};
