import { constants as fsConstants } from 'node:fs';
import { lstat, mkdir, open, readdir, rm, stat } from 'node:fs/promises';
import { extname, join, relative, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import {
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
  createCoreWorkspaceItemHandlers,
  type CoreWorkspaceAttachmentEntry,
  type CoreWorkspaceAttachmentsHost,
  type CoreWorkspaceItemAdmittedScope,
  type CoreWorkspaceItemScopeHost,
} from './workspace-items';
import {
  COWORK_MANAGED_DIR_NAME_PATTERN,
  coworkSettingsUnavailable,
  isLexicalPathInside,
  rollbackPromotedCoworkAttachmentsInDaemon,
  type CoworkAttachmentCommit,
} from './cowork-attachments';
import {
  createWorkspaceTextItemProviders,
  type CoreWorkspaceTextItemsHost,
} from './workspace-note-items';

/*
 * CAN-9912: the daemon's module for `core.workspace.item.{get,list,import,
 * upsert,delete}`. It serves code-workspace worktree attachment folders under
 * `<dataRoot>/workspaces/<workspaceId>/attachments/<storageKey>`, and code
 * workspace notes and prompts (`workspace_notes`, `workspace_prompts`), whose
 * one writer it is (daemon-workspace-text-items.ts). Cowork and Bot notes and
 * prompts stay with Electron main (CAN-4735) and answer
 * `core.workspace.item.kindUnavailable` here.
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
  if (scope.worktreeId === null || scope.scopeClass !== 'code') return null;
  const workspacesRoot = join(dataRoot, 'workspaces');
  const workspaceDir = join(workspacesRoot, scope.workspaceId);
  if (!isPathInside(workspacesRoot, workspaceDir)) return null;
  const storageKey = worktreeStorageKey(scope.workspaceId, scope.worktreeId);
  const dir = join(workspaceDir, 'attachments', storageKey);
  return isPathInside(workspaceDir, dir) ? dir : null;
}

export interface DaemonWorkspaceItemsHostOptions {
  /** The canonical data root the daemon serves. */
  readonly dataRoot: string;
}

export interface DaemonWorkspaceItemsModuleOptions extends DaemonWorkspaceItemsHostOptions {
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
   * `core-daemon`). Without it, Cowork rollback refuses before removing any
   * file (no path-unlink fallback).
   */
  readonly coworkCommitVerified?: CoworkAttachmentCommit;
  /**
   * The code-workspace notes and prompts store (daemon-workspace-text-items.ts),
   * composed by the daemon. Without it notes and prompts answer
   * `core.workspace.item.kindUnavailable`.
   */
  readonly textItems?: CoreWorkspaceTextItemsHost;
}

export function createDaemonWorkspaceItemsHost({
  dataRoot,
}: DaemonWorkspaceItemsHostOptions): {
  readonly scopes: CoreWorkspaceItemScopeHost;
  readonly attachments: CoreWorkspaceAttachmentsHost;
} {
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

  const attachments: CoreWorkspaceAttachmentsHost = {
    storeKey(scope) {
      const dir = attachmentDirForScope(dataRoot, scope);
      if (dir === null)
        throw new Error('This scope has no attachments folder.');
      return dir;
    },
    async list(scope): Promise<readonly CoreWorkspaceAttachmentEntry[]> {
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
        names.map(
          async (name): Promise<CoreWorkspaceAttachmentEntry | null> => {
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
          },
        ),
      );
      return items
        .filter((item): item is CoreWorkspaceAttachmentEntry => item !== null)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    },
    async importSource(scope, source): Promise<CoreWorkspaceAttachmentEntry> {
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
        const sourceDir = attachmentDirForScope(dataRoot, source.scope);
        if (sourceDir === null) throw new UnknownDaemonAttachmentSourceError();
        await assertNoSymlinkPath(workspacesRoot, sourceDir);
        const sourcePath = join(sourceDir, source.name);
        if (!isPathInside(sourceDir, sourcePath))
          throw new UnknownDaemonAttachmentSourceError();
        let sourceHandle: Awaited<ReturnType<typeof open>>;
        try {
          sourceHandle = await open(
            sourcePath,
            fsConstants.O_RDONLY | NOFOLLOW_FLAG,
          );
        } catch (error) {
          if (errnoCode(error) === 'ELOOP') {
            throw new UnknownDaemonAttachmentSourceError();
          }
          throw error;
        }
        try {
          const sourceInfo = await sourceHandle.stat();
          if (!sourceInfo.isFile())
            throw new UnknownDaemonAttachmentSourceError();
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
                await pipeline(
                  sourceHandle.createReadStream({ autoClose: false }),
                  destHandle.createWriteStream({ autoClose: false }),
                );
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
            sizeBytes: target.result.size || sourceInfo.size,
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
    async delete(scope, name): Promise<void> {
      const dir = attachmentDirForScope(dataRoot, scope);
      if (dir === null)
        throw new Error('This scope has no attachments folder.');
      await assertNoSymlinkPath(workspacesRoot, dir);
      const target = join(dir, name);
      if (!isPathInside(dir, target))
        throw new InvalidDaemonAttachmentFilenameError(
          'Invalid attachment filename',
        );
      let info: Awaited<ReturnType<typeof lstat>>;
      try {
        info = await lstat(target);
      } catch (error) {
        if (errnoCode(error) === 'ENOENT') return;
        throw error;
      }
      if (!info.isFile())
        throw new InvalidDaemonAttachmentFilenameError(
          'Invalid attachment filename',
        );
      await rm(target, { force: true });
    },
    classifyFailure(error) {
      if (error instanceof UnknownDaemonAttachmentSourceError)
        return 'unknownHandle';
      if (error instanceof InvalidDaemonAttachmentFilenameError)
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
 * `core.workspace.item.{get,list,import,upsert,delete}` on the daemon
 * (CAN-9912): code-workspace attachments, notes and prompts. Every write is
 * the launching desktop's proven peer's alone.
 */
export function createCoreWorkspaceItemsDaemonModule(
  options: DaemonWorkspaceItemsModuleOptions,
): RuntimeModule {
  const coworkManagedDirName = resolveManagedDirName(
    options.coworkManagedDirName,
  );
  const host = createDaemonWorkspaceItemsHost(options);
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
    handlers: {
      queries: {
        'core.workspace.item.get': handlers.queries['core.workspace.item.get'],
        'core.workspace.item.list':
          handlers.queries['core.workspace.item.list'],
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
