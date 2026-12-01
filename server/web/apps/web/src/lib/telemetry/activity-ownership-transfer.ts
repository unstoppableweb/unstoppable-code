// ---------------------------------------------------------------------------
// Activity ownership transfer (CAN-3418, CAN-3517).
//
// Uploaded telemetry keeps the owner it was first written with:
// `assertOwnerScopeUnchanged` in `telemetry-service.ts` rejects every re-sync
// that names another owner, and this module does not relax that guard. It is
// the one separate, explicit path that changes the owner of rows that already
// exist, and it is reachable only through a conversion the server can see:
//
// - Move: the member who uploaded a checkout's activity as Personal converted
//   that checkout into an organization project (a READY instance of the
//   project, claimed by the same member, bound to the same local workspace
//   id). The telemetry `Workspace` they uploaded under that id, and everything
//   beneath it, becomes owned by the project's organization.
// - Return: the same member moves the project back to Personal; exactly the
//   rows the move changed, as far as the organization still owns them, return
//   to the member. Activity the organization gained later stays with it.
// - Repair (CAN-3517): before CAN-3515 the sidebar selection chose where
//   activity was uploaded. The move above also takes a bound (not only a
//   converted) checkout's private rows, and a Personal checkout's rows filed
//   in an organization return to the member through
//   `returnMisfiledActivityToPersonal`, which the server verifies against the
//   member's own instances. Both are recorded, and
//   `reverseActivityOwnershipTransfer` undoes any recorded transfer.
//
// - Fallback id (CAN-3601): when a legacy organization row already held the
//   checkout's bare id, the desktop uploaded the member's Personal rows under
//   the private fallback id (`telemetryPrivateOwnerConflictClientLocalId`).
//   The move and the return take the member's rows under both ids, bare id
//   first, and leave the legacy row alone.
//
// Each move is one row in `activity_ownership_transfers` per telemetry
// workspace, with every row it changed in `activity_ownership_transfer_rows`;
// the return stamps `reversedAt` on it. Both are idempotent: a replay changes
// nothing.
//
// Bodies: turn and plan bodies are sealed server-side (AES-256-GCM, keys held
// by this server). Since CAN-2622 the AAD is the row's immutable `externalId`
// alone, so a body written since then decrypts under any owner. Rows written
// before that bind the owner into the AAD; before their owner changes, the
// move re-encrypts them (hot and archived) under the immutable AAD, exactly as
// `scripts/transcript-aad-recovery.ts` does for guest merges. Every body that
// would move is examined before anything is written, and one that cannot be
// decrypted refuses the move. Afterwards the bodies decrypt under the
// organization and, after a return, under the member again, so the return has
// nothing to re-key.
// ---------------------------------------------------------------------------

import { createHash } from 'node:crypto';
import {
  ORG_PROJECT_ACTIVITY_KINDS,
  type OrgProjectActivityKind,
  type OrgProjectActivityTransferCounts,
  type OrgProjectActivityTransferRequest,
  type OrgProjectActivityTransferResponse,
  type PersonalActivityReturnRequest,
  type PersonalActivityReturnResponse,
} from '@canopy/protocol/org-projects';
import {
  telemetryNamespacedClientLocalId,
  telemetryOrganizationTargetKey,
  telemetryPrivateOwnerConflictClientLocalId,
} from '@canopy/protocol/telemetry';
import {
  canPublishSharedResource,
  type CurrentCanopyApiUser,
} from '@/lib/canopy-api-auth';
import { parsePrUrl } from '@/lib/github/app-client';
import { prisma } from '@/lib/prisma';
import { isUuid } from '@/lib/uuid';
import {
  TrackedWorkspaceServiceError,
  trackedWorkspaceNotFound,
  type TrackedWorkspaceErrorCode,
} from '@/lib/tracked-workspaces/errors';
import {
  isOpaqueLocalWorkspaceId,
  LOCAL_WORKSPACE_ID_ERROR,
} from '@/lib/tracked-workspaces/local-workspace-id';
import { releasedLocalWorkspaceId } from '@/lib/tracked-workspaces/local-checkout-binding';
import { resolveTrackedWorkspaceAccess } from '@/lib/tracked-workspaces/tracked-workspace-authorizer';
import { findOtherOrganizationProjectForRepository } from '@/lib/tracked-workspaces/tracked-workspace-mutations';
import { Prisma } from '../../../generated/client';
import {
  buildLegacyTelemetryAad,
  buildTelemetryAad,
  decryptSecret,
  encryptSecret,
  type TelemetryEnv,
} from './secret-encryption';
import {
  readTranscriptArchiveObject,
  type TranscriptArchiveRecord,
} from './transcript-archive-storage';

export interface ActivityTransferDeps {
  env: TelemetryEnv;
  readArchive(objectKey: string): Promise<TranscriptArchiveRecord[]>;
}

const DEFAULT_DEPS: ActivityTransferDeps = {
  env: process.env,
  readArchive: readTranscriptArchiveObject,
};

/** Rows re-keyed per read; bodies are at most a few MiB each. */
const REKEY_BATCH = 50;
/** Ids per load of one archive object's rows; one object can hold many. */
const ARCHIVE_ID_CHUNK = 1000;
/** Passes before a still-changing workspace is reported as a conflict. */
const MAX_REKEY_PASSES = 5;
const TRANSACTION_OPTIONS = { maxWait: 5_000, timeout: 30_000 } as const;

function refuse(
  status: number,
  message: string,
  code: TrackedWorkspaceErrorCode,
): never {
  throw new TrackedWorkspaceServiceError(status, message, code);
}

function assertLocalWorkspaceId(localWorkspaceId: unknown): string {
  if (!isOpaqueLocalWorkspaceId(localWorkspaceId)) {
    refuse(400, LOCAL_WORKSPACE_ID_ERROR, 'invalid_request');
  }
  return localWorkspaceId;
}

function assertRequest(request: OrgProjectActivityTransferRequest): string {
  return assertLocalWorkspaceId(request.localWorkspaceId);
}

function isActivityKind(value: unknown): value is OrgProjectActivityKind {
  return ORG_PROJECT_ACTIVITY_KINDS.some((kind) => kind === value);
}

/** The kinds a repair move must not carry (CAN-3517); empty for conversions. */
function withheldKindsOf(
  request: OrgProjectActivityTransferRequest,
): ReadonlySet<OrgProjectActivityKind> {
  const kinds = request.withheldKinds ?? [];
  if (!Array.isArray(kinds) || !kinds.every(isActivityKind)) {
    refuse(400, 'withheldKinds is not a list of kinds', 'invalid_request');
  }
  return new Set(kinds);
}

// ===========================================================================
// Authorization.
// ===========================================================================

interface MovePlan {
  kind: 'move';
  workspaceId: number;
  trackedWorkspaceId: number;
  organizationId: number;
}

interface StoredTransfer {
  externalId: string;
  worktreeCount: number;
  turnCount: number;
  planCount: number;
  pullRequestCount: number;
  skippedPullRequestCount: number;
  pipelineRunCount: number;
  rekeyedBodyCount: number;
}

type WorkspaceMove =
  | MovePlan
  | { kind: 'already-moved'; workspaceId: number; transfer: StoredTransfer };

/**
 * What a move does to each of the member's telemetry workspaces for the
 * checkout, bare id first; empty when the member uploaded none.
 */
type MoveDecision = WorkspaceMove[];

const TRANSFER_SELECT = {
  externalId: true,
  worktreeCount: true,
  turnCount: true,
  planCount: true,
  pullRequestCount: true,
  skippedPullRequestCount: true,
  pipelineRunCount: true,
  rekeyedBodyCount: true,
} as const;

