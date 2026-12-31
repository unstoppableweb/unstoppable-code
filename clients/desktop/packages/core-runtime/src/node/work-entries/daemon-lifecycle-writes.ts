import { randomUUID } from 'node:crypto';
import {
  APP_ADVISOR_PROJECT_ID,
  BOT_PRIMARY_SCOPE_ID,
  botIdForProjectId,
  isBotProjectId,
} from '@canopy/protocol/chat-targets';
import {
  CORE_WORK_ENTRY_INSTRUCTION_DEFINITIONS,
  type CanopyCallerDescriptor,
  type CoreWorkEntryCreateParams,
  type CoreWorkEntryCreateResult,
  type CoreWorkEntryDeleteParams,
  type CoreWorkEntryDeleteResult,
  type CoreWorkEntryUpdateParams,
  type CoreWorkEntryUpdateResult,
} from '@canopy/protocol/canopy-core';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';
import { CanopyOperationError } from '../../runtime/errors';
import type { CanopyHandlerContext } from '../../runtime/types';
import { IdentifierValidationError, validateId } from '../identifiers';
import type {
  WorkEntryRemovalChats,
  WorkEntryRemovalHostTypes,
} from './archive-host-port';
import type { WorkEntryRegistryCodecRow } from './codec';
import { deleteWorkEntryInCore } from './delete';
import type { WorkEntryDeleteHostPort } from './delete-host-port';
import {
  createWorkEntryLifecycleHandlers,
  WorkEntryKeyedReplay,
  WorkEntryRemovalRefusedError,
  WorkEntryWorkspaceRefusedError,
  type WorkEntryLifecycleHost,
  type WorkEntryRemovalRefusal,
  type WorkEntryUpdatePatch,
} from './lifecycle';
import {
  workEntryRegistryRevision,
  workEntryReuseFingerprint,
} from './registry';
import type { WorkEntryRepository } from './repository';

/*
 * CAN-9912: core-daemon Work Entry lifecycle writes (`core.workEntry.create`,
 * full `core.workEntry.update` with title/status + activity watermark, and
 * `core.workEntry.delete`) in a dedicated module outside `daemon-host.ts`.
 *
 * Desktop supplies layout/history inspection and holds the retirement
 * through the daemon's registry commit. W5 registers the full update handler.
 */

export const CORE_WORK_ENTRY_LIFECYCLE_WRITE_OPERATIONS = [
  'core.workEntry.create',
  'core.workEntry.delete',
] as const;

export const CORE_WORK_ENTRY_LIFECYCLE_WRITE_CALLER_GRANTS: Readonly<
  CanopyCallerDescriptor['grants']
> = ['core.workEntry.write'];

/** Upper bound on a newly allocated Work Entry id (matching main's NEW_ID_MAX_LENGTH). */
const NEW_WORK_ENTRY_ID_MAX_LENGTH = 64;

/** Why a host refused `core.workEntry.create` before any write. */
export type WorkEntryCreateRefusal =
  | 'botUnavailable'
  | 'botNotFound'
  | 'folderMissing'
  | 'groupUnavailable';

export class WorkEntryCreateRefusedError extends Error {
  public readonly refusal: WorkEntryCreateRefusal;
  public readonly hostError: Error;
  public readonly folderName?: string;

  public constructor(
    refusal: WorkEntryCreateRefusal,
    hostError: Error,
    folderName?: string,
  ) {
    super(hostError.message);
    this.refusal = refusal;
    this.hostError = hostError;
    if (folderName !== undefined) this.folderName = folderName;
  }
}

export type WorkEntryEmptyReuseInspection =
  | { readonly eligible: true }
  | { readonly eligible: false; readonly markHasUserChanges?: true };

