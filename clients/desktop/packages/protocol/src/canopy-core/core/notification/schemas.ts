import { z } from 'zod';

import { CanopyStreamCursorSchema } from '../../definitions';
import { CanopyJsonValueSchema } from '../../errors';
import { spaceNotificationLevelSchema } from '../../../space-notifications';

// CAN-9905: per-space notification policy (CAN-3615) and the served campaign
// config (CAN-2765) on core-daemon. Electron main mirrors both read-only.

const id = z.string().min(1).max(512);
/** Far above what one install registers; bounds the replica on the wire. */
export const SPACE_NOTIFICATION_POLICY_MAX_SPACES = 10_000;
const MAX_TRANSITIONS = 1_000;

export const SpaceNotificationTransitionSchema = z.strictObject({
  revision: z.number().int().nonnegative(),
  effectiveAt: z.string().max(64),
  priorOverride: spaceNotificationLevelSchema.nullable(),
  nextOverride: spaceNotificationLevelSchema.nullable(),
});

export const SpaceNotificationSpaceStateSchema = z.strictObject({
  notificationSpaceId: id,
  revision: z.number().int().nonnegative(),
  override: spaceNotificationLevelSchema.nullable(),
  transitions: z.array(SpaceNotificationTransitionSchema).max(MAX_TRANSITIONS),
});

export const SpaceNotificationPolicySnapshotSchema = z.strictObject({
  accountKey: id.nullable(),
  writesEnabled: z.boolean(),
  serverOffsetMs: z.number(),
  syncedAt: z.string().max(64).nullable(),
  spaces: z
    .record(z.string().max(1_100), SpaceNotificationSpaceStateSchema)
    .refine(
      (spaces) =>
        Object.keys(spaces).length <= SPACE_NOTIFICATION_POLICY_MAX_SPACES,
      'Too many spaces.',
    ),
});
export type SpaceNotificationPolicySnapshotWire = z.infer<
  typeof SpaceNotificationPolicySnapshotSchema
>;

export const SpaceNotificationScopeSchema = z.strictObject({
  projectId: id,
  worktreeId: id,
});

export const SpaceNotificationPolicySetParamsSchema =
  SpaceNotificationScopeSchema.extend({
    override: spaceNotificationLevelSchema.nullable(),
    expectedRevision: z.number().int().nonnegative(),
  });

export const SpaceNotificationPolicySetResultSchema = z.strictObject({
  status: z.enum([
    'saved',
    'conflict',
    'unavailable',
    'disabled',
    'busy',
    'failed',
  ]),
  snapshot: SpaceNotificationPolicySnapshotSchema,
});

/**
 * One local space: a code worktree (`storageKey` when it predates UUID ids)
 * or a Cowork Work Entry. Main reads them; core-daemon reads no W5 state.
 */
export const SpaceNotificationHostSpaceSchema = z.strictObject({
  workspaceId: id,
  spaceId: id,
  storageKey: id.optional(),
});
export type SpaceNotificationHostSpace = z.infer<
  typeof SpaceNotificationHostSpaceSchema
>;

export const SpaceNotificationSpacesPublishParamsSchema = z.strictObject({
  /** The feature-scoped producer id, never the device id it derives from. */
  producerId: z.string().regex(/^[0-9a-f]{64}$/),
  spaces: z
    .array(SpaceNotificationHostSpaceSchema)
    .max(SPACE_NOTIFICATION_POLICY_MAX_SPACES),
  /** False when some project's spaces could not be read: nothing is pruned. */
  complete: z.boolean(),
  /**
   * `changed` syncs now, `focus` at most once per focus window, `facts` only
   * replaces the list the daemon's interval syncs.
   */
  reason: z.enum(['changed', 'focus', 'facts']),
});

export const SpaceNotificationSpacesPublishResultSchema = z.strictObject({});

export const NotificationEventsParamsSchema = z.strictObject({
  cursor: CanopyStreamCursorSchema.nullable(),
});

export const SpaceNotificationPolicyEventSchema = z.strictObject({
  snapshot: SpaceNotificationPolicySnapshotSchema,
});

export const CampaignConfigGetParamsSchema = z.strictObject({
  /** Also fetch the published document in the background. */
  refresh: z.boolean(),
});

/**
 * The last served document the protocol parser accepted, or null. Main maps
 * it onto its compiled campaign table and validates it again.
 */
export const CampaignConfigSnapshotSchema = z.strictObject({
  revision: z.number().int().nonnegative(),
  document: CanopyJsonValueSchema.nullable(),
});