function countsOf(transfer: StoredTransfer): OrgProjectActivityTransferCounts {
  return {
    worktrees: transfer.worktreeCount,
    turns: transfer.turnCount,
    plans: transfer.planCount,
    pullRequests: transfer.pullRequestCount,
    skippedPullRequests: transfer.skippedPullRequestCount,
    pipelineRuns: transfer.pipelineRunCount,
    rekeyedBodies: transfer.rekeyedBodyCount,
  };
}

/**
 * Every condition a move needs, re-derived from live state. Missing and
 * inaccessible projects answer the same 404 an id probe would get.
 */
async function decideMove(
  tx: Prisma.TransactionClient,
  actor: CurrentCanopyApiUser,
  projectExternalId: string,
  localWorkspaceId: string,
): Promise<MoveDecision> {
  // The same role gate an organization-scope upload of this activity passes.
  if (!canPublishSharedResource(actor)) {
    refuse(
      403,
      'You do not have permission to share activity with an organization',
      'forbidden',
    );
  }
  // Current membership plus an effective use grant on an ACTIVE project.
  const access = await resolveTrackedWorkspaceAccess(
    actor,
    projectExternalId.toLowerCase(),
    'USE',
    tx,
  );
  if (
    !access.ok ||
    access.workspace.ownerType !== 'ORGANIZATION' ||
    access.workspace.ownerOrganizationId === null ||
    access.workspace.state !== 'ACTIVE' ||
    !access.capabilities.use ||
    access.membership === null
  ) {
    throw trackedWorkspaceNotFound();
  }
  // The conversion is real: this member's own READY instance of the project
  // is bound to this very checkout.
  const instance = await tx.workspaceInstance.findFirst({
    where: {
      trackedWorkspaceId: access.workspace.id,
      actorUserId: actor.id,
      localWorkspaceId,
      state: 'READY',
    },
    select: { id: true },
  });
  if (instance === null) {
    refuse(
      409,
      'This checkout is not set up as the organization project',
      'not_converted',
    );
  }
  const workspaces = await findCheckoutWorkspaces(
    tx,
    actor.id,
    localWorkspaceId,
  );
  const active = await tx.activityOwnershipTransfer.findMany({
    where: {
      activeWorkspaceId: { in: workspaces.map((workspace) => workspace.id) },
    },
    select: {
      ...TRANSFER_SELECT,
      activeWorkspaceId: true,
      trackedWorkspaceId: true,
      toOrganizationId: true,
      fromUserId: true,
    },
  });
  const activeFor = (workspaceId: number) =>
    active.find((transfer) => transfer.activeWorkspaceId === workspaceId);
  // The member's Personal rows and the rows a move holds take part. A row
  // that is neither, such as the legacy organization row that made the
  // desktop switch to the fallback id, is left alone; when it is the only
  // row, it answers the refusal it always did.
  const taking = workspaces.filter(
    (workspace) =>
      (workspace.ownerType === 'USER' && workspace.ownerUserId === actor.id) ||
      activeFor(workspace.id) !== undefined,
  );
  const decision: MoveDecision = [];
  for (const workspace of taking.length > 0 ? taking : workspaces.slice(0, 1)) {
    const transfer = activeFor(workspace.id);
    if (transfer !== undefined) {
      if (
        transfer.trackedWorkspaceId === access.workspace.id &&
        transfer.toOrganizationId === access.workspace.ownerOrganizationId &&
        transfer.fromUserId === actor.id
      ) {
        decision.push({
          kind: 'already-moved',
          workspaceId: workspace.id,
          transfer,
        });
        continue;
      }
      refuse(409, 'This activity was already moved elsewhere', 'conflict');
    }
    // Only the member's own Personal rows move. Anything else keeps the
    // owner-scope lock.
    if (workspace.ownerType !== 'USER' || workspace.ownerUserId !== actor.id) {
      refuse(409, 'Only Personal activity can move', 'not_personal');
    }
    // Activity already bound to a source project may only follow that project.
    if (
      workspace.trackedBinding !== null &&
      workspace.trackedBinding.trackedWorkspaceId !== access.workspace.id
    ) {
      refuse(
        409,
        'This activity is bound to another project',
        'source_project_conflict',
      );
    }
    decision.push({
      kind: 'move',
      workspaceId: workspace.id,
      trackedWorkspaceId: access.workspace.id,
      organizationId: access.workspace.ownerOrganizationId,
    });
  }
  return decision;
}

/**
 * The member's telemetry workspaces for a checkout, bare id first. Personal
 * rows normally live on the bare local id; when a legacy organization row
 * already held it, the desktop uploaded them under the private fallback id
 * instead (CAN-3601). Both can be Personal: a legacy row returned to the
 * member (CAN-3517) after the fallback was in use.
 */
async function findCheckoutWorkspaces(
  client: Prisma.TransactionClient,
  memberId: number,
  localWorkspaceId: string,
): Promise<
  Array<{
    id: number;
    ownerType: string;
    ownerUserId: number | null;
    trackedBinding: { trackedWorkspaceId: number } | null;
  }>
> {
  const clientLocalIds = [
    localWorkspaceId,
    telemetryPrivateOwnerConflictClientLocalId(localWorkspaceId),
  ];
  const rows = await client.workspace.findMany({
    where: { createdByUserId: memberId, clientLocalId: { in: clientLocalIds } },
    select: {
      id: true,
      clientLocalId: true,
      ownerType: true,
      ownerUserId: true,
      trackedBinding: { select: { trackedWorkspaceId: true } },
    },
  });
  return rows.sort(
    (a, b) =>
      clientLocalIds.indexOf(a.clientLocalId) -
      clientLocalIds.indexOf(b.clientLocalId),
  );
}

/**
 * The answer for a checkout's moves, bare id first: the first transfer
 * names the move, and the counts add up every transfer.
 */
function moveAnswer(
  outcome: 'moved' | 'already-moved',
  transfers: readonly StoredTransfer[],
): OrgProjectActivityTransferResponse {
  const [first] = transfers;
  if (first === undefined) {
    return { outcome: 'nothing-to-move', transferId: null, counts: null };
  }
  return {
    outcome,
    transferId: first.externalId,
    counts: sumCounts(transfers),
  };
}

function plansOf(decision: MoveDecision): MovePlan[] {
  return decision.filter((entry): entry is MovePlan => entry.kind === 'move');
}

/**
 * Everything under the workspace must be the member's own Personal activity.
 * Ingest keeps a workspace's rows under one owner, so this only refuses
 * anomalies: a move takes the whole workspace or nothing, and never examines
 * or re-seals another owner's body.
 */
async function assertUniformlyPersonal(
  tx: Prisma.TransactionClient,
  plan: MovePlan,
  memberId: number,
): Promise<void> {
  const foreign = {
    OR: [
      { ownerType: { not: 'USER' as const } },
      { ownerUserId: { not: memberId } },
      { ownerUserId: null },
      { createdByUserId: { not: memberId } },
    ],
  };
  const inWorkspace = { worktree: { workspaceId: plan.workspaceId } };
  const counts = await Promise.all([
    tx.worktree.count({ where: { workspaceId: plan.workspaceId, ...foreign } }),
    tx.transcriptTurn.count({ where: { ...inWorkspace, ...foreign } }),
    tx.plan.count({ where: { ...inWorkspace, ...foreign } }),
    tx.worktreePullRequest.count({ where: { ...inWorkspace, ...foreign } }),
    tx.pipelineRun.count({ where: { ...inWorkspace, ...foreign } }),
  ]);
  if (counts.some((count) => count > 0)) {
    refuse(409, 'Only Personal activity can move', 'not_personal');
  }
}

/**
 * Definition repositories are allowed. A parsed GitHub repository outside the
 * definition is allowed unless another organization's non-deleted,
 * organization-visible project holds it (including archived projects and
 * non-member organizations). Malformed URLs and repository-less CODE projects
 * still refuse the entire move; lookup failures propagate without any writes.
 */