export interface DaemonWorkEntryCreateHost {
  /** Resolves a Cowork or Bot workspace id; throws WorkEntryWorkspaceRefusedError on refusal. */
  resolveWorkspace(workspaceId: string): Promise<string>;
  /** Refuses a custom Bot that cannot admit a new Task (`botUnavailable` / `botNotFound`). */
  assertBotAdmitsNewTask(workspaceId: string): Promise<void>;
  /** Checks a Cowork project's external folder exists (`folderMissing` with `folderName`). */
  assertCoworkFolderPresent(workspaceId: string): Promise<void>;
  /** Inspects whether an untouched candidate row is empty (layout + chats + archives). */
  inspectEmptyCandidate?(
    workspaceId: string,
    row: WorkEntryRegistryCodecRow,
  ): Promise<WorkEntryEmptyReuseInspection>;
  /** Best-effort panel-layout mode seeding for newly created non-Bot entries. */
  seedPanelLayoutMode?(workspaceId: string, entryId: string): Promise<void>;
  /** True once the workspace was deleted and its registry retired. */
  isRetired(workspaceId: string): Promise<boolean>;
  /** Called before any write; throws to refuse an unadmitted writer. */
  assertWriteAdmitted(): void;
  readonly repository: WorkEntryRepository<WorkEntryRegistryCodecRow>;
  readonly now?: () => number;
  readonly generateId?: () => string;
}

export interface DaemonWorkEntryFullUpdateHost {
  resolveWorkspace(workspaceId: string): Promise<string>;
  /**
   * Runs `work` under the runtime-start reservation and archive lock when
   * `title` or `status` is patched, throwing `WorkEntryUpdateRefusedError`
   * (`removalInProgress`) while the entry is being archived or auto-deleted.
   */
  runWithLifecycleGuards?<T>(
    workspaceId: string,
    entryId: string,
    work: () => Promise<T>,
  ): Promise<T>;
  isRetired(workspaceId: string): Promise<boolean>;
  assertWriteAdmitted(): void;
  readonly repository: WorkEntryRepository<WorkEntryRegistryCodecRow>;
  readonly now?: () => number;
}

export interface DaemonWorkEntryDeletePrepared<
  T extends WorkEntryRemovalHostTypes,
> {
  readonly entry: {
    readonly handle: T['entry'];
    readonly view: { readonly createdAt: string };
  };
  readonly retentionDays: number;
  readonly host: WorkEntryDeleteHostPort<T>;
  readonly chats: WorkEntryRemovalChats<T>;
}

export interface DaemonWorkEntryDeleteHost<
  T extends WorkEntryRemovalHostTypes = WorkEntryRemovalHostTypes,
> {
  assertWriteAdmitted(): void;
  assertWritableScope(workspaceId: string): Promise<void>;
  resolveWorkspace(workspaceId: string): Promise<string>;
  isRetired(workspaceId: string): Promise<boolean>;
  /**
   * Prepares retirement and runs `run` inside the deletion lifecycle and
   * archived-workspace lock. May throw `WorkEntryRemovalRefusedError`.
   */
  withPreparedDeletion<R>(
    workspaceId: string,
    entryId: string,
    run: (prepared: DaemonWorkEntryDeletePrepared<T>) => Promise<R>,
  ): Promise<R>;
  /** Desktop has already committed the archive under its retirement lock. */
  commitArchivedRemoval?(
    workspaceId: string,
    entryId: string,
    expectedCreatedAt: string,
    locked: boolean,
    onInstalled: () => void,
  ): Promise<void>;
  /** Classifies host errors into typed `WorkEntryRemovalRefusal` codes. */
  classifyRemovalError?(
    error: Error,
    entryId: string,
  ): Promise<WorkEntryRemovalRefusal | undefined>;
}

const AFTER_REFRESH = {
  kind: 'after_refresh',
  resource: 'core.workEntry',
} as const;

const APP_ADVISOR_LEGACY_GLOBAL_ENTRY_ID = 'global';

function laterIso(current: string | undefined, nowMs: number): string {
  const currentMs = current === undefined ? Number.NaN : Date.parse(current);
  return new Date(
    Number.isFinite(currentMs) ? Math.max(currentMs, nowMs) : nowMs,
  ).toISOString();
}

function entryRecencyMs(row: WorkEntryRegistryCodecRow): number {
  const touched =
    row.lastTouchedAt === undefined
      ? Number.NaN
      : Date.parse(row.lastTouchedAt);
  if (Number.isFinite(touched)) return touched;
  const created = Date.parse(row.createdAt);
  return Number.isFinite(created) ? created : 0;
}

