import 'server-only';
import { randomBytes } from 'node:crypto';
import type {
  LiveArtifactConnector,
  LiveArtifactConnectorTokenParams,
  LiveArtifactCreateParams,
  LiveArtifactRepointParams,
  LiveArtifactViewerCodeResult,
} from '@canopy/protocol/canopy-core';
import {
  LIVE_ARTIFACT_ACCESS_RECHECK_MS,
  LIVE_ARTIFACT_PRESENCE_STALE_MS,
  LIVE_ARTIFACT_PUBLIC_LINK_INACTIVITY_MS,
  MAX_LIVE_ARTIFACTS_PER_ORGANIZATION,
  MAX_LIVE_ARTIFACTS_PER_USER,
  liveArtifactConnectUrl,
  liveArtifactOrigin,
} from '@canopy/protocol/shared-artifacts';
import {
  LIVE_ARTIFACT_VIEWER_CODE_REDEEM_WINDOW_MS,
  liveArtifactConnectorClaims,
  liveArtifactViewerCodeClaims,
  signLiveArtifactConnectorToken,
  signLiveArtifactViewerCode,
  type LiveArtifactAccessCheckRequest,
  type LiveArtifactAccessCheckResponse,
  type LiveArtifactAccessDenial,
  type LiveArtifactPresenceRequest,
  type LiveArtifactPresenceResponse,
} from '@canopy/protocol/live-artifacts';
import { after } from 'next/server';
import { safeErrorMeta } from '@canopy/backend-logging';
import { Prisma } from '../../../generated/client';
import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';
import {
  isSharedArtifactManager,
  isTombstoned,
  loadSharedArtifactViewers,
  publicLinksAllowed,
  sharedArtifactAccess,
  type SharedArtifactAccess,
  type SharedArtifactViewer,
} from '@/lib/shared-resources/shared-artifact-auth';
import { isSharedArtifactPublicationDisabled } from './config';
import { recordSharedArtifactView, sharedArtifactViewerKey } from './reads';
import { acceptSharedArtifactGrant } from './people';
import type { LiveArtifactServingConfig } from './live-config';
import {
  ARTIFACT_SELECT,
  isLiveRow,
  isLiveSourceConnected,
  liveRefused,
  lockArtifactForWrite,
  lockOwners,
  lockedActor,
  notFound,
  quotaOwnerOf,
  readArtifact,
  recordShareEvents,
  refused,
  resolveAudience,
  sameResolvedOwner,
  scopedAudienceOf,
  SharedArtifactError,
  type ArtifactRow,
  type ResolvedAudience,
  type SharedArtifactActor,
} from './service-core';
import {
  isShareNotifiableOwner,
  shareNoticeOwnerOf,
} from './share-notify-service';
import type { ArtifactRef, SharedArtifactWriteHooks } from './writes';

type Tx = Prisma.TransactionClient;

export const LIVE_ARTIFACT_MAX_OPEN_VIEWER_SESSIONS = 1000;
export const LIVE_ARTIFACT_OPEN_SESSION_IDLE_MS =
  2 * LIVE_ARTIFACT_ACCESS_RECHECK_MS;
export const LIVE_ARTIFACT_VIEWER_SESSION_IDLE_MS = 24 * 60 * 60 * 1000;
export const LIVE_ARTIFACT_VIEWER_SESSION_RETENTION_MS =
  7 * 24 * 60 * 60 * 1000;

function tokenId(): string {
  return randomBytes(24).toString('base64url');
}

const WORKSPACE_KIND = { project: 'PROJECT', bot: 'BOT' } as const;

function sourceKey(
  hostUserId: number,
  deviceId: string,
  source: LiveArtifactCreateParams['source'],
) {
  const workspace = source.workspace;
  return {
    hostUserId,
    deviceId,
    workspaceKind: WORKSPACE_KIND[workspace.kind],
    workspaceId:
      workspace.kind === 'project' ? workspace.projectId : workspace.botId,
    taskId: workspace.taskId,
    port: source.port,
  };
}

export async function enforceLiveOrganizationLimit(
  tx: Tx,
  governingOrganizationId: number | null,
): Promise<void> {
  if (governingOrganizationId === null) return;
  const count = await tx.sharedArtifact.count({
    where: { governingOrganizationId, kind: 'LIVE' },
  });
  if (count >= MAX_LIVE_ARTIFACTS_PER_ORGANIZATION)
    throw liveRefused('tooMany');
}

