import { constants as fsConstants } from 'node:fs';
import { lstat, mkdir, open, readdir, rm, stat } from 'node:fs/promises';
import { extname, join, relative, resolve } from 'node:path';
import {
  CORE_WORKSPACE_ITEM_COWORK_ATTACHMENTS_SCHEMA_REVISION,
  CORE_WORKSPACE_ITEM_GRANTS,
  CORE_WORKSPACE_ITEM_INSTRUCTIONS,
  CORE_WORKSPACE_ITEM_QUERIES,
  CORE_WORKSPACE_ITEM_ROLLBACK_INSTRUCTIONS,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import {
  isBotProjectId,
  STANDALONE_CHAT_PROJECT_ID,
} from '@canopy/protocol/chat-targets';
import { normalizeCloudAttachmentFilenameStem } from '@canopy/protocol/cloud-attachments';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';
import { CanopyOperationError } from '../../runtime/errors';
import type { PlatformOperatingSystem } from '../../platform/platform-services';
import type { CanopyHandlerContext } from '../../runtime/types';
import { IdentifierValidationError, validateId } from '../identifiers';
import { worktreeStorageKey } from '../w5/worktree-storage-keys';
import {
  decodeWorkspaceItemId,
  workspaceItemRefMatches,
} from './workspace-item-ids';
import {
  createCoreWorkspaceItemHandlers,
  workspaceItemError,
  workspaceItemRevisionConflict,
  type CoreWorkspaceAttachmentEntry,
  type CoreWorkspaceAttachmentsHost,
  type CoreWorkspaceItemAdmittedScope,
  type CoreWorkspaceItemScopeHost,
} from './workspace-items';
import {
  COWORK_MANAGED_DIR_NAME_PATTERN,
  InvalidCoworkAttachmentFilenameError,
  UnsafeCoworkAttachmentDirectoryError,
  checkedAttachmentDirectory,
  coworkAttachmentsDirectoryPaths,
  coworkSettingsUnavailable,
  deleteCoworkAttachmentInDaemon,
  importCoworkAttachmentInDaemon,
  isCoworkDraftScopePrefix,
  isLexicalPathInside,
  isPathInside as isCanonicalPathInside,
  isValidCoworkDraftSegment,
  listCoworkAttachmentsInDaemon,
  listDraftAttachmentsInDaemon,
  openCheckedDraftAttachmentInDaemon,
  parseCoworkDraftAttachmentScope,
  resolveCoworkWorkspaceRoot,
  prepareCoworkAttachmentsRead,
  rollbackPromotedCoworkAttachmentsInDaemon,
  type CoworkAttachmentCommit,
} from './cowork-attachments';
import { readCoworkMigrationWorkspaceId } from './cowork-migration-lookup';
import {
  createWorkspaceTextItemProviders,
  type CoreWorkspaceTextItemsHost,
} from './workspace-note-items';

/*
 * CAN-9912 / CAN-4735: the daemon's module for `core.workspace.item.{get,list,
 * import,upsert,delete,rollbackPromoted}`. It serves:
 * - code-workspace worktree attachment folders under
 *   `<dataRoot>/workspaces/<workspaceId>/attachments/<storageKey>`,
 * - Cowork workspace attachments under `<coworkRoot>/.{brand}/attachments/`
 *   (`get`, `list`, `import` including draft promotion, `delete`, and
 *   receipt-matched `rollbackPromoted`, advertised at `schemaRevision: 2`),
 * - code workspace notes and prompts (`workspace_notes`, `workspace_prompts`),
 *   whose one writer it is (daemon-workspace-text-items.ts).
 * Cowork and Bot notes and prompts, Bot attachments, and chat-draft staging
 * stay with Electron main (`kindUnavailable` / `unsupportedScope` here).
 */

const SHARED_CONTAINER_VIEWER_PROJECT_ID = 'shared-container-viewer';
const APP_MANAGED_SENTINELS = new Set([
  STANDALONE_CHAT_PROJECT_ID,
  'plan-explore-chat',
  'code-review-chat',
  'pipeline-editor',
]);
const PORTABLE_FILENAME_MAX_BYTES = 255;
const ATTACHMENT_EXTENSION_TOO_LONG_MESSAGE =
  'Attachment extension is too long';

/**
 * Marker grant held only by the launching desktop's proven peer (CAN-9912).
 * Item writes (`import`, `upsert`, `delete`) require both
 * `core.workspace.write` and this peer marker, so renderer windows and other
 * peers cannot mutate items directly.
 */
export const DAEMON_WORKSPACE_ITEMS_PEER_GRANT =
  CORE_WORKSPACE_ITEM_GRANTS.peerWrite;

export const CORE_WORKSPACE_ITEMS_READ_CALLER_GRANTS: Readonly<
  CanopyCallerDescriptor['grants']
> = [CORE_WORKSPACE_ITEM_GRANTS.read];

export const CORE_WORKSPACE_ITEMS_WRITE_CALLER_GRANTS: Readonly<
  CanopyCallerDescriptor['grants']
> = [CORE_WORKSPACE_ITEM_GRANTS.write, DAEMON_WORKSPACE_ITEMS_PEER_GRANT];

export const CORE_WORKSPACE_ITEMS_DAEMON_OPERATIONS: readonly string[] = [
  'core.workspace.item.get',
  'core.workspace.item.list',
  'core.workspace.item.import',
  'core.workspace.item.upsert',
  'core.workspace.item.delete',
  'core.workspace.item.rollbackPromoted',
];

class UnknownDaemonAttachmentSourceError extends Error {
  public constructor() {
    super('The attachment source is not available to this daemon call.');
    this.name = 'UnknownDaemonAttachmentSourceError';
  }
}

class InvalidDaemonAttachmentFilenameError extends Error {
  public constructor(message = ATTACHMENT_EXTENSION_TOO_LONG_MESSAGE) {
    super(message);
    this.name = 'InvalidDaemonAttachmentFilenameError';
  }
}

function errnoCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const code: unknown = Reflect.get(error, 'code');
  return typeof code === 'string' ? code : undefined;
}