async function assertRepositoryMatches(
  tx: Prisma.TransactionClient,
  plan: MovePlan,
  fromUserId: number,
): Promise<void> {
  const project = await tx.trackedWorkspace.findUniqueOrThrow({
    where: { id: plan.trackedWorkspaceId },
    select: { kind: true },
  });
  const repositories = await tx.trackedWorkspaceRepository.findMany({
    where: { trackedWorkspaceId: plan.trackedWorkspaceId },
    select: { host: true, ownerLogin: true, repoName: true },
  });
  // A Cowork project (an org Cowork workspace or default Chats, CAN-3517) has
  // no repository, so its activity moves only while it holds no pull request.
  if (project.kind === 'COWORK' && repositories.length === 0) {
    const pullRequests = await tx.worktreePullRequest.count({
      where: {
        worktree: { workspaceId: plan.workspaceId },
        ownerType: 'USER',
        ownerUserId: fromUserId,
      },
    });
    if (pullRequests > 0) {
      refuse(
        409,
        "The project's repository does not match this activity",
        'repository_mismatch',
      );
    }
    return;
  }
  const allowed = new Set(
    repositories
      .filter((repository) => repository.host.toLowerCase() === 'github.com')
      .map(
        (repository) =>
          `${repository.ownerLogin.toLowerCase()}/${repository.repoName.toLowerCase()}`,
      ),
  );
  if (repositories.length === 0) {
    refuse(
      409,
      "The project's repository does not match this activity",
      'repository_mismatch',
    );
  }
  const pullRequests = await tx.worktreePullRequest.findMany({
    where: {
      worktree: { workspaceId: plan.workspaceId },
      ownerType: 'USER',
      ownerUserId: fromUserId,
    },
    select: { prUrl: true },
    distinct: ['prUrl'],
  });
  const checked = new Set<string>();
  for (const { prUrl } of pullRequests) {
    const parsed = parsePrUrl(prUrl);
    // Encoded coordinates must not bypass either repository ownership check.
    if (
      parsed === null ||
      parsed.owner.includes('%') ||
      parsed.repo.includes('%')
    ) {
      refuse(
        409,
        "The project's repository does not match this activity",
        'repository_mismatch',
      );
    }
    // parsePrUrl accepts only GitHub's public host (and its www alias).
    const repository = {
      host: 'github.com',
      ownerLogin: parsed.owner.toLowerCase(),
      repoName: parsed.repo.toLowerCase(),
    };
    const identity = `${repository.host}/${repository.ownerLogin}/${repository.repoName}`;
    if (
      allowed.has(`${repository.ownerLogin}/${repository.repoName}`) ||
      checked.has(identity)
    )
      continue;
    checked.add(identity);
    if (
      await findOtherOrganizationProjectForRepository(
        tx,
        plan.organizationId,
        repository,
      )
    ) {
      refuse(
        409,
        "The project's repository does not match this activity",
        'repository_mismatch',
      );
    }
  }
}

/**
 * An organization that enforces member data sharing and turns a data kind
 * off must not receive that kind through a move either. Nor may a repair
 * carry a kind the member does not share with the organization (CAN-3517).
 */
async function assertOrganizationPolicyAllows(
  tx: Prisma.TransactionClient,
  plan: MovePlan,
  withheld: ReadonlySet<OrgProjectActivityKind>,
): Promise<void> {
  const organization = await tx.organization.findUnique({
    where: { id: plan.organizationId },
    select: {
      config: {
        select: {
          enforceMemberDataSharing: true,
          enforceSyncMetadata: true,
          enforceSyncTranscripts: true,
          enforceSyncPlans: true,
          enforceSyncSummaries: true,
        },
      },
    },
  });
  const config = organization?.config;
  const enforced = config?.enforceMemberDataSharing === true;
  if (!enforced && withheld.size === 0) return;
  const inWorkspace = { worktree: { workspaceId: plan.workspaceId } };
  const holds: Record<OrgProjectActivityKind, () => Promise<boolean>> = {
    transcripts: async () =>
      (await tx.transcriptTurn.count({
        where: {
          ...inWorkspace,
          OR: [
            { encryptedBody: { not: null } },
            { bodyArchiveKey: { not: null } },
          ],
        },
      })) > 0,
    plans: async () => (await tx.plan.count({ where: inWorkspace })) > 0,
    summaries: async () =>
      (await tx.worktree.count({
        where: {
          workspaceId: plan.workspaceId,
          summary: { not: null },
          NOT: { summary: '' },
        },
      })) > 0 ||
      (await tx.worktreeSummary.count({ where: inWorkspace })) > 0 ||
      (await tx.transcriptTurn.count({
        where: { ...inWorkspace, summary: { not: null } },
      })) > 0,
  };
  const policyOff: Record<OrgProjectActivityKind, boolean> = {
    transcripts: enforced && config?.enforceSyncTranscripts === false,
    plans: enforced && config?.enforceSyncPlans === false,
    summaries: enforced && config?.enforceSyncSummaries === false,
  };
  let prohibited = enforced && config?.enforceSyncMetadata === false;
  let withholding = false;
  for (const kind of ORG_PROJECT_ACTIVITY_KINDS) {
    if (prohibited) break;
    if (!policyOff[kind] && !withheld.has(kind)) continue;
    if (!(await holds[kind]())) continue;
    if (policyOff[kind]) prohibited = true;
    else withholding = true;
  }
  if (prohibited) {
    refuse(
      403,
      "This organization's data sharing policy does not accept this activity",
      'scope_prohibited',
    );
  }
  if (withholding) {
    refuse(
      403,
      'You do not share some of this activity with this organization',
      'scope_prohibited',
    );
  }
}

// ===========================================================================
// Body re-keying (historical owner-bound AAD -> immutable AAD).
// ===========================================================================

interface BodyOwner {
  externalId: string;
  ownerType: string;
  ownerUserId: number | null;
  ownerOrganizationTeamId: number | null;
  ownerOrganizationId: number | null;
}

function keyVersionConfigured(keyVersion: string, env: TelemetryEnv): boolean {
  const trimmed = keyVersion.trim();
  const version = Number(
    trimmed.startsWith('v') || trimmed.startsWith('V')
      ? trimmed.slice(1)
      : trimmed,
  );
  return (
    Number.isInteger(version) &&
    version >= 1 &&
    (env[`SECRET_ENCRYPTION_KEY_V${version}`]?.trim() ?? '') !== ''
  );
}

function refuseUnreadableBody(): never {
  refuse(
    422,
    'Some of this activity cannot be read, so it cannot move',
    'body_unreadable',
  );
}

/**
 * `null` when the envelope already opens under the immutable AAD; otherwise
 * the plaintext of a historical owner-bound envelope, to be re-sealed. A body
 * that opens under neither AAD, or is sealed with a key version this server
 * does not hold, refuses the move: a move must never carry a body it could
 * not examine.
 */
function historicalPlaintext(
  envelope: string,
  keyVersion: string | null,
  owner: BodyOwner,
  env: TelemetryEnv,
): string | null {
  if (keyVersion === null || !keyVersionConfigured(keyVersion, env)) {
    refuseUnreadableBody();
  }
  try {
    decryptSecret(envelope, keyVersion, buildTelemetryAad(owner), env);
    return null;
  } catch {
    // Not sealed under the immutable AAD; try the historical owner-bound one.
  }
  try {
    return decryptSecret(
      envelope,
      keyVersion,
      buildLegacyTelemetryAad(owner),
      env,
    );
  } catch {
    refuseUnreadableBody();
  }
}

interface BodyScan {
  deps: ActivityTransferDeps;
  workspaceId: number;
  memberId: number;
  /** The owner the rows move from: the member, or an organization. */
  from: OwnerTuple;
  /** `false` only examines (and counts) the bodies; `true` re-seals them. */
  write: boolean;
  /**
   * Archived rows a pass found already sealed under the immutable AAD; later
   * passes skip them, and an object's download when all its listed rows are
   * here. Nothing reseals a body under a historical AAD, so clean stays clean.
   */
  cleanRows?: Set<number>;
}

