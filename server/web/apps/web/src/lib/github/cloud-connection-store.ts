// ---------------------------------------------------------------------------
// "GitHub for cloud" generation-fenced storage (REG-3020).
//
// Prisma transactions only: no network call ever runs inside one. Every write
// that publishes evidence or changes consent is fenced by the connection's
// operation `generation`:
//   - an explicit Connect, a Disconnect/unlink, a live sync start, an
//     install-callback claim and a durable NEEDS_REAUTH each advance
//     `generation`, so any operation that captured an older value can no
//     longer publish;
//   - a publication transaction's FIRST statement is a guarded `updateMany`
//     on (id, generation[, consent not DISCONNECTED]); a zero count means the
//     operation was superseded, and the row lock it takes on success holds
//     until the short transaction commits, so a concurrent Disconnect either
//     commits first (the claim then matches nothing) or waits for the
//     publication to commit and then supersedes it;
//   - `verifiedGeneration` is the generation of the last SUCCESSFULLY
//     published evidence; a target is current only while its
//     `verificationGeneration` equals it, so a sync that advanced
//     `generation` and then failed transiently leaves the projection intact.
//
// Only an operation begun by an explicit Connect/reauth (`kind: 'connect'`)
// may publish over DISCONNECTED consent or switch the stored GitHub identity
// (retiring the old identity's targets). An ordinary sync or install callback
// never can: its publication aborts with `github-cloud-needs-reauth` and
// writes nothing.
// ---------------------------------------------------------------------------

import { prisma, type RootPrismaClient } from '@/lib/prisma';
import type { Prisma } from '../../../generated/client';
import {
  GITHUB_APP_PERMISSION_CONTRACT,
  type GitHubUserInstallation,
} from './app-client';
import { GitHubCloudConnectionError } from './cloud-connection-errors';

export type GitHubCloudConsentStatus =
  | 'DISCONNECTED'
  | 'NEEDS_REAUTH'
  | 'ACTIVE';

export type GitHubCloudReauthReason =
  | 'github-401'
  | 'token-refresh-rejected'
  | 'credential-expired';

/** A unit of fenced work, captured before its first network call. */
export interface GitHubCloudOperation {
  readonly userId: number;
  readonly connectionId: number;
  readonly generation: number;
  /**
   * Only `connect` (an explicit Connect/reauth) may publish over
   * DISCONNECTED consent or switch the stored GitHub identity.
   */
  readonly kind: 'connect' | 'sync';
}

/** Validated, complete GitHub evidence for one credential. */
export interface GitHubCloudEvidence {
  /** `/user`, already checked to equal the token's linked account id. */
  readonly identity: { readonly id: string; readonly login: string };
  /** The complete installation list (Task 6), never a partial page. */
  readonly installations: readonly GitHubUserInstallation[];
}

export interface GitHubCloudConnectionRecord {
  readonly id: number;
  readonly userId: number;
  readonly status: GitHubCloudConsentStatus;
  readonly githubAccountId: string | null;
  readonly githubLogin: string | null;
  readonly verifiedAt: Date | null;
  readonly reauthReason: string | null;
  readonly generation: number;
  readonly verifiedGeneration: number | null;
  readonly pendingInstallNonceHash: string | null;
  readonly pendingInstallExpiresAt: Date | null;
  readonly refreshRejectedCredentialVersion: string | null;
  readonly refreshRejectedAt: Date | null;
}

export interface GitHubCloudTargetRecord {
  readonly externalId: string;
  readonly installationId: string;
  readonly accountId: string;
  readonly accountLogin: string;
  readonly accountType: 'USER' | 'ORGANIZATION';
  readonly repositorySelection: 'ALL' | 'SELECTED';
  readonly status: 'ACTIVE' | 'SUSPENDED' | 'REMOVED';
  readonly permissionsApproved: boolean;
  readonly verifiedAt: Date;
  readonly verificationGeneration: number;
  readonly coreProjectSourceId: string | null;
  readonly adoptedAt: Date | null;
  readonly adoptErrorCode: string | null;
}

export interface GitHubCloudConnectionSnapshot {
  readonly connection: GitHubCloudConnectionRecord;
  readonly targets: readonly GitHubCloudTargetRecord[];
}

