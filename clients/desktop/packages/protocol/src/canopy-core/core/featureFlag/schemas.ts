import { z } from 'zod';

import {
  labsExperimentChoiceRequestSchema,
  labsExperimentIdSchema,
} from '../../../experiments';
import { CanopyStreamCursorSchema } from '../../definitions';

const FeatureFlagKeySchema = z.string().min(1).max(256);
const FeatureFlagKeysSchema = z.array(FeatureFlagKeySchema).max(512);

export const FeatureFlagValueSchema = z.union([
  z.boolean(),
  z.number().finite(),
  z.string().max(256),
]);

export const FeatureFlagValuesSchema = z.record(
  FeatureFlagKeySchema,
  FeatureFlagValueSchema,
);

export const FeatureFlagProvenanceSchema = z.strictObject({
  status: z.enum(['not_configured', 'initializing', 'ready', 'error']),
  initialized: z.boolean(),
  error: z.string().max(1024).nullable(),
});
export type FeatureFlagProvenance = z.output<
  typeof FeatureFlagProvenanceSchema
>;

export const FeatureFlagScopeSchema = z.enum(['core', 'desktop']);
export type FeatureFlagScope = z.output<typeof FeatureFlagScopeSchema>;

export const FeatureFlagDesktopStateSchema = z.strictObject({
  epoch: z.string().min(1).max(128),
  revision: z.number().int().nonnegative(),
  values: FeatureFlagValuesSchema,
  status: FeatureFlagProvenanceSchema.shape.status,
  initialized: z.boolean(),
  error: z.string().max(1024).nullable(),
  updatedAt: z.iso.datetime(),
  liveValues: FeatureFlagValuesSchema,
  contextIdentity: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .nullable(),
  contextGeneration: z.number().int().nonnegative(),
  retryAt: z.number().int().nonnegative().nullable(),
});
export type FeatureFlagDesktopState = z.output<
  typeof FeatureFlagDesktopStateSchema
>;

export const FeatureFlagSnapshotGetParamsSchema = z.strictObject({
  keys: FeatureFlagKeysSchema.optional(),
  scope: FeatureFlagScopeSchema.optional(),
});

export const FeatureFlagSnapshotGetResultSchema = z.strictObject({
  revision: z.number().int().nonnegative(),
  flags: FeatureFlagValuesSchema,
  provenance: FeatureFlagProvenanceSchema,
  evaluatedAt: z.iso.datetime(),
  desktop: FeatureFlagDesktopStateSchema.optional(),
});
export type FeatureFlagSnapshotGetResult = z.output<
  typeof FeatureFlagSnapshotGetResultSchema
>;

export const FeatureFlagEventsParamsSchema = z.strictObject({
  keys: FeatureFlagKeysSchema.optional(),
  cursor: CanopyStreamCursorSchema.nullable().optional(),
  scope: FeatureFlagScopeSchema.optional(),
});

export const FeatureFlagEventSchema = z.strictObject({
  revision: z.number().int().nonnegative(),
  changed: FeatureFlagValuesSchema,
  provenance: FeatureFlagProvenanceSchema,
  evaluatedAt: z.iso.datetime(),
  desktop: FeatureFlagDesktopStateSchema.optional(),
});
export type FeatureFlagEvent = z.output<typeof FeatureFlagEventSchema>;

const TargetingText = z.string().max(512);
const TargetingIds = z.array(z.string().min(1).max(512)).max(256);

export const FeatureFlagTargetingContextSchema = z.strictObject({
  kind: z.literal('user'),
  key: z.string().min(1).max(512),
  anonymous: z.boolean(),
  email: TargetingText.optional(),
  operatingSystem: z.string().min(1).max(64),
  architecture: z.string().min(1).max(64),
  appVersion: z.string().min(1).max(128),
  githubUserId: TargetingText.nullable().optional(),
  githubUsername: TargetingText.nullable().optional(),
  githubEmail: TargetingText.nullable().optional(),
  claudeEmail: TargetingText.nullable().optional(),
  codexEmail: TargetingText.nullable().optional(),
  canopyUserIds: TargetingIds.optional(),
  canopyUserEmails: TargetingIds.optional(),
  canopyOrganizationIds: TargetingIds,
  canopyTeamIds: TargetingIds,
});
export type FeatureFlagTargetingContext = z.output<
  typeof FeatureFlagTargetingContextSchema
>;

export const FeatureFlagTargetingPublishParamsSchema = z.strictObject({
  publisherId: z.string().min(1).max(128),
  version: z.number().int().positive(),
  clientSideId: z.string().max(256),
  context: FeatureFlagTargetingContextSchema,
  custodyAccountId: z.string().min(1).max(512).nullable().optional(),
  custodyGuest: z.boolean().optional(),
});
export type FeatureFlagTargetingPublishParams = z.output<
  typeof FeatureFlagTargetingPublishParamsSchema
>;

export const FeatureFlagTargetingPublishResultSchema = z.strictObject({
  version: z.number().int().nonnegative(),
});

export const FeatureFlagContextRefreshParamsSchema = z.strictObject({
  mode: z.enum(['refresh', 'invalidate']),
});

export const FeatureFlagRetryRequestParamsSchema = z.strictObject({
  trigger: z.enum(['window_focus', 'power_resume']),
});

export const FeatureFlagRetryRequestResultSchema = z.strictObject({});

export const LabsExperimentsSnapshotSchema = z.strictObject({
  generation: z.number().int().nonnegative(),
  revision: z.number().int().nonnegative(),
  scope: z.string().max(4096),
  ready: z.boolean(),
  choicesReady: z.boolean(),
  earlyAccessEnabled: z.boolean(),
  updatedAt: z.iso.datetime(),
  sandboxWritePending: z.literal(true).optional(),
  experiments: z
    .array(
      z.looseObject({
        id: labsExperimentIdSchema,
        choice: z.boolean().nullable(),
        listed: z.boolean(),
        enabled: z.boolean(),
      }),
    )
    .max(100),
});

export const LabsParamsSchema = z.strictObject({});
export const LabsChoiceSetParamsSchema = labsExperimentChoiceRequestSchema;
export const LabsEventsParamsSchema = z.strictObject({
  cursor: CanopyStreamCursorSchema.nullable(),
});
export const LabsEventSchema = z.strictObject({
  snapshot: LabsExperimentsSnapshotSchema,
});