export function assertWorkEntryUpdateInTime(
  call: { signal: AbortSignal; deadlineAt?: string } | undefined,
  nowMs = Date.now(),
): void {
  const deadline =
    call?.deadlineAt === undefined ? Number.NaN : Date.parse(call.deadlineAt);
  if (call?.signal.aborted || nowMs >= deadline) {
    throw new CanopyOperationError({
      kind: 'deadline_exceeded',
      message: 'The work entry update ran out of time before its write.',
      retry: { kind: 'same_idempotency_key' },
    });
  }
}

function typedCreateError(error: unknown, retired: boolean): unknown {
  if (error instanceof CanopyOperationError) return error;
  if (error instanceof Error && retired) {
    return new CanopyOperationError(
      {
        kind: 'not_found',
        code: 'core.workEntry.workspaceNotFound',
        message: error.message,
        retry: { kind: 'never' },
      },
      error,
    );
  }
  if (error instanceof WorkEntryWorkspaceRefusedError) {
    return new CanopyOperationError(
      error.refusal === 'notWorkEntryWorkspace'
        ? {
            kind: 'failed_precondition',
            code: 'core.workEntry.notWorkEntryWorkspace',
            message: error.message,
            retry: { kind: 'never' },
          }
        : {
            kind: 'unavailable',
            code: 'core.workEntry.workspaceUnavailable',
            message: error.message,
            retry: { kind: 'same_idempotency_key' },
          },
      error.hostError,
    );
  }
  if (error instanceof WorkEntryCreateRefusedError) {
    switch (error.refusal) {
      case 'botUnavailable':
        return new CanopyOperationError(
          {
            kind: 'failed_precondition',
            code: 'core.workEntry.botUnavailable',
            message: error.message,
            retry: { kind: 'never' },
          },
          error.hostError,
        );
      case 'botNotFound':
        return new CanopyOperationError(
          {
            kind: 'not_found',
            code: 'core.workEntry.botUnavailable',
            message: error.message,
            retry: { kind: 'never' },
          },
          error.hostError,
        );
      case 'folderMissing':
        return new CanopyOperationError(
          {
            kind: 'failed_precondition',
            code: 'core.workEntry.folderMissing',
            message: error.message,
            retry: { kind: 'never' },
            details: { folderName: error.folderName || 'workspace' },
          },
          error.hostError,
        );
      case 'groupUnavailable':
        return new CanopyOperationError(
          {
            kind: 'failed_precondition',
            code: 'core.workEntry.groupUnavailable',
            message: error.message,
            retry: { kind: 'never' },
          },
          error.hostError,
        );
    }
  }
  if (error instanceof IdentifierValidationError) {
    return new CanopyOperationError(
      {
        kind: 'invalid_argument',
        message: error.message,
        retry: { kind: 'never' },
      },
      error,
    );
  }
  return error;
}

/**
 * Pure row patcher for full `core.workEntry.update` (title, status, pinned,
 * `hasUserChanges`, and monotonic `lastTouchedAt` watermark when title or
 * status is supplied). Matches main's `updateWorkEntryWithoutActivity`.
 */
export function applyWorkEntryFullUpdatePatch(
  entries: readonly WorkEntryRegistryCodecRow[],
  entryId: string,
  patch: WorkEntryUpdatePatch,
  nowMs: number,
): {
  readonly entries: WorkEntryRegistryCodecRow[];
  readonly updated: boolean;
} {
  if (
    patch.title === undefined &&
    patch.status === undefined &&
    patch.pinned === undefined
  ) {
    return { entries: [...entries], updated: false };
  }
  const touchesActivity =
    patch.title !== undefined || patch.status !== undefined;
  let updated = false;
  const nextEntries = entries.map((entry) => {
    if (entry.id !== entryId) return entry;
    updated = true;
    const next: WorkEntryRegistryCodecRow = {
      ...entry,
      hasUserChanges: true,
    };
    if (patch.title !== undefined) {
      const trimmed = patch.title?.trim();
      if (trimmed) {
        next.title = trimmed;
      } else {
        delete next.title;
      }
    }
    if (patch.status !== undefined) {
      if (patch.status === 'done') {
        next.status = 'done';
      } else {
        delete next.status;
      }
    }
    if (patch.pinned === true) {
      next.pinned = true;
    } else if (patch.pinned === false) {
      delete next.pinned;
    }
    if (touchesActivity) {
      next.lastTouchedAt = laterIso(
        entry.lastTouchedAt ?? entry.createdAt,
        nowMs,
      );
    }
    return next;
  });
  return { entries: nextEntries, updated };
}

