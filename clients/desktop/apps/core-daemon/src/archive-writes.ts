import { randomUUID } from 'node:crypto';
import { lstat, open, readFile, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { renameWithRetry } from '@canopy/core-platform/rename-with-retry';
import { CanopyOperationError, type RuntimeModule } from '@canopy/core-runtime';
import {
  notServed,
  type ArchivedContainerSummary,
} from '@canopy/core-runtime/node/archive/core-archive-list';
import { createDaemonArchiveWorkspaceNames } from '@canopy/core-runtime/node/archive/daemon-archive-reads';
import {
  createCoreArchiveWriteModule,
  type CoreArchiveContainerRestoreHostInput,
  type CoreArchiveContainerRestoreHostResult,
  type CoreArchiveWriteHost,
} from '@canopy/core-runtime/node/archive/daemon-archive-writes';
import { validateId } from '@canopy/core-runtime/node/identifiers';
import {
  isErrnoException,
  isRecord,
} from '@canopy/core-runtime/node/type-guards';
import {
  evaluateStorageWrite,
  STORAGE_OWNERSHIP,
  type StorageOwnershipRow,
} from '@canopy/core-runtime/storage';
import type { CanopyWorkspaceScope } from '@canopy/protocol/canopy-core';

const DAY_MS = 24 * 60 * 60 * 1_000;
const MANIFEST_FILENAME = 'container.json';

export interface DaemonArchiveRestoredTo {
  readonly kind: 'worktree' | 'work-entry';
  readonly id: string;
  readonly restoredAt: string;
  readonly createdAt?: string;
}

/**
 * Validated archived container manifest record preserved across lock/unlock
 * and restore updates without dropping version-specific fields.
 */
export interface DaemonArchivedContainerManifestRecord {
  readonly version: 1 | 2 | 3;
  readonly kind: 'worktree' | 'work-entry';
  readonly id: string;
  readonly projectId: string;
  readonly name: string;
  readonly createdAt: string;
  readonly archivedAt: string;
  readonly retentionDays: number;
  readonly expiresAt: string;
  readonly lockedAt?: string;
  readonly branchName?: string;
  readonly chatCount: number;
  readonly archivedChatCount: number;
  readonly executionCount: number;
  readonly restoredTo?: DaemonArchiveRestoredTo;
  readonly [key: string]: unknown;
}

/**
 * Port invoked by `core.archive.container.restore` once the daemon owns
 * `archived_containers` and the host Git / multi-repo worktree restoration
 * steps (#14621, #14790) are wired in.
 */
export interface DaemonArchiveRestoreEffectPort {
  readonly restoreWorktree?: (input: {
    readonly manifest: DaemonArchivedContainerManifestRecord;
    readonly request: CoreArchiveContainerRestoreHostInput;
  }) => Promise<{
    readonly destinationId: string;
    readonly createdAt: string;
    readonly branchName?: string;
    readonly warnings?: readonly string[];
  }>;
  readonly restoreWorkEntry?: (input: {
    readonly manifest: DaemonArchivedContainerManifestRecord;
    readonly request: CoreArchiveContainerRestoreHostInput;
  }) => Promise<{
    readonly destinationId: string;
    readonly createdAt: string;
    readonly warnings?: readonly string[];
  }>;
}

export interface DaemonArchiveWritesOptions {
  /** The canonical data root the daemon serves. */
  readonly dataRoot: string;
  /** Clock used for lock timestamps and expiry checks; `Date.now` by default. */
  readonly now?: () => number;
  /** Storage ownership rows governing `archived_containers` single-writer admission. */
  readonly ownership?: readonly StorageOwnershipRow[];
  /** Optional restore execution ports for worktree / work-entry containers. */
  readonly restoreEffects?: DaemonArchiveRestoreEffectPort;
  /**
   * Optional reader of the destination workspace's current W5 worktree-list
   * revision for `core.archive.container.restore` optimistic concurrency.
   * When omitted, any non-zero `expectedRevision` is refused as
   * `capability_unavailable` (`unsupported: ['expectedRevision']`).
   */
  readonly readWorktreeListRevision?: (
    workspaceId: string,
  ) => Promise<number | null>;
  /** Optional callback after `container.json` commits on disk. */
  readonly onContainerUpdated?: (
    workspaceId: string,
    archiveId: string,
  ) => void;
}

function isIsoDate(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString() === value
  );
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function isRestoredTo(value: unknown): value is DaemonArchiveRestoredTo {
  return (
    isRecord(value) &&
    (value.kind === 'worktree' || value.kind === 'work-entry') &&
    typeof value.id === 'string' &&
    value.id.length > 0 &&
    isIsoDate(value.restoredAt) &&
    (value.createdAt === undefined || isIsoDate(value.createdAt))
  );
}

function parseContainerManifest(
  raw: unknown,
  expectedWorkspaceId: string,
  expectedArchiveId: string,
): DaemonArchivedContainerManifestRecord | null {
  if (!isRecord(raw)) return null;
  const version = raw.version;
  if (version !== 1 && version !== 2 && version !== 3) return null;
  const kind = raw.kind;
  if (kind !== 'worktree' && kind !== 'work-entry') return null;
  if (raw.id !== expectedArchiveId || raw.projectId !== expectedWorkspaceId) {
    return null;
  }
  if (
    typeof raw.name !== 'string' ||
    raw.name.length === 0 ||
    !isIsoDate(raw.createdAt) ||
    !isIsoDate(raw.archivedAt) ||
    typeof raw.retentionDays !== 'number' ||
    !Number.isInteger(raw.retentionDays) ||
    raw.retentionDays < 1 ||
    !isIsoDate(raw.expiresAt) ||
    (raw.lockedAt !== undefined && !isIsoDate(raw.lockedAt)) ||
    (raw.branchName !== undefined && typeof raw.branchName !== 'string') ||
    !isNonNegativeInteger(raw.chatCount) ||
    !isNonNegativeInteger(raw.archivedChatCount) ||
    !isNonNegativeInteger(raw.executionCount) ||
    (raw.restoredTo !== undefined && !isRestoredTo(raw.restoredTo))
  ) {
    return null;
  }
  return {
    ...raw,
    version,
    kind,
    id: expectedArchiveId,
    projectId: expectedWorkspaceId,
    name: raw.name,
    createdAt: raw.createdAt,
    archivedAt: raw.archivedAt,
    retentionDays: raw.retentionDays,
    expiresAt: raw.expiresAt,
    ...(raw.lockedAt !== undefined ? { lockedAt: raw.lockedAt } : {}),
    ...(raw.branchName !== undefined ? { branchName: raw.branchName } : {}),
    chatCount: raw.chatCount,
    archivedChatCount: raw.archivedChatCount,
    executionCount: raw.executionCount,
    ...(raw.restoredTo !== undefined ? { restoredTo: raw.restoredTo } : {}),
  };
}

function isContainerExpired(
  manifest: Pick<
    DaemonArchivedContainerManifestRecord,
    'lockedAt' | 'expiresAt'
  >,
  now: number,
): boolean {
  if (manifest.lockedAt !== undefined) return false;
  const expiresAtMs = Date.parse(manifest.expiresAt);
  return Number.isFinite(expiresAtMs) && expiresAtMs <= now;
}

function toSummary(
  manifest: DaemonArchivedContainerManifestRecord,
): ArchivedContainerSummary {
  return {
    id: manifest.id,
    kind: manifest.kind,
    name: manifest.name,
    ...(manifest.branchName !== undefined
      ? { branchName: manifest.branchName }
      : {}),
    archivedAt: manifest.archivedAt,
    expiresAt: manifest.expiresAt,
    ...(manifest.lockedAt !== undefined ? { lockedAt: manifest.lockedAt } : {}),
    chatCount: manifest.chatCount,
    archivedChatCount: manifest.archivedChatCount,
    executionCount: manifest.executionCount,
    ...(manifest.restoredTo !== undefined
      ? { restoredTo: manifest.restoredTo }
      : {}),
  };
}

function assertArchiveContainerWriteAdmitted(
  ownership: readonly StorageOwnershipRow[],
): void {
  // Single-writer guard: `evaluateStorageWrite` admits `daemon` only once
  // `archived_containers` transitions from `legacy` to `daemon`. While Electron
  // main remains the single writer of `container.json`, every daemon write
  // fails closed before touching disk.
  const decision = evaluateStorageWrite(
    'archived_containers',
    'daemon',
    ownership,
  );
  if (!decision.allowed) {
    throw new CanopyOperationError({
      kind: 'failed_precondition',
      message:
        'Archived container writes remain owned by the desktop host until archived_containers ownership transfers to core-daemon.',
      details: {
        namespace: 'archived_containers',
        reason: decision.reason,
      },
      retry: { kind: 'never' },
    });
  }
}

async function assertNoSymlinkPath(
  root: string,
  segments: readonly string[],
  notFoundCode?: 'core.archive.container.notFound',
): Promise<string> {
  let current = root;
  for (const segment of segments) {
    current = join(current, segment);
    try {
      const stats = await lstat(current);
      if (stats.isSymbolicLink()) {
        throw new CanopyOperationError({
          kind: 'permission_denied',
          message: 'Archived container path cannot traverse a symbolic link.',
          retry: { kind: 'never' },
        });
      }
    } catch (error) {
      if (isErrnoException(error) && error.code === 'ENOENT') {
        throw new CanopyOperationError({
          kind: 'not_found',
          ...(notFoundCode !== undefined ? { code: notFoundCode } : {}),
          message: 'Archived container was not found.',
          retry: { kind: 'never' },
        });
      }
      throw error;
    }
  }
  return current;
}

async function writeManifestAtomically(
  manifestPath: string,
  manifest: DaemonArchivedContainerManifestRecord,
): Promise<void> {
  const dir = dirname(manifestPath);
  const tempPath = join(dir, `.container.${process.pid}.${randomUUID()}.tmp`);
  const payload = `${JSON.stringify(manifest, null, 2)}\n`;
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(tempPath, 'wx', 0o600);
    await handle.writeFile(payload, 'utf8');
    await handle.sync();
    await handle.close();
    handle = undefined;
    await renameWithRetry(tempPath, manifestPath);
  } catch (error) {
    if (handle) {
      await handle.close().catch(() => undefined);
    }
    await unlink(tempPath).catch(() => undefined);
    throw error;
  }
}

