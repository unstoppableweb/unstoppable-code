import { z } from 'zod';
import {
  CanopyQueryRequestMetadataSchema,
  CanopyRequestMetadataSchema,
} from '../common';
import {
  CanopyStreamCursorSchema,
  CanopyStreamEndSchema,
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
  defineCanopyStream,
  defineCanopyStreamRegistry,
} from '../definitions';
import { CanopyErrorPayloadSchema } from '../errors';
import { inherentOperationErrorSchema } from './shared';

// ---------------------------------------------------------------------------
// Native provider auth state on the core (CAN-9909 A3).
//
// The core daemon is the one writer of the Claude and Codex native auth state:
// the confirmed and pending account fingerprints, the session-baseline flags,
// the status cache and the last confirmed sign-in. The daemon probes both providers
// for Settings. Electron main still sends its routine session, Usage and
// sign-in observations with `core.providerAuth.observe`. The daemon returns the updated revision.
// Main itself interrupts its
// own agent sessions, suspends its Codex workers and drops its Codex speed
// catalog in reaction, and keeps a read-only mirror of the revision for its
// synchronous peeks. Nothing here calls back into main.
// ---------------------------------------------------------------------------

/** Only Electron main's own session holds this; windows and other peers never do. */
export const CORE_PROVIDER_AUTH_GRANT = 'core.providerAuth.owner' as const;

export const CORE_PROVIDER_AUTH_ERROR_CODES = [
  'core.providerAuth.failed',
] as const;

const TEXT = z.string().max(4_096);
const FINGERPRINT = z.string().min(1).max(1_024);
const REASON = z.string().min(1).max(512);
const TIME_MS = z.number().int().nonnegative();

export const CoreProviderAuthProviderSchema = z.enum(['claude', 'codex']);
export type CoreProviderAuthProvider = z.output<
  typeof CoreProviderAuthProviderSchema
>;

/** The renderer-facing auth status (`AgentProviderAuthStatus`); never a credential. */
export const CoreProviderAuthStatusSchema = z.strictObject({
  authenticated: z.boolean(),
  accountLabel: TEXT.nullable(),
  detail: TEXT.nullable(),
  error: TEXT.nullable(),
  accountEmail: TEXT.nullable().optional(),
  planType: TEXT.nullable().optional(),
  workspaceName: TEXT.nullable().optional(),
  accountKind: z
    .enum(['subscription', 'api_key', 'bedrock', 'unknown'])
    .optional(),
  authFingerprint: FINGERPRINT.nullable().optional(),
  probeFailed: z.boolean().optional(),
  userSuppliedCredential: z.boolean().optional(),
  probeRetryable: z.boolean().optional(),
});
export type CoreProviderAuthStatus = z.output<
  typeof CoreProviderAuthStatusSchema
>;

export const CoreProviderAuthConnectSourceSchema = z.enum([
  'at_startup',
  'in_app',
  'external_change',
]);

export const CoreProviderAuthSignInSchema = z.strictObject({
  status: CoreProviderAuthStatusSchema,
  fingerprint: FINGERPRINT,
  connectSource: CoreProviderAuthConnectSourceSchema,
});
export type CoreProviderAuthSignIn = z.output<
  typeof CoreProviderAuthSignInSchema
>;

export const CoreProviderAuthProviderStateSchema = z.strictObject({
  /** The last observed status and when the daemon recorded it. */
  cache: z
    .strictObject({
      status: CoreProviderAuthStatusSchema,
      checkedAtMs: TIME_MS,
    })
    .nullable(),
  /** The last status from a probe that answered (never a failed probe). */
  lastConfirmedStatus: CoreProviderAuthStatusSchema.nullable(),
  /** Last session decision, replayable even when a read overtakes its event. */
  sessionChange: z
    .strictObject({
      revision: z.number().int().positive(),
      policy: z.enum(['interrupt', 'preserve', 'applied']),
      reason: REASON,
      /** The decided observation's order, so main matches its own fallback. */
      observation: z
        .strictObject({
          source: z.string().uuid(),
          sequence: z.number().int().positive(),
        })
        .optional(),
    })
    .optional(),
  confirmedFingerprint: FINGERPRINT.nullable(),
  pendingFingerprint: FINGERPRINT.nullable(),
  /** A session started before any confirmed fingerprint existed. */
  unknownSessionBaseline: z.boolean(),
  /** When the last session-baseline probe answered but stayed indeterminate. */
  indeterminateBaselineAtMs: TIME_MS.nullable(),
  /** Replayed to a sign-in listener that subscribes late; null when signed out. */
  lastSignIn: CoreProviderAuthSignInSchema.nullable(),
});
export type CoreProviderAuthProviderState = z.output<
  typeof CoreProviderAuthProviderStateSchema
