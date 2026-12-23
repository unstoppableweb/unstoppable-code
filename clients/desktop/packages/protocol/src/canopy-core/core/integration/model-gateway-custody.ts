import { z } from 'zod';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
  defineCanopyStream,
  defineCanopyStreamRegistry,
  CanopyStreamCursorSchema,
  CanopyStreamEndSchema,
} from '../../definitions';
import { gatewayKindSchema } from '../../../model-gateway';
import { CANOPY_OUTCOME_UNKNOWN_CODE } from '../../errors';
import { VAULT_EXECUTION_READ_GRANT } from '../vault/execution-secret';
import {
  inherentOperationErrorSchema,
  keyedOperationErrorSchema,
} from '../shared';
import {
  MODEL_GATEWAY_CREDENTIAL_SAVE_ERROR_CODES,
  ModelGatewayCredentialSaveParamsSchema,
  ModelGatewayCredentialSaveResultSchema,
} from './model-gateway-credential-save-outcome';

/*
 * CAN-10597 (G-1): core-daemon's AI gateway key custody over the
 * `model-gateway` vault family (every account's keys), reserved beside the
 * `local-model-gateway` family (the device gateway, account `device`), whose
 * custody and operations are G-1b's: until then a key the account may route
 * to the device gateway answers `notServed`. Registered and served, but
 * inert: while either family's row is reserved every operation answers
 * `notServed` before any read, probe or write. G-2 moves Electron main's
 * writers and readers onto them.
 *
 * Grants: the save keeps `core.integration.write`, which every daemon token
 * holder has (q-20), and returns no key. Every other operation is peer-only:
 * the lease and the reject hold the q-10 (a) execution read grant, the rest
 * the custody grant; only the launching desktop's proven peer gets either.
 * All are lease-bound, and none is in the renderer relay but the save.
 */

/** Peer-only: every gateway custody operation but the save, lease and reject. */
export const CORE_INTEGRATION_MODEL_GATEWAY_CUSTODY_GRANT =
  'core.integration.modelGateway.custody';

/**
 * A gateway family document's byte bound (the vault row's `maxBytes`). A
 * stored key, seeded or saved, is never longer than the document holding it,
 * so the lease answers any key the custody holds.
 */
export const MODEL_GATEWAY_DOCUMENT_MAX_BYTES = 900_000;

const Id = z.string().min(1).max(512);
const BaseUrl = z.string().max(2048);
/** An ISO time a key was saved: the version a lease hands out. */
const CredentialVersion = z.string().min(1).max(64);
/**
 * The account the caller acts for; null for signed out. Any other daemon
 * account answers `accountChanged`, a null one included; omitted skips the
 * check.
 */
const ExpectedAccountId = Id.nullable().optional();

export const MODEL_GATEWAY_CUSTODY_ERROR_CODES = {
  notServed: 'core.integration.modelGateway.notServed',
  accountChanged: 'core.integration.modelGateway.accountChanged',
  storageUnavailable: 'core.integration.modelGateway.storageUnavailable',
  writeFailed: 'core.integration.modelGateway.writeFailed',
} as const;

const C = MODEL_GATEWAY_CUSTODY_ERROR_CODES;
const READ_CODES = [
  C.notServed,
  C.accountChanged,
  C.storageUnavailable,
] as const;
const WRITE_CODES = [...READ_CODES, C.writeFailed] as const;
/**
 * A mutation whose replay could remove state written after it (the clear)
 * declares the runtime's outcome-unknown: aborted once its put started, or
 * with a put the vault can't confirm, it answers that with retry `never`, so
 * the caller re-reads before sending it again. The cost is a deadline before
 * its put answering retry `never` too. The reject (bound to one credential
 * version) and the legacy claim (idempotent) replay safely and keep
 * `same_request`.
 */
const UNSAFE_REPLAY_WRITE_CODES = [
  ...WRITE_CODES,
  CANOPY_OUTCOME_UNKNOWN_CODE,
] as const;