export async function createLiveArtifact(
  tx: Tx,
  actor: SharedArtifactActor,
  params: LiveArtifactCreateParams,
  hooks?: SharedArtifactWriteHooks,
): Promise<ArtifactRef & { readonly created: boolean }> {
  if (isSharedArtifactPublicationDisabled())
    throw refused('publicationDisabled');
  const host = actor.viewer.userId;
  const unlocked = await resolveAudience(tx, actor.viewer, params.audience);
  await lockOwners(
    tx,
    [quotaOwnerOf(unlocked), { type: 'user', id: host }],
    host,
  );
  const locked = await lockedActor(tx, actor);
  const key = sourceKey(host, params.deviceId, params.source);
  const existing = await tx.sharedArtifactLiveSource.findUnique({
    where: { hostUserId_deviceId_workspaceKind_workspaceId_taskId_port: key },
    select: { artifact: { select: { externalId: true } } },
  });
  if (existing !== null) {
    const row = await readArtifact(tx, existing.artifact.externalId);
    if (row === null || !isSharedArtifactManager(locked.viewer, row))
      throw liveRefused('portInUse');
    if (row.takenDownAt !== null) throw refused('takenDown');
    return { artifactId: row.externalId, created: false };
  }
  const audience = await resolveAudience(tx, locked.viewer, params.audience);
  if (!sameResolvedOwner(unlocked, audience))
    throw new SharedArtifactError({ kind: 'conflict' });
  const isPublic = params.public === true;
  if (isPublic && !publicLinksAllowed(audience.allowPublicArtifactSharing))
    throw refused('publicSharingDisabled');
  const hosted = await tx.sharedArtifactLiveSource.count({
    where: { hostUserId: host },
  });
  if (hosted >= MAX_LIVE_ARTIFACTS_PER_USER) throw liveRefused('tooMany');
  await enforceLiveOrganizationLimit(tx, audience.governingOrganizationId);
  const now = new Date();
  const created = await tx.sharedArtifact.create({
    data: {
      kind: 'LIVE',
      title: params.title,
      createdByUserId: host,
      ownerType: audience.ownerType,
      ownerUserId: audience.ownerUserId,
      ownerOrganizationTeamId: audience.ownerOrganizationTeamId,
      ownerOrganizationId: audience.ownerOrganizationId,
      governingOrganizationId: audience.governingOrganizationId,
      latestRevisionNumber: 0,
      bytesUsed: BigInt(0),
      ...(isPublic
        ? { isPublic: true, publishedAt: now, publishedByUserId: host }
        : {}),
      lastChangedAt: now,
    },
    select: { id: true, externalId: true },
  });
  await tx.sharedArtifactLiveSource.create({
    data: { artifactId: created.id, ...key },
  });
  await recordShareEvents(
    tx,
    locked,
    created.externalId,
    publishedEvents(audience, isPublic),
  );
  if (isShareNotifiableOwner(audience))
    hooks?.onShared?.({
      artifactId: created.externalId,
      actorUserId: host,
      newOwner: shareNoticeOwnerOf(audience),
      previousOwner: null,
    });
  return { artifactId: created.externalId, created: true };
}

function publishedEvents(audience: ResolvedAudience, isPublic: boolean) {
  const scoped = scopedAudienceOf(audience);
  return [
    ...(scoped === null
      ? []
      : [{ eventType: 'PUBLISHED' as const, audience: scoped }]),
    ...(isPublic
      ? [{ eventType: 'PUBLISHED' as const, audience: 'PUBLIC' as const }]
      : []),
  ];
}

type ServedRow = ArtifactRow & {
  readonly liveSource: NonNullable<ArtifactRow['liveSource']>;
};

function requireServedByCaller(
  viewer: SharedArtifactViewer,
  row: ArtifactRow | null,
  deviceId: string,
): ServedRow {
  if (row === null || !isSharedArtifactManager(viewer, row)) throw notFound();
  if (!isLiveRow(row)) throw liveRefused('notLive');
  const source = row.liveSource;
  if (source === null || source.hostUserId !== viewer.userId) throw notFound();
  if (source.deviceId !== deviceId) throw liveRefused('otherComputer');
  if (row.takenDownAt !== null) throw refused('takenDown');
  return { ...row, liveSource: source };
}