export type GitHubCloudVerificationStart =
  | { readonly outcome: 'started'; readonly operation: GitHubCloudOperation }
  | { readonly outcome: 'disconnected' }
  | { readonly outcome: 'install-pending' };

/**
 * A Core adoption response, persisted only for the operation's generation:
 * - `adopted`: usable source for this generation;
 * - `transient`: Core could not answer; keep any historical source id for
 *   audit, record the error, not ready;
 * - `unavailable`: Core refused the installation; clear usable metadata.
 */
export type GitHubCloudAdoptionOutcome =
  | { readonly kind: 'adopted'; readonly projectSourceId: string }
  | { readonly kind: 'transient'; readonly errorCode: string }
  | { readonly kind: 'unavailable'; readonly errorCode: string };

export type GitHubCloudRefreshObservation =
  | 'recorded'
  | 'waiting'
  | 'confirmed';

export interface GitHubCloudNeedsReauthInput {
  readonly userId: number;
  readonly generation: number;
  readonly reason: GitHubCloudReauthReason;
  /** When set, only the connection published for this GitHub identity. */
  readonly githubAccountId?: string;
  /** When set, only while this rejected-credential observation is stored. */
  readonly refreshRejectedCredentialVersion?: string;
}

export interface GitHubCloudConnectionStore {
  read(userId: number): Promise<GitHubCloudConnectionSnapshot | null>;
  /**
   * Advances `generation` and clears a pending install. An explicit Connect
   * upserts; an OAuth continuation atomically claims only its issued generation.
   */
  beginConnect(
    userId: number,
    continuationGeneration?: number,
  ): Promise<GitHubCloudOperation>;
  /**
   * Advances `generation` only when consent is not DISCONNECTED and no
   * unexpired install nonce is pending (that flow is preserved instead).
   */
  beginVerification(
    userId: number,
    now: Date,
  ): Promise<GitHubCloudVerificationStart>;
  /**
   * Throws `github-cloud-operation-superseded` when the fence fails, and
   * `github-cloud-needs-reauth` when a `sync` operation's evidence names
   * another GitHub identity than the stored one; neither writes anything.
   */
  publishEvidence(
    operation: GitHubCloudOperation,
    evidence: GitHubCloudEvidence,
    now: Date,
  ): Promise<void>;
  isCurrent(operation: GitHubCloudOperation): Promise<boolean>;
  /** False when the response is stale for its operation, target or owner. */
  recordAdoption(
    operation: GitHubCloudOperation,
    target: { readonly installationId: string; readonly ownerId: string },
    outcome: GitHubCloudAdoptionOutcome,
    now: Date,
  ): Promise<boolean>;
  /** Throws `github-cloud-operation-superseded` when the fence fails. */
  savePendingInstall(
    operation: GitHubCloudOperation,
    pending: { readonly nonceHash: string; readonly expiresAt: Date },
  ): Promise<void>;
  /**
   * Atomically consumes the pending install nonce issued for `generation`
   * and starts a new operation; null when not (or no longer) claimable.
   */
  claimPendingInstall(input: {
    readonly userId: number;
    readonly generation: number;
    readonly nonceHash: string;
    readonly now: Date;
  }): Promise<GitHubCloudOperation | null>;
  /**
   * Without a fence: upserts even an absent row. With one: only while the
   * row is still at that generation. Returns whether the write applied.
   */
  disconnect(
    userId: number,
    fence?: { readonly generation: number },
  ): Promise<boolean>;
  /**
   * Durable NEEDS_REAUTH for the fenced generation; also advances
   * `generation`, superseding every operation that captured it.
   */
  markNeedsReauth(input: GitHubCloudNeedsReauthInput): Promise<boolean>;
  observeRefreshRejection(input: {
    readonly userId: number;
    readonly credentialVersion: string;
    readonly now: Date;
    readonly confirmAfterMs: number;
  }): Promise<GitHubCloudRefreshObservation>;
  clearRefreshRejection(userId: number): Promise<void>;
}

type Client = RootPrismaClient | Prisma.TransactionClient;

const DISCONNECTED_STATE = {
  status: 'DISCONNECTED',
  verifiedGeneration: null,
  pendingInstallNonceHash: null,
  pendingInstallExpiresAt: null,
  reauthReason: null,
  refreshRejectedCredentialVersion: null,
  refreshRejectedAt: null,
} as const;

