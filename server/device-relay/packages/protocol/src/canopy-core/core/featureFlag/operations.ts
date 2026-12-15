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
import {
  FeatureFlagContextRefreshParamsSchema,
  FeatureFlagDesktopStateSchema,
  FeatureFlagEventSchema,
  FeatureFlagEventsParamsSchema,
  FeatureFlagRetryRequestParamsSchema,
  FeatureFlagRetryRequestResultSchema,
  FeatureFlagSnapshotGetParamsSchema,
  FeatureFlagSnapshotGetResultSchema,
  FeatureFlagTargetingPublishParamsSchema,
  FeatureFlagTargetingPublishResultSchema,
  LabsChoiceSetParamsSchema,
  LabsEventSchema,
  LabsEventsParamsSchema,
  LabsExperimentsSnapshotSchema,
  LabsParamsSchema,
} from './schemas';
import { inherentOperationErrorSchema } from '../shared';

export const FEATURE_FLAG_GRANTS = {
  read: 'core.featureFlag.read',
  /**
   * CAN-9905: the evaluator's desktop controls (targeting publish, context
   * refresh, retry) and the `desktop` read scope. Only the launching
   * desktop's proven peer (Electron main) holds it.
   */
  desktop: 'core.featureFlag.desktop',
} as const;

export const FEATURE_FLAG_ERROR_CODES = {
  /** The events cursor is from another daemon epoch or past retention: read a snapshot first. */
  SNAPSHOT_REQUIRED: 'core.featureFlag.snapshotRequired',
  /** A targeting snapshot no newer than the one the evaluator holds (CAN-9905). */
  TARGETING_STALE: 'core.featureFlag.targetingStale',
  /** The `desktop` scope without the desktop grant (CAN-9905). */
  DESKTOP_SCOPE_REFUSED: 'core.featureFlag.desktopScopeRefused',
  /** The evaluator is shutting down (CAN-9905). */
  EVALUATOR_CLOSED: 'core.featureFlag.evaluatorClosed',
  /** A Labs choice the experiment state refuses; `details.reason` says why (CAN-9905). */
  LABS_CHOICE_REFUSED: 'core.featureFlag.labsChoiceRefused',
} as const;

export const FeatureFlagQueryErrorSchema = CanopyErrorPayloadSchema.extend({
  code: z
    .enum([
      FEATURE_FLAG_ERROR_CODES.SNAPSHOT_REQUIRED,
      FEATURE_FLAG_ERROR_CODES.DESKTOP_SCOPE_REFUSED,
    ])
    .optional(),
  details: z
    .strictObject({
      reason: z.enum(['SNAPSHOT_REQUIRED', 'DESKTOP_SCOPE_REFUSED']),
    })
    .optional(),
  retry: CanopyQueryRetryDirectiveSchema,
});

export const FeatureFlagEventsOpenResultSchema = z.strictObject({
  subscriptionId: z.string().min(1).max(512),
  acceptedCursor: CanopyStreamCursorSchema.nullable(),
});

export const FeatureFlagEventsEndSchema = CanopyStreamEndSchema.extend({
  error: FeatureFlagQueryErrorSchema.nullable(),
});

const featureFlag = {
  plane: 'core',
  domain: 'featureFlag',
  version: 1,
  placement: 'core-only',
} as const;

// The web core (CAN-4181 F4) and core-daemon (CAN-9905) serve these; the
// desktop dispatcher relays them to core-daemon.
export const CORE_FEATURE_FLAG_QUERY_DEFINITIONS = defineCanopyQueryRegistry(
  'core',
  {
    'core.featureFlag.snapshot.get': defineCanopyQuery({
      ...featureFlag,
      params: FeatureFlagSnapshotGetParamsSchema,
      result: FeatureFlagSnapshotGetResultSchema,
      error: FeatureFlagQueryErrorSchema,
      idempotency: 'inherent',
      requiredGrants: [FEATURE_FLAG_GRANTS.read],
    }),
  },
);

