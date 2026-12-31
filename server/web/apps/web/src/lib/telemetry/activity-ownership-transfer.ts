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

const REKEY_BATCH = 50;
const ARCHIVE_ID_CHUNK = 1000;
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

function withheldKindsOf(
  request: OrgProjectActivityTransferRequest,
): ReadonlySet<OrgProjectActivityKind> {
  const kinds = request.withheldKinds ?? [];
  if (!Array.isArray(kinds) || !kinds.every(isActivityKind)) {
    refuse(400, 'withheldKinds is not a list of kinds', 'invalid_request');
  }
  return new Set(kinds);
}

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

async function decideMove(
  tx: Prisma.TransactionClient,
  actor: CurrentCanopyApiUser,
  projectExternalId: string,
  localWorkspaceId: string,
): Promise<MoveDecision> {
  if (!canPublishSharedResource(actor)) {
    refuse(
      403,
      'You do not have permission to share activity with an organization',
      'forbidden',
    );
  }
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
    if (workspace.ownerType !== 'USER' || workspace.ownerUserId !== actor.id) {
      refuse(409, 'Only Personal activity can move', 'not_personal');
    }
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
  } catch {}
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
  from: OwnerTuple;
  write: boolean;
  cleanRows?: Set<number>;
}

interface RekeyPass {
  rekeyed: number;
  raced: number;
}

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

async function archivedIdsByObject(
  scan: BodyScan,
  after: number,
): Promise<{ byObject: Map<string, number[]>; lastId: number }> {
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
  let after = 0;
  for (;;) {
    const walk = await archivedIdsByObject(scan, after);
    if (walk.byObject.size === 0) return result;
    after = walk.lastId;
    for (const [objectKey, ids] of walk.byObject) {
      const todo = ids.filter((id) => !scan.cleanRows?.has(id));
      if (todo.length > 0) await rekeyObject(scan, objectKey, todo, result);
    }
  }
}

async function rekeyObject(
  scan: BodyScan,
  objectKey: string,
  ids: number[],
  result: RekeyPass,
): Promise<void> {
  let records: Map<string, string> | null = null;
  for (let start = 0; start < ids.length; start += ARCHIVE_ID_CHUNK) {
    const chunk = ids.slice(start, start + ARCHIVE_ID_CHUNK);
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
    result.raced += chunk.length - rows.length;
    for (const row of rows) {
      if (records === null) {
        const read = await scan.deps.readArchive(objectKey);
        records = new Map(
          read.map((record) => [record.externalId, record.encryptedBody]),
        );
      }
      const envelope = records.get(row.externalId);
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

async function rekeyHistoricalBodies(
  scan: Omit<BodyScan, 'write'>,
): Promise<number> {
  const settled = { ...scan, cleanRows: new Set<number>() };
  let pending = await examineSettled([settled]);
  let total = 0;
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
  pullRequestDuplicates: number;
  pipelineRuns: number;
}

type TransferRowKind =
  | 'WORKSPACE'
  | 'WORKTREE'
  | 'TRANSCRIPT_TURN'
  | 'PLAN'
  | 'PULL_REQUEST'
  | 'PIPELINE_RUN';

function rowKind(kind: TransferRowKind): Prisma.Sql {
  return Prisma.raw(`'${kind}'::"ActivityOwnershipTransferRowKind"`);
}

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
  await tx.$queryRaw(
    Prisma.sql`SELECT id FROM workspaces WHERE id = ${workspaceId} FOR UPDATE`,
  );
}

export async function moveConvertedActivityToOrganization(
  actor: CurrentCanopyApiUser,
  projectExternalId: string,
  request: OrgProjectActivityTransferRequest,
  deps: ActivityTransferDeps = DEFAULT_DEPS,
): Promise<OrgProjectActivityTransferResponse> {
  const localWorkspaceId = assertRequest(request);
  const withheld = withheldKindsOf(request);
  const decide = async (
    tx: Prisma.TransactionClient,
  ): Promise<MoveDecision> => {
    const decision = await decideMove(
      tx,
      actor,
      projectExternalId,
      localWorkspaceId,
    );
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
  await examineSettled(firstPlans.map(scanOf));
  const rekeyed = new Map<number, number>();
  for (const plan of firstPlans) {
    rekeyed.set(plan.workspaceId, await rekeyHistoricalBodies(scanOf(plan)));
  }

  return prisma.$transaction(async (tx) => {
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

export type ActivityTransferReversalOutcome = 'reversed' | 'already-reversed';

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
