import 'server-only';
import { after } from 'next/server';
import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';
import {
  canReachOwner,
  isTombstoned,
  loadSharedArtifactViewers,
  type SharedArtifactOwnerRow,
  type SharedArtifactOwnerType,
} from '@/lib/shared-resources/shared-artifact-auth';
import { VISIBLE_ORGANIZATION_WHERE } from '@/lib/teams/personal-organization';
import type { Prisma } from '../../../generated/client';
import { readArtifact, type ArtifactRow } from './service-core';
import {
  sendSharedArtifactSharedEmail,
  sharedArtifactSharedBusinessKey,
} from './share-email';

export interface ShareNoticeOwner {
  readonly ownerType: SharedArtifactOwnerType;
  readonly ownerUserId: number | null;
  readonly ownerOrganizationTeamId: number | null;
  readonly ownerOrganizationId: number | null;
  readonly governingOrganizationId: number | null;
}

export interface SharedArtifactShareNotice {
  readonly artifactId: string;
  readonly actorUserId: number;
  readonly newOwner: ShareNoticeOwner;
  readonly previousOwner: ShareNoticeOwner | null;
}

export function shareNoticeOwnerOf(owner: ShareNoticeOwner): ShareNoticeOwner {
  return {
    ownerType: owner.ownerType,
    ownerUserId: owner.ownerUserId,
    ownerOrganizationTeamId: owner.ownerOrganizationTeamId,
    ownerOrganizationId: owner.ownerOrganizationId,
    governingOrganizationId: owner.governingOrganizationId,
  };
}

export function isShareNotifiableOwner(owner: ShareNoticeOwner): boolean {
  return owner.ownerType === 'TEAM' || owner.ownerType === 'ORGANIZATION';
}

export const SHARE_RECIPIENT_PAGE_SIZE = 200;

const MAX_DISPLAY_LENGTH = 256;
const SHARER_FALLBACK = 'A teammate';
const TITLE_FALLBACK = 'Untitled';

const DELIVERABLE_USER_WHERE = {
  status: 'ACTIVE',
  isServiceAccount: false,
  isAnonymous: false,
} as const;

const log = loggerFor('shared-artifacts/share-notify');

type ShareNotifyScheduler = (task: () => Promise<void>) => void;

const scheduler: ShareNotifyScheduler = (task) => {
  try {
    after(task);
  } catch {
    void task();
  }
};

function warn(event: string, meta: Record<string, unknown>): void {
  try {
    log.warn(event, meta);
  } catch {}
}

function info(event: string, meta: Record<string, unknown>): void {
  try {
    log.info(event, meta);
  } catch {}
}

export function notifySharedArtifactShared(
  notice: SharedArtifactShareNotice,
): void {
  const meta = { artifactId: notice.artifactId };
  try {
    scheduler(async () => {
      try {
        await deliverSharedArtifactShared(notice);
      } catch {
        warn('shared_artifact_share_email.delivery_failed', meta);
      }
    });
  } catch {
    warn('shared_artifact_share_email.schedule_failed', meta);
  }
}

export interface ShareDeliveryCounts {
  sent: number;
  failed: number;
  skippedNoEmail: number;
  skippedNoViewer: number;
  skippedNoAccess: number;
  skippedHadAccess: number;
}

function displayText(value: string | null | undefined): string | null {
  const text = (value ?? '').replace(/\s+/g, ' ').trim();
  return text === '' ? null : text.slice(0, MAX_DISPLAY_LENGTH).trim();
}

function sameOwner(row: ArtifactRow, owner: ShareNoticeOwner): boolean {
  return (
    row.ownerType === owner.ownerType &&
    row.ownerUserId === owner.ownerUserId &&
    row.ownerOrganizationTeamId === owner.ownerOrganizationTeamId &&
    row.ownerOrganizationId === owner.ownerOrganizationId &&
    row.governingOrganizationId === owner.governingOrganizationId
  );
}

async function currentSharedRow(
  notice: SharedArtifactShareNotice,
): Promise<ArtifactRow | null> {
  const row = await readArtifact(prisma, notice.artifactId);
  if (row === null || row.takenDownAt !== null || isTombstoned(row)) {
    return null;
  }
  return sameOwner(row, notice.newOwner) ? row : null;
}

async function previousOwnerRow(
  owner: ShareNoticeOwner | null,
): Promise<SharedArtifactOwnerRow | null> {
  if (owner === null) return null;
  const governingOrganization =
    owner.governingOrganizationId === null
      ? null
      : await prisma.organization.findUnique({
          where: { id: owner.governingOrganizationId },
          select: { deletedAt: true },
        });
  return { ...shareNoticeOwnerOf(owner), governingOrganization };
}

interface ShareAudience {
  readonly ownerKind: 'team' | 'org';
  readonly ownerExternalId: string;
  readonly name: string;
  readonly candidateWhere: Prisma.UserWhereInput;
}

