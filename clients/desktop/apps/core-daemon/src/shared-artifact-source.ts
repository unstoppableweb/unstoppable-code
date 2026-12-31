import { createHash } from 'node:crypto';
import { readFile, realpath } from 'node:fs/promises';
import { dirname, extname, isAbsolute, join, relative, sep } from 'node:path';
import { defineRuntimeModule, type RuntimeModule } from '@canopy/core-runtime';
import {
  readFilesystemScope,
  type FilesystemScopeResolver,
} from '@canopy/core-runtime/node';
import { validateId } from '@canopy/core-runtime/node/identifiers';
import {
  WORKER_SHARED_ARTIFACT_QUERY_DEFINITIONS,
  type CanopyWorkspaceScope,
  type WorkerSharedArtifactSource,
  type WorkerSharedArtifactSourcePageTitleResult,
  type WorkerSharedArtifactSourcePrepareResult,
  type WorkerSharedArtifactSourceResolveResult,
} from '@canopy/protocol/canopy-core';
import {
  APP_ADVISOR_PROJECT_ID,
  COWORK_HOME_WORKTREE_ID,
  STANDALONE_CHAT_PROJECT_ID,
  isBotProjectId,
  isCustomBotProject,
} from '@canopy/protocol/chat-targets';
import {
  MAX_SHARED_ARTIFACT_BYTES,
  SHARED_ARTIFACT_SITE_ENTRY_PATH,
  isSharedArtifactMediaTypeForKind,
  sharedArtifactKindForFileName,
  type SharedArtifactKind,
} from '@canopy/protocol/shared-artifacts';
import {
  COWORK_WORKSPACE_FILE_ROOT_ID,
  WORKSPACE_ROOT_REPO_ID,
} from '@canopy/protocol/ui-labels';
import {
  daemonBotStorageAuthority,
  type DaemonBotStorageAuthority,
} from './chat-repository-port';
import {
  htmlDocumentTitle,
  imageMime,
  inlineConfinedVisualImages,
  isVisualText,
  normalizeSourceRelativePath,
  openConfinedRegularFile,
  readHandleUpTo,
  sharedArtifactDefaultTitle,
  stripHttpEquivMetaTags,
  type ConfinedFileRoots,
} from './shared-artifact-source-html';
import {
  canonicalDaemonFolderRelativePath,
  prepareDaemonWorkspaceFolder,
  requireDaemonFolderEntry,
  resolveDaemonWorkspaceFolder,
  sharedArtifactInvalidArgumentError,
  sharedArtifactNotFoundError,
  sharedArtifactTooLargeError,
  sharedArtifactUnsupportedError,
  type ResolvedSourceTarget,
} from './shared-artifact-source-site';

/**
 * `worker.sharedArtifact.source.*` on `core-daemon` (CAN-9907): resolves,
 * prepares, and reads `<title>` from workspace files and site folders inside
 * the daemon's bundled worker. Pure read-only: writes no storage and makes
 * no network calls.
 */

/** Matches `@canopy/desktop-shared/types` `SHARED_CONTAINER_VIEWER_PROJECT_ID`. */
const SHARED_CONTAINER_VIEWER_PROJECT_ID = 'shared-container-viewer';

/** How much of an HTML page is scanned for `<title>`. */
const PAGE_TITLE_SCAN_BYTES = 64 * 1024;

const IMAGE_EXTENSION_TYPES: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
};

export interface DaemonSharedArtifactSourceOptions {
  readonly canonicalDataRoot: string;
  readonly resolveScope: FilesystemScopeResolver;
  readonly bots?: DaemonBotStorageAuthority;
}

interface ScopeRootEntry {
  readonly id: string;
  readonly absolutePath: string;
}

interface ResolvedDaemonWorkspaceFile {
  readonly rootReal: string;
  readonly rootId: string;
  readonly relativePath: string;
  readonly absolutePath: string;
  readonly kind: SharedArtifactKind;
  readonly scopeRoots: readonly ScopeRootEntry[];
}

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