export const CORE_FEATURE_FLAG_STREAM_DEFINITIONS = defineCanopyStreamRegistry(
  'core',
  {
    'core.featureFlag.events': defineCanopyStream({
      ...featureFlag,
      idempotency: 'inherent',
      requiredGrants: [FEATURE_FLAG_GRANTS.read],
      params: FeatureFlagEventsParamsSchema,
      openResult: FeatureFlagEventsOpenResultSchema,
      item: FeatureFlagEventSchema,
      end: FeatureFlagEventsEndSchema,
      error: FeatureFlagQueryErrorSchema,
    }),
  },
);

// CAN-9905: Electron main's controls over the daemon evaluator. Only the
// launching desktop's proven peer holds the desktop grant; each is inherent,
// since a replay re-applies the same newest state.
export const CORE_FEATURE_FLAG_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.featureFlag.targeting.publish': defineCanopyInstruction({
      ...featureFlag,
      idempotency: 'inherent',
      requiredGrants: [FEATURE_FLAG_GRANTS.desktop],
      params: FeatureFlagTargetingPublishParamsSchema,
      result: FeatureFlagTargetingPublishResultSchema,
      error: inherentOperationErrorSchema([
        FEATURE_FLAG_ERROR_CODES.TARGETING_STALE,
        FEATURE_FLAG_ERROR_CODES.EVALUATOR_CLOSED,
      ]),
    }),
    'core.featureFlag.context.refresh': defineCanopyInstruction({
      ...featureFlag,
      idempotency: 'inherent',
      requiredGrants: [FEATURE_FLAG_GRANTS.desktop],
      params: FeatureFlagContextRefreshParamsSchema,
      result: FeatureFlagDesktopStateSchema,
      error: inherentOperationErrorSchema([
        FEATURE_FLAG_ERROR_CODES.EVALUATOR_CLOSED,
      ]),
    }),
    'core.featureFlag.retry.request': defineCanopyInstruction({
      ...featureFlag,
      idempotency: 'inherent',
      requiredGrants: [FEATURE_FLAG_GRANTS.desktop],
      params: FeatureFlagRetryRequestParamsSchema,
      result: FeatureFlagRetryRequestResultSchema,
      error: inherentOperationErrorSchema([
        FEATURE_FLAG_ERROR_CODES.EVALUATOR_CLOSED,
      ]),
    }),
  });

/**
 * The `core.featureFlag.*` query and instructions core-daemon serves and binds
 * to a client lease (CAN-9905); the `core.featureFlag.events` stream is not
 * listed here.
 */
export const CORE_FEATURE_FLAG_DAEMON_OPERATIONS = [
  'core.featureFlag.snapshot.get',
  'core.featureFlag.targeting.publish',
  'core.featureFlag.context.refresh',
  'core.featureFlag.retry.request',
] as const;

// CAN-9905: Labs experiments on core-daemon's evaluator, for the launching
// desktop's proven peer (Electron main) only.
export const CORE_FEATURE_FLAG_LABS_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.featureFlag.labs.snapshot.get': defineCanopyQuery({
      ...featureFlag,
      params: LabsParamsSchema,
      result: LabsExperimentsSnapshotSchema,
      error: FeatureFlagQueryErrorSchema,
      idempotency: 'inherent',
      requiredGrants: [FEATURE_FLAG_GRANTS.desktop],
    }),
  });

export const CORE_FEATURE_FLAG_LABS_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.featureFlag.labs.choice.set': defineCanopyInstruction({
      ...featureFlag,
      idempotency: 'inherent',
      requiredGrants: [FEATURE_FLAG_GRANTS.desktop],
      params: LabsChoiceSetParamsSchema,
      result: LabsExperimentsSnapshotSchema,
      error: inherentOperationErrorSchema([
        FEATURE_FLAG_ERROR_CODES.LABS_CHOICE_REFUSED,
      ]),
    }),
  });

export const CORE_FEATURE_FLAG_LABS_STREAM_DEFINITIONS =
  defineCanopyStreamRegistry('core', {
    'core.featureFlag.labs.events': defineCanopyStream({
      ...featureFlag,
      idempotency: 'inherent',
      requiredGrants: [FEATURE_FLAG_GRANTS.desktop],
      params: LabsEventsParamsSchema,
      openResult: FeatureFlagEventsOpenResultSchema,
      item: LabsEventSchema,
      end: FeatureFlagEventsEndSchema,
      error: FeatureFlagQueryErrorSchema,
    }),
  });