interface RekeyPass {
  /** Bodies re-sealed, or (when examining) that need it. */
  rekeyed: number;
  raced: number;
}

/**
 * Exactly the rows the owner rewrite will move: the member's own rows under
 * the workspace that `from` owns. Nothing else is examined or re-sealed.
 */
function movingRows(scan: BodyScan): {
  worktree: { workspaceId: number };
  createdByUserId: number;
  ownerType: 'USER' | 'ORGANIZATION';
  ownerUserId?: number;
  ownerOrganizationId?: number;
} {
  const base = {
    worktree: { workspaceId: scan.workspaceId },
    createdByUserId: scan.memberId,
  };
  return scan.from.type === 'USER'
    ? { ...base, ownerType: 'USER', ownerUserId: scan.from.userId }
    : {
        ...base,
        ownerType: 'ORGANIZATION',
        ownerOrganizationId: scan.from.organizationId,
      };
}

const BODY_OWNER_SELECT = {
  id: true,
  externalId: true,
  encryptedBody: true,
  keyVersion: true,
  ownerType: true,
  ownerUserId: true,
  ownerOrganizationTeamId: true,
  ownerOrganizationId: true,
} as const;

async function rekeyHotBodies(
  table: 'transcript_turns' | 'plans',
  scan: BodyScan,
): Promise<RekeyPass> {
  const result: RekeyPass = { rekeyed: 0, raced: 0 };
  // A turn found clean (or re-keyed) while hot stays clean once archived, so
  // later passes need not read its archive. Plan ids are another table's.
  const clean = table === 'transcript_turns' ? scan.cleanRows : undefined;
  let cursor = 0;
  for (;;) {
    const where = {
      ...movingRows(scan),
      encryptedBody: { not: null },
      id: { gt: cursor },
    };
    const rows =
      table === 'transcript_turns'
        ? await prisma.transcriptTurn.findMany({
            where,
            orderBy: { id: 'asc' },
            take: REKEY_BATCH,
            select: BODY_OWNER_SELECT,
          })
        : await prisma.plan.findMany({
            where,
            orderBy: { id: 'asc' },
            take: REKEY_BATCH,
            select: BODY_OWNER_SELECT,
          });
    for (const row of rows) {
      cursor = row.id;
      if (row.encryptedBody === null) continue;
      const plaintext = historicalPlaintext(
        row.encryptedBody,
        row.keyVersion,
        row,
        scan.deps.env,
      );
      if (plaintext === null) {
        clean?.add(row.id);
        continue;
      }
      if (!scan.write) {
        result.rekeyed += 1;
        continue;
      }
      const next = encryptSecret(
        plaintext,
        buildTelemetryAad(row),
        scan.deps.env,
      );
      // Compare-and-set on the envelope, and no `updated_at` bump: re-keying
      // is not an amendment and must not resurface the row in feeds or reset
      // its archive clock.
      const changed = await prisma.$executeRaw(Prisma.sql`
        UPDATE ${Prisma.raw(table)}
        SET encrypted_body = ${next.envelope}, key_version = ${next.keyVersion}
        WHERE id = ${row.id} AND encrypted_body = ${row.encryptedBody}
      `);
      if (changed === 1) {
        result.rekeyed += 1;
        clean?.add(row.id);
      } else result.raced += 1;
    }
    if (rows.length < REKEY_BATCH) return result;
  }
}

/**
 * Archived envelopes live in immutable GCS objects. A historical one is
 * re-sealed and brought back hot, clearing the pointer exactly as the
 * rehydrate path does; the database trigger then queues the old object for
 * its grace-period deletion once no row references it, and the archiver
 * archives the row again later.
 */
/**
 * The moving archived rows above `after`, as ids grouped by archive object.
 * Paged by id, so each page is a primary-key range scan; ordering by archive
 * key has no index and re-sorts every matching row on each page.
 */
async function archivedIdsByObject(
  scan: BodyScan,
  after: number,
): Promise<{ byObject: Map<string, number[]>; lastId: number }> {
  // shortcut: holds one id per archived row, so this grows with the row count
  // (about 20 MB at 1M rows); spill to a keyset per object past a few million.
  const byObject = new Map<string, number[]>();
  let lastId = after;
  for (;;) {
    const rows = await prisma.transcriptTurn.findMany({
      where: {
        ...movingRows(scan),
        encryptedBody: null,
        bodyArchiveKey: { not: null },
        id: { gt: lastId },
      },
      orderBy: { id: 'asc' },
      take: REKEY_BATCH,
      select: { id: true, bodyArchiveKey: true },
    });
    for (const row of rows) {
      lastId = row.id;
      if (row.bodyArchiveKey === null) continue;
      const ids = byObject.get(row.bodyArchiveKey);
      if (ids) ids.push(row.id);
      else byObject.set(row.bodyArchiveKey, [row.id]);
    }
    if (rows.length < REKEY_BATCH) return { byObject, lastId };
  }
}

async function rekeyArchivedBodies(scan: BodyScan): Promise<RekeyPass> {
  const result: RekeyPass = { rekeyed: 0, raced: 0 };
  // Only the current object is held. Each pass reads it again: memory over
  // bandwidth.
  // shortcut: one archive object is still read whole, so a single object
  // larger than the heap still fails; stream records if archives can grow
  // that big.
  let after = 0;
  // A row archived while a walk's objects are processed has a higher id, so
  // walk again from the last id until a walk finds nothing new.
  for (;;) {
    const walk = await archivedIdsByObject(scan, after);
    if (walk.byObject.size === 0) return result;
    after = walk.lastId;
    for (const [objectKey, ids] of walk.byObject) {
      // Only rows an earlier pass found clean are skipped; an object with any
      // unseen row (one archived after that pass listed it) is read again.
      const todo = ids.filter((id) => !scan.cleanRows?.has(id));
      if (todo.length > 0) await rekeyObject(scan, objectKey, todo, result);
    }
  }
}

/** Re-key one object's listed rows, holding only that object. */
async function rekeyObject(
  scan: BodyScan,
  objectKey: string,
  ids: number[],
  result: RekeyPass,
): Promise<void> {
  let records: Map<string, string> | null = null;
  for (let start = 0; start < ids.length; start += ARCHIVE_ID_CHUNK) {
    const chunk = ids.slice(start, start + ARCHIVE_ID_CHUNK);
    // Still this owner's, still archived in this object.
    const rows = await prisma.transcriptTurn.findMany({
      where: {
        ...movingRows(scan),
        encryptedBody: null,
        bodyArchiveKey: objectKey,
        id: { in: chunk },
      },
      orderBy: { id: 'asc' },
      select: {
        id: true,
        externalId: true,
        keyVersion: true,
        ownerType: true,
        ownerUserId: true,
        ownerOrganizationTeamId: true,
        ownerOrganizationId: true,
      },
    });
    // A listed row that no longer matches (rehydrated, re-archived) is a race:
    // another pass rescans it, hot or archived, before the owner changes.
    result.raced += chunk.length - rows.length;
    for (const row of rows) {
      if (records === null) {
        // A read failure propagates: an unexamined body must not move.
        const read = await scan.deps.readArchive(objectKey);
        records = new Map(
          read.map((record) => [record.externalId, record.encryptedBody]),
        );
      }
      const envelope = records.get(row.externalId);
      // A pointer to a record the object lacks cannot be read under any
      // owner, and the archive loader treats it as an integrity error too.
      if (envelope === undefined) refuseUnreadableBody();
      const plaintext = historicalPlaintext(
        envelope,
        row.keyVersion,
        row,
        scan.deps.env,
      );
      if (plaintext === null) {
        scan.cleanRows?.add(row.id);
        continue;
      }
      if (!scan.write) {
        result.rekeyed += 1;
        continue;
      }
      const next = encryptSecret(
        plaintext,
        buildTelemetryAad(row),
        scan.deps.env,
      );
      const changed = await prisma.$executeRaw(Prisma.sql`
        UPDATE transcript_turns
        SET encrypted_body = ${next.envelope}, key_version = ${next.keyVersion},
            body_archive_key = NULL, body_archived_at = NULL,
            body_plaintext_bytes = NULL
        WHERE id = ${row.id} AND encrypted_body IS NULL
          AND body_archive_key = ${objectKey}
      `);
      if (changed === 1) result.rekeyed += 1;
      else result.raced += 1;
    }
  }
}