function restoredScopeFor(
  workspaceId: string,
  destinationId: string,
): CanopyWorkspaceScope {
  return {
    workspaceId,
    worktreeId: destinationId,
  };
}

/**
 * Daemon-side `core.archive.container.update` and `core.archive.container.restore`
 * host over `<dataRoot>/workspaces/<workspaceId>/archived-containers/<archiveId>/container.json`.
 *
 * Enforces `archived_containers` single-writer admission (`evaluateStorageWrite`),
 * per-container serialization, symlink confinement, and atomic manifest commits.
 */
export function createDaemonArchiveWriteHost(
  options: DaemonArchiveWritesOptions,
): CoreArchiveWriteHost {
  const now = options.now ?? Date.now;
  const ownership = options.ownership ?? STORAGE_OWNERSHIP;
  const workspaceName = createDaemonArchiveWorkspaceNames(options.dataRoot);
  const containerLocks = new Map<string, Promise<void>>();

  const withContainerLock = async <T>(
    workspaceId: string,
    archiveId: string,
    run: () => Promise<T>,
  ): Promise<T> => {
    const key = `${workspaceId}\0${archiveId}`;
    const previous = containerLocks.get(key) ?? Promise.resolve();
    let release: (() => void) | undefined;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => current);
    containerLocks.set(key, tail);
    await previous;
    try {
      return await run();
    } finally {
      release?.();
      if (containerLocks.get(key) === tail) {
        containerLocks.delete(key);
      }
    }
  };

  const resolveConfinedManifestPath = async (
    workspaceId: string,
    archiveId: string,
    notFoundCode?: 'core.archive.container.notFound',
  ): Promise<string> => {
    validateId(workspaceId, 'workspaceId');
    validateId(archiveId, 'archiveId');
    return assertNoSymlinkPath(
      options.dataRoot,
      [
        'workspaces',
        workspaceId,
        'archived-containers',
        archiveId,
        MANIFEST_FILENAME,
      ],
      notFoundCode,
    );
  };

  const readManifestOrNotFound = async (
    workspaceId: string,
    archiveId: string,
    manifestPath: string,
    notFoundCode?: 'core.archive.container.notFound',
  ): Promise<DaemonArchivedContainerManifestRecord> => {
    let rawText: string;
    try {
      rawText = await readFile(manifestPath, 'utf8');
    } catch (error) {
      if (isErrnoException(error) && error.code === 'ENOENT') {
        throw new CanopyOperationError({
          kind: 'not_found',
          ...(notFoundCode !== undefined ? { code: notFoundCode } : {}),
          message: `Archived container ${archiveId} was not found in project ${workspaceId}.`,
          retry: { kind: 'never' },
        });
      }
      throw new CanopyOperationError({
        kind: 'failed_precondition',
        message: 'Archived container manifest is unreadable.',
        retry: { kind: 'never' },
      });
    }
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawText);
    } catch {
      throw new CanopyOperationError({
        kind: 'failed_precondition',
        message: 'Archived container manifest is invalid JSON.',
        retry: { kind: 'never' },
      });
    }
    const manifest = parseContainerManifest(parsedJson, workspaceId, archiveId);
    if (!manifest) {
      throw new CanopyOperationError({
        kind: 'failed_precondition',
        message: 'Archived container manifest is invalid.',
        retry: { kind: 'never' },
      });
    }
    return manifest;
  };

  return {
    workspaceName,

    async setLocked({ workspaceId, archiveId, locked }) {
      assertArchiveContainerWriteAdmitted(ownership);
      return withContainerLock(workspaceId, archiveId, async () => {
        const manifestPath = await resolveConfinedManifestPath(
          workspaceId,
          archiveId,
          'core.archive.container.notFound',
        );
        const manifest = await readManifestOrNotFound(
          workspaceId,
          archiveId,
          manifestPath,
          'core.archive.container.notFound',
        );
        const timestamp = now();
        if (isContainerExpired(manifest, timestamp)) {
          throw new CanopyOperationError({
            kind: 'not_found',
            code: 'core.archive.container.notFound',
            message: `Archived container ${archiveId} was not found in project ${workspaceId}.`,
            retry: { kind: 'never' },
          });
        }
        if (locked === (manifest.lockedAt !== undefined)) {
          return toSummary(manifest);
        }
        let updated: DaemonArchivedContainerManifestRecord;
        if (locked) {
          updated = {
            ...manifest,
            lockedAt: new Date(timestamp).toISOString(),
          };
        } else {
          const { lockedAt: _dropped, ...unlocked } = manifest;
          void _dropped;
          updated = {
            ...unlocked,
            expiresAt: new Date(
              timestamp + manifest.retentionDays * DAY_MS,
            ).toISOString(),
          };
        }
        await writeManifestAtomically(manifestPath, updated);
        const committed = await readManifestOrNotFound(
          workspaceId,
          archiveId,
          manifestPath,
          'core.archive.container.notFound',
        );
        options.onContainerUpdated?.(workspaceId, archiveId);
        return toSummary(committed);
      });
    },

    async restoreArchive(
      request: CoreArchiveContainerRestoreHostInput,
    ): Promise<CoreArchiveContainerRestoreHostResult> {
      assertArchiveContainerWriteAdmitted(ownership);
      const { workspaceId, archiveId, expectedRevision } = request;
      return withContainerLock(workspaceId, archiveId, async () => {
        // CoreArchiveContainerRestoreErrorSchema declares `code` as optional
        // without `core.archive.container.notFound`, so missing containers on
        // the restore path emit a code-free `not_found`.
        const manifestPath = await resolveConfinedManifestPath(
          workspaceId,
          archiveId,
        );
        const manifest = await readManifestOrNotFound(
          workspaceId,
          archiveId,
          manifestPath,
        );
        if (options.readWorktreeListRevision) {
          const currentRevision =
            await options.readWorktreeListRevision(workspaceId);
          if (currentRevision === null) {
            throw notServed(
              'expectedRevision',
              "This project's worktree list revision can't be verified yet.",
            );
          }
          if (currentRevision !== expectedRevision) {
            throw new CanopyOperationError({
              kind: 'conflict',
              code: 'core.archive.revisionConflict',
              message:
                'The project worktree list changed since it was last read.',
              details: { expectedRevision, currentRevision },
              retry: { kind: 'after_refresh', resource: 'core.worktree.list' },
            });
          }
        } else if (expectedRevision !== 0) {
          throw notServed(
            'expectedRevision',
            "This project's worktree list revision can't be verified yet.",
          );
        }
        const timestamp = now();
        if (manifest.restoredTo) {
          return {
            restoredScope: restoredScopeFor(
              workspaceId,
              manifest.restoredTo.id,
            ),
            ...(manifest.restoredTo.kind === 'worktree'
              ? {
                  restoredWorktreeId: manifest.restoredTo.id,
                  ...(manifest.branchName
                    ? { branchName: manifest.branchName }
                    : {}),
                }
              : { restoredEntryId: manifest.restoredTo.id }),
          };
        }
        if (isContainerExpired(manifest, timestamp)) {
          throw new CanopyOperationError({
            kind: 'failed_precondition',
            code: 'core.archive.expired',
            message: `Archived container ${archiveId} has expired and cannot be restored.`,
            retry: { kind: 'never' },
          });
        }

        if (manifest.kind === 'work-entry') {
          const restoreWorkEntry = options.restoreEffects?.restoreWorkEntry;
          if (!restoreWorkEntry) {
            throw new CanopyOperationError({
              kind: 'capability_unavailable',
              message:
                'Daemon work-entry archive restoration is not yet wired on this build.',
              retry: { kind: 'never' },
            });
          }
          const outcome = await restoreWorkEntry({ manifest, request });
          await writeManifestAtomically(manifestPath, {
            ...manifest,
            restoredTo: {
              kind: 'work-entry',
              id: outcome.destinationId,
              restoredAt: new Date(now()).toISOString(),
              createdAt: outcome.createdAt,
            },
          });
          options.onContainerUpdated?.(workspaceId, archiveId);
          return {
            restoredScope: restoredScopeFor(workspaceId, outcome.destinationId),
            restoredEntryId: outcome.destinationId,
            ...(outcome.warnings !== undefined
              ? { warnings: outcome.warnings }
              : {}),
          };
        }

        const restoreWorktree = options.restoreEffects?.restoreWorktree;
        if (!restoreWorktree) {
          throw new CanopyOperationError({
            kind: 'capability_unavailable',
            message:
              'Daemon worktree archive restoration requires the host Git and multi-repo restore ports (#14621, #14790).',
            retry: { kind: 'never' },
          });
        }
        const outcome = await restoreWorktree({ manifest, request });
        await writeManifestAtomically(manifestPath, {
          ...manifest,
          restoredTo: {
            kind: 'worktree',
            id: outcome.destinationId,
            restoredAt: new Date(now()).toISOString(),
            createdAt: outcome.createdAt,
          },
        });
        options.onContainerUpdated?.(workspaceId, archiveId);
        return {
          restoredScope: restoredScopeFor(workspaceId, outcome.destinationId),
          restoredWorktreeId: outcome.destinationId,
          ...(outcome.branchName !== undefined
            ? { branchName: outcome.branchName }
            : {}),
          ...(outcome.warnings !== undefined
            ? { warnings: outcome.warnings }
            : {}),
        };
      });
    },
  };
}

/**
 * Runtime module composing `core.archive.container.update` and
 * `core.archive.container.restore` on `core-daemon`.
 */
export function createDaemonArchiveWritesModule(
  options: DaemonArchiveWritesOptions,
): RuntimeModule {
  return createCoreArchiveWriteModule(createDaemonArchiveWriteHost(options));
}