function validateOptionalRootId(value: string | undefined): void {
  if (value !== undefined && value !== WORKSPACE_ROOT_REPO_ID) {
    validateId(value, 'rootId');
  }
}

function finishFile(
  kind: SharedArtifactKind,
  mediaType: string,
  bytes: Buffer,
): WorkerSharedArtifactSourcePrepareResult {
  if (bytes.byteLength < 1) throw sharedArtifactUnsupportedError();
  if (bytes.byteLength > MAX_SHARED_ARTIFACT_BYTES)
    throw sharedArtifactTooLargeError();
  if (!isSharedArtifactMediaTypeForKind(kind, mediaType))
    throw sharedArtifactUnsupportedError();
  return {
    kind,
    mediaType,
    content: bytes.toString('base64'),
    sizeBytes: bytes.byteLength,
    sha256: sha256(bytes),
  };
}

const COWORK_MIGRATION_MAP_FILE = 'cowork-migration-map.json';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/**
 * Resolves a legacy `standalone-chat` worktreeId to its migrated Cowork
 * workspace id via `<canonicalDataRoot>/cowork-migration-map.json`, matching
 * Electron main's `resolveCoworkWorkspaceId`.
 */
async function resolveLegacyStandaloneCoworkId(
  canonicalDataRoot: string,
  legacyId: string,
): Promise<string> {
  try {
    const raw = await readFile(
      join(canonicalDataRoot, COWORK_MIGRATION_MAP_FILE),
      'utf8',
    );
    const parsed: unknown = JSON.parse(raw);
    if (
      isRecord(parsed) &&
      parsed.version === 1 &&
      isRecord(parsed.idMap) &&
      Object.prototype.hasOwnProperty.call(parsed.idMap, legacyId) &&
      typeof parsed.idMap[legacyId] === 'string'
    ) {
      return parsed.idMap[legacyId];
    }
  } catch {
    // Missing or unreadable map falls back to the given id.
  }
  return legacyId;
}

/** Resolves all file-browser roots for a scope (workspace or Bot). */
async function resolveScopeRoots(
  scope: CanopyWorkspaceScope,
  workspaceId: string,
  options: DaemonSharedArtifactSourceOptions,
): Promise<readonly ScopeRootEntry[]> {
  if (isBotProjectId(workspaceId)) {
    if (isCustomBotProject(workspaceId)) {
      const bots =
        options.bots ?? daemonBotStorageAuthority(options.canonicalDataRoot);
      const botHome = await bots.gitHome(workspaceId);
      return [{ id: workspaceId, absolutePath: botHome }];
    }
    const defaultHome = join(
      options.canonicalDataRoot,
      'app-workspaces',
      APP_ADVISOR_PROJECT_ID,
      'home',
    );
    return [{ id: workspaceId, absolutePath: defaultHome }];
  }
  let effectiveScope = scope;
  const isLegacyStandalone = workspaceId === STANDALONE_CHAT_PROJECT_ID;
  if (isLegacyStandalone) {
    if (scope.worktreeId === undefined) {
      throw new Error('Standalone cowork scope requires worktreeId.');
    }
    const coworkId = await resolveLegacyStandaloneCoworkId(
      options.canonicalDataRoot,
      scope.worktreeId,
    );
    validateId(coworkId, 'projectId');
    effectiveScope = {
      ...scope,
      workspaceId: coworkId,
      worktreeId: COWORK_HOME_WORKTREE_ID,
    };
  }
  const deps = await options.resolveScope(effectiveScope, 'roots');
  const catalog = await readFilesystemScope(effectiveScope, deps, 'roots');
  if (
    isLegacyStandalone &&
    catalog.byId.get(COWORK_WORKSPACE_FILE_ROOT_ID)?.kind !== 'standalone'
  ) {
    throw new Error('Legacy standalone scope is not a cowork workspace.');
  }
  return catalog.roots.map((root) => ({
    id: root.id,
    absolutePath: root.absolutePath,
  }));
}

/**
 * Resolves a locator to its canonical root, normalized relative path, and
 * joined absolute path, matching `resolveRemoteControlFileTarget`.
 */