const DEFAULT_COWORK_MANAGED_DIR_NAME = '.canopy';

function resolveManagedDirName(dirName: string | undefined): string {
  const candidate = dirName ?? DEFAULT_COWORK_MANAGED_DIR_NAME;
  if (!COWORK_MANAGED_DIR_NAME_PATTERN.test(candidate)) {
    throw new Error(`Invalid cowork managed directory name: ${candidate}`);
  }
  return candidate;
}

function isPathInside(parent: string, child: string): boolean {
  return isLexicalPathInside(parent, child);
}

function truncateUtf8(value: string, maxBytes: number): string {
  if (Buffer.byteLength(value, 'utf8') <= maxBytes) return value;
  let end = value.length;
  while (end > 0) {
    const candidate = value.slice(0, end);
    if (Buffer.byteLength(candidate, 'utf8') <= maxBytes) {
      // Never end on half of a surrogate pair.
      return /[\uD800-\uDBFF]$/.test(candidate)
        ? candidate.slice(0, -1)
        : candidate;
    }
    end -= 1;
  }
  return '';
}

function uniquePathCandidate(
  dir: string,
  normalizedBase: string,
  counter: number,
  extension: string,
): { absolutePath: string; filename: string } {
  const suffix = counter === 1 ? '' : `-${counter}`;
  const reservedBytes =
    Buffer.byteLength(suffix, 'utf8') + Buffer.byteLength(extension, 'utf8');
  const maxBaseBytes = PORTABLE_FILENAME_MAX_BYTES - reservedBytes;
  if (maxBaseBytes < 1) throw new InvalidDaemonAttachmentFilenameError();
  const base = truncateUtf8(normalizedBase, maxBaseBytes) || 'item';
  const filename = `${base}${suffix}${extension}`;
  const absolutePath = join(dir, filename);
  if (!isPathInside(dir, absolutePath))
    throw new InvalidDaemonAttachmentFilenameError(
      'Invalid attachment filename',
    );
  return { absolutePath, filename };
}

const NOFOLLOW_FLAG = fsConstants.O_NOFOLLOW ?? 0;
const EXCLUSIVE_CREATE_FLAGS =
  fsConstants.O_WRONLY |
  fsConstants.O_CREAT |
  fsConstants.O_EXCL |
  NOFOLLOW_FLAG;

async function createUniqueAttachment<T>(
  dir: string,
  baseName: string,
  extension: string,
  create: (absolutePath: string) => Promise<T>,
): Promise<{ absolutePath: string; filename: string; result: T }> {
  const normalizedBase =
    normalizeCloudAttachmentFilenameStem(baseName) || 'item';
  for (let counter = 1; ; counter += 1) {
    const candidate = uniquePathCandidate(
      dir,
      normalizedBase,
      counter,
      extension,
    );
    try {
      await stat(candidate.absolutePath);
      continue;
    } catch {
      // Free as far as stat shows; exclusive creation decides.
    }
    try {
      const result = await create(candidate.absolutePath);
      return { ...candidate, result };
    } catch (error) {
      if (errnoCode(error) !== 'EEXIST') throw error;
    }
  }
}