>;

/**
 * `epoch` names one daemon run: the state lives in the daemon's memory, so a
 * restarted daemon starts a new epoch at revision 0.
 */
export const CoreProviderAuthSnapshotSchema = z.strictObject({
  epoch: z.string().min(1).max(128),
  revision: z.number().int().nonnegative(),
  providers: z.strictObject({
    claude: CoreProviderAuthProviderStateSchema,
    codex: CoreProviderAuthProviderStateSchema,
  }),
});
export type CoreProviderAuthSnapshot = z.output<
  typeof CoreProviderAuthSnapshotSchema
>;

/** What one observation changed, for main to act on its own sessions. */
export const CoreProviderAuthTransitionSchema = z.strictObject({
  provider: CoreProviderAuthProviderSchema,
  reason: REASON,
  outcome: z.enum([
    'unknown',
    'first',
    'explicit',
    'unchanged',
    'pending',
    'passive',
    'recorded',
    'superseded',
  ]),
  /** Main interrupts (or preserves the active turns of) its sessions. */
  invalidate: z.enum(['interrupt', 'preserve']).nullable(),
  /** A confirmed sign-in main reports to its listeners. */
  signIn: CoreProviderAuthSignInSchema.nullable(),
});
export type CoreProviderAuthTransition = z.output<
  typeof CoreProviderAuthTransitionSchema
>;

/**
 * - `probe`: a probe answered. `status.probeFailed` marks an indeterminate
 *   answer, which records no fingerprint.
 * - `probe_failed`: the probe threw; the cache keeps the last confirmed
 *   identity, flagged `probeFailed`.
 * - `baseline`: a session-baseline probe answered; it writes no cache.
 * - `baseline_failed`: a session started with no baseline (probe threw, or
 *   main could not reach the owner at the time, or a restarted owner has no
 *   baseline for an account main had confirmed).
 * - `managed_commit`: main's managed Codex sign-in verified an account under
 *   its login lease and already interrupted the old sessions.
 */
export const CoreProviderAuthObserveParamsSchema = z.strictObject({
  provider: CoreProviderAuthProviderSchema,
  kind: z.enum([
    'probe',
    'probe_failed',
    'baseline',
    'baseline_failed',
    'managed_commit',
  ]),
  reason: REASON,
  status: CoreProviderAuthStatusSchema.nullable(),
  fingerprint: FINGERPRINT.nullable(),
  forceInvalidation: z.boolean(),
  explicitInvalidationApplied: z.boolean(),
  /** Main orders observations before asynchronous transport acquisition. */
  order: z
    .strictObject({
      source: z.string().uuid(),
      sequence: z.number().int().positive(),
    })
    .optional(),
  _meta: CanopyRequestMetadataSchema.optional(),
});
export type CoreProviderAuthObserveParams = z.input<
  typeof CoreProviderAuthObserveParamsSchema
>;

export const CoreProviderAuthObserveResultSchema = z.strictObject({
  snapshot: CoreProviderAuthSnapshotSchema,
  transition: CoreProviderAuthTransitionSchema,
  /** The provider's cached status after this observation, if any. */
  status: CoreProviderAuthStatusSchema.nullable(),
});
export type CoreProviderAuthObserveResult = z.output<
  typeof CoreProviderAuthObserveResultSchema
>;

export const CoreProviderAuthEventsItemSchema = z.strictObject({
  snapshot: CoreProviderAuthSnapshotSchema,
  transition: CoreProviderAuthTransitionSchema,
});
export type CoreProviderAuthEventsItem = z.output<
  typeof CoreProviderAuthEventsItemSchema
>;

export const CoreProviderAuthClaudeStatusParamsSchema = z.strictObject({
  forceRefresh: z.boolean().optional(),
  _meta: CanopyRequestMetadataSchema.optional(),
});
export type CoreProviderAuthClaudeStatusParams = z.input<
  typeof CoreProviderAuthClaudeStatusParamsSchema
>;

export const CoreProviderAuthClaudeStatusResultSchema = z.strictObject({
  status: CoreProviderAuthStatusSchema,
  snapshot: CoreProviderAuthSnapshotSchema,
  /** The state transition when a fresh probe was recorded; null on cache hit or supersession. */
  transition: CoreProviderAuthTransitionSchema.nullable(),
});
export type CoreProviderAuthClaudeStatusResult = z.output<
  typeof CoreProviderAuthClaudeStatusResultSchema
>;

// Both Settings probes accept only cache control and return the same closed
// status projection. Account responses and credentials never cross this wire.
export const CoreProviderAuthCodexStatusParamsSchema =
  CoreProviderAuthClaudeStatusParamsSchema;
