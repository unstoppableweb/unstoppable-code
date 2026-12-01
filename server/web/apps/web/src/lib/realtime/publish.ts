// ---------------------------------------------------------------------------
// Real-time publish API (CAN-387).
//
// `publishRealtimeEvent` is the single server-side entry point producers call
// to push an owner-scoped event. It:
//   1. INSERTs the durable row (owner columns derived from the scope), idempotent
//      on `event_id` via `ON CONFLICT DO NOTHING RETURNING id`; and
//   2. fires a `pg_notify` with an id-only payload so the cross-pod backplane
//      can wake the matching subscribers.
//
// The row read is gated separately by `ownerPredicate` (see `sse-core.ts`); the
// NOTIFY payload here is identity-only and never carries the row body. The
// NOTIFY payload value is always a bound parameter, never string-concatenated.
// ---------------------------------------------------------------------------

import { prisma } from '@/lib/prisma';
import { Prisma } from '../../../generated/client';
import type { TelemetryRollupScope } from '@/lib/telemetry/telemetry-rollup';
import {
  REALTIME_NOTIFY_MAX_BYTES,
  type RealtimeEventType,
} from '@canopy/protocol/realtime';
import type { RealtimeNotifyPayload } from './subscriber-registry';

const REALTIME_CHANNEL = 'realtime_events';

interface ResolvedOwnerFilter {
  ownerType: 'USER' | 'TEAM' | 'ORGANIZATION';
  ownerUserId: number | null;
  ownerOrganizationTeamId: number | null;
  ownerOrganizationId: number | null;
}

export interface PublishRealtimeEventInput {
  type: RealtimeEventType;
  /** Producer-generated idempotency key; duplicate inserts are dropped. */
  eventId: string;
  /** Defaults to now when omitted. */
  occurredAt?: Date;
  payload: unknown;
}

export interface PublishRealtimeEventResult {
  /** The durable sequence id, or null when the row was a duplicate no-op. */
  id: number | null;
  published: boolean;
}

/**
 * Remove durable realtime rows for one owner scope and producer-owned event-id
 * prefix. Used when a durable resource moves between audiences so the prior
 * audience cannot replay stale scoped notifications.
 */
export async function revokeRealtimeEventsByPrefix(
  scope: TelemetryRollupScope,
  eventIdPrefix: string,
): Promise<number> {
  const filter = resolveOwnerFilter(scope);
  const result = await prisma.realtimeEvent.deleteMany({
    where: {
      eventId: { startsWith: eventIdPrefix },
      ownerType: filter.ownerType,
      ownerUserId: filter.ownerUserId,
      ownerOrganizationTeamId: filter.ownerOrganizationTeamId,
      ownerOrganizationId: filter.ownerOrganizationId,
    },
  });
  return result.count;
}

interface InsertedRow {
  id: number;
}

function requireOwnerId(
  value: number | null | undefined,
  ownerType: ResolvedOwnerFilter['ownerType'],
): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    throw new Error(
      `Cannot publish realtime ${ownerType} event without a resolved integer owner id`,
    );
  }
  return value;
}

function resolveOwnerFilter(scope: TelemetryRollupScope): ResolvedOwnerFilter {
  if (scope.kind === 'user-global') {
    // A user-global scope is a read-only public-profile rollup scope; it never
    // maps to a NOTIFY payload's owner identity, so this is unreachable at
    // runtime.
    throw new Error('Cannot publish a realtime event for a user-global scope');
  }
  if (scope.kind === 'team-members') {
    // Realtime NOTIFY is always single-owner (a concrete row's owner identity).
    // A team-members scope is only ever a subscriber scope, never a publish
    // scope, so this is unreachable at runtime.
    throw new Error('Cannot publish a realtime event for a team-members scope');
  }
  switch (scope.ownerType) {
    case 'USER':
      return {
        ownerType: 'USER',
        ownerUserId: requireOwnerId(scope.ownerUserId, 'USER'),
        ownerOrganizationTeamId: null,
        ownerOrganizationId: null,
      };
    case 'TEAM':
      return {
        ownerType: 'TEAM',
        ownerUserId: null,
        ownerOrganizationTeamId: requireOwnerId(
          scope.ownerOrganizationTeamId,
          'TEAM',
        ),
        ownerOrganizationId: null,
      };
    case 'ORGANIZATION':
      return {
        ownerType: 'ORGANIZATION',
        ownerUserId: null,
        ownerOrganizationTeamId: null,
        ownerOrganizationId: requireOwnerId(
          scope.ownerOrganizationId,
          'ORGANIZATION',
        ),
      };
  }
}

/**
 * Publish an owner-scoped real-time event. Durable-insert first, then NOTIFY.
 * A duplicate `eventId` is a no-op (no insert, no NOTIFY) so producer retries
 * are safe.
 */
export async function publishRealtimeEvent(
  scope: TelemetryRollupScope,
  input: PublishRealtimeEventInput,
  client: Pick<Prisma.TransactionClient, '$queryRaw' | '$executeRaw'> = prisma,
): Promise<PublishRealtimeEventResult> {
  const filter = resolveOwnerFilter(scope);
  const occurredAt = input.occurredAt ?? new Date();
  const payloadJson = JSON.stringify(input.payload ?? null);

  const inserted = await client.$queryRaw<InsertedRow[]>(Prisma.sql`
    INSERT INTO realtime_events (
      event_id,
      type,
      payload,
      occurred_at,
      owner_type,
      owner_user_id,
      owner_organization_team_id,
      owner_organization_id
    )
    VALUES (
      ${input.eventId},
      ${input.type},
      ${payloadJson}::jsonb,
      ${occurredAt},
      ${filter.ownerType}::"TelemetryOwnerType",
      ${filter.ownerUserId ?? null},
      ${filter.ownerOrganizationTeamId ?? null},
      ${filter.ownerOrganizationId ?? null}
    )
    ON CONFLICT (event_id) DO NOTHING
    RETURNING id
  `);

  const id = inserted[0]?.id;
  if (id === undefined) {
    return { id: null, published: false };
  }

  const notifyPayload: RealtimeNotifyPayload = {
    id,
    ownerType: filter.ownerType,
    ownerUserId: filter.ownerUserId ?? null,
    ownerOrganizationTeamId: filter.ownerOrganizationTeamId ?? null,
    ownerOrganizationId: filter.ownerOrganizationId ?? null,
  };
  const notifyJson = JSON.stringify(notifyPayload);

  if (Buffer.byteLength(notifyJson, 'utf8') > REALTIME_NOTIFY_MAX_BYTES) {
    throw new Error(
      `Realtime NOTIFY payload exceeds ${REALTIME_NOTIFY_MAX_BYTES} bytes`,
    );
  }

  await client.$executeRaw(
    Prisma.sql`SELECT pg_notify(${REALTIME_CHANNEL}, ${notifyJson})`,
  );

  return { id, published: true };
}