export async function repointLiveArtifact(
  tx: Tx,
  actor: SharedArtifactActor,
  params: LiveArtifactRepointParams,
): Promise<ArtifactRef> {
  const host = actor.viewer.userId;
  const lockedRow = await lockArtifactForWrite(tx, params.artifactId, {
    actorUserId: host,
    extraOwners: () => [{ type: 'user', id: host }],
  });
  const { viewer } = await lockedActor(tx, actor);
  const row = requireServedByCaller(viewer, lockedRow, params.deviceId);
  const source = row.liveSource;
  if (source.port === params.port) return { artifactId: row.externalId };
  const taken = await tx.sharedArtifactLiveSource.findUnique({
    where: {
      hostUserId_deviceId_workspaceKind_workspaceId_taskId_port: {
        hostUserId: source.hostUserId,
        deviceId: source.deviceId,
        workspaceKind: source.workspaceKind,
        workspaceId: source.workspaceId,
        taskId: source.taskId,
        port: params.port,
      },
    },
    select: { id: true },
  });
  if (taken !== null) throw liveRefused('portInUse');
  await tx.sharedArtifactLiveSource.update({
    where: { id: source.id },
    data: { port: params.port },
  });
  await tx.sharedArtifact.update({
    where: { id: row.id },
    data: { lastChangedAt: new Date() },
  });
  return { artifactId: row.externalId };
}

export async function issueLiveArtifactConnectorToken(
  viewer: SharedArtifactViewer,
  params: LiveArtifactConnectorTokenParams,
  config: LiveArtifactServingConfig,
  now: Date = new Date(),
): Promise<LiveArtifactConnector> {
  const row = requireServedByCaller(
    viewer,
    await readArtifact(prisma, params.artifactId),
    params.deviceId,
  );
  const claims = liveArtifactConnectorClaims({
    artifactId: row.externalId,
    deviceId: row.liveSource.deviceId,
    nowMs: now.getTime(),
    tokenId: tokenId(),
  });
  return {
    token: await signLiveArtifactConnectorToken(claims, config.tokenSecret),
    expiresAt: new Date(claims.exp * 1000).toISOString(),
    connectUrl: liveArtifactConnectUrl(config.shareDomain),
  };
}

export interface LiveArtifactViewerCodeGrant {
  readonly artifactRowId: number;
  readonly artifactId: string;
  readonly hostUserId: number;
  readonly countView: boolean;
  readonly uniqueViewCount: number;
}

async function activeAccountIds(
  userIds: readonly (number | null)[],
): Promise<ReadonlySet<number>> {
  const ids = [...new Set(userIds.filter((id): id is number => id !== null))];
  if (ids.length === 0) return new Set();
  const users = await prisma.user.findMany({
    where: { id: { in: ids }, status: 'ACTIVE', isAnonymous: false },
    select: { id: true },
  });
  return new Set(users.map((user) => user.id));
}

function opensLiveApp(
  access: SharedArtifactAccess,
  publisherActive: boolean,
): boolean {
  return (
    access.view &&
    !access.platformOnly &&
    (!access.publicOnly || publisherActive)
  );
}

function isServable(
  row: ArtifactRow,
  hosts: ReadonlyMap<number, SharedArtifactViewer>,
): boolean {
  const source = row.liveSource;
  if (
    !isLiveRow(row) ||
    source === null ||
    row.takenDownAt !== null ||
    isTombstoned(row)
  )
    return false;
  const host = hosts.get(source.hostUserId);
  return host !== undefined && isSharedArtifactManager(host, row);
}

export async function authorizeLiveArtifactViewerCode(
  viewer: SharedArtifactViewer | null,
  artifactId: string,
  now: Date = new Date(),
): Promise<LiveArtifactViewerCodeGrant> {
  const row = await readArtifact(prisma, artifactId);
  if (row === null) throw notFound();
  const access = sharedArtifactAccess(viewer, row);
  const source = row.liveSource;
  const [active, hosts] = await Promise.all([
    activeAccountIds([row.publishedByUserId]),
    loadSharedArtifactViewers(source === null ? [] : [source.hostUserId]),
  ]);
  const publisherActive =
    row.publishedByUserId !== null && active.has(row.publishedByUserId);
  if (!opensLiveApp(access, publisherActive)) throw notFound();
  if (!isLiveRow(row)) throw liveRefused('notLive');
  if (row.takenDownAt !== null) throw refused('takenDown');
  if (
    source === null ||
    !isLiveSourceConnected(source, now) ||
    !isServable(row, hosts)
  )
    throw liveRefused('notConnected');
  if (viewer !== null) await acceptSharedArtifactGrant(viewer, row, access);
  return {
    artifactRowId: row.id,
    artifactId: row.externalId,
    hostUserId: source.hostUserId,
    countView: !access.manager,
    uniqueViewCount: row.uniqueViewCount,
  };
}