/**
 * The save's wire params: the CAN-8794 schema plus the gateway it is for,
 * the kind chosen in setup (a custom Bob URL needs it) and the account the
 * caller expects. The CAN-8794 schema itself is unchanged, so main's typed
 * outcome covers the same inputs as before.
 */
export const CoreIntegrationModelGatewayCredentialSaveParamsSchema =
  ModelGatewayCredentialSaveParamsSchema.extend({
    gatewayId: Id.optional(),
    kind: gatewayKindSchema.optional(),
    expectedAccountId: ExpectedAccountId,
  });

/**
 * `notServed` and the runtime's outcome-unknown join the CAN-8794 codes only
 * on the wire: a put that may have committed answers outcome-unknown, and a
 * retry with its key replays that answer.
 */
export const CORE_INTEGRATION_MODEL_GATEWAY_CREDENTIAL_SAVE_WIRE_ERROR_CODES = [
  ...MODEL_GATEWAY_CREDENTIAL_SAVE_ERROR_CODES,
  C.notServed,
  CANOPY_OUTCOME_UNKNOWN_CODE,
] as const;

export const ModelGatewayCredentialStatusParamsSchema = z.strictObject({
  expectedAccountId: ExpectedAccountId,
  organizationId: Id,
  gatewayId: Id.optional(),
  /** The key for this URL; omitted reads the gateway's routed URL. */
  baseUrl: BaseUrl.optional(),
});

/** Never the key: whether one is saved, and its `prefix…last4` at most. */
export const ModelGatewayCredentialStatusResultSchema = z.strictObject({
  hasKey: z.boolean(),
  maskedSuffix: z.string().max(16).nullable(),
  baseUrlAtSave: BaseUrl,
  updatedAt: CredentialVersion.optional(),
  lastValidatedAt: z.string().max(64).optional(),
  validated: z.boolean().optional(),
  lastError: z.string().max(512).optional(),
  /** No key for this URL, but one for another endpoint of the gateway. */
  keyForOtherUrl: z.boolean(),
});

export const ModelGatewayRejectionIdentitySchema = z.strictObject({
  accountId: Id,
  organizationId: Id,
  /** Null for a key no gateway id names. */
  gatewayId: Id.nullable(),
  endpoint: BaseUrl,
  credentialVersion: CredentialVersion,
});

export const ModelGatewayCredentialLeaseParamsSchema = z.strictObject({
  expectedAccountId: ExpectedAccountId,
  organizationId: Id,
  gatewayId: Id.optional(),
  /** The URL the request goes to; a key saved for another is `missing`. */
  baseUrl: BaseUrl,
});

export const ModelGatewayCredentialLeaseResultSchema = z.discriminatedUnion(
  'status',
  [
    z.strictObject({
      status: z.literal('available'),
      // Memory only: never logged, cached, persisted or sent to a renderer.
      value: z
        .string()
        .min(1)
        .max(MODEL_GATEWAY_DOCUMENT_MAX_BYTES)
        .meta({ writeOnly: true }),
      credentialVersion: CredentialVersion,
      /** What a 401 for this key rejects; nothing else. */
      rejection: ModelGatewayRejectionIdentitySchema,
    }),
    z.strictObject({ status: z.literal('missing') }),
  ],
);

export const ModelGatewayCredentialGatewayIdsParamsSchema = z.strictObject({
  accountId: Id,
  organizationId: Id,
});
export const ModelGatewayCredentialGatewayIdsResultSchema = z.strictObject({
  gatewayIds: z.array(Id).max(1024),
});