export type CoreProviderAuthCodexStatusParams = z.input<
  typeof CoreProviderAuthCodexStatusParamsSchema
>;
export const CoreProviderAuthCodexStatusResultSchema =
  CoreProviderAuthClaudeStatusResultSchema;
export type CoreProviderAuthCodexStatusResult = z.output<
  typeof CoreProviderAuthCodexStatusResultSchema
>;

const providerAuthError = CanopyErrorPayloadSchema.extend({
  code: z.enum(CORE_PROVIDER_AUTH_ERROR_CODES).optional(),
  retry: z.strictObject({ kind: z.literal('never') }),
});

export const CORE_PROVIDER_AUTH_QUERY_DEFINITIONS = defineCanopyQueryRegistry(
  'core',
  {
    'core.providerAuth.state.get': defineCanopyQuery({
      plane: 'core',
      domain: 'providerAuth',
      version: 1,
      placement: 'core-only',
      requiredGrants: [CORE_PROVIDER_AUTH_GRANT],
      idempotency: 'inherent',
      params: z.strictObject({
        _meta: CanopyQueryRequestMetadataSchema.optional(),
      }),
      result: CoreProviderAuthSnapshotSchema,
      error: inherentOperationErrorSchema(['core.providerAuth.failed']),
    }),
  },
);

// Idempotency `none`: a lost reply is never replayed (a replayed passive
// observation could confirm a transition twice); the next state read or event
// shows whether it landed.
export const CORE_PROVIDER_AUTH_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.providerAuth.observe': defineCanopyInstruction({
      plane: 'core',
      domain: 'providerAuth',
      version: 1,
      placement: 'core-only',
      requiredGrants: [CORE_PROVIDER_AUTH_GRANT],
      idempotency: 'none',
      params: CoreProviderAuthObserveParamsSchema,
      result: CoreProviderAuthObserveResultSchema,
      error: providerAuthError,
    }),
    'core.providerAuth.claude.status': defineCanopyInstruction({
      plane: 'core',
      domain: 'providerAuth',
      version: 1,
      placement: 'core-only',
      requiredGrants: [CORE_PROVIDER_AUTH_GRANT],
      idempotency: 'none',
      params: CoreProviderAuthClaudeStatusParamsSchema,
      result: CoreProviderAuthClaudeStatusResultSchema,
      error: providerAuthError,
    }),
    'core.providerAuth.codex.status': defineCanopyInstruction({
      plane: 'core',
      domain: 'providerAuth',
      version: 1,
      placement: 'core-only',
      requiredGrants: [CORE_PROVIDER_AUTH_GRANT],
      idempotency: 'none',
      params: CoreProviderAuthCodexStatusParamsSchema,
      result: CoreProviderAuthCodexStatusResultSchema,
      error: providerAuthError,
    }),
  });

export const CoreProviderAuthEventsParamsSchema = z.strictObject({
  cursor: CanopyStreamCursorSchema.nullable().optional(),
});
export const CoreProviderAuthEventsOpenResultSchema = z.strictObject({
  subscriptionId: z.string().min(1).max(512),
  acceptedCursor: CanopyStreamCursorSchema.nullable(),
});
const providerAuthStreamError = inherentOperationErrorSchema([
  'core.providerAuth.failed',
]);
export const CoreProviderAuthEventsEndSchema = CanopyStreamEndSchema.extend({
  error: providerAuthStreamError.nullable(),
});

export const CORE_PROVIDER_AUTH_STREAM_DEFINITIONS = defineCanopyStreamRegistry(
  'core',
  {
    // Live only: every revision from the time the stream opened. A reattach
    // reads `state.get` again.
    'core.providerAuth.events': defineCanopyStream({
      plane: 'core',
      domain: 'providerAuth',
      version: 1,
      placement: 'core-only',
      requiredGrants: [CORE_PROVIDER_AUTH_GRANT],
      idempotency: 'inherent',
      params: CoreProviderAuthEventsParamsSchema,
      openResult: CoreProviderAuthEventsOpenResultSchema,
      item: CoreProviderAuthEventsItemSchema,
      end: CoreProviderAuthEventsEndSchema,
      error: providerAuthStreamError,
    }),
  },
);

/** Every operation the daemon serves for provider auth state. */
export const CORE_PROVIDER_AUTH_OPERATIONS: readonly string[] = [
  ...Object.keys(CORE_PROVIDER_AUTH_QUERY_DEFINITIONS),
  ...Object.keys(CORE_PROVIDER_AUTH_INSTRUCTION_DEFINITIONS),
  ...Object.keys(CORE_PROVIDER_AUTH_STREAM_DEFINITIONS),
];
