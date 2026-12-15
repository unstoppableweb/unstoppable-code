import { z } from 'zod';

import {
  CanopyStreamCursorSchema,
  CanopyStreamEndSchema,
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
  defineCanopyStream,
  defineCanopyStreamRegistry,
} from '../../definitions';
import {
  CanopyErrorPayloadSchema,
  CanopyQueryRetryDirectiveSchema,
} from '../../errors';
import { inherentOperationErrorSchema } from '../shared';
import {
  CampaignConfigGetParamsSchema,
  CampaignConfigSnapshotSchema,
  NotificationEventsParamsSchema,
  SpaceNotificationPolicyEventSchema,
  SpaceNotificationPolicySetParamsSchema,
  SpaceNotificationPolicySetResultSchema,
  SpaceNotificationPolicySnapshotSchema,
  SpaceNotificationScopeSchema,
  SpaceNotificationSpacesPublishParamsSchema,
  SpaceNotificationSpacesPublishResultSchema,
} from './schemas';

/**
 * CAN-9905: only the launching desktop's proven peer (Electron main) holds
 * it. Main mirrors both replicas for native delivery and the campaign
 * scheduler, and relays its windows' reads and saves.
 */
export const NOTIFICATION_GRANTS = {
  desktop: 'core.notification.desktop',
} as const;

export const NOTIFICATION_ERROR_CODES = {
  /** The notification service is shutting down. */
  CLOSED: 'core.notification.closed',
} as const;

const NotificationQueryErrorSchema = CanopyErrorPayloadSchema.extend({
  code: z.enum([NOTIFICATION_ERROR_CODES.CLOSED]).optional(),
  retry: CanopyQueryRetryDirectiveSchema,
});

const NotificationEventsOpenResultSchema = z.strictObject({
  subscriptionId: z.string().min(1).max(512),
  acceptedCursor: CanopyStreamCursorSchema.nullable(),
});

const NotificationEventsEndSchema = CanopyStreamEndSchema.extend({
  error: NotificationQueryErrorSchema.nullable(),
});

const instructionError = inherentOperationErrorSchema([
  NOTIFICATION_ERROR_CODES.CLOSED,
]);

// The census reads each definition's fields as literals, so they are written
// out on every definition rather than spread from a shared object.
export const CORE_NOTIFICATION_QUERY_DEFINITIONS = defineCanopyQueryRegistry(
  'core',
  {
    'core.notification.campaignConfig.get': defineCanopyQuery({
      plane: 'core',
      domain: 'notification',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: ['core.notification.desktop'],
      params: CampaignConfigGetParamsSchema,
      result: CampaignConfigSnapshotSchema,
      error: NotificationQueryErrorSchema,
    }),
  },
);

export const CORE_NOTIFICATION_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.notification.spacePolicy.refresh': defineCanopyInstruction({
      plane: 'core',
      domain: 'notification',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: ['core.notification.desktop'],
      params: SpaceNotificationScopeSchema,
      result: SpaceNotificationPolicySnapshotSchema,
      error: instructionError,
    }),
    'core.notification.spacePolicy.set': defineCanopyInstruction({
      plane: 'core',
      domain: 'notification',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: ['core.notification.desktop'],
      params: SpaceNotificationPolicySetParamsSchema,
      result: SpaceNotificationPolicySetResultSchema,
      error: instructionError,
    }),
    'core.notification.spacePolicy.spaces.publish': defineCanopyInstruction({
      plane: 'core',
      domain: 'notification',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: ['core.notification.desktop'],
      params: SpaceNotificationSpacesPublishParamsSchema,
      result: SpaceNotificationSpacesPublishResultSchema,
      error: instructionError,
    }),
  });

export const CORE_NOTIFICATION_STREAM_DEFINITIONS = defineCanopyStreamRegistry(
  'core',
  {
    'core.notification.spacePolicy.events': defineCanopyStream({
      plane: 'core',
      domain: 'notification',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: ['core.notification.desktop'],
      params: NotificationEventsParamsSchema,
      openResult: NotificationEventsOpenResultSchema,
      item: SpaceNotificationPolicyEventSchema,
      end: NotificationEventsEndSchema,
      error: NotificationQueryErrorSchema,
    }),
    'core.notification.campaignConfig.events': defineCanopyStream({
      plane: 'core',
      domain: 'notification',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: ['core.notification.desktop'],
      params: NotificationEventsParamsSchema,
      openResult: NotificationEventsOpenResultSchema,
      item: CampaignConfigSnapshotSchema,
      end: NotificationEventsEndSchema,
      error: NotificationQueryErrorSchema,
    }),
  },
);