async function scanBodies(scan: BodyScan): Promise<RekeyPass> {
  const passes = [
    await rekeyHotBodies('transcript_turns', scan),
    await rekeyHotBodies('plans', scan),
    await rekeyArchivedBodies(scan),
  ];
  return passes.reduce(
    (total, pass) => ({
      rekeyed: total.rekeyed + pass.rekeyed,
      raced: total.raced + pass.raced,
    }),
    { rekeyed: 0, raced: 0 },
  );
}

/**
 * Examine every scan, read-only, until a whole round sees no race: a raced
 * row's body is unexamined, and an unreadable one must refuse the move before
 * any write. Returns the bodies still to re-key; 409 if it never settles.
 */
async function examineSettled(
  scans: Array<Omit<BodyScan, 'write'>>,
): Promise<number> {
  for (let pass = 0; pass < MAX_REKEY_PASSES; pass += 1) {
    let pending = 0;
    let raced = 0;
    for (const scan of scans) {
      const result = await scanBodies({ ...scan, write: false });
      pending += result.rekeyed;
      raced += result.raced;
    }
    if (raced === 0) return pending;
  }
  refuse(409, 'This activity is changing; try again', 'conflict');
}

/**
 * Re-seal every historical owner-bound body that will move before its owner
 * changes. Every body is examined first, without writing anything, so an
 * unreadable one refuses the move with nothing changed. The re-seal keeps the
 * plaintext and the row's owner; new writes always use the immutable AAD, so
 * once a pass finds nothing left to race, nothing can reintroduce a
 * historical envelope. A row that changed under a pass (an amend, the
 * archiver) is examined again on the next one.
 */
async function rekeyHistoricalBodies(
  scan: Omit<BodyScan, 'write'>,
): Promise<number> {
  const settled = { ...scan, cleanRows: new Set<number>() };
  let pending = await examineSettled([settled]);
  let total = 0;
  // A row that moved between a round's hot and archived passes (archived or
  // rehydrated) is missed by that round but still by the next, so only a
  // clean round after the last one ends the re-key.
  // shortcut: a row that moves during every round is still missed; hold the
  // workspace lock across the re-key if rows can flip that often.
  for (let round = 0; round < MAX_REKEY_PASSES; round += 1) {
    if (pending > 0) total += await writeUntilSettled(settled);
    pending = await examineSettled([settled]);
    if (pending === 0) return total;
  }
  refuse(409, 'This activity is changing; try again', 'conflict');
}

async function writeUntilSettled(
  scan: Omit<BodyScan, 'write'>,
): Promise<number> {
  let total = 0;
  for (let pass = 0; pass < MAX_REKEY_PASSES; pass += 1) {
    const result = await scanBodies({ ...scan, write: true });
    total += result.rekeyed;
    if (result.raced === 0) return total;
  }
  refuse(409, 'This activity is changing; try again', 'conflict');
}

// ===========================================================================
// Owner rewrite.
// ===========================================================================

type OwnerTuple =
  | { type: 'USER'; userId: number }
  | { type: 'ORGANIZATION'; organizationId: number };

function ownerMatch(owner: OwnerTuple, prefix = ''): Prisma.Sql {
  const p = Prisma.raw(prefix);
  return owner.type === 'USER'
    ? Prisma.sql`${p}owner_type = 'USER' AND ${p}owner_user_id = ${owner.userId}`
    : Prisma.sql`${p}owner_type = 'ORGANIZATION' AND ${p}owner_organization_id = ${owner.organizationId}`;
}

function ownerAssignment(owner: OwnerTuple): Prisma.Sql {
  return owner.type === 'USER'
    ? Prisma.sql`owner_type = 'USER', owner_user_id = ${owner.userId},
        owner_organization_team_id = NULL, owner_organization_id = NULL`
    : Prisma.sql`owner_type = 'ORGANIZATION', owner_user_id = NULL,
        owner_organization_team_id = NULL,
        owner_organization_id = ${owner.organizationId}`;
}

/** `worktree_pull_requests.owner_scope_key` for an owner (see the schema). */
function ownerScopeKey(owner: OwnerTuple): string {
  return owner.type === 'USER'
    ? `${owner.userId}:0:0`
    : `0:0:${owner.organizationId}`;
}

interface RewriteCounts {
  worktrees: number;
  turns: number;
  plans: number;
  pullRequests: number;
  /** Rows left in place, or (on a return) removed, because of a duplicate. */
  pullRequestDuplicates: number;
  pipelineRuns: number;
}

/** `activity_ownership_transfer_rows.kind`: the table a recorded row is in. */
type TransferRowKind =
  | 'WORKSPACE'
  | 'WORKTREE'
  | 'TRANSCRIPT_TURN'
  | 'PLAN'
  | 'PULL_REQUEST'
  | 'PIPELINE_RUN';

function rowKind(kind: TransferRowKind): Prisma.Sql {
  // A closed set of constants, never caller input.
  return Prisma.raw(`'${kind}'::"ActivityOwnershipTransferRowKind"`);
}

/**
 * Change the owner of the workspace and everything beneath it that `from`
 * owns, authored by `authorId`. A move takes every such row and records each
 * one against `transferId`; a return takes only the recorded rows, so
 * activity the organization gained after the move never leaves it.
 * `updated_at` is deliberately left alone, so moved activity keeps its place
 * in time-ordered feeds and archive windows.
 *
 * A pull request identity is unique per creator, URL and owner. When `to`
 * already has its own row for the same pull request, a move leaves the
 * Personal row where it is (the organization already counts that pull
 * request), and a return removes the organization's moved-in copy (the member
 * keeps their own row).
 */
