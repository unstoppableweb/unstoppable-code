import { channel } from 'node:diagnostics_channel';
import { lstat, rm } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import { isWorktreeUuid } from '@canopy/protocol/uuid';
import { W5RevisionConflictError } from '../w5/commit-log-file-store';
import {
  W5CommitRefusedError,
  W5FileWriteRefusedError,
} from '../w5/commit-log/errors';
import { newWorktreeId } from '../w5/worktree-identity';
import type {
  CoreWorktreeCreationReservationDecision,
  WorktreeCreationReservationOutcome,
  WorktreeCreationReservationPreconditions,
} from '../w5/lifecycle-ports';
import type { CreatedWorktreeRow } from './create-record-apply';
import type {
  WorktreeClaim,
  WorktreeCreateReservationPorts,
  WorktreeCreateTypes,
} from './create-orchestration';
import {
  removeEmptyWorktreeMetadataDirectory,
  type WorktreeMetadataIdentity,
} from './worktree-metadata-reservation';

const MAX_RESERVATION_ATTEMPTS = 8;

export interface MetadataWorktreeClaim extends WorktreeClaim {
  readonly metadataDir: string;
  readonly metadataIdentity?: WorktreeMetadataIdentity;
}

export interface ReservedWorktreeMetadataDir {
  id: string;
  displayName: string;
  metadataDir: string;
  metadataIdentity?: WorktreeMetadataIdentity;
}

type ReservableRow = CreatedWorktreeRow & {
  readonly creation?: {
    readonly checkouts: readonly {
      readonly repositoryPath: string;
      readonly checkoutPath: string;
    }[];
  };
};

export interface PreparedWorktreeMetadataDir {
  readonly metadataDir: string;
  readonly claim: (
    onReserved: (() => void) | undefined,
    captureIdentity: boolean,
  ) => Promise<WorktreeMetadataIdentity | undefined>;
}

export interface WorktreeMetadataNaming {
  readonly workspaceId: string;
  generateName(taken: Set<string>): string;
  isStorageClean(worktreeId: string): Promise<boolean>;
  prepareMetadataDir(
    worktreeId: string,
    displayName: string,
  ): Promise<PreparedWorktreeMetadataDir>;
}

export interface WorktreeCreateReservationHost<
  T extends WorktreeCreateTypes & { readonly worktree: ReservableRow },
> extends WorktreeMetadataNaming {
  readonly keyed: boolean;
  readonly readWithoutRemovalCleanup: boolean;
  readonly restoreWorktreeUuid?: string;
  readList(options?: {
    persistRemovalCleanup: false;
  }): Promise<readonly T['worktree'][]>;
  readListDetailed(): Promise<{
    readonly authority: string;
    readonly worktrees: readonly T['worktree'][];
  }>;
  collectReservedNames(
    rows: readonly T['worktree'][],
    probe: boolean,
  ): Promise<Iterable<string>>;
  nameOf(row: T['worktree']): string;
  isClaimableName(name: string): boolean;
  withListLock<R>(body: () => Promise<R>): Promise<R>;
  buildWorktree(worktreeId: string, displayName: string): T['worktree'];
  withCapturedKeys<R>(
    worktreeId: string,
    displayName: string,
    body: () => Promise<R>,
  ): Promise<R>;
  isCandidateUsable?: (displayName: string) => Promise<boolean>;
  isRegisteredCheckoutPath(
    repositoryPath: string,
    checkoutPath: string,
  ): Promise<boolean>;
  readSandboxEnabled(): Promise<boolean>;
  commitBoundary(
    reserve: () => Promise<WorktreeCreationReservationOutcome>,
  ): Promise<WorktreeCreationReservationOutcome>;
  afterReserved?(row: T['worktree']): Promise<void>;
  isLocalSandboxRefusal(error: unknown): boolean;
  applyReservation(
    workspaceId: string,
    decision: CoreWorktreeCreationReservationDecision<T>,
    preconditions: WorktreeCreationReservationPreconditions,
    beforeWrite: () => void,
    options: {
      localSandboxEnabled?: boolean;
      persistCollisionCleanup?: false;
      onListLockHeld?: (elapsedMs: number) => void;
    },
  ): Promise<WorktreeCreationReservationOutcome>;
}