export async function mintLiveArtifactViewerCode(
  grant: LiveArtifactViewerCodeGrant,
  viewer: SharedArtifactViewer | null,
  config: LiveArtifactServingConfig,
  now: Date = new Date(),
): Promise<LiveArtifactViewerCodeResult> {
  const open = await prisma.sharedArtifactLiveViewerSession.count({
    where: {
      artifactId: grant.artifactRowId,
      endedAt: null,
      OR: [
        {
          lastCheckedAt: {
            gte: new Date(now.getTime() - LIVE_ARTIFACT_OPEN_SESSION_IDLE_MS),
          },
        },
        {
          redeemedAt: null,
          createdAt: {
            gte: new Date(
              now.getTime() - LIVE_ARTIFACT_VIEWER_CODE_REDEEM_WINDOW_MS,
            ),
          },
        },
      ],
    },
  });
  if (open >= LIVE_ARTIFACT_MAX_OPEN_VIEWER_SESSIONS)
    throw new SharedArtifactError({
      kind: 'resource_exhausted',
      message: 'Too many people are opening this app. Try again later.',
    });
  const session = await prisma.sharedArtifactLiveViewerSession.create({
    data: {
      artifactId: grant.artifactRowId,
      viewerUserId: viewer?.userId ?? null,
    },
    select: { externalId: true },
  });
  const claims = liveArtifactViewerCodeClaims({
    artifactId: grant.artifactId,
    viewerSessionId: session.externalId,
    nowMs: now.getTime(),
    tokenId: tokenId(),
  });
  return {
    handoff: {
      origin: liveArtifactOrigin(grant.artifactId, config.shareDomain),
      code: await signLiveArtifactViewerCode(claims, config.tokenSecret),
      expiresAt: new Date(claims.exp * 1000).toISOString(),
    },
  };
}

export function countLiveArtifactView(
  grant: LiveArtifactViewerCodeGrant,
  viewer: SharedArtifactViewer | null,
  clientIp: string | null,
): void {
  if (!grant.countView) return;
  const viewerKey = sharedArtifactViewerKey(grant.artifactId, viewer, clientIp);
  const task = () =>
    recordSharedArtifactView(grant, viewerKey).catch((error: unknown) => {
      loggerFor('shared-artifacts').warn(
        'Live artifact view was not recorded',
        safeErrorMeta(error),
      );
    });
  try {
    after(task);
  } catch {
    void task();
  }
}

async function readArtifacts(
  artifactIds: readonly string[],
): Promise<ReadonlyMap<string, ArtifactRow>> {
  const rows = await prisma.sharedArtifact.findMany({
    where: {
      externalId: {
        in: [...new Set(artifactIds.map((id) => id.toLowerCase()))],
      },
    },
    select: ARTIFACT_SELECT,
  });
  return new Map(rows.map((row) => [row.externalId, row]));
}

type AccessResult = LiveArtifactAccessCheckResponse['results'][number];