async function assertNoSymlinkPath(
  anchor: string,
  target: string,
): Promise<void> {
  if (!isPathInside(anchor, target))
    throw new InvalidDaemonAttachmentFilenameError('Invalid attachment scope');
  const segments = relative(resolve(anchor), resolve(target)).split(/[/\\]/);
  let current = resolve(anchor);
  for (const segment of segments) {
    current = join(current, segment);
    try {
      const info = await lstat(current);
      if (info.isSymbolicLink())
        throw new InvalidDaemonAttachmentFilenameError(
          'Attachment path must not traverse a symbolic link',
        );
    } catch (error) {
      if (errnoCode(error) === 'ENOENT') return;
      throw error;
    }
  }
}

function attachmentDirForScope(
  dataRoot: string,
  scope: CoreWorkspaceItemAdmittedScope,
): string | null {
  if (
    scope.worktreeId === null ||
    scope.scopeClass !== 'code' ||
    isCoworkDraftScopePrefix(scope.worktreeId)
  )
    return null;
  const workspacesRoot = join(dataRoot, 'workspaces');
  const workspaceDir = join(workspacesRoot, scope.workspaceId);
  if (!isPathInside(workspacesRoot, workspaceDir)) return null;
  const storageKey = worktreeStorageKey(scope.workspaceId, scope.worktreeId);
  const dir = join(workspaceDir, 'attachments', storageKey);
  return isPathInside(workspaceDir, dir) ? dir : null;
}

/**
 * Copies one open file into another by position. A stream pipeline over
 * `createReadStream`/`createWriteStream({ autoClose: false })` waits for a
 * `close` the write stream never emits, so the copy hung until the caller's
 * lease ended (CAN-9912).
 */
async function copyFileHandle(
  source: Awaited<ReturnType<typeof open>>,
  target: Awaited<ReturnType<typeof open>>,
): Promise<void> {
  const chunk = Buffer.allocUnsafe(64 * 1024);
  let position = 0;
  for (;;) {
    const { bytesRead } = await source.read(chunk, 0, chunk.length, position);
    if (bytesRead === 0) return;
    let written = 0;
    while (written < bytesRead) {
      const { bytesWritten } = await target.write(
        chunk,
        written,
        bytesRead - written,
      );
      written += bytesWritten;
    }
    position += bytesRead;
  }
}

export interface DaemonWorkspaceItemsHostOptions {
  /** The canonical data root the daemon serves. */
  readonly dataRoot: string;
  /**
   * Host operating system (`PlatformServices.os`, passed by the daemon
   * composition). Required for Cowork manifest path normalization and
   * cross-process lock keying; fails closed when absent.
   */
  readonly platform?: PlatformOperatingSystem;
  /**
   * Brand-managed directory name inside Cowork workspaces (for example
   * `.canopy`). Defaults to `.canopy`.
   */
  readonly coworkManagedDirName?: string;
  /**
   * Handle-relative no-follow folder entry commit primitive (`rename` into
   * private staging + verified `unlink`, wired to `loadFolderEntryCommit` in
   * `core-daemon`). Without it, Cowork rollback and delete refuse before
   * removing any file (no path-unlink fallback).
   */
  readonly coworkCommitVerified?: CoworkAttachmentCommit;
}

export interface DaemonWorkspaceItemsModuleOptions extends DaemonWorkspaceItemsHostOptions {
  /**
   * The code-workspace notes and prompts store (daemon-workspace-text-items.ts),
   * composed by the daemon. Without it notes and prompts answer
   * `core.workspace.item.kindUnavailable`.
   */
  readonly textItems?: CoreWorkspaceTextItemsHost;
}