/**
 * Creates the `core.workEntry.create` instruction handler with keyed replay,
 * empty-entry reuse, explicit-id idempotent convergence, Bot/Cowork guards,
 * sidebar-group reconciliation, and Bot absence rollback.
 */
export function createWorkEntryCreateHandler(
  host: DaemonWorkEntryCreateHost,
): (
  params: CoreWorkEntryCreateParams,
  context: CanopyHandlerContext,
) => Promise<CoreWorkEntryCreateResult> {
  const replay = new WorkEntryKeyedReplay<CoreWorkEntryCreateResult>();
  const now = host.now ?? Date.now;
  const generateId = host.generateId ?? randomUUID;

  return (params, context) =>
    replay.run(context, params, async (markPersisted) => {
      let workspaceId = params.workspaceId;
      try {
        host.assertWriteAdmitted();
        workspaceId = await host.resolveWorkspace(params.workspaceId);
        if (isBotProjectId(workspaceId)) {
          await host.assertBotAdmitsNewTask(workspaceId);
        } else {
          await host.assertCoworkFolderPresent(workspaceId);
        }

        const trimmedTitle = params.title?.trim();
        const explicitEntryId = params.entryId;

        if (explicitEntryId !== undefined) {
          validateId(explicitEntryId, 'work entry id');
          if (explicitEntryId.length > NEW_WORK_ENTRY_ID_MAX_LENGTH) {
            throw new IdentifierValidationError(
              `Invalid work entry id: must be at most ${String(NEW_WORK_ENTRY_ID_MAX_LENGTH)} characters`,
            );
          }
        }

        const outcome = await host.repository.transact(
          workspaceId,
          async (tx) => {
            const priorFile = await host.repository.readIfPresent(workspaceId);
            const file = priorFile ?? { version: 1 as const, entries: [] };

            // Explicit id: idempotent convergence when the row already exists.
            if (explicitEntryId !== undefined) {
              const existing = file.entries.find(
                (row) => row.id === explicitEntryId,
              );
              if (existing) {
                return {
                  entryId: existing.id,
                  createdAt: existing.createdAt,
                  reusedExistingEmpty: true,
                  revision: workEntryRegistryRevision(file.entries),
                };
              }
            }

            const workingEntries = file.entries.map((row) => ({ ...row }));

            // Reuse an untouched empty entry when no entryId and no non-empty title.
            if (explicitEntryId === undefined && !trimmedTitle) {
              const inspected = params.reuseInspection;
              const current =
                inspected !== undefined &&
                inspected.fingerprint ===
                  workEntryReuseFingerprint(file.entries);
              const customized = new Set(
                current ? inspected.customizedEntryIds : [],
              );
              const candidates = file.entries
                .filter((row) => {
                  if (
                    row.createdBy !== undefined ||
                    row.hasUserChanges === true ||
                    Boolean(row.title?.trim()) ||
                    row.pinned === true ||
                    row.status === 'done'
                  ) {
                    return false;
                  }
                  if (
                    row.summary &&
                    (row.summary.chatCount > 1 ||
                      row.summary.lastMessageAt !== undefined)
                  ) {
                    return false;
                  }
                  return true;
                })
                .sort((a, b) => entryRecencyMs(b) - entryRecencyMs(a));

              for (const candidate of candidates) {
                const inspection = host.inspectEmptyCandidate
                  ? await host.inspectEmptyCandidate(workspaceId, candidate)
                  : current && candidate.id === inspected.emptyEntryId
                    ? { eligible: true as const }
                    : {
                        eligible: false as const,
                        ...(customized.has(candidate.id) && {
                          markHasUserChanges: true as const,
                        }),
                      };
                if (!inspection.eligible) {
                  if (inspection.markHasUserChanges === true) {
                    const target = workingEntries.find(
                      (row) => row.id === candidate.id,
                    );
                    if (target) target.hasUserChanges = true;
                  }
                  continue;
                }
                const target = workingEntries.find(
                  (row) => row.id === candidate.id,
                );
                if (!target) continue;
                const reusedRow: WorkEntryRegistryCodecRow = {
                  ...target,
                  lastTouchedAt: laterIso(target.lastTouchedAt, now()),
                };
                delete reusedRow.status;
                const nextEntries = [
                  reusedRow,
                  ...workingEntries.filter((row) => row.id !== reusedRow.id),
                ];
                let installedRevision = workEntryRegistryRevision(nextEntries);
                try {
                  await tx.write(
                    { ...file, entries: nextEntries },
                    {
                      ...(params.sidebarItemGroupId !== undefined
                        ? { sidebarItemGroupId: params.sidebarItemGroupId }
                        : {}),
                      newItemId: reusedRow.id,
                      onInstalled: (rows) => {
                        markPersisted();
                        installedRevision = workEntryRegistryRevision(rows);
                      },
                    },
                  );
                } catch (writeError) {
                  throw mapGroupWriteError(writeError);
                }
                return {
                  entryId: reusedRow.id,
                  createdAt: reusedRow.createdAt,
                  reusedExistingEmpty: true,
                  revision: installedRevision,
                };
              }
            }

            // Create a new entry.
            const id = explicitEntryId ?? generateId();
            validateId(id, 'work entry id');
            if (id.length > NEW_WORK_ENTRY_ID_MAX_LENGTH) {
              throw new IdentifierValidationError(
                `Invalid work entry id: must be at most ${String(NEW_WORK_ENTRY_ID_MAX_LENGTH)} characters`,
              );
            }
            const createdAt = new Date(now()).toISOString();
            const newRow: WorkEntryRegistryCodecRow = {
              id,
              ...(trimmedTitle ? { title: trimmedTitle } : {}),
              createdAt,
              lastTouchedAt: createdAt,
            };
            const nextEntries = [newRow, ...workingEntries];
            const restoreAbsence =
              priorFile === null && isBotProjectId(workspaceId);
            let installed = false;
            let installedRevision = workEntryRegistryRevision(nextEntries);
            try {
              try {
                await tx.write(
                  { ...file, entries: nextEntries },
                  {
                    ...(params.sidebarItemGroupId !== undefined
                      ? { sidebarItemGroupId: params.sidebarItemGroupId }
                      : {}),
                    newItemId: id,
                    onInstalled: (rows) => {
                      installed = true;
                      markPersisted();
                      installedRevision = workEntryRegistryRevision(rows);
                    },
                  },
                );
              } catch (writeError) {
                throw mapGroupWriteError(writeError);
              }
              if (!isBotProjectId(workspaceId) && host.seedPanelLayoutMode) {
                try {
                  await host.seedPanelLayoutMode(workspaceId, id);
                } catch {
                  // Best effort per core.workEntry.create contract: never fail create.
                }
              }
            } catch (error) {
              if (restoreAbsence) {
                if (installed || (await host.repository.exists(workspaceId))) {
                  await tx.removeRegistry().catch(() => undefined);
                }
              } else if (installed) {
                await tx.write(file).catch(() => undefined);
              }
              throw error;
            }
            return {
              entryId: id,
              createdAt,
              reusedExistingEmpty: false,
              revision: installedRevision,
            };
          },
        );
        return outcome;
      } catch (error) {
        throw typedCreateError(error, await host.isRetired(workspaceId));
      }
    });
}