export function isW5CommitRefusal(error: unknown): boolean {
  return (
    error instanceof W5RevisionConflictError ||
    error instanceof W5FileWriteRefusedError ||
    (error instanceof W5CommitRefusedError &&
      (error.reason === 'revision-conflict' ||
        error.reason === 'unapplied-change'))
  );
}

function isNodeErrorCode(error: unknown, code: string): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    Reflect.get(error, 'code') === code
  );
}

export function selectUnusedRestoredWorktreeUuid(
  offeredUuid: unknown,
  worktrees: readonly { readonly uuid?: string }[],
): string | undefined {
  if (!isWorktreeUuid(offeredUuid)) return undefined;
  return worktrees.some((worktree) => worktree.uuid === offeredUuid)
    ? undefined
    : offeredUuid;
}

export async function reserveWorktreeMetadataDir(
  naming: WorktreeMetadataNaming,
  candidateNames: Set<string>,
  preferredUuid?: string,
  restoring = false,
  claimedName?: string,
  onReserved?: () => void,
  captureIdentity = false,
): Promise<ReservedWorktreeMetadataDir> {
  let reservedUuid = preferredUuid;
  for (let attempt = 0; attempt < MAX_RESERVATION_ATTEMPTS; attempt += 1) {
    const displayName =
      attempt === 0 &&
      claimedName !== undefined &&
      !candidateNames.has(claimedName)
        ? claimedName
        : naming.generateName(candidateNames);
    const id = reservedUuid ?? newWorktreeId();
    const preferred = reservedUuid !== undefined;
    reservedUuid = undefined;
    if ((restoring || preferred) && !(await naming.isStorageClean(id)))
      continue;
    const { metadataDir, claim } = await naming.prepareMetadataDir(
      id,
      displayName,
    );
    try {
      const metadataIdentity = await claim(onReserved, captureIdentity);
      return { id, displayName, metadataDir, metadataIdentity };
    } catch (error) {
      if (isNodeErrorCode(error, 'EEXIST')) {
        candidateNames.add(displayName);
        continue;
      }
      throw error instanceof Error ? error : new Error(String(error));
    }
  }

  throw new Error('Failed to reserve a unique worktree id after 8 attempts');
}

const reservationTiming = channel('canopy:worktree-reservation-timing');

function toClaim(reserved: ReservedWorktreeMetadataDir): MetadataWorktreeClaim {
  return {
    worktreeId: reserved.id,
    displayName: reserved.displayName,
    metadataDir: reserved.metadataDir,
    ...(reserved.metadataIdentity
      ? { metadataIdentity: reserved.metadataIdentity }
      : {}),
  };
}

interface ReservationAttempt<Row> {
  sandboxEnabled: boolean;
  timing?: { settingsReadMs: number; listLockHeldMs: number };
  reserved?: Row;
}

export function createWorktreeCreateReservationPorts<
  T extends WorktreeCreateTypes & { readonly worktree: ReservableRow },
