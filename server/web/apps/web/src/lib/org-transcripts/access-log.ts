import { z } from 'zod';
import {
  ORG_TRANSCRIPT_LIST_DEFAULT_LIMIT,
  ORG_TRANSCRIPT_LIST_MAX_LIMIT,
  type OrgTranscriptAccessEvent,
  type OrgTranscriptAccessEventsListResult,
  type OrgTranscriptMember,
} from '@canopy/protocol/canopy-core';
import type {
  OrganizationTranscriptAccessEventType,
  Prisma,
} from '../../../generated/client';
import { prisma } from '@/lib/prisma';
import type { OrgTranscriptAccess } from './authz';
import { OrgTranscriptError } from './errors';

type AccessLogClient = Pick<
  Prisma.TransactionClient,
  'organizationTranscriptAccessEvent'
>;

export interface RecordOrgTranscriptAccessInput {
  eventType: OrganizationTranscriptAccessEventType;
  subjectUserId?: number | null;
  sessionRef?: string | null;
  sessionBranchName?: string | null;
  exportId?: number | null;
  sessionCount?: number | null;
  format?: 'md' | 'jsonl' | null;
}

/**
 * Records one access event. Fail closed: callers write it before any
 * transcript content leaves the server, and a failed write fails the read.
 * Never stores transcript text.
 */
export async function recordOrgTranscriptAccess(
  access: OrgTranscriptAccess,
  input: RecordOrgTranscriptAccessInput,
  client: AccessLogClient = prisma,
): Promise<void> {
  await client.organizationTranscriptAccessEvent.create({
    data: {
      organizationId: access.orgId,
      actorUserId: access.userId,
      eventType: input.eventType,
      subjectUserId: input.subjectUserId ?? null,
      sessionRef: input.sessionRef ?? null,
      sessionBranchName: input.sessionBranchName ?? null,
      exportId: input.exportId ?? null,
      sessionCount: input.sessionCount ?? null,
      format: input.format ?? null,
    },
  });
}

const EVENT_TYPE: Record<
  OrganizationTranscriptAccessEventType,
  OrgTranscriptAccessEvent['type']
> = {
  SESSION_VIEWED: 'session_viewed',
  SESSION_DOWNLOADED: 'session_downloaded',
  EXPORT_REQUESTED: 'export_requested',
  EXPORT_DOWNLOADED: 'export_downloaded',
  EXPORT_DELETED: 'export_deleted',
};

const idCursorSchema = z.strictObject({
  v: z.literal(1),
  id: z.number().int().positive(),
});

/** Opaque newest-first cursor over a numeric id. */
export function encodeIdCursor(id: number): string {
  return Buffer.from(JSON.stringify({ v: 1, id })).toString('base64url');
}

export function decodeIdCursor(raw: string): number {
  try {
    const parsed = idCursorSchema.safeParse(
      JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')),
    );
    if (parsed.success) return parsed.data.id;
  } catch {
    // Fall through to the typed refusal.
  }
  throw new OrgTranscriptError('invalid', 'Invalid cursor');
}

export function clampListLimit(limit: number | undefined): number {
  return Math.min(
    Math.max(1, limit ?? ORG_TRANSCRIPT_LIST_DEFAULT_LIMIT),
    ORG_TRANSCRIPT_LIST_MAX_LIMIT,
  );
}

interface UserRef {
  id: number;
  externalId: string;
  name: string | null;
  email: string;
}

/** Resolves user rows to members; a user without membership is a former member. */
export async function resolveMembers(
  orgId: number,
  users: readonly (UserRef | null)[],
): Promise<Map<number, OrgTranscriptMember>> {
  const ids = [
    ...new Set(users.flatMap((user) => (user === null ? [] : [user.id]))),
  ];
  if (ids.length === 0) return new Map();
  // personal-org-memberships: authorization -- labels former members by
  // their membership in this one organization, which the caller authorized.
  const memberships = await prisma.organizationUser.findMany({
    where: { organizationId: orgId, userId: { in: ids } },
    select: { userId: true },
  });
  const present = new Set(memberships.map((row) => row.userId));
  const result = new Map<number, OrgTranscriptMember>();
  for (const user of users) {
    if (user === null || result.has(user.id)) continue;
    result.set(user.id, {
      id: user.externalId,
      name: user.name ?? user.email,
      formerMember: !present.has(user.id),
    });
  }
  return result;
}

/** A deleted user account reads as a former member with no name. */
export const DELETED_MEMBER: OrgTranscriptMember = {
  id: null,
  name: null,
  formerMember: true,
};

const USER_SELECT = {
  id: true,
  externalId: true,
  name: true,
  email: true,
} as const;

/** The access log, newest first, with names resolved at read time. */
export async function listOrgTranscriptAccessEvents(
  access: OrgTranscriptAccess,
  input: { cursor?: string; limit?: number },
): Promise<OrgTranscriptAccessEventsListResult> {
  const limit = clampListLimit(input.limit);
  const beforeId =
    input.cursor === undefined ? undefined : decodeIdCursor(input.cursor);
  const rows = await prisma.organizationTranscriptAccessEvent.findMany({
    where: {
      organizationId: access.orgId,
      ...(beforeId === undefined ? {} : { id: { lt: beforeId } }),
    },
    orderBy: { id: 'desc' },
    take: limit + 1,
    select: {
      id: true,
      externalId: true,
      eventType: true,
      createdAt: true,
      sessionRef: true,
      sessionBranchName: true,
      sessionCount: true,
      format: true,
      actor: { select: USER_SELECT },
      subject: { select: USER_SELECT },
      export: { select: { createdAt: true } },
    },
  });
  const page = rows.slice(0, limit);
  const members = await resolveMembers(
    access.orgId,
    page.flatMap((row) => [row.actor, row.subject]),
  );
  const member = (user: UserRef | null) =>
    user === null ? DELETED_MEMBER : (members.get(user.id) ?? DELETED_MEMBER);
  const last = page.at(-1);
  return {
    events: page.map((row) => ({
      id: row.externalId,
      type: EVENT_TYPE[row.eventType],
      occurredAt: row.createdAt.toISOString(),
      actor: member(row.actor),
      subject:
        row.eventType === 'SESSION_VIEWED' ||
        row.eventType === 'SESSION_DOWNLOADED'
          ? member(row.subject)
          : null,
      sessionId: row.sessionRef,
      sessionBranchName: row.sessionBranchName,
      exportRequestedAt: row.export?.createdAt.toISOString() ?? null,
      sessionCount: row.sessionCount,
      format: row.format === 'md' || row.format === 'jsonl' ? row.format : null,
    })),
    nextCursor:
      rows.length > limit && last !== undefined
        ? encodeIdCursor(last.id)
        : null,
  };
}