export const ModelGatewayCredentialClearParamsSchema = z.discriminatedUnion(
  'scope',
  [
    /** Main's `clearModelGatewayCredential`: one gateway's or every key. */
    z.strictObject({
      scope: z.literal('gateway'),
      expectedAccountId: ExpectedAccountId,
      organizationId: Id,
      gatewayId: Id.optional(),
    }),
    /** The keys saved for a URL the gateway moved off. */
    z.strictObject({
      scope: z.literal('endpoint'),
      accountId: Id,
      organizationId: Id,
      baseUrlFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
      gatewayId: Id.optional(),
      wasDefault: z.boolean().optional(),
    }),
    /** Every key of a gateway its owner removed. */
    z.strictObject({
      scope: z.literal('removedGateway'),
      accountId: Id,
      organizationId: Id,
      gatewayId: Id,
    }),
  ],
);
export const ModelGatewayCredentialClearResultSchema = z.strictObject({
  outcome: z.enum(['cleared', 'nothingToClear', 'unauthorized']),
});

export const ModelGatewayCredentialClaimLegacyParamsSchema = z.strictObject({
  expectedAccountId: ExpectedAccountId,
});
export const ModelGatewayCredentialClaimLegacyResultSchema = z.strictObject({
  changed: z.boolean(),
});

export const ModelGatewayCredentialRejectParamsSchema = z.strictObject({
  rejection: ModelGatewayRejectionIdentitySchema,
  /** The gateway's HTTP status: only a 401 records. */
  status: z.number().int().min(100).max(599),
});
export const ModelGatewayCredentialRejectResultSchema = z.strictObject({
  outcome: z.enum(['recorded', 'ignored', 'stale']),
});

/** Which family a write committed to; never a key, account or gateway. */
export const ModelGatewayCustodyEventSchema = z.strictObject({
  family: z.enum(['model-gateway', 'local-model-gateway']).nullable(),
});
export const ModelGatewayCustodyEventsParamsSchema = z.strictObject({
  cursor: CanopyStreamCursorSchema.nullable().optional(),
});

export type ModelGatewayCredentialClearParams = z.output<
  typeof ModelGatewayCredentialClearParamsSchema
>;
export type CoreIntegrationModelGatewayCredentialSaveParams = z.output<
  typeof CoreIntegrationModelGatewayCredentialSaveParamsSchema
>;
export type ModelGatewayCredentialLeaseResult = z.output<
  typeof ModelGatewayCredentialLeaseResultSchema
>;
export type ModelGatewayCredentialClearResult = z.output<
  typeof ModelGatewayCredentialClearResultSchema
>;
export type ModelGatewayCredentialRejectResult = z.output<
  typeof ModelGatewayCredentialRejectResultSchema
>;
export type ModelGatewayCredentialStatusResult = z.output<
  typeof ModelGatewayCredentialStatusResultSchema
>;
export type ModelGatewayCustodyEvent = z.output<
  typeof ModelGatewayCustodyEventSchema
>;

const custody = {
  plane: 'core',
  domain: 'integration',
  version: 1,
  placement: 'core-only',
} as const;

export const CORE_INTEGRATION_MODEL_GATEWAY_CREDENTIAL_SAVE_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.integration.modelGatewayCredential.save': defineCanopyInstruction({
      ...custody,
      params: CoreIntegrationModelGatewayCredentialSaveParamsSchema,
      result: ModelGatewayCredentialSaveResultSchema,
      error: keyedOperationErrorSchema(
        CORE_INTEGRATION_MODEL_GATEWAY_CREDENTIAL_SAVE_WIRE_ERROR_CODES,
      ),
      idempotency: 'keyed',
      // An abandoned save may still commit: the caller retries with its key,
      // which replays the daemon's answer, never reads it as cancelled.
      abandonedRetry: 'same_idempotency_key',
      // q-20: every daemon token holder may save integration credentials.
      requiredGrants: ['core.integration.write'],
    }),
  });