function mapGroupWriteError(error: unknown): unknown {
  if (
    error instanceof WorkEntryCreateRefusedError ||
    error instanceof WorkEntryWorkspaceRefusedError ||
    error instanceof CanopyOperationError
  ) {
    return error;
  }
  if (
    error instanceof Error &&
    /sidebar group|group .* not found|unsupported .* group|invalid sidebar group/i.test(
      error.message,
    )
  ) {
    return new WorkEntryCreateRefusedError('groupUnavailable', error);
  }
  return error;
}

/**
 * Creates the full `core.workEntry.update` instruction handler (title, status,
 * pinned, monotonic `lastTouchedAt` watermark, lifecycle guard port, deadline
 * check, and keyed replay).
 */
export function createWorkEntryFullUpdateHandler(
  host: DaemonWorkEntryFullUpdateHost,
): (
  params: CoreWorkEntryUpdateParams,
  context: CanopyHandlerContext,
) => Promise<CoreWorkEntryUpdateResult> {
  const now = host.now ?? Date.now;
  const unserved = (): never => {
    throw new Error('Not served by full update handler');
  };
  const lifecycleHost: WorkEntryLifecycleHost = {
    resolveWorkspace: async (workspaceId) => {
      host.assertWriteAdmitted();
      return host.resolveWorkspace(workspaceId);
    },
    reorder: unserved,
    assertWritableScope: unserved,
    delete: unserved,
    update: async (workspaceId, entryId, patch, call) => {
      const touchesLifecycle =
        patch.title !== undefined || patch.status !== undefined;
      const runUpdate = (): Promise<boolean> =>
        host.repository.transact(workspaceId, async (tx) => {
          const file = await tx.read();
          const applied = applyWorkEntryFullUpdatePatch(
            file.entries,
            entryId,
            patch,
            now(),
          );
          if (!applied.updated) return false;
          const assertCanCommit = (): void =>
            assertWorkEntryUpdateInTime(call, now());
          assertCanCommit();
          await tx.write(
            { ...file, entries: applied.entries },
            { assertCanCommit },
          );
          return true;
        });
      if (touchesLifecycle && host.runWithLifecycleGuards) {
        return host.runWithLifecycleGuards(workspaceId, entryId, runUpdate);
      }
      return runUpdate();
    },
    isRetired: (workspaceId) => host.isRetired(workspaceId),
    onListChanged: () => undefined,
  };
  return createWorkEntryLifecycleHandlers(lifecycleHost)[
    'core.workEntry.update'
  ];
}