export function createDaemonWorkspaceItemsHost(
  options: DaemonWorkspaceItemsHostOptions,
): {
  readonly scopes: CoreWorkspaceItemScopeHost;
  readonly attachments: CoreWorkspaceAttachmentsHost;
} {
  const { dataRoot, platform, coworkCommitVerified } = options;
  const coworkManagedDirName = resolveManagedDirName(
    options.coworkManagedDirName,
  );
  const workspacesRoot = join(dataRoot, 'workspaces');

  const scopes: CoreWorkspaceItemScopeHost = {
    classify(scope) {
      validateId(scope.workspaceId, 'projectId');
      if (scope.worktreeId !== null) validateId(scope.worktreeId, 'worktreeId');
      if (scope.workspaceId === SHARED_CONTAINER_VIEWER_PROJECT_ID)
        return 'viewer';
      if (
        isBotProjectId(scope.workspaceId) ||
        APP_MANAGED_SENTINELS.has(scope.workspaceId)
      )
        return 'workEntry';
      return 'code';
    },
    isInvalidScope: (error) => error instanceof IdentifierValidationError,
  };

  const listCodeWorktreeAttachments = async (
    scope: CoreWorkspaceItemAdmittedScope,
  ): Promise<readonly CoreWorkspaceAttachmentEntry[]> => {
    const dir = attachmentDirForScope(dataRoot, scope);
    if (dir === null) return [];
    try {
      await assertNoSymlinkPath(workspacesRoot, dir);
    } catch {
      return [];
    }
    let names: string[];
    try {
      const entries = await readdir(dir, { withFileTypes: true });
      names = entries
        .filter((entry) => entry.isFile() && !entry.name.startsWith('.'))
        .map((entry) => entry.name);
    } catch {
      return [];
    }
    const items = await Promise.all(
      names.map(async (name): Promise<CoreWorkspaceAttachmentEntry | null> => {
        const absolutePath = join(dir, name);
        if (!isPathInside(dir, absolutePath)) return null;
        try {
          const info = await lstat(absolutePath);
          if (!info.isFile()) return null;
          return {
            name,
            sizeBytes: info.size,
            createdAt: info.birthtime.toISOString(),
          };
        } catch {
          return null;
        }
      }),
    );
    return items
      .filter((item): item is CoreWorkspaceAttachmentEntry => item !== null)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  };

  const openReadableCoworkSource = async (
    sourceScope: CoreWorkspaceItemAdmittedScope,
    name: string,
  ): Promise<{
    readonly handle: Awaited<ReturnType<typeof open>>;
    readonly sizeBytes: number;
  }> => {
    if (!platform) throw coworkSettingsUnavailable();
    const resolved = await resolveCoworkWorkspaceRoot(
      dataRoot,
      sourceScope.workspaceId,
      platform,
    );
    if (resolved.kind !== 'cowork') {
      throw new UnknownDaemonAttachmentSourceError();
    }
    const storeTarget = coworkAttachmentsDirectoryPaths(
      dataRoot,
      coworkManagedDirName,
      resolved.workspaceId,
      resolved.externalRoot,
    );
    let dir;
    try {
      dir = await checkedAttachmentDirectory(
        storeTarget.base,
        storeTarget.directory,
        false,
      );
    } catch (error) {
      if (error instanceof UnsafeCoworkAttachmentDirectoryError) {
        throw new UnknownDaemonAttachmentSourceError();
      }
      throw error;
    }
    if (dir === null) throw new UnknownDaemonAttachmentSourceError();
    const sourcePath = join(dir.path, name);
    if (
      !isPathInside(dir.path, sourcePath) ||
      !(await isCanonicalPathInside(dir.path, sourcePath))
    ) {
      throw new UnknownDaemonAttachmentSourceError();
    }
    let handle: Awaited<ReturnType<typeof open>>;
    try {
      handle = await open(sourcePath, fsConstants.O_RDONLY | NOFOLLOW_FLAG);
    } catch (error) {
      if (errnoCode(error) === 'ELOOP' || errnoCode(error) === 'ENOENT') {
        throw new UnknownDaemonAttachmentSourceError();
      }
      throw error;
    }
    try {
      const info = await handle.stat();
      if (!info.isFile()) {
        await handle.close();
        throw new UnknownDaemonAttachmentSourceError();
      }
      return { handle, sizeBytes: info.size };
    } catch (error) {
      await handle.close().catch(() => undefined);
      throw error;
    }
  };

  const openReadableCodeWorktreeSource = async (
    sourceScope: CoreWorkspaceItemAdmittedScope,
    name: string,
  ): Promise<{
    readonly handle: Awaited<ReturnType<typeof open>>;
    readonly sizeBytes: number;
  }> => {
    const sourceDir = attachmentDirForScope(dataRoot, sourceScope);
    if (sourceDir === null) throw new UnknownDaemonAttachmentSourceError();
    await assertNoSymlinkPath(workspacesRoot, sourceDir);
    const sourcePath = join(sourceDir, name);
    if (!isPathInside(sourceDir, sourcePath))
      throw new UnknownDaemonAttachmentSourceError();
    let handle: Awaited<ReturnType<typeof open>>;
    try {
      handle = await open(sourcePath, fsConstants.O_RDONLY | NOFOLLOW_FLAG);
    } catch (error) {
      if (errnoCode(error) === 'ELOOP') {
        throw new UnknownDaemonAttachmentSourceError();
      }
      throw error;
    }
    try {
      const info = await handle.stat();
      if (!info.isFile()) {
        await handle.close();
        throw new UnknownDaemonAttachmentSourceError();
      }
      return { handle, sizeBytes: info.size };
    } catch (error) {
      await handle.close().catch(() => undefined);
      throw error;
    }
  };

  // A worktree-scoped write never reaches the code store for a persisted
  // Cowork workspace or its legacy alias: the same resolver as `get`/`list`
  // refuses it as `core.workspace.item.unsupportedScope` (CAN-9912).
  const assertCodeStoreWriteScope = async (
    scope: CoreWorkspaceItemAdmittedScope,
  ): Promise<void> => {
    if (!platform || scope.scopeClass === 'workEntry') return;
    await prepareCoworkAttachmentsRead({
      dataRoot,
      platform,
      coworkManagedDirName,
      workspaceId: scope.workspaceId,
      worktreeId: scope.worktreeId,
    });
  };

  const attachments: CoreWorkspaceAttachmentsHost = {
    supportsWorkspaceLevelAttachments: true,
    storeKey(scope) {
      if (scope.worktreeId !== null) {
        if (isCoworkDraftScopePrefix(scope.worktreeId)) {
          const chatId = parseCoworkDraftAttachmentScope(scope.worktreeId);
          return chatId !== null && isValidCoworkDraftSegment(scope.workspaceId)
            ? join(
                dataRoot,
                'chat-draft-attachments',
                scope.workspaceId,
                chatId,
              )
            : null;
        }
        return attachmentDirForScope(dataRoot, scope);
      }
      if (scope.scopeClass === 'workEntry') return null;
      return `cowork-workspace:${scope.workspaceId}`;
    },
    ...(platform
      ? {
          async prepareRead(scope, exactOnly) {
            const none = (): Promise<readonly CoreWorkspaceAttachmentEntry[]> =>
              Promise.resolve([]);
            if (scope.scopeClass === 'workEntry')
              return { workspaceId: scope.workspaceId, read: none };
            const res = await prepareCoworkAttachmentsRead({
              dataRoot,
              platform,
              coworkManagedDirName,
              workspaceId: scope.workspaceId,
              worktreeId: scope.worktreeId,
              exactOnly,
            });
            return res.kind === 'cowork'
              ? { ...res, exactWorkspace: true }
              : {
                  workspaceId: scope.workspaceId,
                  read: () =>
                    scope.worktreeId === null
                      ? none()
                      : attachments.list(scope),
                };
          },
        }
      : {}),
    async list(scope): Promise<readonly CoreWorkspaceAttachmentEntry[]> {
      if (scope.worktreeId !== null) {
        if (isCoworkDraftScopePrefix(scope.worktreeId)) {
          const chatId = parseCoworkDraftAttachmentScope(scope.worktreeId);
          if (chatId === null) return [];
          return listDraftAttachmentsInDaemon(
            dataRoot,
            scope.workspaceId,
            chatId,
          );
        }
        return listCodeWorktreeAttachments(scope);
      }
      if (scope.scopeClass === 'workEntry') return [];
      if (!platform) throw coworkSettingsUnavailable();
      const result = await listCoworkAttachmentsInDaemon({
        dataRoot,
        platform,
        coworkManagedDirName,
        workspaceId: scope.workspaceId,
      });
      return result.kind === 'cowork' ? result.entries : [];
    },
    async importSource(
      scope,
      source,
      signal,
    ): Promise<CoreWorkspaceAttachmentEntry> {
      // Reserve the full `draft-` prefix before code-worktree store selection.
      if (
        scope.worktreeId !== null &&
        isCoworkDraftScopePrefix(scope.worktreeId)
      ) {
        throw workspaceItemError(
          'failed_precondition',
          'core.workspace.item.unsupportedScope',
          'Draft attachment staging is handled by the desktop host.',
        );
      }
      if (scope.worktreeId === null) {
        if (scope.scopeClass === 'workEntry') {
          throw workspaceItemError(
            'failed_precondition',
            'core.workspace.item.unsupportedScope',
            'This scope does not hold attachments.',
          );
        }
        if (!platform) throw coworkSettingsUnavailable();
        if (source.kind === 'host') {
          throw new UnknownDaemonAttachmentSourceError();
        }
        if (source.kind === 'inline') {
          const imported = await importCoworkAttachmentInDaemon({
            dataRoot,
            platform,
            coworkManagedDirName,
            workspaceId: scope.workspaceId,
            source: {
              kind: 'inline',
              filename: source.filename,
              bytes: source.bytes,
            },
            ...(coworkCommitVerified
              ? { commitVerified: coworkCommitVerified }
              : {}),
            signal,
          });
          if (imported.kind !== 'cowork') {
            throw workspaceItemError(
              'failed_precondition',
              'core.workspace.item.unsupportedScope',
              'This scope does not hold attachments.',
            );
          }
          return imported.entry;
        }
        // `source.kind === 'item'` into a Cowork workspace:
        // supports staged chat draft promotion (`draft-<chatId>`), ephemeral
        // `> 4 MiB` staging, and copying from an existing attachment item.
        const isDraftSource =
          source.scope.worktreeId !== null &&
          isCoworkDraftScopePrefix(source.scope.worktreeId);
        if (isDraftSource) {
          const chatId = parseCoworkDraftAttachmentScope(
            source.scope.worktreeId,
          );
          if (chatId === null) {
            throw new UnknownDaemonAttachmentSourceError();
          }
          const targetResolved = await resolveCoworkWorkspaceRoot(
            dataRoot,
            scope.workspaceId,
            platform,
          );
          if (targetResolved.kind !== 'cowork') {
            throw workspaceItemError(
              'failed_precondition',
              'core.workspace.item.unsupportedScope',
              'This scope does not hold attachments.',
            );
          }
          const sourceCanonicalId = await readCoworkMigrationWorkspaceId(
            dataRoot,
            source.scope.workspaceId,
          );
          if (
            source.scope.workspaceId !== scope.workspaceId &&
            source.scope.workspaceId !== targetResolved.workspaceId &&
            sourceCanonicalId !== targetResolved.workspaceId
          ) {
            throw new UnknownDaemonAttachmentSourceError();
          }
          const imported = await importCoworkAttachmentInDaemon({
            dataRoot,
            platform,
            coworkManagedDirName,
            workspaceId: scope.workspaceId,
            source: {
              kind: 'stream',
              filename: source.name,
              openSource: async () => {
                const opened = await openCheckedDraftAttachmentInDaemon(
                  dataRoot,
                  source.scope.workspaceId,
                  chatId,
                  source.name,
                );
                if (opened === null) {
                  throw new UnknownDaemonAttachmentSourceError();
                }
                return opened;
              },
            },
            ...(coworkCommitVerified
              ? { commitVerified: coworkCommitVerified }
              : {}),
            signal,
          });
          if (imported.kind !== 'cowork') {
            throw workspaceItemError(
              'failed_precondition',
              'core.workspace.item.unsupportedScope',
              'This scope does not hold attachments.',
            );
          }
          return imported.entry;
        }
        const imported = await importCoworkAttachmentInDaemon({
          dataRoot,
          platform,
          coworkManagedDirName,
          workspaceId: scope.workspaceId,
          source: {
            kind: 'stream',
            filename: source.name,
            openSource: () =>
              source.scope.worktreeId === null
                ? openReadableCoworkSource(source.scope, source.name)
                : openReadableCodeWorktreeSource(source.scope, source.name),
          },
          ...(coworkCommitVerified
            ? { commitVerified: coworkCommitVerified }
            : {}),
          signal,
        });
        if (imported.kind !== 'cowork') {
          throw workspaceItemError(
            'failed_precondition',
            'core.workspace.item.unsupportedScope',
            'This scope does not hold attachments.',
          );
        }
        return imported.entry;
      }

      await assertCodeStoreWriteScope(scope);
      const dir = attachmentDirForScope(dataRoot, scope);
      if (dir === null)
        throw new Error('This scope has no attachments folder.');
      await assertNoSymlinkPath(workspacesRoot, dir);
      await mkdir(dir, { recursive: true });
      await assertNoSymlinkPath(workspacesRoot, dir);

      if (source.kind === 'host') {
        throw new UnknownDaemonAttachmentSourceError();
      }
      if (source.kind === 'item') {
        if (
          source.scope.worktreeId !== null &&
          isCoworkDraftScopePrefix(source.scope.worktreeId)
        ) {
          throw new UnknownDaemonAttachmentSourceError();
        }
        const { handle: sourceHandle, sizeBytes: sourceSize } =
          source.scope.worktreeId === null
            ? await openReadableCoworkSource(source.scope, source.name)
            : await openReadableCodeWorktreeSource(source.scope, source.name);
        try {
          const extension = extname(source.name);
          const stem =
            source.name.slice(0, source.name.length - extension.length) ||
            'attachment';
          const target = await createUniqueAttachment(
            dir,
            stem,
            extension,
            async (absolutePath) => {
              let destHandle: Awaited<ReturnType<typeof open>>;
              try {
                destHandle = await open(
                  absolutePath,
                  EXCLUSIVE_CREATE_FLAGS,
                  0o600,
                );
              } catch (error) {
                if (errnoCode(error) === 'ELOOP') {
                  throw new InvalidDaemonAttachmentFilenameError(
                    'Attachment path must not traverse a symbolic link',
                  );
                }
                throw error;
              }
              try {
                await copyFileHandle(sourceHandle, destHandle);
                return await destHandle.stat();
              } catch (error) {
                await rm(absolutePath, { force: true }).catch(() => undefined);
                throw error;
              } finally {
                await destHandle.close();
              }
            },
          );
          return {
            name: target.filename,
            sizeBytes: target.result.size || sourceSize,
            createdAt: target.result.birthtime.toISOString(),
          };
        } finally {
          await sourceHandle.close();
        }
      }

      // Inline bytes import (portable across the daemon transport).
      const rawName = source.filename.replace(/^.*[/\\]/, '');
      const extension = extname(rawName);
      const stem =
        rawName.slice(0, rawName.length - extension.length) || 'attachment';
      const target = await createUniqueAttachment(
        dir,
        stem,
        extension,
        async (absolutePath) => {
          let destHandle: Awaited<ReturnType<typeof open>>;
          try {
            destHandle = await open(
              absolutePath,
              EXCLUSIVE_CREATE_FLAGS,
              0o600,
            );
          } catch (error) {
            if (errnoCode(error) === 'ELOOP') {
              throw new InvalidDaemonAttachmentFilenameError(
                'Attachment path must not traverse a symbolic link',
              );
            }
            throw error;
          }
          try {
            await destHandle.writeFile(source.bytes);
            return await destHandle.stat();
          } catch (error) {
            await rm(absolutePath, { force: true }).catch(() => undefined);
            throw error;
          } finally {
            await destHandle.close();
          }
        },
      );
      return {
        name: target.filename,
        sizeBytes: target.result.size,
        createdAt: target.result.birthtime.toISOString(),
      };
    },
    async deleteByRef(ref, scope, expectedRevision, signal): Promise<boolean> {
      if (
        scope.worktreeId !== null &&
        isCoworkDraftScopePrefix(scope.worktreeId)
      ) {
        throw workspaceItemError(
          'capability_unavailable',
          'core.workspace.item.kindUnavailable',
          'Draft attachment deletion is handled by the desktop host.',
        );
      }
      if (scope.worktreeId === null) {
        if (scope.scopeClass === 'workEntry') return false;
        if (!platform) throw coworkSettingsUnavailable();
        const result = await deleteCoworkAttachmentInDaemon({
          dataRoot,
          platform,
          coworkManagedDirName,
          workspaceId: scope.workspaceId,
          ref,
          expectedRevision,
          ...(coworkCommitVerified
            ? { commitVerified: coworkCommitVerified }
            : {}),
          signal,
        });
        return result.kind === 'cowork' ? result.deleted : false;
      }
      await assertCodeStoreWriteScope(scope);
      const entries = await listCodeWorktreeAttachments(scope);
      const entry = entries.find((item) =>
        workspaceItemRefMatches(ref, item.name),
      );
      if (!entry) return false;
      if (expectedRevision !== 0) throw workspaceItemRevisionConflict(0);
      const dir = attachmentDirForScope(dataRoot, scope);
      if (dir === null) return false;
      await assertNoSymlinkPath(workspacesRoot, dir);
      const target = join(dir, entry.name);
      if (!isPathInside(dir, target))
        throw new InvalidDaemonAttachmentFilenameError(
          'Invalid attachment filename',
        );
      let info: Awaited<ReturnType<typeof lstat>>;
      try {
        info = await lstat(target);
      } catch (error) {
        if (errnoCode(error) === 'ENOENT') return false;
        throw error;
      }
      if (!info.isFile())
        throw new InvalidDaemonAttachmentFilenameError(
          'Invalid attachment filename',
        );
      await rm(target, { force: true });
      return true;
    },
    classifyFailure(error) {
      if (error instanceof UnknownDaemonAttachmentSourceError)
        return 'unknownHandle';
      if (
        error instanceof InvalidDaemonAttachmentFilenameError ||
        error instanceof InvalidCoworkAttachmentFilenameError
      )
        return 'filenameInvalid';
      return null;
    },
  };

  return { scopes, attachments };
}