const NO_REFRESH_REJECTION = {
  refreshRejectedCredentialVersion: null,
  refreshRejectedAt: null,
} as const;

const CONSENTED = { not: 'DISCONNECTED' } as const;

function superseded(): GitHubCloudConnectionError {
  return new GitHubCloudConnectionError('github-cloud-operation-superseded');
}

function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    Reflect.get(error, 'code') === 'P2002'
  );
}

/**
 * Upsert by the unique user id. Prisma runs this as one native
 * `INSERT ... ON CONFLICT DO UPDATE`; should it ever fall back to
 * find-then-create, a concurrent insert surfaces as a unique violation and
 * the retry takes the update path.
 */
async function upsertConnection(
  client: Client,
  userId: number,
  create: Prisma.GitHubUserConnectionUncheckedCreateInput,
  update: Prisma.GitHubUserConnectionUpdateInput,
): Promise<{ id: number; generation: number }> {
  const run = (): Promise<{ id: number; generation: number }> =>
    client.gitHubUserConnection.upsert({
      where: { userId },
      create,
      update,
      select: { id: true, generation: true },
    });
  try {
    return await run();
  } catch (error) {
    if (!isUniqueViolation(error)) throw error;
    return run();
  }
}

/**
 * Disconnect/unlink: advance the fence, drop consent, the verified evidence
 * generation, any pending install and any refresh-rejection observation.
 * Upserts even an absent row, so it also fences a Connect that started
 * earlier but has not found a token yet. Accepts a transaction client so an
 * account-unlink transaction can include it.
 */
export async function writeGitHubCloudDisconnect(
  client: Client,
  userId: number,
): Promise<void> {
  await upsertConnection(
    client,
    userId,
    { userId, status: 'DISCONNECTED', generation: 1 },
    { ...DISCONNECTED_STATE, generation: { increment: 1 } },
  );
}

function claimWhere(
  operation: GitHubCloudOperation,
): Prisma.GitHubUserConnectionWhereInput {
  const fence = {
    id: operation.connectionId,
    userId: operation.userId,
    generation: operation.generation,
  };
  return operation.kind === 'connect' ? fence : { ...fence, status: CONSENTED };
}

function targetEvidence(
  installation: GitHubUserInstallation,
  generation: number,
  now: Date,
): Omit<
  Prisma.GitHubUserInstallationTargetUncheckedCreateInput,
  'connectionId' | 'installationId'
> {
  return {
    accountId: installation.accountId,
    accountLogin: installation.accountLogin,
    accountType: installation.accountType === 'User' ? 'USER' : 'ORGANIZATION',
    repositorySelection:
      installation.repositorySelection === 'all' ? 'ALL' : 'SELECTED',
    status: installation.suspended ? 'SUSPENDED' : 'ACTIVE',
    permissionsApproved: installation.permissionsApproved,
    verifiedAt: now,
    verificationGeneration: generation,
  };
}

async function writeTargets(
  tx: Prisma.TransactionClient,
  operation: GitHubCloudOperation,
  evidence: GitHubCloudEvidence,
  now: Date,
): Promise<void> {
  const { connectionId, generation } = operation;
  const owners = new Map(
    (
      await tx.gitHubUserInstallationTarget.findMany({
        where: { connectionId },
        select: { installationId: true, accountId: true },
      })
    ).map((row) => [row.installationId, row.accountId]),
  );
  for (const installation of evidence.installations) {
    const fields = targetEvidence(installation, generation, now);
    const previousOwner = owners.get(installation.id);
    await tx.gitHubUserInstallationTarget.upsert({
      where: {
        connectionId_installationId: {
          connectionId,
          installationId: installation.id,
        },
      },
      create: { connectionId, installationId: installation.id, ...fields },
      // Adoption must be re-proven for this generation; a historical source
      // id stays for audit unless the installation's owner changed.
      update: {
        ...fields,
        adoptedAt: null,
        adoptErrorCode: null,
        ...(previousOwner !== undefined &&
        previousOwner !== installation.accountId
          ? { coreProjectSourceId: null }
          : {}),
      },
    });
  }
  // Only a complete list reaches here, so an unseen installation is removed.
  await tx.gitHubUserInstallationTarget.updateMany({
    where: {
      connectionId,
      installationId: {
        notIn: evidence.installations.map((installation) => installation.id),
      },
    },
    data: {
      status: 'REMOVED',
      verifiedAt: now,
      verificationGeneration: generation,
      adoptedAt: null,
      adoptErrorCode: null,
    },
  });
}

