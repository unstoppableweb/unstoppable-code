import {
  CLOUD_PROJECT_EVENTS_PAGE_MAX,
  CloudProjectLifecycleEventSchema,
  formatCloudProjectEventCursor,
  type CloudProjectLifecycleEvent,
  type CloudProjectLifecycleEventsPage,
} from '@canopy/protocol/memory-sync';
import type { ProjectLifecycleRealtimeSignal } from '@canopy/protocol/realtime';
import { loggerFor } from '@/lib/logger';
import { publishRealtimeEvent } from '@/lib/realtime/publish';
import {
  Prisma,
  type TrackedWorkspaceLifecycleEventType,
} from '../../../../generated/client';

const logger = loggerFor('tracked-workspaces/project-lifecycle-events');

/** Users nudged for one project-wide event, at most. */
const PROJECT_AUDIENCE_MAX = 500;

const EVENT_TYPE: Record<
  CloudProjectLifecycleEvent['type'],
  TrackedWorkspaceLifecycleEventType
> = {
  renamed: 'RENAMED',
  repository_remote_changed: 'REPOSITORY_REMOTE_CHANGED',
  moved_to_organization: 'MOVED_TO_ORGANIZATION',
  moved_to_personal: 'MOVED_TO_PERSONAL',
  merged_duplicate: 'MERGED_DUPLICATE',
  archived: 'ARCHIVED',
  restored: 'RESTORED',
  instance_detached: 'INSTANCE_DETACHED',
  deleted: 'DELETED',
};

/** The users a project-wide event reaches: its owner and every live device. */
async function projectAudience(
  tx: Prisma.TransactionClient,
  trackedWorkspaceId: number,
): Promise<number[]> {
  const [workspace, instances] = await Promise.all([
    tx.trackedWorkspace.findUnique({
      where: { id: trackedWorkspaceId },
      select: { ownerUserId: true },
    }),
    tx.workspaceInstance.findMany({
      where: { trackedWorkspaceId, state: { not: 'DETACHED' } },
      select: { actorUserId: true },
      distinct: ['actorUserId'],
      take: PROJECT_AUDIENCE_MAX,
    }),
  ]);
  const users = new Set(instances.map((instance) => instance.actorUserId));
  if (workspace?.ownerUserId !== null && workspace?.ownerUserId !== undefined)
    users.add(workspace.ownerUserId);
  return [...users];
}

/**
 * The next position in a project's feed. The UPDATE holds the project row's
 * lock until the caller commits, so a concurrent event for the same project
 * waits and takes the following position: positions commit in order. Raw
 * SQL leaves `updated_at` alone, which project summaries report.
 */
async function nextEventPosition(
  tx: Prisma.TransactionClient,
  trackedWorkspaceId: number,
): Promise<{ seq: number; projectId: string }> {
  const [row] = await tx.$queryRaw<{ seq: number; projectId: string }[]>(
    Prisma.sql`
      UPDATE "tracked_workspaces"
      SET "lifecycle_event_seq" = "lifecycle_event_seq" + 1
      WHERE "id" = ${trackedWorkspaceId}
      RETURNING "lifecycle_event_seq" AS "seq", "external_id"::text AS "projectId"
    `,
  );
  if (row === undefined) throw new Error('The project no longer exists');
  return row;
}

/**
 * Append one event to a project's lifecycle feed and nudge its readers with
 * a `project.lifecycle` realtime signal. Both writes join the caller's
 * transaction, so the nudge (a NOTIFY) is delivered only if it commits.
 * `audienceUserId` keeps an event about one user's checkout to that user.
 */
export async function recordProjectLifecycleEvent(
  tx: Prisma.TransactionClient,
  input: {
    trackedWorkspaceId: number;
    audienceUserId: number | null;
    event: CloudProjectLifecycleEvent;
  },
): Promise<void> {
  const event = CloudProjectLifecycleEventSchema.parse(input.event);
  const occurredAt = new Date(event.at);
  const position = await nextEventPosition(tx, input.trackedWorkspaceId);
  const row = await tx.trackedWorkspaceLifecycleEvent.create({
    data: {
      trackedWorkspaceId: input.trackedWorkspaceId,
      seq: position.seq,
      audienceUserId: input.audienceUserId,
      type: EVENT_TYPE[event.type],
      payload: event,
      occurredAt,
    },
    select: { externalId: true },
  });
  const recipients =
    input.audienceUserId === null
      ? await projectAudience(tx, input.trackedWorkspaceId)
      : [input.audienceUserId];
  const signal: ProjectLifecycleRealtimeSignal = {
    projectId: position.projectId,
    cursor: formatCloudProjectEventCursor(position),
  };
  for (const ownerUserId of recipients) {
    await publishRealtimeEvent(
      { kind: 'owner', ownerType: 'USER', ownerUserId },
      {
        type: 'project.lifecycle',
        eventId: `project.lifecycle:${row.externalId}:${ownerUserId}`,
        occurredAt,
        payload: signal,
      },
      tx,
    );
  }
}

/** Where a project's feed stands: the cursor of its latest event. */
export async function currentProjectEventCursor(
  tx: Prisma.TransactionClient,
  trackedWorkspaceId: number,
): Promise<string> {
  const project = await tx.trackedWorkspace.findUniqueOrThrow({
    where: { id: trackedWorkspaceId },
    select: { externalId: true, lifecycleEventSeq: true },
  });
  return formatCloudProjectEventCursor({
    projectId: project.externalId,
    seq: project.lifecycleEventSeq,
  });
}

/** One page of a project's events the viewer may read, oldest first. */
export async function readProjectLifecycleEvents(
  client: Prisma.TransactionClient,
  input: {
    trackedWorkspaceId: number;
    projectExternalId: string;
    viewerUserId: number;
    afterSeq: number;
    limit?: number;
  },
): Promise<CloudProjectLifecycleEventsPage> {
  const limit = Math.min(
    Math.max(input.limit ?? CLOUD_PROJECT_EVENTS_PAGE_MAX, 1),
    CLOUD_PROJECT_EVENTS_PAGE_MAX,
  );
  const rows = await client.trackedWorkspaceLifecycleEvent.findMany({
    where: {
      trackedWorkspaceId: input.trackedWorkspaceId,
      seq: { gt: input.afterSeq },
      OR: [{ audienceUserId: null }, { audienceUserId: input.viewerUserId }],
    },
    orderBy: { seq: 'asc' },
    take: limit + 1,
    select: { externalId: true, seq: true, payload: true },
  });
  const page = rows.slice(0, limit);
  const cursorAt = (seq: number): string =>
    formatCloudProjectEventCursor({ projectId: input.projectExternalId, seq });
  const events: CloudProjectLifecycleEventsPage['events'] = [];
  for (const row of page) {
    const parsed = CloudProjectLifecycleEventSchema.safeParse(row.payload);
    if (parsed.success) {
      events.push({
        eventId: row.externalId,
        cursor: cursorAt(row.seq),
        event: parsed.data,
      });
    } else {
      logger.warn('Skipped an unreadable project lifecycle event', {
        eventId: row.externalId,
      });
    }
  }
  return {
    projectId: input.projectExternalId,
    events,
    nextCursor: cursorAt(page.at(-1)?.seq ?? input.afterSeq),
    hasMore: rows.length > limit,
  };
}