async function rewriteOwner(
  tx: Prisma.TransactionClient,
  transferId: number,
  workspaceId: number,
  authorId: number,
  from: OwnerTuple,
  to: OwnerTuple,
  direction: 'move' | 'return',
): Promise<RewriteCounts> {
  const scope = (kind: TransferRowKind, prefix = ''): Prisma.Sql => {
    const p = Prisma.raw(prefix);
    const owned = Prisma.sql`${p}created_by_user_id = ${authorId} AND ${ownerMatch(from, prefix)}`;
    if (direction === 'return') {
      return Prisma.sql`${p}id IN (
        SELECT row_id FROM activity_ownership_transfer_rows
        WHERE transfer_id = ${transferId} AND kind = ${rowKind(kind)}
      ) AND ${owned}`;
    }
    const inWorkspace =
      kind === 'WORKSPACE'
        ? Prisma.sql`${p}id = ${workspaceId}`
        : kind === 'WORKTREE'
          ? Prisma.sql`${p}workspace_id = ${workspaceId}`
          : Prisma.sql`${p}worktree_id IN (
              SELECT id FROM worktrees WHERE workspace_id = ${workspaceId}
            )`;
    return Prisma.sql`${inWorkspace} AND ${owned}`;
  };
  const assign = ownerAssignment(to);
  /** One table's owner rewrite; a move also records each row it changed. */
  const rewrite = (
    kind: TransferRowKind,
    table: string,
    alias = '',
    extra: Prisma.Sql = Prisma.sql`TRUE`,
  ): Promise<number> => {
    const prefix = alias === '' ? '' : `${alias}.`;
    const target = Prisma.raw(alias === '' ? table : `${table} ${alias}`);
    const where = Prisma.sql`${scope(kind, prefix)} AND ${extra}`;
    if (direction === 'return') {
      return tx.$executeRaw(
        Prisma.sql`UPDATE ${target} SET ${assign} WHERE ${where}`,
      );
    }
    return tx.$executeRaw(Prisma.sql`
      WITH moved AS (
        UPDATE ${target} SET ${assign} WHERE ${where}
        RETURNING ${Prisma.raw(prefix)}id
      )
      INSERT INTO activity_ownership_transfer_rows
        (transfer_id, kind, row_id, updated_at)
      SELECT ${transferId}, ${rowKind(kind)}, id, CURRENT_TIMESTAMP FROM moved
    `);
  };
  const duplicateOfTarget = Prisma.sql`EXISTS (
    SELECT 1 FROM worktree_pull_requests existing
    WHERE existing.created_by_user_id = pull.created_by_user_id
      AND existing.pr_url = pull.pr_url
      AND existing.owner_type = ${Prisma.raw(`'${to.type}'`)}
      AND existing.owner_scope_key = ${ownerScopeKey(to)}
  )`;
  const turns = await rewrite('TRANSCRIPT_TURN', 'transcript_turns');
  const plans = await rewrite('PLAN', 'plans');
  const pipelineRuns = await rewrite('PIPELINE_RUN', 'pipeline_runs');
  const removedDuplicates =
    direction === 'return'
      ? await tx.$executeRaw(Prisma.sql`
          DELETE FROM worktree_pull_requests pull
          WHERE ${scope('PULL_REQUEST', 'pull.')} AND ${duplicateOfTarget}
        `)
      : 0;
  const pullRequests = await rewrite(
    'PULL_REQUEST',
    'worktree_pull_requests',
    'pull',
    Prisma.sql`NOT ${duplicateOfTarget}`,
  );
  // On a move, whatever `from` still owns here duplicated a target row.
  const pullRequestDuplicates =
    direction === 'return'
      ? removedDuplicates
      : Number(
          (
            await tx.$queryRaw<Array<{ count: bigint }>>(Prisma.sql`
              SELECT COUNT(*) AS count FROM worktree_pull_requests
              WHERE ${scope('PULL_REQUEST')}
            `)
          )[0]?.count ?? 0,
        );
  const worktrees = await rewrite('WORKTREE', 'worktrees');
  await rewrite('WORKSPACE', 'workspaces');
  return {
    worktrees,
    turns,
    plans,
    pullRequests,
    pullRequestDuplicates,
    pipelineRuns,
  };
}

async function lockWorkspace(
  tx: Prisma.TransactionClient,
  workspaceId: number,
): Promise<void> {
  // Every ingest writes the workspace row first, so holding its lock
  // serializes this change with concurrent uploads for the same workspace.
  await tx.$queryRaw(
    Prisma.sql`SELECT id FROM workspaces WHERE id = ${workspaceId} FOR UPDATE`,
  );
}

// ===========================================================================
// Entry points.
// ===========================================================================

/**
 * Move a bound checkout's already-uploaded Personal activity to the
 * organization that owns its project: a converted checkout's past (CAN-3418),
 * or, for any bound checkout, activity the member uploaded privately before
 * CAN-3515 (CAN-3517). The server needs only the member's own READY instance
 * bound to the checkout, whoever created the workspace. A repair names the
 * kinds the member withholds from the organization in `withheldKinds`.
 */
export async function moveConvertedActivityToOrganization(
  actor: CurrentCanopyApiUser,
  projectExternalId: string,
  request: OrgProjectActivityTransferRequest,
  deps: ActivityTransferDeps = DEFAULT_DEPS,
): Promise<OrgProjectActivityTransferResponse> {
  const localWorkspaceId = assertRequest(request);
  const withheld = withheldKindsOf(request);
  // Every condition, including what the workspace holds. Read-only, so the
  // pre-check can refuse before anything is written.
  const decide = async (
    tx: Prisma.TransactionClient,
  ): Promise<MoveDecision> => {
    const decision = await decideMove(
      tx,
      actor,
      projectExternalId,
      localWorkspaceId,
    );
    // Every workspace that would move passes every check before any moves.
    for (const plan of plansOf(decision)) {
      await assertUniformlyPersonal(tx, plan, actor.id);
      await assertOrganizationPolicyAllows(tx, plan, withheld);
      await assertRepositoryMatches(tx, plan, actor.id);
    }
    return decision;
  };
  const alreadyMoved = (decision: MoveDecision): StoredTransfer[] =>
    decision.flatMap((entry) =>
      entry.kind === 'already-moved' ? [entry.transfer] : [],
    );

  const first = await prisma.$transaction(decide, TRANSACTION_OPTIONS);
  const firstPlans = plansOf(first);
  if (firstPlans.length === 0) {
    return moveAnswer('already-moved', alreadyMoved(first));
  }
  const scanOf = (plan: MovePlan): Omit<BodyScan, 'write'> => ({
    deps,
    workspaceId: plan.workspaceId,
    memberId: actor.id,
    from: { type: 'USER', userId: actor.id },
  });
  // Every body under every workspace that would move is examined before any
  // is re-sealed, so an unreadable one changes nothing anywhere.
  await examineSettled(firstPlans.map(scanOf));
  const rekeyed = new Map<number, number>();
  for (const plan of firstPlans) {
    rekeyed.set(plan.workspaceId, await rekeyHistoricalBodies(scanOf(plan)));
  }

  return prisma.$transaction(async (tx) => {
    // Every workspace the decision named, already-moved ones included, so a
    // concurrent reversal cannot split them; in id order, so concurrent moves
    // of the same checkout cannot deadlock.
    const workspaceIds = first.map((entry) => entry.workspaceId);
    for (const workspaceId of [...workspaceIds].sort((a, b) => a - b)) {
      await lockWorkspace(tx, workspaceId);
    }
    const decision = await decide(tx);
    const plans = plansOf(decision);
    if (plans.length === 0) {
      return moveAnswer('already-moved', alreadyMoved(decision));
    }
    if (
      decision.length !== first.length ||
      decision.some((entry) => !workspaceIds.includes(entry.workspaceId)) ||
      plans.length !== firstPlans.length ||
      plans.some((plan) => !rekeyed.has(plan.workspaceId))
    ) {
      refuse(409, 'This activity changed; try again', 'conflict');
    }
    const transfers: StoredTransfer[] = [];
    for (const entry of decision) {
      if (entry.kind === 'already-moved') {
        transfers.push(entry.transfer);
        continue;
      }
      // Created first so each moved row can be recorded against it.
      const created = await tx.activityOwnershipTransfer.create({
        data: {
          workspaceId: entry.workspaceId,
          activeWorkspaceId: entry.workspaceId,
          trackedWorkspaceId: entry.trackedWorkspaceId,
          fromUserId: actor.id,
          toOrganizationId: entry.organizationId,
          actorUserId: actor.id,
          worktreeCount: 0,
          turnCount: 0,
          planCount: 0,
          pullRequestCount: 0,
          skippedPullRequestCount: 0,
          pipelineRunCount: 0,
          rekeyedBodyCount: rekeyed.get(entry.workspaceId) ?? 0,
        },
        select: { id: true },
      });
      const moved = await rewriteOwner(
        tx,
        created.id,
        entry.workspaceId,
        actor.id,
        { type: 'USER', userId: actor.id },
        { type: 'ORGANIZATION', organizationId: entry.organizationId },
        'move',
      );
      transfers.push(
        await tx.activityOwnershipTransfer.update({
          where: { id: created.id },
          data: {
            worktreeCount: moved.worktrees,
            turnCount: moved.turns,
            planCount: moved.plans,
            pullRequestCount: moved.pullRequests,
            skippedPullRequestCount: moved.pullRequestDuplicates,
            pipelineRunCount: moved.pipelineRuns,
          },
          select: TRANSFER_SELECT,
        }),
      );
    }
    return moveAnswer('moved', transfers);
  }, TRANSACTION_OPTIONS);
}

