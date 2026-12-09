import { resolveTrustedClientIp } from '@/lib/client-ip';
import { isUuid } from '@/lib/uuid';
import { recordShareEvent } from '@/lib/share-analytics/share-analytics-service';
import type {
  ShareEventAudience,
  ShareEventEntityType,
  ShareEventType,
} from '../../../generated/client';

/**
 * Desktop-handoff funnel events (CAN-2361 v2):
 * CTA_CLICKED (web) → APP_OPENED → INSTALLED → TRY_NOW (desktop), joined per
 * `entityExternalId`. The web CTA reports via a same-origin beacon; the
 * desktop app posts to the same route, anonymously when signed out —
 * accepted deliberately so the funnel does not undercount signed-out opens.
 *
 * Privacy: ids and enums only, per the `share_events` schema invariant.
 */

const HANDOFF_ENTITY_TYPES = [
  'SKILL',
  'PIPELINE',
  'PLUGIN',
  'AGENT',
  'BOT',
  'WORKSPACE_TEMPLATE',
  'AUTOMATION',
  'COLLECTION',
] as const;
const HANDOFF_EVENT_TYPES = [
  'CTA_CLICKED',
  'APP_OPENED',
  'INSTALLED',
  'TRY_NOW',
] as const;
const HANDOFF_AUDIENCES = ['PUBLIC', 'TEAM', 'ORGANIZATION'] as const;

type HandoffEntityType = Extract<
  ShareEventEntityType,
  (typeof HANDOFF_ENTITY_TYPES)[number]
>;
type HandoffEventType = Extract<
  ShareEventType,
  (typeof HANDOFF_EVENT_TYPES)[number]
>;
type HandoffAudience = Extract<
  ShareEventAudience,
  (typeof HANDOFF_AUDIENCES)[number]
>;

export interface ShareHandoffEvent {
  entityType: HandoffEntityType;
  eventType: HandoffEventType;
  audience: HandoffAudience;
  entityExternalId: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isOneOf<T extends string>(
  list: readonly T[],
  value: unknown,
): value is T {
  return list.some((allowed) => allowed === value);
}

/** Strict body parse; anything off-shape is null (the route 400s). */
export function parseShareHandoffEvent(
  value: unknown,
): ShareHandoffEvent | null {
  if (!isRecord(value)) return null;
  const { entityType, eventType, entityExternalId } = value;
  const audience = value.audience ?? 'PUBLIC';
  if (
    !isOneOf(HANDOFF_ENTITY_TYPES, entityType) ||
    !isOneOf(HANDOFF_EVENT_TYPES, eventType) ||
    !isOneOf(HANDOFF_AUDIENCES, audience) ||
    typeof entityExternalId !== 'string' ||
    !isUuid(entityExternalId)
  ) {
    return null;
  }
  return {
    entityType,
    eventType,
    audience,
    entityExternalId: entityExternalId.toLowerCase(),
  };
}

/**
 * Records one funnel event. Surface is derived server-side — the client never
 * chooses it: the CTA click happens on the web page, everything else in the
 * desktop app.
 */
export async function recordShareHandoffEvent(
  event: ShareHandoffEvent,
  actorUserId: number | null,
): Promise<void> {
  await recordShareEvent({
    entityType: event.entityType,
    eventType: event.eventType,
    surface: event.eventType === 'CTA_CLICKED' ? 'WEB' : 'DESKTOP',
    audience: event.audience,
    entityExternalId: event.entityExternalId,
    actorUserId,
  });
}

// ---------------------------------------------------------------------------
// Coarse per-IP backstop for the unauthenticated beacon route. Same pattern
// and rationale as `@/lib/mobile/rate-limit`: in-memory, per-instance,
// deliberately generous — it bounds a single client hammering the endpoint,
// not determined abuse (the events are ids+enums noise at worst).
// ---------------------------------------------------------------------------

const RATE_LIMIT_MAX = 120;
const RATE_LIMIT_WINDOW_MS = 60 * 1000;

interface RateLimitBucket {
  count: number;
  windowStartedAt: number;
}

// Entries are never evicted: one tiny struct per distinct IP, bounded by pod
// restart cadence — the `mobile/rate-limit` precedent this mirrors made the
// same trade-off.
const buckets = new Map<string, RateLimitBucket>();

export function consumeShareHandoffRateLimit(request: Request): boolean {
  // Callers with no resolvable client address all share the `ip:unknown`
  // bucket — acceptable for a backstop limiter on fire-and-forget beacons (a
  // shared-bucket 429 just drops noise counts); this is not an abuse control.
  const key = `ip:${resolveTrustedClientIp(request) ?? 'unknown'}`;
  const now = Date.now();
  const existing = buckets.get(key);
  if (!existing || now - existing.windowStartedAt >= RATE_LIMIT_WINDOW_MS) {
    buckets.set(key, { count: 1, windowStartedAt: now });
    return false;
  }
  existing.count += 1;
  return existing.count > RATE_LIMIT_MAX;
}