async function resolveSourceTarget(
  scope: CanopyWorkspaceScope,
  source: WorkerSharedArtifactSource,
  options: DaemonSharedArtifactSourceOptions,
): Promise<{
  readonly target: ResolvedSourceTarget;
  readonly scopeRoots: readonly ScopeRootEntry[];
}> {
  if (scope.workspaceId === undefined || scope.worktreeId === undefined)
    throw sharedArtifactInvalidArgumentError();
  const workspaceId = scope.workspaceId;
  try {
    validateId(workspaceId, 'projectId');
    validateId(scope.worktreeId, 'worktreeId');
  } catch {
    throw sharedArtifactInvalidArgumentError();
  }
  // Another person's shared folder is not this person's to publish (CAN-8398).
  if (workspaceId === SHARED_CONTAINER_VIEWER_PROJECT_ID)
    throw sharedArtifactUnsupportedError();

  let scopeRoots: readonly ScopeRootEntry[];
  let relativePath: string;
  let root: ScopeRootEntry | undefined;
  let rootReal: string;
  try {
    validateOptionalRootId(source.fileRootLocalId);
    validateOptionalRootId(source.repoId);
    scopeRoots = await resolveScopeRoots(scope, workspaceId, options);
    const rootHint = source.fileRootLocalId ?? source.repoId;
    if (!rootHint && scopeRoots.length !== 1) {
      throw new Error('File root is ambiguous.');
    }
    root = rootHint
      ? scopeRoots.find((candidate) => candidate.id === rootHint)
      : scopeRoots[0];
    if (!root) {
      throw new Error('Unknown file root.');
    }
    const normalized = normalizeSourceRelativePath(source.relativePath);
    if (normalized === null) {
      throw new Error('Invalid relative path.');
    }
    relativePath = normalized;
    rootReal = await realpath(root.absolutePath);
  } catch {
    throw sharedArtifactNotFoundError();
  }

  const joinedAbsolutePath = relativePath
    ? join(root.absolutePath, ...relativePath.split('/'))
    : root.absolutePath;
  return {
    target: {
      rootReal,
      rootId: root.id,
      relativePath,
      joinedAbsolutePath,
    },
    scopeRoots,
  };
}

async function resolveWorkspaceFile(
  scope: CanopyWorkspaceScope,
  source: WorkerSharedArtifactSource,
  options: DaemonSharedArtifactSourceOptions,
): Promise<ResolvedDaemonWorkspaceFile> {
  const { target, scopeRoots } = await resolveSourceTarget(
    scope,
    source,
    options,
  );
  if (!target.relativePath) throw sharedArtifactUnsupportedError();
  const kind = sharedArtifactKindForFileName(target.relativePath);
  if (!kind) throw sharedArtifactUnsupportedError();
  return {
    rootReal: target.rootReal,
    rootId: target.rootId,
    relativePath: target.relativePath,
    absolutePath: target.joinedAbsolutePath,
    kind,
    scopeRoots,
  };
}