>(
  host: WorktreeCreateReservationHost<T>,
): WorktreeCreateReservationPorts<T, MetadataWorktreeClaim> {
  const restoring = isWorktreeUuid(host.restoreWorktreeUuid);
  let writeStarted = false;
  let attempt: ReservationAttempt<T['worktree']> | undefined;
  const { isCandidateUsable } = host;
  return {
    claim: {
      readTaken: async () => {
        const persisted = await host.readList(
          host.readWithoutRemovalCleanup
            ? { persistRemovalCleanup: false }
            : undefined,
        );
        return {
          listedWorktreeIds: new Set(persisted.map(({ uuid }) => uuid)),
          listedNames: persisted.map((worktree) => host.nameOf(worktree)),
          reservedNames: await host.collectReservedNames(persisted, !restoring),
        };
      },
      isClaimableName: (name) => host.isClaimableName(name),
      claim: async (request, onAcquired) => {
        const { restoreWorktreeId } = request;
        if (restoreWorktreeId === undefined)
          return toClaim(
            await reserveWorktreeMetadataDir(
              host,
              request.candidateNames,
              request.preferredWorktreeId,
              false,
              request.claimedName,
              onAcquired,
              request.captureIdentity,
            ),
          );
        return host.withListLock(async () => {
          const current = await host.readList({
            persistRemovalCleanup: false,
          });
          const currentNames = await host.collectReservedNames(current, false);
          for (const name of currentNames) request.candidateNames.add(name);
          const preferredUuid = selectUnusedRestoredWorktreeUuid(
            restoreWorktreeId,
            current,
          );
          return toClaim(
            await reserveWorktreeMetadataDir(
              host,
              request.candidateNames,
              preferredUuid,
              true,
              undefined,
              onAcquired,
              request.captureIdentity,
            ),
          );
        });
      },
      remove: (claim) =>
        rm(claim.metadataDir, { recursive: true, force: true }),
      removeEmpty: (claim) =>
        removeEmptyWorktreeMetadataDirectory(
          claim.metadataDir,
          claim.metadataIdentity,
        ),
      removeIfUnregistered: async (claim) => {
        let unregistered = false;
        try {
          const current = await host.readListDetailed();
          unregistered =
            (current.authority === 'ok' || current.authority === 'absent') &&
            !current.worktrees.some((entry) => entry.uuid === claim.worktreeId);
        } catch {}
        if (unregistered)
          await rm(claim.metadataDir, { recursive: true, force: true });
      },
    },
    row: {
      build: async (claim) => {
        const worktree = await host.withCapturedKeys(
          claim.worktreeId,
          claim.displayName,
          async () => {
            const createdWorktree = host.buildWorktree(
              claim.worktreeId,
              claim.displayName,
            );
            if (createdWorktree.creation) {
              for (const checkout of createdWorktree.creation.checkouts) {
                const exists = await lstat(checkout.checkoutPath).then(
                  () => true,
                  (error: unknown) => {
                    if (isNodeErrorCode(error, 'ENOENT')) return false;
                    throw error;
                  },
                );
                if (
                  exists ||
                  (await host.isRegisteredCheckoutPath(
                    checkout.repositoryPath,
                    checkout.checkoutPath,
                  ))
                )
                  return undefined;
              }
            }
            return createdWorktree;
          },
        );
        return worktree ?? 'occupied';
      },
      ...(isCandidateUsable ? { isCandidateUsable } : {}),
    },
    step: {
      commit: async (reserve) => {
        writeStarted = false;
        attempt = undefined;
        const timing = reservationTiming.hasSubscribers
          ? { settingsReadMs: 0, listLockHeldMs: 0 }
          : undefined;
        const settingsStartedAt = timing ? performance.now() : 0;
        const sandboxEnabled = await host.readSandboxEnabled();
        if (timing)
          timing.settingsReadMs = performance.now() - settingsStartedAt;
        const current: ReservationAttempt<T['worktree']> = {
          sandboxEnabled,
          timing,
        };
        attempt = current;
        const reserved = await host.commitBoundary(reserve);
        if (reserved.status === 'collision') return reserved;
        if (timing) reservationTiming.publish(timing);
        const row = current.reserved;
        if (row && host.afterReserved) await host.afterReserved(row);
        return reserved;
      },
      writeStarted: () => writeStarted,
      isLocalSandboxRefusal: (error) => host.isLocalSandboxRefusal(error),
    },
    decisions: {
      applyWorktreeCreationReservation: async (
        reservedWorkspaceId,
        decision,
        preconditions,
      ) => {
        const current = attempt;
        let reserved: WorktreeCreationReservationOutcome;
        try {
          reserved = await host.applyReservation(
            reservedWorkspaceId,
            decision,
            preconditions,
            () => {
              writeStarted = true;
            },
            {
              localSandboxEnabled: current?.sandboxEnabled,
              persistCollisionCleanup: host.keyed ? false : undefined,
              onListLockHeld: current?.timing
                ? (elapsedMs): void => {
                    if (current.timing)
                      current.timing.listLockHeldMs = elapsedMs;
                  }
                : undefined,
            },
          );
        } catch (error) {
          if (isW5CommitRefusal(error)) writeStarted = false;
          if (
            error instanceof W5CommitRefusedError &&
            error.reason === 'unapplied-change'
          ) {
            const stale = new W5FileWriteRefusedError(
              typeof error.details.path === 'string' ? error.details.path : '',
            );
            Object.defineProperty(stale, 'cause', {
              configurable: true,
              value: error,
              writable: true,
            });
            throw stale;
          }
          throw error;
        }
        if (current && reserved.status === 'reserved')
          current.reserved = decision.worktree;
        return reserved;
      },
    },
  };
}