export const CORE_INTEGRATION_MODEL_GATEWAY_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.integration.modelGateway.credential.status': defineCanopyQuery({
      ...custody,
      params: ModelGatewayCredentialStatusParamsSchema,
      result: ModelGatewayCredentialStatusResultSchema,
      error: inherentOperationErrorSchema(READ_CODES),
      idempotency: 'inherent',
      requiredGrants: [CORE_INTEGRATION_MODEL_GATEWAY_CUSTODY_GRANT],
    }),
    'core.integration.modelGateway.credential.lease': defineCanopyQuery({
      ...custody,
      params: ModelGatewayCredentialLeaseParamsSchema,
      result: ModelGatewayCredentialLeaseResultSchema,
      error: inherentOperationErrorSchema(READ_CODES),
      idempotency: 'inherent',
      requiredGrants: [VAULT_EXECUTION_READ_GRANT],
    }),
    'core.integration.modelGateway.credential.gatewayIds': defineCanopyQuery({
      ...custody,
      params: ModelGatewayCredentialGatewayIdsParamsSchema,
      result: ModelGatewayCredentialGatewayIdsResultSchema,
      error: inherentOperationErrorSchema(READ_CODES),
      idempotency: 'inherent',
      requiredGrants: [CORE_INTEGRATION_MODEL_GATEWAY_CUSTODY_GRANT],
    }),
  });

export const CORE_INTEGRATION_MODEL_GATEWAY_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.integration.modelGateway.credential.clear': defineCanopyInstruction({
      ...custody,
      params: ModelGatewayCredentialClearParamsSchema,
      result: ModelGatewayCredentialClearResultSchema,
      error: inherentOperationErrorSchema(UNSAFE_REPLAY_WRITE_CODES),
      idempotency: 'inherent',
      requiredGrants: [CORE_INTEGRATION_MODEL_GATEWAY_CUSTODY_GRANT],
    }),
    'core.integration.modelGateway.credential.claimLegacy':
      defineCanopyInstruction({
        ...custody,
        params: ModelGatewayCredentialClaimLegacyParamsSchema,
        result: ModelGatewayCredentialClaimLegacyResultSchema,
        error: inherentOperationErrorSchema(WRITE_CODES),
        idempotency: 'inherent',
        requiredGrants: [CORE_INTEGRATION_MODEL_GATEWAY_CUSTODY_GRANT],
      }),
    'core.integration.modelGateway.credential.reject': defineCanopyInstruction({
      ...custody,
      params: ModelGatewayCredentialRejectParamsSchema,
      result: ModelGatewayCredentialRejectResultSchema,
      error: inherentOperationErrorSchema(WRITE_CODES),
      idempotency: 'inherent',
      requiredGrants: [VAULT_EXECUTION_READ_GRANT],
    }),
  });

export const CORE_INTEGRATION_MODEL_GATEWAY_STREAM_DEFINITIONS =
  defineCanopyStreamRegistry('core', {
    'core.integration.modelGateway.events': defineCanopyStream({
      ...custody,
      idempotency: 'inherent',
      requiredGrants: [CORE_INTEGRATION_MODEL_GATEWAY_CUSTODY_GRANT],
      params: ModelGatewayCustodyEventsParamsSchema,
      openResult: z.strictObject({
        subscriptionId: z.string().min(1).max(512),
        acceptedCursor: CanopyStreamCursorSchema.nullable(),
      }),
      item: ModelGatewayCustodyEventSchema,
      end: CanopyStreamEndSchema.extend({
        error: inherentOperationErrorSchema(READ_CODES).nullable(),
      }),
      error: inherentOperationErrorSchema(READ_CODES),
    }),
  });

/** Every gateway custody operation but the save: peer-only, lease-bound. */
export const CORE_INTEGRATION_MODEL_GATEWAY_CUSTODY_OPERATIONS: readonly string[] =
  [
    ...Object.keys(CORE_INTEGRATION_MODEL_GATEWAY_QUERY_DEFINITIONS),
    ...Object.keys(CORE_INTEGRATION_MODEL_GATEWAY_INSTRUCTION_DEFINITIONS),
    ...Object.keys(CORE_INTEGRATION_MODEL_GATEWAY_STREAM_DEFINITIONS),
  ];

/** The relay and lease prefix every custody operation but the save shares. */
export const CORE_INTEGRATION_MODEL_GATEWAY_CUSTODY_PREFIX =
  'core.integration.modelGateway.';