function adoptionData(
  outcome: GitHubCloudAdoptionOutcome,
  now: Date,
): Prisma.GitHubUserInstallationTargetUpdateManyMutationInput {
  switch (outcome.kind) {
    case 'adopted':
      return {
        coreProjectSourceId: outcome.projectSourceId,
        adoptedAt: now,
        adoptErrorCode: null,
      };
    case 'transient':
      return { adoptedAt: null, adoptErrorCode: outcome.errorCode };
    case 'unavailable':
      return {
        coreProjectSourceId: null,
        adoptedAt: null,
        adoptErrorCode: outcome.errorCode,
      };
  }
}

const CONNECTION_FIELDS = {
  id: true,
  userId: true,
  status: true,
  githubAccountId: true,
  githubLogin: true,
  verifiedAt: true,
  reauthReason: true,
  generation: true,
  verifiedGeneration: true,
  pendingInstallNonceHash: true,
  pendingInstallExpiresAt: true,
  refreshRejectedCredentialVersion: true,
  refreshRejectedAt: true,
} as const;

const TARGET_FIELDS = {
  externalId: true,
  installationId: true,
  accountId: true,
  accountLogin: true,
  accountType: true,
  repositorySelection: true,
  status: true,
  permissionsApproved: true,
  verifiedAt: true,
  verificationGeneration: true,
  coreProjectSourceId: true,
  adoptedAt: true,
  adoptErrorCode: true,
} as const;

function syncOperation(
  userId: number,
  row: { id: number; generation: number },
): GitHubCloudOperation {
  return {
    userId,
    connectionId: row.id,
    generation: row.generation,
    kind: 'sync',
  };
}

async function read(
  db: RootPrismaClient,
  userId: number,
): Promise<GitHubCloudConnectionSnapshot | null> {
  const row = await db.gitHubUserConnection.findUnique({
    where: { userId },
    select: {
      ...CONNECTION_FIELDS,
      targets: {
        select: TARGET_FIELDS,
        // Creation order; display order is the projection's job, so it does
        // not depend on database collation.
        orderBy: { id: 'asc' },
      },
    },
  });
  if (row === null) return null;
  const { targets, ...connection } = row;
  return { connection, targets };
}

async function beginVerification(
  db: RootPrismaClient,
  userId: number,
  now: Date,
): Promise<GitHubCloudVerificationStart> {
  return db.$transaction(async (tx) => {
    const claim = await tx.gitHubUserConnection.updateMany({
      where: {
        userId,
        status: CONSENTED,
        OR: [
          { pendingInstallNonceHash: null },
          { pendingInstallExpiresAt: null },
          { pendingInstallExpiresAt: { lte: now } },
        ],
      },
      data: {
        generation: { increment: 1 },
        pendingInstallNonceHash: null,
        pendingInstallExpiresAt: null,
      },
    });
    const row = await tx.gitHubUserConnection.findUnique({
      where: { userId },
      select: { id: true, generation: true, status: true },
    });
    if (claim.count === 1 && row !== null) {
      return { outcome: 'started', operation: syncOperation(userId, row) };
    }
    return row === null || row.status === 'DISCONNECTED'
      ? { outcome: 'disconnected' }
      : { outcome: 'install-pending' };
  });
}

async function publishEvidence(
  db: RootPrismaClient,
  operation: GitHubCloudOperation,
  evidence: GitHubCloudEvidence,
  now: Date,
): Promise<void> {
  await db.$transaction(async (tx) => {
    // The fence: first write, row lock held until commit.
    const claim = await tx.gitHubUserConnection.updateMany({
      where: claimWhere(operation),
      data: { verifiedAt: now },
    });
    if (claim.count !== 1) throw superseded();
    const current = await tx.gitHubUserConnection.findUniqueOrThrow({
      where: { id: operation.connectionId },
      select: { githubAccountId: true },
    });
    if (
      current.githubAccountId !== null &&
      current.githubAccountId !== evidence.identity.id
    ) {
      // Only an explicit Connect/reauth may switch identity. Throwing here
      // rolls back the claim, so a sync or callback writes nothing.
      if (operation.kind !== 'connect') {
        throw new GitHubCloudConnectionError('github-cloud-needs-reauth');
      }
      // Retire every target, readiness and source/error association of the
      // old identity before publishing the new one.
      await tx.gitHubUserInstallationTarget.deleteMany({
        where: { connectionId: operation.connectionId },
      });
    }
    await writeTargets(tx, operation, evidence, now);
    await tx.gitHubUserConnection.update({
      where: { id: operation.connectionId },
      data: {
        status: 'ACTIVE',
        githubAccountId: evidence.identity.id,
        githubLogin: evidence.identity.login,
        verifiedGeneration: operation.generation,
        permissionsVersion: GITHUB_APP_PERMISSION_CONTRACT.version,
        reauthReason: null,
        ...NO_REFRESH_REJECTION,
      },
    });
  });
}