async function canonicalFileRelativePath(
  file: ResolvedDaemonWorkspaceFile,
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

async function authorizedRootsForScope(
  scopeRoots: readonly ScopeRootEntry[],
): Promise<ConfinedFileRoots> {
  const paths: string[] = [];
  for (const root of scopeRoots) {
    try {
      paths.push(await realpath(root.absolutePath));
    } catch {
      // Missing optional roots grant nothing.
    }
  }
  return { paths };
}

async function readConfinedWorkspaceFile(
  file: ResolvedDaemonWorkspaceFile,
  canonicalDataRoot: string,
): Promise<{ readonly bytes: Buffer; readonly absolutePath: string }> {
  let opened: Awaited<ReturnType<typeof openConfinedRegularFile>>;
  try {
    opened = await openConfinedRegularFile(
      file.absolutePath,
      { paths: [file.rootReal] },
      canonicalDataRoot,
    );
  } catch {
    throw sharedArtifactNotFoundError();
  }
  try {
    if (opened.fileStat.size > MAX_SHARED_ARTIFACT_BYTES)
      throw sharedArtifactTooLargeError();
    const bytes = await readHandleUpTo(
      opened.fileHandle,
      MAX_SHARED_ARTIFACT_BYTES + 1,
    );
    if (bytes.byteLength > MAX_SHARED_ARTIFACT_BYTES)
      throw sharedArtifactTooLargeError();
    if (bytes.byteLength === 0) throw sharedArtifactUnsupportedError();
    return { bytes, absolutePath: opened.absolutePath };
  } finally {
    await opened.fileHandle.close();
  }
}

async function readPageStart(
  absolutePath: string,
  confinedTo: string,
  canonicalDataRoot: string,
): Promise<string> {
  let opened: Awaited<ReturnType<typeof openConfinedRegularFile>>;
  try {
    opened = await openConfinedRegularFile(
      absolutePath,
      { paths: [confinedTo] },
      canonicalDataRoot,
    );
  } catch {
    throw sharedArtifactNotFoundError();
  }
  try {
    const bytes = await readHandleUpTo(
      opened.fileHandle,
      PAGE_TITLE_SCAN_BYTES,
    );
    return new TextDecoder('utf-8').decode(bytes);
  } finally {
    await opened.fileHandle.close();
  }
}

async function handleResolve(
  params: {
    readonly scope: CanopyWorkspaceScope;
    readonly source: WorkerSharedArtifactSource;
    readonly confirm?: boolean;
  },
  options: DaemonSharedArtifactSourceOptions,
): Promise<WorkerSharedArtifactSourceResolveResult> {
  if (params.source.type === 'workspaceFolder') {
    const { target } = await resolveSourceTarget(
      params.scope,
      params.source,
      options,
    );
    const folder = await resolveDaemonWorkspaceFolder(target);
    if (params.confirm === true) {
      await requireDaemonFolderEntry(folder, options.canonicalDataRoot);
    }
    return {
      sourceKey: JSON.stringify([
        'workspaceFolder',
        folder.rootId,
        canonicalDaemonFolderRelativePath(folder),
      ]),
      kind: 'site',
    };
  }
  const file = await resolveWorkspaceFile(params.scope, params.source, options);
  if (params.confirm === true) {
    let opened: Awaited<ReturnType<typeof openConfinedRegularFile>>;
    try {
      opened = await openConfinedRegularFile(
        file.absolutePath,
        { paths: [file.rootReal] },
        options.canonicalDataRoot,
      );
    } catch {
      throw sharedArtifactNotFoundError();
    }
    await opened.fileHandle.close();
  }
  return {
    sourceKey: JSON.stringify([
      'workspaceFile',
      file.rootId,
      await canonicalFileRelativePath(file),
    ]),
    kind: file.kind,
  };
}

async function handlePrepare(
  params: {
    readonly scope: CanopyWorkspaceScope;
    readonly source: WorkerSharedArtifactSource;
  },
  options: DaemonSharedArtifactSourceOptions,
): Promise<WorkerSharedArtifactSourcePrepareResult> {
  if (params.source.type === 'workspaceFolder') {
    const { target } = await resolveSourceTarget(
      params.scope,
      params.source,
      options,
    );
    const folder = await resolveDaemonWorkspaceFolder(target);
    const prepared = await prepareDaemonWorkspaceFolder(
      folder,
      options.canonicalDataRoot,
    );
    return {
      kind: prepared.kind,
      mediaType: prepared.mediaType,
      content: prepared.bytes.toString('base64'),
      sizeBytes: prepared.bytes.byteLength,
      sha256: prepared.sha256,
      ...(prepared.entryPageHtml === undefined
        ? {}
        : { entryPageHtml: prepared.entryPageHtml }),
    };
  }

  const file = await resolveWorkspaceFile(params.scope, params.source, options);
  const { bytes, absolutePath } = await readConfinedWorkspaceFile(
    file,
    options.canonicalDataRoot,
  );
  const extension = extname(file.relativePath).toLowerCase();
  switch (file.kind) {
    case 'html': {
      const decoded = decodeUtf8(bytes);
      if (decoded === undefined) throw sharedArtifactUnsupportedError();
      const html = decoded.replace(/^\uFEFF/, '');
      if (!isVisualText(html) || html.length === 0)
        throw sharedArtifactUnsupportedError();
      const roots = await authorizedRootsForScope(file.scopeRoots);
      const inlined = await inlineConfinedVisualImages(
        html,
        dirname(absolutePath),
        {
          unresolved: 'error',
          maxPreparedBytes: MAX_SHARED_ARTIFACT_BYTES,
          roots,
          canonicalDataRoot: options.canonicalDataRoot,
        },
      );
      if (!inlined.ok)
        throw inlined.reason === 'tooLarge'
          ? sharedArtifactTooLargeError()
          : sharedArtifactUnsupportedError();
      return finishFile(
        'html',
        'text/html',
        Buffer.from(stripHttpEquivMetaTags(inlined.value.html), 'utf8'),
      );
    }
    case 'markdown': {
      const text = decodeUtf8(bytes);
      if (text === undefined || !isVisualText(text))
        throw sharedArtifactUnsupportedError();
      return finishFile('markdown', 'text/markdown', bytes);
    }
    case 'image': {
      const sniffed = imageMime(bytes);
      if (!sniffed || sniffed !== IMAGE_EXTENSION_TYPES[extension])
        throw sharedArtifactUnsupportedError();
      if (sniffed === 'image/svg+xml' && decodeUtf8(bytes) === undefined)
        throw sharedArtifactUnsupportedError();
      return finishFile('image', sniffed, bytes);
    }
    case 'pdf': {
      if (bytes.subarray(0, 5).toString('latin1') !== '%PDF-')
        throw sharedArtifactUnsupportedError();
      return finishFile('pdf', 'application/pdf', bytes);
    }
    case 'site':
      throw sharedArtifactUnsupportedError();
  }
}

async function handlePageTitle(
  params: {
    readonly scope: CanopyWorkspaceScope;
    readonly source: WorkerSharedArtifactSource;
  },
  options: DaemonSharedArtifactSourceOptions,
): Promise<WorkerSharedArtifactSourcePageTitleResult> {
  let page: { readonly absolutePath: string; readonly confinedTo: string };
  if (params.source.type === 'workspaceFolder') {
    const { target } = await resolveSourceTarget(
      params.scope,
      params.source,
      options,
    );
    const folder = await resolveDaemonWorkspaceFolder(target);
    await requireDaemonFolderEntry(folder, options.canonicalDataRoot);
    page = {
      absolutePath: join(folder.folderReal, SHARED_ARTIFACT_SITE_ENTRY_PATH),
      confinedTo: folder.folderReal,
    };
  } else {
    const file = await resolveWorkspaceFile(
      params.scope,
      params.source,
      options,
    );
    if (file.kind !== 'html') return { title: null };
    page = { absolutePath: file.absolutePath, confinedTo: file.rootReal };
  }
  const title = htmlDocumentTitle(
    await readPageStart(
      page.absolutePath,
      page.confinedTo,
      options.canonicalDataRoot,
    ),
  );
  return {
    title:
      title === undefined ? null : (sharedArtifactDefaultTitle(title) ?? null),
  };
}

/**
 * Bundled worker module serving `worker.sharedArtifact.source.{resolve,prepare,pageTitle}`.
 */
export function createDaemonSharedArtifactSourceModule(
  options: DaemonSharedArtifactSourceOptions,
): RuntimeModule {
  return defineRuntimeModule({
    name: 'worker.sharedArtifact',
    plane: 'worker',
    definitions: {
      queries: WORKER_SHARED_ARTIFACT_QUERY_DEFINITIONS,
      instructions: {},
      streams: {},
    },
    handlers: {
      queries: {
        'worker.sharedArtifact.source.resolve': (params) =>
          handleResolve(params, options),
        'worker.sharedArtifact.source.prepare': (params) =>
          handlePrepare(params, options),
        'worker.sharedArtifact.source.pageTitle': (params) =>
          handlePageTitle(params, options),
      },
      instructions: {},
      streams: {},
    },
  });
}