/**
 * Creates the `core.workEntry.delete` instruction handler composing
 * `createWorkEntryLifecycleHandlers` and `deleteWorkEntryInCore`.
 */
export function createWorkEntryDaemonDeleteHandler<
  T extends WorkEntryRemovalHostTypes = WorkEntryRemovalHostTypes,
>(
  host: DaemonWorkEntryDeleteHost<T>,
): (
  params: CoreWorkEntryDeleteParams,
  context: CanopyHandlerContext,
) => Promise<CoreWorkEntryDeleteResult> {
  const unserved = (): never => {
    throw new Error('Not served by delete handler');
  };
  const lifecycleHost: WorkEntryLifecycleHost = {
    resolveWorkspace: (workspaceId) => host.resolveWorkspace(workspaceId),
    reorder: unserved,
    assertWritableScope: async (workspaceId) => {
      host.assertWriteAdmitted();
      await host.assertWritableScope(workspaceId);
    },
    delete: async (workspaceId, entryId, options) => {
      if (
        entryId === BOT_PRIMARY_SCOPE_ID &&
        botIdForProjectId(workspaceId)?.startsWith('bot_')
      ) {
        throw new WorkEntryRemovalRefusedError(
          'protected',
          new Error('A Bot Primary chat cannot be deleted'),
        );
      }
      if (
        workspaceId === APP_ADVISOR_PROJECT_ID &&
        entryId === APP_ADVISOR_LEGACY_GLOBAL_ENTRY_ID
      ) {
        throw new WorkEntryRemovalRefusedError(
          'protected',
          new Error('The legacy App Advisor global slot cannot be deleted'),
        );
      }
      try {
        if (host.commitArchivedRemoval) {
          if (!options.expectedCreatedAt) {
            throw new WorkEntryRemovalRefusedError(
              'incarnationChanged',
              new Error(
                'Work Entry deletion requires an archived incarnation.',
              ),
            );
          }
          await host.commitArchivedRemoval(
            workspaceId,
            entryId,
            options.expectedCreatedAt,
            options.lockAfterArchive,
            options.onArchiveCommitted,
          );
          // The desktop finishes browser retirement after this commit.
          return { browserCleanupPending: true };
        }
        return await host.withPreparedDeletion(
          workspaceId,
          entryId,
          async (prepared) =>
            deleteWorkEntryInCore(prepared.host, prepared.chats, {
              target: { workspaceId, entryId },
              entry: prepared.entry,
              retentionDays: prepared.retentionDays,
              lockAfterArchive: options.lockAfterArchive,
              onArchiveCommitted: options.onArchiveCommitted,
            }),
        );
      } catch (error) {
        if (
          error instanceof WorkEntryRemovalRefusedError ||
          error instanceof WorkEntryWorkspaceRefusedError ||
          error instanceof CanopyOperationError
        ) {
          throw error;
        }
        if (error instanceof Error && host.classifyRemovalError) {
          const refusal = await host.classifyRemovalError(error, entryId);
          if (refusal !== undefined) {
            throw new WorkEntryRemovalRefusedError(refusal, error);
          }
        }
        if (
          error instanceof Error &&
          error.message === 'The Work Entry changed before deletion.'
        ) {
          throw new WorkEntryRemovalRefusedError('incarnationChanged', error);
        }
        if (
          error instanceof Error &&
          error.message === `Unknown work entry ${entryId}`
        ) {
          throw new WorkEntryRemovalRefusedError('notFound', error);
        }
        throw error;
      }
    },
    update: unserved,
    isRetired: (workspaceId) => host.isRetired(workspaceId),
    onListChanged: () => undefined,
  };
  return createWorkEntryLifecycleHandlers(lifecycleHost)[
    'core.workEntry.delete'
  ];
}