async function recordAdoption(
  db: RootPrismaClient,
  operation: GitHubCloudOperation,
  target: { readonly installationId: string; readonly ownerId: string },
  outcome: GitHubCloudAdoptionOutcome,
  now: Date,
): Promise<boolean> {
  return db.$transaction(async (tx) => {
    const claim = await tx.gitHubUserConnection.updateMany({
      where: {
        id: operation.connectionId,
        userId: operation.userId,
        generation: operation.generation,
        verifiedGeneration: operation.generation,
        status: CONSENTED,
      },
      data: { updatedAt: now },
    });
    if (claim.count !== 1) return false;
    const where = {
      connectionId: operation.connectionId,
      installationId: target.installationId,
      accountId: target.ownerId,
      verificationGeneration: operation.generation,
      status: 'ACTIVE',
      permissionsApproved: true,
    } satisfies Prisma.GitHubUserInstallationTargetWhereInput;
    // A late transient answer (from the gate or the verify writer) never
    // undoes an adoption already recorded for this generation. The claim's
    // connection row lock serializes the two writers.
    if (outcome.kind === 'transient') {
      const adopted = await tx.gitHubUserInstallationTarget.count({
        where: { ...where, adoptedAt: { not: null }, adoptErrorCode: null },
      });
      if (adopted === 1) return true;
    }
    const written = await tx.gitHubUserInstallationTarget.updateMany({
      where,
      data: adoptionData(outcome, now),
    });
    return written.count === 1;
  });
}

async function claimPendingInstall(
  db: RootPrismaClient,
  input: {
    readonly userId: number;
    readonly generation: number;
    readonly nonceHash: string;
    readonly now: Date;
  },
): Promise<GitHubCloudOperation | null> {
  return db.$transaction(async (tx) => {
    const claim = await tx.gitHubUserConnection.updateMany({
      where: {
        userId: input.userId,
        generation: input.generation,
        status: CONSENTED,
        pendingInstallNonceHash: input.nonceHash,
        pendingInstallExpiresAt: { gt: input.now },
      },
      data: {
        pendingInstallNonceHash: null,
        pendingInstallExpiresAt: null,
        generation: { increment: 1 },
      },
    });
    if (claim.count !== 1) return null;
    const row = await tx.gitHubUserConnection.findUniqueOrThrow({
      where: { userId: input.userId },
      select: { id: true, generation: true },
    });
    return syncOperation(input.userId, row);
  });
}

async function observeRefreshRejection(
  db: RootPrismaClient,
  input: {
    readonly userId: number;
    readonly credentialVersion: string;
    readonly now: Date;
    readonly confirmAfterMs: number;
  },
): Promise<GitHubCloudRefreshObservation> {
  return db.$transaction(async (tx) => {
    const row = await tx.gitHubUserConnection.findUnique({
      where: { userId: input.userId },
      select: {
        refreshRejectedCredentialVersion: true,
        refreshRejectedAt: true,
      },
    });
    if (row === null) return 'waiting';
    if (row.refreshRejectedCredentialVersion === input.credentialVersion) {
      return row.refreshRejectedAt !== null &&
        input.now.getTime() - row.refreshRejectedAt.getTime() >=
          input.confirmAfterMs
        ? 'confirmed'
        : 'waiting';
    }
    // First sighting of this version: replace any other observation, but
    // only if nobody recorded one in between.
    const recorded = await tx.gitHubUserConnection.updateMany({
      where: {
        userId: input.userId,
        refreshRejectedCredentialVersion: row.refreshRejectedCredentialVersion,
      },
      data: {
        refreshRejectedCredentialVersion: input.credentialVersion,
        refreshRejectedAt: input.now,
      },
    });
    return recorded.count === 1 ? 'recorded' : 'waiting';
  });
}