export async function checkLiveArtifactAccess(
  request: LiveArtifactAccessCheckRequest,
  options: { readonly serving: boolean; readonly now?: Date },
): Promise<LiveArtifactAccessCheckResponse> {
  const now = options.now ?? new Date();
  if (!options.serving)
    return {
      results: request.checks.map((check) => ({
        artifactId: check.artifactId,
        viewerSessionId: check.viewerSessionId,
        allowed: false as const,
        reason: 'disabled' as const,
      })),
    };
  const sessionIds = [
    ...new Set(
      request.checks.map((check) => check.viewerSessionId.toLowerCase()),
    ),
  ];
  const [artifacts, sessions] = await Promise.all([
    readArtifacts(request.checks.map((check) => check.artifactId)),
    prisma.sharedArtifactLiveViewerSession.findMany({
      where: { externalId: { in: sessionIds } },
      select: {
        id: true,
        externalId: true,
        artifactId: true,
        viewerUserId: true,
        redeemedAt: true,
        endedAt: true,
      },
    }),
  ]);
  const sessionById = new Map(sessions.map((s) => [s.externalId, s]));
  const rows = [...artifacts.values()];
  const [viewers, active] = await Promise.all([
    loadSharedArtifactViewers([
      ...sessions.flatMap((s) =>
        s.viewerUserId === null ? [] : [s.viewerUserId],
      ),
      ...rows.flatMap((row) =>
        row.liveSource === null ? [] : [row.liveSource.hostUserId],
      ),
    ]),
    activeAccountIds(rows.map((row) => row.publishedByUserId)),
  ]);

  const results: AccessResult[] = [];
  const ended: number[] = [];
  const checked: number[] = [];
  for (const check of request.checks) {
    const deny = (reason: LiveArtifactAccessDenial): AccessResult => ({
      artifactId: check.artifactId,
      viewerSessionId: check.viewerSessionId,
      allowed: false,
      reason,
    });
    const row = artifacts.get(check.artifactId.toLowerCase());
    const session = sessionById.get(check.viewerSessionId.toLowerCase());
    if (row === undefined) {
      results.push(deny('gone'));
      continue;
    }
    if (
      session === undefined ||
      session.endedAt !== null ||
      session.artifactId !== row.id
    ) {
      results.push(deny('ended'));
      continue;
    }
    if (!isServable(row, viewers)) {
      ended.push(session.id);
      results.push(deny('gone'));
      continue;
    }
    const viewer =
      session.viewerUserId === null
        ? null
        : (viewers.get(session.viewerUserId) ?? null);
    const publisherActive =
      row.publishedByUserId !== null && active.has(row.publishedByUserId);
    if (!opensLiveApp(sharedArtifactAccess(viewer, row), publisherActive)) {
      ended.push(session.id);
      results.push(deny('noAccess'));
      continue;
    }
    if (check.redeem === true) {
      const redeemed = await prisma.sharedArtifactLiveViewerSession.updateMany({
        where: {
          id: session.id,
          redeemedAt: null,
          endedAt: null,
          createdAt: {
            gte: new Date(
              now.getTime() - LIVE_ARTIFACT_VIEWER_CODE_REDEEM_WINDOW_MS,
            ),
          },
        },
        data: { redeemedAt: now, lastCheckedAt: now },
      });
      if (redeemed.count === 0) {
        results.push(deny('ended'));
        continue;
      }
    } else if (session.redeemedAt === null) {
      results.push(deny('ended'));
      continue;
    } else {
      checked.push(session.id);
    }
    results.push({
      artifactId: check.artifactId,
      viewerSessionId: check.viewerSessionId,
      allowed: true,
      recheckAfterMs: LIVE_ARTIFACT_ACCESS_RECHECK_MS,
    });
  }
  if (ended.length > 0)
    await prisma.sharedArtifactLiveViewerSession.updateMany({
      where: { id: { in: ended }, endedAt: null },
      data: { endedAt: now },
    });
  if (checked.length > 0)
    await prisma.sharedArtifactLiveViewerSession.updateMany({
      where: { id: { in: checked }, endedAt: null },
      data: { lastCheckedAt: now },
    });
  return { results };
}

export async function recordLiveArtifactPresence(
  request: LiveArtifactPresenceRequest,
  options: { readonly serving: boolean; readonly now?: Date },
): Promise<LiveArtifactPresenceResponse> {
  const now = options.now ?? new Date();
  const artifacts = options.serving
    ? await readArtifacts(request.reports.map((report) => report.artifactId))
    : new Map<string, ArtifactRow>();
  const hosts = await loadSharedArtifactViewers(
    [...artifacts.values()].flatMap((row) =>
      row.liveSource === null ? [] : [row.liveSource.hostUserId],
    ),
  );
  const results: LiveArtifactPresenceResponse['results'] = [];
  for (const report of request.reports) {
    const at = new Date(Math.min(Date.parse(report.at), now.getTime()));
    const row = artifacts.get(report.artifactId.toLowerCase());
    const source = row !== undefined && isLiveRow(row) ? row.liveSource : null;
    const serve = row !== undefined && isServable(row, hosts);
    if (source !== null && report.state === 'connected' && serve) {
      await prisma.sharedArtifactLiveSource.updateMany({
        where: {
          id: source.id,
          OR: [{ presenceSeenAt: null }, { presenceSeenAt: { lt: at } }],
        },
        data: {
          connectionId: report.connectionId,
          ...(source.connectionId === report.connectionId
            ? {}
            : { connectedAt: at }),
          presenceSeenAt: at,
          lastConnectedAt: at,
        },
      });
    } else if (source !== null && report.state === 'disconnected') {
      await prisma.sharedArtifactLiveSource.updateMany({
        where: { id: source.id, connectionId: report.connectionId },
        data: {
          connectionId: null,
          connectedAt: null,
          ...(source.presenceSeenAt === null || source.presenceSeenAt < at
            ? { presenceSeenAt: at }
            : {}),
          ...(source.lastConnectedAt === null || source.lastConnectedAt < at
            ? { lastConnectedAt: at }
            : {}),
        },
      });
    }
    results.push({ artifactId: report.artifactId, serve });
  }
  return { results };
}