function requireDesktopPeerWrite(context: CanopyHandlerContext): void {
  if (!context.caller.grants.includes(DAEMON_WORKSPACE_ITEMS_PEER_GRANT)) {
    throw new CanopyOperationError({
      kind: 'permission_denied',
      message: 'This workspace item write is restricted to the desktop host.',
      retry: { kind: 'never' },
    });
  }
}

/**
 * `core.workspace.item.{get,list,import,upsert,delete,rollbackPromoted}` on
 * the daemon (CAN-9912 / CAN-4735): code-workspace attachments, Cowork
 * workspace attachments, and code-workspace notes and prompts. Every write is
 * the launching desktop's proven peer's alone.
 */
export function createCoreWorkspaceItemsDaemonModule(
  options: DaemonWorkspaceItemsModuleOptions,
): RuntimeModule {
  const coworkManagedDirName = resolveManagedDirName(
    options.coworkManagedDirName,
  );
  const host = createDaemonWorkspaceItemsHost({
    dataRoot: options.dataRoot,
    platform: options.platform,
    coworkManagedDirName,
    ...(options.coworkCommitVerified
      ? { coworkCommitVerified: options.coworkCommitVerified }
      : {}),
  });
  const handlers = createCoreWorkspaceItemHandlers({
    scopes: host.scopes,
    attachments: host.attachments,
    ...(options.textItems
      ? { providers: createWorkspaceTextItemProviders(options.textItems) }
      : {}),
  });

  return defineRuntimeModule({
    name: 'core.workspace.items',
    plane: 'core',
    definitions: {
      queries: {
        'core.workspace.item.get':
          CORE_WORKSPACE_ITEM_QUERIES['core.workspace.item.get'],
        'core.workspace.item.list':
          CORE_WORKSPACE_ITEM_QUERIES['core.workspace.item.list'],
      },
      instructions: {
        'core.workspace.item.import':
          CORE_WORKSPACE_ITEM_INSTRUCTIONS['core.workspace.item.import'],
        'core.workspace.item.upsert':
          CORE_WORKSPACE_ITEM_INSTRUCTIONS['core.workspace.item.upsert'],
        'core.workspace.item.delete':
          CORE_WORKSPACE_ITEM_INSTRUCTIONS['core.workspace.item.delete'],
        'core.workspace.item.rollbackPromoted':
          CORE_WORKSPACE_ITEM_ROLLBACK_INSTRUCTIONS[
            'core.workspace.item.rollbackPromoted'
          ],
      },
      streams: {},
    },
    ...(options.platform !== undefined
      ? {
          schemaRevisions: {
            'core.workspace.item.get':
              CORE_WORKSPACE_ITEM_COWORK_ATTACHMENTS_SCHEMA_REVISION,
            'core.workspace.item.list':
              CORE_WORKSPACE_ITEM_COWORK_ATTACHMENTS_SCHEMA_REVISION,
            'core.workspace.item.import':
              CORE_WORKSPACE_ITEM_COWORK_ATTACHMENTS_SCHEMA_REVISION,
            'core.workspace.item.delete':
              CORE_WORKSPACE_ITEM_COWORK_ATTACHMENTS_SCHEMA_REVISION,
          },
        }
      : {}),
    handlers: {
      queries: {
        'core.workspace.item.get': (params, context) => {
          const ref = decodeWorkspaceItemId(params.itemId);
          if (
            ref !== null &&
            ref.worktreeId !== null &&
            isCoworkDraftScopePrefix(ref.worktreeId)
          ) {
            throw workspaceItemError(
              'capability_unavailable',
              'core.workspace.item.scopeUnavailable',
              'Draft attachments are handled by the desktop host.',
            );
          }
          return handlers.queries['core.workspace.item.get'](params, context);
        },
        'core.workspace.item.list': (params, context) => {
          if (
            params.worktreeId !== null &&
            isCoworkDraftScopePrefix(params.worktreeId)
          ) {
            throw workspaceItemError(
              'capability_unavailable',
              'core.workspace.item.scopeUnavailable',
              'Draft attachments are handled by the desktop host.',
            );
          }
          return handlers.queries['core.workspace.item.list'](params, context);
        },
      },
      instructions: {
        'core.workspace.item.import': (params, context) => {
          requireDesktopPeerWrite(context);
          return handlers.instructions['core.workspace.item.import'](
            params,
            context,
          );
        },
        'core.workspace.item.upsert': (params, context) => {
          requireDesktopPeerWrite(context);
          return handlers.instructions['core.workspace.item.upsert'](
            params,
            context,
          );
        },
        'core.workspace.item.delete': (params, context) => {
          requireDesktopPeerWrite(context);
          return handlers.instructions['core.workspace.item.delete'](
            params,
            context,
          );
        },
        'core.workspace.item.rollbackPromoted': (params, context) => {
          requireDesktopPeerWrite(context);
          if (!options.platform) {
            throw coworkSettingsUnavailable();
          }
          return rollbackPromotedCoworkAttachmentsInDaemon({
            dataRoot: options.dataRoot,
            platform: options.platform,
            coworkManagedDirName,
            workspaceId: params.workspaceId,
            receipts: params.receipts,
            signal: context.signal,
            ...(params.reconcileOnly ? { reconcileOnly: true } : {}),
            ...(options.coworkCommitVerified
              ? { commitVerified: options.coworkCommitVerified }
              : {}),
          });
        },
      },
      streams: {},
    },
  });
}
