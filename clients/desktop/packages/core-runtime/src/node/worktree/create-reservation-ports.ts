import { channel } from 'node:diagnostics_channel';
import { lstat, rm } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import { isWorktreeUuid } from '@canopy/protocol/uuid';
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

/*
 * A worktree create's reservation ports (CAN-4097 L5-2b), moved from desktop
 * main (CAN-10304) so every host runs one implementation: the metadata claim,
 * the reserved row, the reservation step and its decision. Each host supplies
 * its list, paths, Git probe, W5 boundary commit and list writer.
 */

const MAX_RESERVATION_ATTEMPTS = 8;

/** A claimed worktree's metadata directory, which only its create removes. */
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

/** The row a reservation build reads: its pending checkouts. */
type ReservableRow = CreatedWorktreeRow & {
  readonly creation?: {
    readonly checkouts: readonly {
      readonly repositoryPath: string;
      readonly checkoutPath: string;
    }[];
  };
};

/** A named metadata directory, with its parent made, and its claim. */
export interface PreparedWorktreeMetadataDir {
  readonly metadataDir: string;
  readonly claim: (
    onReserved: (() => void) | undefined,
    captureIdentity: boolean,
  ) => Promise<WorktreeMetadataIdentity | undefined>;
}

/** The host's metadata naming: the generator and the storage it checks. */
export interface WorktreeMetadataNaming {
  readonly workspaceId: string;
  /** A unique name the generator picks, avoiding `taken`. */
  generateName(taken: Set<string>): string;
  /** Whether a restored or claimed identity's owned storage is clean. */
  isStorageClean(worktreeId: string): Promise<boolean>;
  /**
   * Names the worktree's metadata directory under its captured keys, once,
   * and makes its parent; the host owns the storage writes. `claim` claims
   * that same directory exclusively, and an existing one throws `EEXIST`.
   */
  prepareMetadataDir(
    worktreeId: string,
    displayName: string,
  ): Promise<PreparedWorktreeMetadataDir>;
}

export interface WorktreeCreateReservationHost<
  T extends WorktreeCreateTypes & { readonly worktree: ReservableRow },
> extends WorktreeMetadataNaming {
  /** A keyed create: collisions write nothing. */
  readonly keyed: boolean;
  /** Read the list without tombstone cleanup (keyed or revision-checked). */
  readonly readWithoutRemovalCleanup: boolean;
  /** An archive restore's offered UUID, as the request carried it. */
  readonly restoreWorktreeUuid?: string;
  readList(options?: {
    persistRemovalCleanup: false;
  }): Promise<readonly T['worktree'][]>;
  /** A detailed read: whether it was complete, and its rows. */
  readListDetailed(): Promise<{
    readonly authority: string;
    readonly worktrees: readonly T['worktree'][];
  }>;
  /** Names reserved outside the list; `probe` asks Git too. */
  collectReservedNames(
    rows: readonly T['worktree'][],
    probe: boolean,
  ): Promise<Iterable<string>>;
  /** The listed row's name, by the rule every reader shares. */
  nameOf(row: T['worktree']): string;
  /** Whether a client's name claim has the generator's shape. */
  isClaimableName(name: string): boolean;
  /** Runs `body` under the worktree list's lock (an archive restore's claim). */
  withListLock<R>(body: () => Promise<R>): Promise<R>;
  /** The create's row for a claim. */
  buildWorktree(worktreeId: string, displayName: string): T['worktree'];
  /** Runs `body` with the new worktree's storage keys captured. */
  withCapturedKeys<R>(
    worktreeId: string,
    displayName: string,
    body: () => Promise<R>,
  ): Promise<R>;
  isCandidateUsable?: (displayName: string) => Promise<boolean>;
  /** Whether Git has the checkout registered in the repository. */
  isRegisteredCheckoutPath(
    repositoryPath: string,
    checkoutPath: string,
  ): Promise<boolean>;
  /** Whether the local sandbox is on; read once per reservation attempt. */
  readSandboxEnabled(): Promise<boolean>;
  /** Runs one reservation attempt in the create's W5 boundary step. */
  commitBoundary(
    reserve: () => Promise<WorktreeCreationReservationOutcome>,
  ): Promise<WorktreeCreationReservationOutcome>;
  /** After a reservation commits (inside a containing commit, once it applies). */
  afterReserved?(row: T['worktree']): Promise<void>;
  isLocalSandboxRefusal(error: unknown): boolean;
  /** The reservation decision, under the list lock. */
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

function isNodeErrorCode(error: unknown, code: string): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    Reflect.get(error, 'code') === code
  );
}

/** Select a restore identity without confusing a legacy row's missing field with absence. */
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
    // A client's name claim names the checkout folder on the first attempt
    // only; once it is taken the generator names the worktree instead.
    const displayName =
      attempt === 0 &&
      claimedName !== undefined &&
      !candidateNames.has(claimedName)
        ? claimedName
        : naming.generateName(candidateNames);
    const id = reservedUuid ?? newWorktreeId();
    const preferred = reservedUuid !== undefined;
    reservedUuid = undefined;
    // A restored or claimed identity never adopts leftover owned storage.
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
        // A writer can still win the metadata mkdir after the clean probe.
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
  /** The row this attempt reserved. */
  reserved?: Row;
}

/** The claim, row, reservation step and reservation decision of one create. */
export function createWorktreeCreateReservationPorts<
  T extends WorktreeCreateTypes & { readonly worktree: ReservableRow },
>(
  host: WorktreeCreateReservationHost<T>,
): WorktreeCreateReservationPorts<T, MetadataWorktreeClaim> {
  const restoring = isWorktreeUuid(host.restoreWorktreeUuid);
  // One reservation attempt's settings read, timing and write marker.
  let writeStarted = false;
  let attempt: ReservationAttempt<T['worktree']> | undefined;
  const { isCandidateUsable } = host;
  return {
    claim: {
      readTaken: async () => {
        // A keyed create reads without tombstone cleanup, so a refused create
        // writes nothing before its key is released (CAN-7251).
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
          // A partial read leaves out rows it cannot read, which could be
          // this reservation's.
          unregistered =
            (current.authority === 'ok' || current.authority === 'absent') &&
            !current.worktrees.some((entry) => entry.uuid === claim.worktreeId);
        } catch {
          // Unknown registry state must retain potentially registered metadata.
        }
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
                // A metadata reservation proves nothing about an existing
                // checkout.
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
        const reserved = await host.applyReservation(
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
                  if (current.timing) current.timing.listLockHeldMs = elapsedMs;
                }
              : undefined,
          },
        );
        if (current && reserved.status === 'reserved')
          current.reserved = decision.worktree;
        return reserved;
      },
    },
  };
}