/** The Prisma-backed store. Pass a client to target another database. */
export function createGitHubCloudConnectionStore(
  db: RootPrismaClient = prisma,
): GitHubCloudConnectionStore {
  return {
    read: (userId) => read(db, userId),
    async beginConnect(userId, continuationGeneration) {
      if (continuationGeneration !== undefined) {
        return db.$transaction(async (tx) => {
          // Claim and advance under the same row lock. A Disconnect that
          // commits first invalidates the predicate; one that commits later
          // supersedes this operation's evidence publication as usual.
          const claim = await tx.gitHubUserConnection.updateMany({
            where: { userId, generation: continuationGeneration },
            data: {
              generation: { increment: 1 },
              pendingInstallNonceHash: null,
              pendingInstallExpiresAt: null,
            },
          });
          if (claim.count !== 1) throw superseded();
          const row = await tx.gitHubUserConnection.findUniqueOrThrow({
            where: { userId },
            select: { id: true, generation: true },
          });
          return {
            userId,
            connectionId: row.id,
            generation: row.generation,
            kind: 'connect',
          };
        });
      }
      const row = await upsertConnection(
        db,
        userId,
        { userId, generation: 1 },
        {
          generation: { increment: 1 },
          pendingInstallNonceHash: null,
          pendingInstallExpiresAt: null,
        },
      );
      return {
        userId,
        connectionId: row.id,
        generation: row.generation,
        kind: 'connect',
      };
    },
    beginVerification: (userId, now) => beginVerification(db, userId, now),
    publishEvidence: (operation, evidence, now) =>
      publishEvidence(db, operation, evidence, now),
    async isCurrent(operation) {
      const row = await db.gitHubUserConnection.findFirst({
        where: {
          id: operation.connectionId,
          userId: operation.userId,
          generation: operation.generation,
          status: CONSENTED,
        },
        select: { id: true },
      });
      return row !== null;
    },
    recordAdoption: (operation, target, outcome, now) =>
      recordAdoption(db, operation, target, outcome, now),
    async savePendingInstall(operation, pending) {
      const saved = await db.gitHubUserConnection.updateMany({
        where: {
          id: operation.connectionId,
          userId: operation.userId,
          generation: operation.generation,
          status: CONSENTED,
        },
        data: {
          pendingInstallNonceHash: pending.nonceHash,
          pendingInstallExpiresAt: pending.expiresAt,
        },
      });
      if (saved.count !== 1) throw superseded();
    },
    claimPendingInstall: (input) => claimPendingInstall(db, input),
    async disconnect(userId, fence) {
      if (fence === undefined) {
        await writeGitHubCloudDisconnect(db, userId);
        return true;
      }
      const written = await db.gitHubUserConnection.updateMany({
        where: { userId, generation: fence.generation },
        data: { ...DISCONNECTED_STATE, generation: { increment: 1 } },
      });
      return written.count === 1;
    },
    async markNeedsReauth(input) {
      const written = await db.gitHubUserConnection.updateMany({
        where: {
          userId: input.userId,
          generation: input.generation,
          status: CONSENTED,
          ...(input.githubAccountId === undefined
            ? {}
            : { githubAccountId: input.githubAccountId }),
          ...(input.refreshRejectedCredentialVersion === undefined
            ? {}
            : {
                refreshRejectedCredentialVersion:
                  input.refreshRejectedCredentialVersion,
              }),
        },
        // Advancing the fence in the same guarded write means no operation
        // that captured this generation (a sync, callback or Core adoption
        // with pre-401 evidence) can publish ACTIVE over it afterwards.
        data: {
          status: 'NEEDS_REAUTH',
          reauthReason: input.reason,
          generation: { increment: 1 },
          ...NO_REFRESH_REJECTION,
        },
      });
      return written.count === 1;
    },
    observeRefreshRejection: (input) => observeRefreshRejection(db, input),
    async clearRefreshRejection(userId) {
      await db.gitHubUserConnection.updateMany({
        where: { userId, refreshRejectedCredentialVersion: { not: null } },
        data: NO_REFRESH_REJECTION,
      });
    },
  };
}