function shareAudienceOf(row: ArtifactRow): ShareAudience | null {
  if (row.ownerType === 'TEAM') {
    const team = row.ownerOrganizationTeam;
    if (team === null || row.ownerOrganizationTeamId === null) return null;
    const name = displayText(team.name);
    if (name === null) return null;
    return {
      ownerKind: 'team',
      ownerExternalId: team.externalId,
      name,
      candidateWhere: {
        organizationTeamUsers: {
          some: { organizationTeamId: row.ownerOrganizationTeamId },
        },
        organizationUsers: {
          some: {
            organizationId: team.organizationId,
            organization: VISIBLE_ORGANIZATION_WHERE,
          },
        },
      },
    };
  }
  if (row.ownerType === 'ORGANIZATION') {
    const organization = row.ownerOrganization;
    if (organization === null || row.ownerOrganizationId === null) return null;
    const name = displayText(organization.name);
    if (name === null) return null;
    return {
      ownerKind: 'org',
      ownerExternalId: organization.externalId,
      name,
      candidateWhere: {
        organizationUsers: {
          some: {
            organizationId: row.ownerOrganizationId,
            organization: VISIBLE_ORGANIZATION_WHERE,
          },
        },
      },
    };
  }
  return null;
}

export async function deliverSharedArtifactShared(
  notice: SharedArtifactShareNotice,
  options: { pageSize?: number } = {},
): Promise<ShareDeliveryCounts> {
  const pageSize = options.pageSize ?? SHARE_RECIPIENT_PAGE_SIZE;
  const counts: ShareDeliveryCounts = {
    sent: 0,
    failed: 0,
    skippedNoEmail: 0,
    skippedNoViewer: 0,
    skippedNoAccess: 0,
    skippedHadAccess: 0,
  };
  const meta = { artifactId: notice.artifactId };
  if (!isShareNotifiableOwner(notice.newOwner)) return counts;

  const first = await currentSharedRow(notice);
  if (first === null) {
    info('shared_artifact_share_email.superseded', meta);
    return counts;
  }
  const audience = shareAudienceOf(first);
  if (audience === null) {
    warn('shared_artifact_share_email.no_audience_name', meta);
    return counts;
  }
  const sharer = await prisma.user.findUnique({
    where: { id: notice.actorUserId },
    select: { name: true },
  });
  const sharerName = displayText(sharer?.name) ?? SHARER_FALLBACK;
  const artifactTitle = displayText(first.title) ?? TITLE_FALLBACK;
  const previous = await previousOwnerRow(notice.previousOwner);

  let cursor = 0;
  let current: ArtifactRow | null = first;
  for (;;) {
    if (cursor !== 0) current = await currentSharedRow(notice);
    if (current === null) {
      info('shared_artifact_share_email.superseded', meta);
      break;
    }
    const page = await prisma.user.findMany({
      where: {
        AND: [
          DELIVERABLE_USER_WHERE,
          { artifactShareEmailsEnabled: true },
          { id: { gt: cursor } },
          { id: { not: notice.actorUserId } },
          audience.candidateWhere,
        ],
      },
      orderBy: { id: 'asc' },
      take: pageSize,
      select: { id: true, externalId: true, email: true },
    });
    if (page.length === 0) break;
    const viewers = await loadSharedArtifactViewers(page.map((u) => u.id));
    for (const recipient of page) {
      try {
        if (recipient.email.trim() === '') {
          counts.skippedNoEmail += 1;
          continue;
        }
        const viewer = viewers.get(recipient.id);
        if (viewer === undefined) {
          counts.skippedNoViewer += 1;
          continue;
        }
        if (!canReachOwner(viewer, current)) {
          counts.skippedNoAccess += 1;
          continue;
        }
        if (previous !== null && canReachOwner(viewer, previous)) {
          counts.skippedHadAccess += 1;
          continue;
        }
        await sendSharedArtifactSharedEmail({
          email: recipient.email,
          businessKey: sharedArtifactSharedBusinessKey({
            artifactExternalId: notice.artifactId,
            ownerKind: audience.ownerKind,
            ownerExternalId: audience.ownerExternalId,
            userExternalId: recipient.externalId,
          }),
          artifactExternalId: notice.artifactId,
          sharerName,
          artifactTitle,
          audienceName: audience.name,
        });
        counts.sent += 1;
      } catch (caught: unknown) {
        counts.failed += 1;
        warn('shared_artifact_share_email.recipient_failed', {
          ...meta,
          errorName: caught instanceof Error ? caught.name : typeof caught,
        });
      }
    }
    const last = page[page.length - 1];
    if (last === undefined || page.length < pageSize) break;
    cursor = last.id;
  }
  info('shared_artifact_share_email.delivered', { ...meta, ...counts });
  return counts;
}
