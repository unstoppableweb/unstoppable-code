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
  cache: z
    .strictObject({
      status: CoreProviderAuthStatusSchema,
      checkedAtMs: TIME_MS,
    })
    .nullable(),
  lastConfirmedStatus: CoreProviderAuthStatusSchema.nullable(),
  sessionChange: z
    .strictObject({
      revision: z.number().int().positive(),
      policy: z.enum(['interrupt', 'preserve', 'applied']),
      reason: REASON,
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
  unknownSessionBaseline: z.boolean(),
  indeterminateBaselineAtMs: TIME_MS.nullable(),
  lastSignIn: CoreProviderAuthSignInSchema.nullable(),
});
export type CoreProviderAuthProviderState = z.output<
  typeof CoreProviderAuthProviderStateSchema
>;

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
  invalidate: z.enum(['interrupt', 'preserve']).nullable(),
  signIn: CoreProviderAuthSignInSchema.nullable(),
});
export type CoreProviderAuthTransition = z.output<
  typeof CoreProviderAuthTransitionSchema
>;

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
  transition: CoreProviderAuthTransitionSchema.nullable(),
});
export type CoreProviderAuthClaudeStatusResult = z.output<
  typeof CoreProviderAuthClaudeStatusResultSchema
>;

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

export const CORE_PROVIDER_AUTH_OPERATIONS: readonly string[] = [
  ...Object.keys(CORE_PROVIDER_AUTH_QUERY_DEFINITIONS),
  ...Object.keys(CORE_PROVIDER_AUTH_INSTRUCTION_DEFINITIONS),
  ...Object.keys(CORE_PROVIDER_AUTH_STREAM_DEFINITIONS),
];
