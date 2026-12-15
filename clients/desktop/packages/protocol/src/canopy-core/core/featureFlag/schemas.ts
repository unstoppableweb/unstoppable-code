import { z } from 'zod';

import {
  labsExperimentChoiceRequestSchema,
  labsExperimentIdSchema,
} from '../../../experiments';
import { CanopyStreamCursorSchema } from '../../definitions';

const FeatureFlagKeySchema = z.string().min(1).max(256);
const FeatureFlagKeysSchema = z.array(FeatureFlagKeySchema).max(512);

/** A Labs availability (`hidden`, `offered`, `on`) is a string value. */
export const FeatureFlagValueSchema = z.union([
  z.boolean(),
  z.number().finite(),
  z.string().max(256),
]);

export const FeatureFlagValuesSchema = z.record(
  FeatureFlagKeySchema,
  FeatureFlagValueSchema,
);

/** Where the values came from: the shared `FeatureFlagSnapshot` lifecycle. */
export const FeatureFlagProvenanceSchema = z.strictObject({
  status: z.enum(['not_configured', 'initializing', 'ready', 'error']),
  initialized: z.boolean(),
  error: z.string().max(1024).nullable(),
});
export type FeatureFlagProvenance = z.output<
  typeof FeatureFlagProvenanceSchema
>;

/**
 * `desktop` (CAN-9905): the launching desktop's proven peer reads the whole
 * evaluator state for Electron main's read-only mirror. Every other caller
 * reads the default `core` view, only the flags core owns or shares.
 */
export const FeatureFlagScopeSchema = z.enum(['core', 'desktop']);
export type FeatureFlagScope = z.output<typeof FeatureFlagScopeSchema>;

/**
 * The daemon evaluator's whole state as Electron main mirrors it (CAN-9905):
 * every client flag (interface-owned ones included), the raw live
 * LaunchDarkly evaluations Labs reads, and the targeting context's identity
 * hash. Served only in the `desktop` scope.
 */
export const FeatureFlagDesktopStateSchema = z.strictObject({
  /** One evaluator instance; a restarted daemon starts another. */
  epoch: z.string().min(1).max(128),
  /** Bumps with every state change within an epoch, so a reader keeps the newest. */
  revision: z.number().int().nonnegative(),
  values: FeatureFlagValuesSchema,
  status: FeatureFlagProvenanceSchema.shape.status,
  initialized: z.boolean(),
  error: z.string().max(1024).nullable(),
  updatedAt: z.iso.datetime(),
  /** Live LaunchDarkly evaluations; empty without live values. */
  liveValues: FeatureFlagValuesSchema,
  /** SHA-256 hex of the targeting context; null before one is built. */
  contextIdentity: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .nullable(),
  /** Bumps with every targeting context change; identifies no account. */
  contextGeneration: z.number().int().nonnegative(),
  /**
   * When the evaluator's next LaunchDarkly backoff attempt starts (ms since
   * the epoch), or null with none pending. The launching desktop probes its
   * targeting facts again just before it, as the in-process evaluator probed
   * them on every start (CAN-9905).
   */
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
  /** Present only in the `desktop` scope (CAN-9905). */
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
  /** The whole state after this change, only in the `desktop` scope (CAN-9905). */
  desktop: FeatureFlagDesktopStateSchema.optional(),
});
export type FeatureFlagEvent = z.output<typeof FeatureFlagEventSchema>;

const TargetingText = z.string().max(512);
const TargetingIds = z.array(z.string().min(1).max(512)).max(256);

/**
 * The LaunchDarkly targeting context Electron main builds from its account
 * probes (CAN-9905, OQ2 A under Ruling 19:45 Dec 11 R2; interim until the
 * probes move off Electron main). Facts only: no token, key or credential
 * field exists, and a strict object refuses any extra one.
 */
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
  /**
   * One Electron main process. A new publisher (a relaunched desktop) starts
   * its own version sequence.
   */
  publisherId: z.string().min(1).max(128),
  /** Strictly increasing per publisher; an older or equal one is stale. */
  version: z.number().int().positive(),
  /**
   * The bundled LaunchDarkly client-side ID (public by design), or empty
   * when LaunchDarkly is not configured for this build.
   */
  clientSideId: z.string().max(256),
  context: FeatureFlagTargetingContextSchema,
  /**
   * The Canopy account whose custody the probe read (null: none). Never
   * sent to LaunchDarkly: Labs offers live values only to the account the
   * targeting was built for, reduced targeting included (CAN-9905).
   */
  custodyAccountId: z.string().min(1).max(512).nullable().optional(),
});
export type FeatureFlagTargetingPublishParams = z.output<
  typeof FeatureFlagTargetingPublishParamsSchema
>;

export const FeatureFlagTargetingPublishResultSchema = z.strictObject({
  /** The version the evaluator now targets with. */
  version: z.number().int().nonnegative(),
});

export const FeatureFlagContextRefreshParamsSchema = z.strictObject({
  /**
   * `refresh` re-evaluates with the newest published targeting (starting
   * LaunchDarkly if needed); `invalidate` drops the current context's values
   * and targeting before another account's state is published.
   */
  mode: z.enum(['refresh', 'invalidate']),
});

export const FeatureFlagRetryRequestParamsSchema = z.strictObject({
  trigger: z.enum(['window_focus', 'power_resume']),
});

export const FeatureFlagRetryRequestResultSchema = z.strictObject({});

/** Labs experiments as core-daemon evaluates them (CAN-9905). */
export const LabsExperimentsSnapshotSchema = z.strictObject({
  generation: z.number().int().nonnegative(),
  revision: z.number().int().nonnegative(),
  scope: z.string().max(4096),
  ready: z.boolean(),
  choicesReady: z.boolean(),
  earlyAccessEnabled: z.boolean(),
  updatedAt: z.iso.datetime(),
  /** A Local sandbox availability write to choices.json is in flight. */
  sandboxWritePending: z.literal(true).optional(),
  /** Each registry entry with its state; main validates the whole entry. */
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
/** Every event is the whole snapshot: the stream never resumes. */
export const LabsEventsParamsSchema = z.strictObject({
  cursor: CanopyStreamCursorSchema.nullable(),
});
export const LabsEventSchema = z.strictObject({
  snapshot: LabsExperimentsSnapshotSchema,
});