/**
 * Undo one recorded transfer inside `tx`, which must hold the workspace lock:
 * exactly the rows it recorded, as far as the side they moved to still owns
 * them, go back. A `TO_ORGANIZATION` move frees its active slot.
 */
async function reverseRecordedTransfer(
  tx: Prisma.TransactionClient,
  transfer: {
    id: number;
    workspaceId: number;
    direction: 'TO_ORGANIZATION' | 'TO_PERSONAL';
    fromUserId: number;
    toOrganizationId: number;
  },
  reversedByUserId: number | null,
): Promise<void> {
  const member: OwnerTuple = { type: 'USER', userId: transfer.fromUserId };
  const organization: OwnerTuple = {
    type: 'ORGANIZATION',
    organizationId: transfer.toOrganizationId,
  };
  const toOrganization = transfer.direction === 'TO_ORGANIZATION';
  const returned = await rewriteOwner(
    tx,
    transfer.id,
    transfer.workspaceId,
    transfer.fromUserId,
    toOrganization ? organization : member,
    toOrganization ? member : organization,
    'return',
  );
  const reversed = await tx.activityOwnershipTransfer.updateMany({
    where: {
      id: transfer.id,
      reversedAt: null,
      ...(toOrganization ? { activeWorkspaceId: transfer.workspaceId } : {}),
    },
    data: {
      activeWorkspaceId: null,
      reversedAt: new Date(),
      reversedByUserId,
      reversalRemovedDuplicatePullRequestCount: returned.pullRequestDuplicates,
    },
  });
  if (reversed.count !== 1) {
    refuse(409, 'This activity changed; try again', 'conflict');
  }
}

/**
 * Return a moved checkout's activity to the member it moved from. This is the
 * rollback of the member's own conversion, so, like detaching an instance, it
 * needs neither the rollout flag nor current access to the project. It
 * returns only the rows the move recorded, so it can restore no more than the
 * member's own pre-conversion activity.
 */
export async function returnConvertedActivityToPersonal(
  actor: { id: number },
  projectExternalId: string,
  request: OrgProjectActivityTransferRequest,
): Promise<OrgProjectActivityTransferResponse> {
  const localWorkspaceId = assertRequest(request);
  if (!isUuid(projectExternalId)) throw trackedWorkspaceNotFound();
  const nothing: OrgProjectActivityTransferResponse = {
    outcome: 'nothing-to-return',
    transferId: null,
    counts: null,
  };
  // The bare and the private fallback id (CAN-3601), as the move took them.
  const workspaceIds = (
    await findCheckoutWorkspaces(prisma, actor.id, localWorkspaceId)
  ).map((workspace) => workspace.id);
  if (workspaceIds.length === 0) return nothing;

  return prisma.$transaction(async (tx) => {
    for (const workspaceId of [...workspaceIds].sort((a, b) => a - b)) {
      await lockWorkspace(tx, workspaceId);
    }
    const transfers = await tx.activityOwnershipTransfer.findMany({
      where: {
        activeWorkspaceId: { in: workspaceIds },
        direction: 'TO_ORGANIZATION',
        fromUserId: actor.id,
        trackedWorkspace: { externalId: projectExternalId.toLowerCase() },
      },
      select: {
        id: true,
        workspaceId: true,
        direction: true,
        fromUserId: true,
        toOrganizationId: true,
        ...TRANSFER_SELECT,
      },
    });
    transfers.sort(
      (a, b) =>
        workspaceIds.indexOf(a.workspaceId) -
        workspaceIds.indexOf(b.workspaceId),
    );
    const [first] = transfers;
    if (first === undefined) return nothing;
    for (const transfer of transfers) {
      await reverseRecordedTransfer(tx, transfer, actor.id);
    }
    return {
      outcome: 'returned',
      transferId: first.externalId,
      counts: sumCounts(transfers),
    };
  }, TRANSACTION_OPTIONS);
}

// ===========================================================================
// Personal work filed in an organization (CAN-3517).
// ===========================================================================

/** Leading characters every clamped form of a local id keeps. */
const CLIENT_LOCAL_ID_PREFIX_LENGTH = 100;

interface MisfiledCandidate {
  workspaceId: number;
  organizationId: number;
}

function organizationClientLocalId(
  localWorkspaceId: string,
  organizationExternalId: string,
): string {
  return telemetryNamespacedClientLocalId(
    localWorkspaceId,
    createHash('sha256')
      .update(telemetryOrganizationTargetKey(organizationExternalId), 'utf8')
      .digest('hex'),
  );
}

/**
 * The member's organization-owned telemetry workspaces for this checkout: the
 * organization-namespaced id the desktop uploaded under while that
 * organization was selected, or a legacy row that took the bare id before
 * namespacing. Ids are recomputed exactly, so another checkout whose id
 * merely shares a prefix is never included.
 */
async function findMisfiledCandidates(
  memberId: number,
  localWorkspaceId: string,
): Promise<MisfiledCandidate[]> {
  const rows = await prisma.workspace.findMany({
    where: {
      createdByUserId: memberId,
      ownerType: 'ORGANIZATION',
      ownerOrganizationId: { not: null },
      clientLocalId: {
        startsWith: localWorkspaceId.slice(0, CLIENT_LOCAL_ID_PREFIX_LENGTH),
      },
    },
    orderBy: { id: 'asc' },
    select: {
      id: true,
      clientLocalId: true,
      ownerOrganizationId: true,
      ownerOrganization: { select: { externalId: true } },
    },
  });
  const candidates: MisfiledCandidate[] = [];
  for (const row of rows) {
    if (row.ownerOrganizationId === null || row.ownerOrganization === null) {
      continue;
    }
    if (
      row.clientLocalId === localWorkspaceId ||
      row.clientLocalId ===
        organizationClientLocalId(
          localWorkspaceId,
          row.ownerOrganization.externalId,
        )
    ) {
      candidates.push({
        workspaceId: row.id,
        organizationId: row.ownerOrganizationId,
      });
    }
  }
  return candidates;
}

/**
 * Whether one candidate may return, re-derived from live state. A candidate
 * that may not is left exactly where it is:
 *
 * - it is no longer the organization's, or the organization was deleted
 *   (its retained data stays with its tombstone);
 * - an organization-project move holds it (CAN-3418): that project's own
 *   return owns it;
 * - it carries a tracked-project binding: ingest binds a telemetry workspace
 *   to the organization project it was uploaded as, first upload wins, and
 *   the binding is never changed or removed while the workspace exists, so
 *   it is the complete history. Such activity was project work whatever the
 *   desktop now says, even with no instance (another device, or a pruned
 *   one);
 * - an instance of one of that organization's projects binds, or ever bound,
 *   this checkout for the member (a released binding keeps a digest of it):
 *   the desktop's "Personal" is stale, or what it uploaded there while bound
 *   was that project's;
 * - anything beneath it is someone else's or another owner's.
 */
