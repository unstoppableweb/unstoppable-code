import 'server-only';
import { after } from 'next/server';
import { isSharedArtifactsEnabledForPublisher } from '@/lib/feature-flags/shared-artifacts';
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

/**
 * Emails the members of a team or organization when an artifact is shared
 * with it (docs/shared-artifacts.md, "Share emails"). Two writes trigger it:
 * a create for a team or organization, and an audience change to one. Only
 * people who did not reach the previous owner are emailed, the sharer never
 * is, and recipients can opt out (`users.artifact_share_emails_enabled`).
 *
 * Membership is read at send time. There is no sent record: a move away and
 * back emails the people outside the intermediate owner again, which is
 * accepted.
 */

/** An artifact owner, as columns. Ids only, never a row or a transaction. */
export interface ShareNoticeOwner {
  readonly ownerType: SharedArtifactOwnerType;
  readonly ownerUserId: number | null;
  readonly ownerOrganizationTeamId: number | null;
  readonly ownerOrganizationId: number | null;
  /** `canReachOwner` reads it for a team owner. */
  readonly governingOrganizationId: number | null;
}

export interface SharedArtifactShareNotice {
  /** The artifact's external id. */
  readonly artifactId: string;
  readonly actorUserId: number;
  readonly newOwner: ShareNoticeOwner;
  /** `null` on create. */
  readonly previousOwner: ShareNoticeOwner | null;
}

/** The owner columns of a row or a resolved audience, as a notice owner. */
export function shareNoticeOwnerOf(owner: ShareNoticeOwner): ShareNoticeOwner {
  return {
    ownerType: owner.ownerType,
    ownerUserId: owner.ownerUserId,
    ownerOrganizationTeamId: owner.ownerOrganizationTeamId,
    ownerOrganizationId: owner.ownerOrganizationId,
    governingOrganizationId: owner.governingOrganizationId,
  };
}

/** Whether a share to this owner emails anyone: teams and organizations only. */
export function isShareNotifiableOwner(owner: ShareNoticeOwner): boolean {
  return owner.ownerType === 'TEAM' || owner.ownerType === 'ORGANIZATION';
}

/** Recipients are read in pages so a large organization never loads at once. */
export const SHARE_RECIPIENT_PAGE_SIZE = 200;

/** Matches the worker schema's name limits. */
const MAX_DISPLAY_LENGTH = 256;
const SHARER_FALLBACK = 'A teammate';
const TITLE_FALLBACK = 'Untitled';

/** Matches `DELIVERABLE_USER_WHERE` in `lib/digests/digest-email.ts`. */
const DELIVERABLE_USER_WHERE = {
  status: 'ACTIVE',
  isServiceAccount: false,
  isAnonymous: false,
} as const;

const log = loggerFor('shared-artifacts/share-notify');

type ShareNotifyScheduler = (task: () => Promise<void>) => void;

/**
 * Runs the work after the response, like the shared-item update emails.
 * Outside a request (a script or background job) Next's `after()` throws, so
 * the work runs detached instead. The task never rejects.
 */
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
  } catch {
    // Observability must never reach the sharer's write.
  }
}

function info(event: string, meta: Record<string, unknown>): void {
  try {
    log.info(event, meta);
  } catch {
    // Observability must never reach the sharer's write.
  }
}

/**
 * Schedule share emails after the caller's transaction commits. Never throws,
 * synchronously or asynchronously, into the caller.
 */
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
  skippedFlagOff: number;
}

/** Trims, collapses whitespace and caps at the worker's limit. */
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

/**
 * The artifact as it is now, or `null` when this share no longer stands: the
 * artifact is gone, taken down or tombstoned, or a later move superseded it.
 */
async function currentSharedRow(
  notice: SharedArtifactShareNotice,
): Promise<ArtifactRow | null> {
  const row = await readArtifact(prisma, notice.artifactId);
  if (row === null || row.takenDownAt !== null || isTombstoned(row)) {
    return null;
  }
  return sameOwner(row, notice.newOwner) ? row : null;
}

/** The previous owner with its governing organization's live tombstone. */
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

/** Who could be emailed for this owner, before the per-recipient checks. */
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
      // A refunded seat leaves an orphaned team row, so the organization
      // membership is required too (lib/digests/digest-rollup.ts).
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

/**
 * Send the share emails for one notice. Exported for tests; production calls
 * {@link notifySharedArtifactShared}. Recipients are sent to one at a time,
 * and the artifact is re-checked before each page so a long send stops soon
 * after an unshare, a takedown or another move. Logs carry ids and counts,
 * never an address, a name or the title.
 */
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
    skippedFlagOff: 0,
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
    // The worker's schema would reject every event as a permanent failure.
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
        // The final access check, against the row reloaded for this page.
        if (!canReachOwner(viewer, current)) {
          counts.skippedNoAccess += 1;
          continue;
        }
        if (previous !== null && canReachOwner(viewer, previous)) {
          counts.skippedHadAccess += 1;
          continue;
        }
        // Despite its name, this evaluates the flag in the context of any
        // account id, as the session check does for that person.
        if (!(await isSharedArtifactsEnabledForPublisher(recipient.id))) {
          counts.skippedFlagOff += 1;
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
        // One recipient's failure must not cost the rest their email. Log
        // the error's name only: never the address, a name or the title.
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