export interface CoreWorkEntryLifecycleWritesModuleOptions {
  readonly createHost: DaemonWorkEntryCreateHost;
  readonly deleteHost: DaemonWorkEntryDeleteHost;
  /**
   * Optional full-update handler override (test/standalone composition only;
   * in daemon.ts W5WorkEntryHost registers `core.workEntry.update` once).
   */
  readonly fullUpdateHost?: DaemonWorkEntryFullUpdateHost;
}

/**
 * Composes `core.workEntry.create` and `core.workEntry.delete` (and optionally
 * full `core.workEntry.update` in standalone composition) as a `RuntimeModule`.
 */
export function createCoreWorkEntryLifecycleWritesModule(
  options: CoreWorkEntryLifecycleWritesModuleOptions,
): RuntimeModule {
  const createHandler = createWorkEntryCreateHandler(options.createHost);
  const deleteHandler = createWorkEntryDaemonDeleteHandler(options.deleteHost);
  const fullUpdateHandler = options.fullUpdateHost
    ? createWorkEntryFullUpdateHandler(options.fullUpdateHost)
    : undefined;
  if (fullUpdateHandler) {
    return defineRuntimeModule({
      name: 'core-work-entry-lifecycle-writes',
      plane: 'core',
      definitions: {
        queries: {},
        instructions: {
          'core.workEntry.create':
            CORE_WORK_ENTRY_INSTRUCTION_DEFINITIONS['core.workEntry.create'],
          'core.workEntry.delete':
            CORE_WORK_ENTRY_INSTRUCTION_DEFINITIONS['core.workEntry.delete'],
          'core.workEntry.update':
            CORE_WORK_ENTRY_INSTRUCTION_DEFINITIONS['core.workEntry.update'],
        },
        streams: {},
      },
      handlers: {
        queries: {},
        instructions: {
          'core.workEntry.create': createHandler,
          'core.workEntry.delete': deleteHandler,
          'core.workEntry.update': fullUpdateHandler,
        },
        streams: {},
      },
    });
  }
  return defineRuntimeModule({
    name: 'core-work-entry-lifecycle-writes',
    schemaRevisions: { 'core.workEntry.create': 2, 'core.workEntry.delete': 2 },
    plane: 'core',
    definitions: {
      queries: {},
      instructions: {
        'core.workEntry.create':
          CORE_WORK_ENTRY_INSTRUCTION_DEFINITIONS['core.workEntry.create'],
        'core.workEntry.delete':
          CORE_WORK_ENTRY_INSTRUCTION_DEFINITIONS['core.workEntry.delete'],
      },
      streams: {},
    },
    handlers: {
      queries: {},
      instructions: {
        'core.workEntry.create': createHandler,
        'core.workEntry.delete': deleteHandler,
      },
      streams: {},
    },
  });
}

export { AFTER_REFRESH as CORE_WORK_ENTRY_LIFECYCLE_AFTER_REFRESH };
