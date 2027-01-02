import { z } from 'zod';

export const spaceNotificationLevelSchema = z.enum([
  'all',
  'attention',
  'mute',
]);
export type SpaceNotificationLevel = z.infer<
  typeof spaceNotificationLevelSchema
>;
export const spaceNotificationClassSchema = z.enum([
  'attention',
  'failure',
  'routine',
]);
export type SpaceNotificationClass = z.infer<
  typeof spaceNotificationClassSchema
>;

export const setSpaceNotificationPreferenceSchema = z
  .object({
    expectedRevision: z.number().int().nonnegative().max(2_147_483_646),
    override: spaceNotificationLevelSchema.nullable(),
  })
  .strict();
export type SetSpaceNotificationPreference = z.infer<
  typeof setSpaceNotificationPreferenceSchema
>;

export const notificationSpaceProvenanceSchema = z
  .object({
    version: z.literal(1),
    producerId: z.string().min(1).max(128),
    workspaceId: z.string().min(1).max(128),
    spaceId: z.string().min(1).max(128),
    enforcementVersion: z.literal(1),
  })
  .strict();
export type NotificationSpaceProvenance = z.infer<
  typeof notificationSpaceProvenanceSchema
>;

export const spaceNotificationSourceSchema = z
  .object({
    workspaceId: notificationSpaceProvenanceSchema.shape.workspaceId,
    spaceId: notificationSpaceProvenanceSchema.shape.spaceId,
  })
  .strict();
export type SpaceNotificationSource = z.infer<
  typeof spaceNotificationSourceSchema
>;
export const SPACE_NOTIFICATION_SYNC_MAX_SPACES = 500;
export const SPACE_NOTIFICATION_SYNC_WINDOW_MS = 24 * 60 * 60 * 1000;
export const syncProducerSpaceNotificationsSchema = z
  .object({
    spaces: z
      .array(spaceNotificationSourceSchema)
      .max(SPACE_NOTIFICATION_SYNC_MAX_SPACES),
  })
  .strict();
export type SyncProducerSpaceNotifications = z.infer<
  typeof syncProducerSpaceNotificationsSchema
>;

export interface SpaceNotificationTransition {
  revision: number;
  effectiveAt: string;
  priorOverride: SpaceNotificationLevel | null;
  nextOverride: SpaceNotificationLevel | null;
}
export interface SpaceNotificationSnapshot {
  spaceId: string;
  revision: number;
  override: SpaceNotificationLevel | null;
  effectiveLevel: SpaceNotificationLevel;
  writesEnabled: boolean;
  transitions: SpaceNotificationTransition[];
  nextRevision: number | null;
}
export interface SpaceNotificationSourcePolicy extends SpaceNotificationSource {
  policy: SpaceNotificationSnapshot;
}
export interface SpaceNotificationProducerSyncResult {
  serverTime: string;
  transitionsSince: string;
  writesEnabled: boolean;
  spaces: SpaceNotificationSourcePolicy[];
}
export type SpaceNotificationPolicyOutcome =
  | 'eligible'
  | 'suppressed'
  | 'cancelled';

export function allowsSpaceNotification(
  override: SpaceNotificationLevel | null,
  eventClass: SpaceNotificationClass,
): boolean {
  const level = override ?? 'all';
  return level === 'all' || (level === 'attention' && eventClass !== 'routine');
}

function overrideAt(
  timestamp: number,
  ordered: readonly SpaceNotificationTransition[],
  current: SpaceNotificationLevel | null | undefined,
): SpaceNotificationLevel | null {
  let state: SpaceNotificationLevel | null | undefined;
  for (const transition of ordered) {
    if (Date.parse(transition.effectiveAt) <= timestamp)
      state = transition.nextOverride;
  }
  if (state !== undefined) return state;
  if (current === undefined) return null;
  return ordered[0] ? ordered[0].priorOverride : current;
}

function evaluateAtTime(
  eventClass: SpaceNotificationClass,
  occurredAt: string,
  ordered: readonly SpaceNotificationTransition[],
  current: SpaceNotificationLevel | null | undefined,
): SpaceNotificationPolicyOutcome {
  const timestamp = Date.parse(occurredAt);
  if (!Number.isFinite(timestamp)) return 'suppressed';
  const tiedRestriction = ordered.some(
    (t) =>
      Date.parse(t.effectiveAt) === timestamp &&
      !allowsSpaceNotification(t.nextOverride, eventClass),
  );
  if (
    tiedRestriction ||
    !allowsSpaceNotification(
      overrideAt(timestamp, ordered, current),
      eventClass,
    )
  )
    return 'suppressed';
  return ordered.some(
    (t) =>
      Date.parse(t.effectiveAt) > timestamp &&
      !allowsSpaceNotification(t.nextOverride, eventClass),
  )
    ? 'cancelled'
    : 'eligible';
}

export function evaluateSpaceNotification(
  eventClass: SpaceNotificationClass,
  occurrence: { occurredAt: string; revision?: number },
  transitions: readonly SpaceNotificationTransition[],
  current?: SpaceNotificationLevel | null,
): SpaceNotificationPolicyOutcome {
  const ordered = [...transitions].sort((a, b) => a.revision - b.revision);
  if (occurrence.revision === undefined) {
    return evaluateAtTime(eventClass, occurrence.occurredAt, ordered, current);
  }
  let atOccurrence: SpaceNotificationLevel | null =
    current === undefined
      ? null
      : ordered[0]
        ? ordered[0].priorOverride
        : current;
  for (const transition of ordered) {
    if (transition.revision <= occurrence.revision)
      atOccurrence = transition.nextOverride;
  }
  if (!allowsSpaceNotification(atOccurrence, eventClass)) return 'suppressed';
  return ordered.some(
    (t) =>
      t.revision > (occurrence.revision ?? 0) &&
      !allowsSpaceNotification(t.nextOverride, eventClass),
  )
    ? 'cancelled'
    : 'eligible';
}