async function mayReturn(
  tx: Prisma.TransactionClient,
  memberId: number,
  localWorkspaceId: string,
  candidate: MisfiledCandidate,
): Promise<boolean> {
  const workspace = await tx.workspace.findUnique({
    where: { id: candidate.workspaceId },
    select: {
      createdByUserId: true,
      ownerType: true,
      ownerOrganizationId: true,
      ownerOrganization: { select: { deletedAt: true } },
      trackedBinding: { select: { id: true } },
    },
  });
  if (
    workspace === null ||
    workspace.trackedBinding !== null ||
    workspace.createdByUserId !== memberId ||
    workspace.ownerType !== 'ORGANIZATION' ||
    workspace.ownerOrganizationId !== candidate.organizationId ||
    workspace.ownerOrganization?.deletedAt !== null
  ) {
    return false;
  }
  const [activeMove, instances] = await Promise.all([
    tx.activityOwnershipTransfer.count({
      where: { activeWorkspaceId: candidate.workspaceId },
    }),
    tx.workspaceInstance.findMany({
      where: {
        actorUserId: memberId,
        trackedWorkspace: { ownerOrganizationId: candidate.organizationId },
      },
      select: { trackedWorkspaceId: true, localWorkspaceId: true },
    }),
  ]);
  const everBound = instances.some(
    (instance) =>
      instance.localWorkspaceId === localWorkspaceId ||
      instance.localWorkspaceId ===
        releasedLocalWorkspaceId(instance.trackedWorkspaceId, localWorkspaceId),
  );
  if (activeMove > 0 || everBound) return false;
  const foreign = {
    OR: [
      { ownerType: { not: 'ORGANIZATION' as const } },
      { ownerOrganizationId: { not: candidate.organizationId } },
      { ownerOrganizationId: null },
      { createdByUserId: { not: memberId } },
    ],
  };
  const inWorkspace = { worktree: { workspaceId: candidate.workspaceId } };
  const counts = await Promise.all([
    tx.worktree.count({
      where: { workspaceId: candidate.workspaceId, ...foreign },
    }),
    tx.transcriptTurn.count({ where: { ...inWorkspace, ...foreign } }),
    tx.plan.count({ where: { ...inWorkspace, ...foreign } }),
    tx.worktreePullRequest.count({ where: { ...inWorkspace, ...foreign } }),
    tx.pipelineRun.count({ where: { ...inWorkspace, ...foreign } }),
  ]);
  return counts.every((count) => count === 0);
}

async function returnMisfiledCandidate(
  memberId: number,
  localWorkspaceId: string,
  candidate: MisfiledCandidate,
  deps: ActivityTransferDeps,
): Promise<StoredTransfer | null> {
  const eligible = await prisma.$transaction(
    (tx) => mayReturn(tx, memberId, localWorkspaceId, candidate),
    TRANSACTION_OPTIONS,
  );
  if (!eligible) return null;
  const organization: OwnerTuple = {
    type: 'ORGANIZATION',
    organizationId: candidate.organizationId,
  };
  const rekeyed = await rekeyHistoricalBodies({
    deps,
    workspaceId: candidate.workspaceId,
    memberId,
    from: organization,
  });
  return prisma.$transaction(async (tx) => {
    await lockWorkspace(tx, candidate.workspaceId);
    if (!(await mayReturn(tx, memberId, localWorkspaceId, candidate))) {
      return null;
    }
    const created = await tx.activityOwnershipTransfer.create({
      data: {
        direction: 'TO_PERSONAL',
        workspaceId: candidate.workspaceId,
        activeWorkspaceId: null,
        trackedWorkspaceId: null,
        fromUserId: memberId,
        toOrganizationId: candidate.organizationId,
        actorUserId: memberId,
        worktreeCount: 0,
        turnCount: 0,
        planCount: 0,
        pullRequestCount: 0,
        skippedPullRequestCount: 0,
        pipelineRunCount: 0,
        rekeyedBodyCount: rekeyed,
      },
      select: { id: true },
    });
    const moved = await rewriteOwner(
      tx,
      created.id,
      candidate.workspaceId,
      memberId,
      organization,
      { type: 'USER', userId: memberId },
      'move',
    );
    return tx.activityOwnershipTransfer.update({
      where: { id: created.id },
      data: {
        worktreeCount: moved.worktrees,
        turnCount: moved.turns,
        planCount: moved.plans,
        pullRequestCount: moved.pullRequests,
        skippedPullRequestCount: moved.pullRequestDuplicates,
        pipelineRunCount: moved.pipelineRuns,
      },
      select: TRANSFER_SELECT,
    });
  }, TRANSACTION_OPTIONS);
}

function sumCounts(
  transfers: readonly StoredTransfer[],
): OrgProjectActivityTransferCounts {
  const total: OrgProjectActivityTransferCounts = {
    worktrees: 0,
    turns: 0,
    plans: 0,
    pullRequests: 0,
    skippedPullRequests: 0,
    pipelineRuns: 0,
    rekeyedBodies: 0,
  };
  for (const transfer of transfers) {
    const counts = countsOf(transfer);
    total.worktrees += counts.worktrees;
    total.turns += counts.turns;
    total.plans += counts.plans;
    total.pullRequests += counts.pullRequests;
    total.skippedPullRequests += counts.skippedPullRequests;
    total.pipelineRuns += counts.pipelineRuns;
    total.rekeyedBodies += counts.rekeyedBodies;
  }
  return total;
}

/**
 * Return a Personal checkout's activity that was uploaded to an organization
 * before CAN-3515 to the member (CAN-3517). The desktop asks for it for a
 * workspace bound to no organization project; the server verifies, for each
 * organization, that none of its instances binds or ever bound the checkout
 * for this member before anything moves. Only the member's own rows move, one recorded
 * `TO_PERSONAL` transfer per organization; a replay finds nothing left.
 *
 * It needs no membership: it only takes the member's own activity out of an
 * organization, so a member who left can still reclaim it.
 */
export async function returnMisfiledActivityToPersonal(
  actor: { id: number },
  request: PersonalActivityReturnRequest,
  deps: ActivityTransferDeps = DEFAULT_DEPS,
): Promise<PersonalActivityReturnResponse> {
  const localWorkspaceId = assertLocalWorkspaceId(request.localWorkspaceId);
  const returned: StoredTransfer[] = [];
  for (const candidate of await findMisfiledCandidates(
    actor.id,
    localWorkspaceId,
  )) {
    const transfer = await returnMisfiledCandidate(
      actor.id,
      localWorkspaceId,
      candidate,
      deps,
    );
    if (transfer !== null) returned.push(transfer);
  }
  if (returned.length === 0) {
    return { outcome: 'nothing-to-return', transferIds: [], counts: null };
  }
  return {
    outcome: 'returned',
    transferIds: returned.map((transfer) => transfer.externalId),
    counts: sumCounts(returned),
  };
}

// ===========================================================================
// Operator rollback (CAN-3517).
// ===========================================================================

export type ActivityTransferReversalOutcome = 'reversed' | 'already-reversed';

/**
 * Undo one recorded transfer in either direction: the rows it recorded, as
 * far as the side they moved to still owns them, go back. This is the
 * rollback for the automatic repair, run by an operator
 * (`scripts/reverse-activity-ownership-transfer.ts`); members undo a
 * conversion's move with the project route instead. Returning rows to a
 * deleted organization is refused.
 */
export async function reverseActivityOwnershipTransfer(
  transferExternalId: string,
  reversedByUserId: number | null,
): Promise<{ outcome: ActivityTransferReversalOutcome }> {
  if (!isUuid(transferExternalId)) throw trackedWorkspaceNotFound();
  const found = await prisma.activityOwnershipTransfer.findUnique({
    where: { externalId: transferExternalId.toLowerCase() },
    select: { workspaceId: true },
  });
  if (found === null) throw trackedWorkspaceNotFound();
  return prisma.$transaction(async (tx) => {
    await lockWorkspace(tx, found.workspaceId);
    const transfer = await tx.activityOwnershipTransfer.findUniqueOrThrow({
      where: { externalId: transferExternalId.toLowerCase() },
      select: {
        id: true,
        workspaceId: true,
        direction: true,
        fromUserId: true,
        toOrganizationId: true,
        reversedAt: true,
        toOrganization: { select: { deletedAt: true } },
      },
    });
    if (transfer.reversedAt !== null) return { outcome: 'already-reversed' };
    if (
      transfer.direction === 'TO_PERSONAL' &&
      transfer.toOrganization.deletedAt !== null
    ) {
      refuse(409, 'This organization was deleted', 'conflict');
    }
    await reverseRecordedTransfer(tx, transfer, reversedByUserId);
    return { outcome: 'reversed' };
  }, TRANSACTION_OPTIONS);
}