export async function endLiveArtifactViewerSessions(
  tx: Tx,
  artifactRowId: number,
  now: Date,
): Promise<void> {
  await tx.sharedArtifactLiveViewerSession.updateMany({
    where: { artifactId: artifactRowId, endedAt: null },
    data: { endedAt: now },
  });
}

export interface LiveArtifactSweepResult {
  readonly publicLinksTurnedOff: number;
  readonly viewerSessionsEnded: number;
  readonly viewerSessionsDeleted: number;
}

const SWEEP_BATCH = 100;

export async function sweepLiveArtifacts(
  options: { readonly dryRun?: boolean; readonly now?: Date } = {},
): Promise<LiveArtifactSweepResult> {
  const now = options.now ?? new Date();
  if (options.dryRun === true)
    return {
      publicLinksTurnedOff: 0,
      viewerSessionsEnded: 0,
      viewerSessionsDeleted: 0,
    };
  const cutoff = new Date(
    now.getTime() - LIVE_ARTIFACT_PUBLIC_LINK_INACTIVITY_MS,
  );
  const inactive: Prisma.SharedArtifactLiveSourceWhereInput = {
    publicLinkOffForInactivityAt: null,
    artifact: {
      isPublic: true,
      kind: 'LIVE',
      OR: [{ publishedAt: null }, { publishedAt: { lte: cutoff } }],
    },
    AND: [
      {
        OR: [
          { lastConnectedAt: { lte: cutoff } },
          { lastConnectedAt: null, createdAt: { lte: cutoff } },
        ],
      },
      {
        OR: [
          { connectionId: null },
          { presenceSeenAt: null },
          {
            presenceSeenAt: {
              lt: new Date(now.getTime() - LIVE_ARTIFACT_PRESENCE_STALE_MS),
            },
          },
        ],
      },
    ],
  };
  const candidates = await prisma.sharedArtifactLiveSource.findMany({
    where: inactive,
    orderBy: { id: 'asc' },
    take: SWEEP_BATCH,
    select: { id: true, artifactId: true },
  });
  let publicLinksTurnedOff = 0;
  for (const candidate of candidates) {
    const turnedOff = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw(
        Prisma.sql`SELECT id FROM shared_artifacts WHERE id = ${candidate.artifactId} FOR UPDATE`,
      );
      const source = await tx.sharedArtifactLiveSource.findFirst({
        where: { id: candidate.id, ...inactive },
        select: {
          connectionId: true,
          presenceSeenAt: true,
          artifact: { select: { externalId: true } },
        },
      });
      if (source === null || isLiveSourceConnected(source, now)) return false;
      await tx.sharedArtifact.update({
        where: { id: candidate.artifactId },
        data: { isPublic: false, unpublishedAt: now, lastChangedAt: now },
      });
      await tx.sharedArtifactLiveSource.update({
        where: { id: candidate.id },
        data: { publicLinkOffForInactivityAt: now },
      });
      await tx.shareEvent.create({
        data: {
          entityType: 'SHARED_ARTIFACT',
          eventType: 'REVOKED',
          surface: 'API',
          audience: 'PUBLIC',
          entityExternalId: source.artifact.externalId,
          actorUserId: null,
        },
      });
      return true;
    });
    if (turnedOff) publicLinksTurnedOff += 1;
  }
  const idle = new Date(now.getTime() - LIVE_ARTIFACT_VIEWER_SESSION_IDLE_MS);
  const viewerSessionsEnded = (
    await prisma.sharedArtifactLiveViewerSession.updateMany({
      where: {
        endedAt: null,
        OR: [
          { lastCheckedAt: { lte: idle } },
          { lastCheckedAt: null, createdAt: { lte: idle } },
        ],
      },
      data: { endedAt: now },
    })
  ).count;
  const viewerSessionsDeleted = (
    await prisma.sharedArtifactLiveViewerSession.deleteMany({
      where: {
        endedAt: {
          lte: new Date(
            now.getTime() - LIVE_ARTIFACT_VIEWER_SESSION_RETENTION_MS,
          ),
        },
      },
    })
  ).count;
  return { publicLinksTurnedOff, viewerSessionsEnded, viewerSessionsDeleted };
}
