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
import { AI_GATEWAY_THINKING_LEVELS } from '../../../ai-gateway-models';
import {
  MODEL_GATEWAY_MAX_BASE_URL_LENGTH,
  MODEL_GATEWAY_MAX_DISPLAY_NAME_LENGTH,
  MODEL_GATEWAY_MAX_ID_LENGTH,
  MODEL_GATEWAY_MAX_LABEL_LENGTH,
  MODEL_GATEWAY_MAX_MODELS,
  normalizeModelGatewayBaseUrl,
} from '../../../canopy-server';
import {
  gatewayKindSchema,
  personalAiGatewayConfigSchema,
} from '../../../model-gateway';
import { aiGatewayConnectionResultSchema } from '../../../model-gateway/discovery';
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
 * CAN-10597 (G-1) and CAN-10670 (G-1b, the device gateway's operations):
 * core-daemon's AI gateway key custody over the `model-gateway` (every
 * account's keys) and `local-model-gateway` (the device gateway, account
 * `device`) vault families. Registered and served, but inert: while either
 * family's row is reserved every operation answers `notServed` before any
 * read, probe or write. G-2 moves Electron main's writers and readers onto
 * them.
 *
 * Grants: the save keeps `core.integration.write`, which every daemon token
 * holder has (q-20), and returns no key. Every other operation is peer-only:
 * the lease and the reject hold the q-10 (a) execution read grant, the rest
 * the custody grant; only the launching desktop's proven peer gets either.
 * All are lease-bound, and none is in the renderer relay but the save.
 *
 * CAN-10598 (G-2a) adds the Settings re-probe (`credential.probe`), the
 * status's `connectionFingerprint` and `notSeeded`: a family the vault has
 * never held while main's legacy file exists. Main seeds both families and
 * retries once. Still inert while the rows are reserved.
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
  invalidConfig: 'core.integration.modelGateway.invalidConfig',
  staleConfig: 'core.integration.modelGateway.staleConfig',
  /**
   * The vault has never held a family main still keeps a legacy file for:
   * seed both families, then retry once. Content-free: it names no family.
   */
  notSeeded: 'core.integration.modelGateway.notSeeded',
} as const;

/** The CAN-8794 save's refusal, reused by the probe for the same policy. */
export const MODEL_GATEWAY_OUTSIDE_ACCOUNT_POLICY_CODE =
  'core.integration.modelGatewayCredential.outsideAccountPolicy' as const satisfies (typeof MODEL_GATEWAY_CREDENTIAL_SAVE_ERROR_CODES)[number];

const C = MODEL_GATEWAY_CUSTODY_ERROR_CODES;
const READ_CODES = [
  C.notServed,
  C.accountChanged,
  C.storageUnavailable,
  C.notSeeded,
] as const;
const WRITE_CODES = [...READ_CODES, C.writeFailed] as const;
/**
 * A mutation whose replay could remove or overwrite state written after it
 * (a clear, an adoption's device clear, a device update or choice, each
 * fenced only by a revision a later write can restore) declares the
 * runtime's outcome-unknown: aborted once its put started, or with a put the
 * vault can't confirm, it answers that with retry `never`, so the caller
 * re-reads before sending it again. The
 * cost is a deadline before its put answering retry `never` too. The reject
 * (bound to one credential version) and the legacy claim (idempotent) replay
 * safely and keep `same_request`. CAN-10598: so these answer `notSeeded`
 * with `after_refresh` (`core.vault.status`), since a client reads their
 * `same_request` as outcome-unknown and would drop the code.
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
 * `notServed`, `notSeeded` and the runtime's outcome-unknown join the
 * CAN-8794 codes only on the wire: a put that may have committed answers
 * outcome-unknown, and a retry with its key replays that answer.
 */
export const CORE_INTEGRATION_MODEL_GATEWAY_CREDENTIAL_SAVE_WIRE_ERROR_CODES = [
  ...MODEL_GATEWAY_CREDENTIAL_SAVE_ERROR_CODES,
  C.notServed,
  C.notSeeded,
  CANOPY_OUTCOME_UNKNOWN_CODE,
] as const;

export const ModelGatewayCredentialStatusParamsSchema = z.strictObject({
  expectedAccountId: ExpectedAccountId,
  organizationId: Id,
  gatewayId: Id.optional(),
  /** The key for this URL; omitted reads the gateway's routed URL. */
  baseUrl: BaseUrl.optional(),
});

/**
 * Never the key: whether one is saved, its `prefix…last4` at most, and the
 * analytics fingerprint main's connection observation records.
 */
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
  /**
   * CAN-10598 (G-2a): main's connection fingerprint of the key (the
   * SHA-256 hex of `[baseUrlAtSave, apiKey]` as JSON), only for a key not
   * marked invalid and with no recorded error; a one-way hash, never the key.
   */
  connectionFingerprint: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
});

/**
 * The Settings re-probe (CAN-10598 G-2a): a candidate key, or without one
 * the key saved for this gateway and URL, sent to the gateway's discovery
 * endpoint. Nothing is stored.
 */
export const ModelGatewayCredentialProbeParamsSchema = z.strictObject({
  expectedAccountId: ExpectedAccountId,
  organizationId: Id,
  gatewayId: Id.optional(),
  baseUrl: BaseUrl,
  /**
   * The candidate key (add-gateway connect): checked against no saved slot,
   * since a gateway being added has none yet. A blank candidate (`""`
   * included) is `key_required`, sent nowhere, as validate answers it.
   * Omitted probes the saved key, after the account policy check.
   */
  apiKey: z.string().max(16384).meta({ writeOnly: true }).optional(),
  /** The preset chosen in setup; omitted takes the routed gateway's. */
  kind: gatewayKindSchema.optional(),
});
/** Main's `AiGatewayConnectionResult`; `key_required` when nothing is saved. */
export const ModelGatewayCredentialProbeResultSchema =
  aiGatewayConnectionResultSchema;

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

/**
 * The device config as the custody holds it. Its URL is checked, never
 * normalized again: the dispatcher and the client each parse a result, and
 * each normalization strips one more trailing `/v1`, so a caller would get a
 * URL the record doesn't hold.
 */
const DeviceGatewayConfigSchema = personalAiGatewayConfigSchema.extend({
  baseUrl: z
    .string()
    .max(MODEL_GATEWAY_MAX_BASE_URL_LENGTH)
    .refine((value) => normalizeModelGatewayBaseUrl(value) !== null)
    .nullable(),
});

export const ModelGatewayDeviceGetParamsSchema = z.strictObject({
  /** Also read this account's kept-account choice. */
  accountId: Id.optional(),
});
export const ModelGatewayDeviceGetResultSchema = z.strictObject({
  /** Minted in memory until the first write persists it. */
  organizationId: Id,
  gateway: DeviceGatewayConfigSchema.nullable(),
  gatewayKind: gatewayKindSchema.nullable(),
  /** `absent` before the first config save. */
  revision: z.string().max(128),
  /** The configured URL's and every keyed endpoint's host (egress cache). */
  endpointHosts: z.array(z.string().max(2048)).max(8),
  /** With `accountId`: the device revision whose gateway it kept, if any. */
  keptAccountRevision: z.string().max(128).nullable().optional(),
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
  /**
   * CAN-10598 (G-2c): each owner's default gateway as the caller's account
   * snapshot names it, which the claim uses instead of the daemon's account
   * record: a claim for the account before a default change names the
   * earlier default. Only organizations the daemon's record holds are
   * claimed. Omitted, the daemon's record decides.
   */
  defaults: z
    .array(
      z.strictObject({
        organizationId: Id,
        gatewayId: Id,
        baseUrlFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
      }),
    )
    .max(1024)
    .optional(),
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

export const ModelGatewayDeviceAdoptParamsSchema = z.strictObject({
  expectedAccountId: ExpectedAccountId,
  accountId: Id,
  organizationId: Id,
  baseUrl: BaseUrl,
  /** The device config revision the caller read; a newer one isn't cleared. */
  deviceRevision: z.string().max(128),
});
export const ModelGatewayDeviceAdoptResultSchema = z.strictObject({
  key: z.enum(['adopted', 'exists', 'noKey', 'unauthorized']),
  deviceCleared: z.boolean(),
});

/**
 * The wire form of `personalAiGatewayUpdateSchema` (the account's gateway
 * update): the same fields and bounds, without its normalizing transforms,
 * which the custody applies when it validates the patch. `useInCloudChats` is
 * accepted and ignored, as main's device update does: the device gateway has
 * no cloud chats, and refusing it would refuse a patch main handles.
 */
export const ModelGatewayDevicePatchSchema = z.strictObject({
  expectedOrganizationId: z.uuid(),
  expectedRevision: z.string().max(128),
  displayName: z
    .string()
    .max(MODEL_GATEWAY_MAX_DISPLAY_NAME_LENGTH)
    .nullable()
    .optional(),
  baseUrl: z
    .string()
    .max(MODEL_GATEWAY_MAX_BASE_URL_LENGTH)
    .nullable()
    .optional(),
  kind: gatewayKindSchema.nullable().optional(),
  models: z
    .array(
      z.strictObject({
        id: z.string().min(1).max(MODEL_GATEWAY_MAX_ID_LENGTH),
        gatewayId: z.string().min(1).max(MODEL_GATEWAY_MAX_ID_LENGTH),
        label: z.string().min(1).max(MODEL_GATEWAY_MAX_LABEL_LENGTH),
        harness: z.enum(['claude', 'codex']),
        contextWindow: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
        supportedThinkingLevels: z
          .array(z.enum(AI_GATEWAY_THINKING_LEVELS))
          .max(AI_GATEWAY_THINKING_LEVELS.length),
        toolSchemaProfile: z.enum(['standard', 'flat']),
      }),
    )
    .max(MODEL_GATEWAY_MAX_MODELS)
    .optional(),
  enabled: z.boolean().optional(),
  onlyThisGateway: z.boolean().optional(),
  promptCachePassthrough: z.boolean().optional(),
  useInCloudChats: z.boolean().optional(),
});

export const ModelGatewayDeviceUpdateParamsSchema = z.strictObject({
  patch: ModelGatewayDevicePatchSchema,
});
export const ModelGatewayDeviceUpdateResultSchema = z.strictObject({
  gateway: DeviceGatewayConfigSchema,
});

export const ModelGatewayDeviceClearParamsSchema = z.strictObject({
  expectedRevision: z.string().max(128),
});
export const ModelGatewayDeviceClearResultSchema = z.strictObject({
  cleared: z.boolean(),
});

export const ModelGatewayDeviceChoiceRecordParamsSchema = z.strictObject({
  /** A migration conflict reported, or the account's own gateway kept. */
  choice: z.enum(['conflictNotice', 'keptAccount']),
  accountId: Id,
  revision: z.string().max(128),
});
export const ModelGatewayDeviceChoiceRecordResultSchema = z.strictObject({
  recorded: z.boolean(),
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
export type ModelGatewayDeviceAdoptResult = z.output<
  typeof ModelGatewayDeviceAdoptResultSchema
>;
export type ModelGatewayCredentialRejectResult = z.output<
  typeof ModelGatewayCredentialRejectResultSchema
>;
export type ModelGatewayCredentialStatusResult = z.output<
  typeof ModelGatewayCredentialStatusResultSchema
>;
export type ModelGatewayCredentialProbeParams = z.output<
  typeof ModelGatewayCredentialProbeParamsSchema
>;
export type ModelGatewayDeviceGetResult = z.output<
  typeof ModelGatewayDeviceGetResultSchema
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
    'core.integration.modelGateway.device.get': defineCanopyQuery({
      ...custody,
      params: ModelGatewayDeviceGetParamsSchema,
      result: ModelGatewayDeviceGetResultSchema,
      error: inherentOperationErrorSchema(READ_CODES),
      idempotency: 'inherent',
      requiredGrants: [CORE_INTEGRATION_MODEL_GATEWAY_CUSTODY_GRANT],
    }),
  });

/**
 * CAN-10598 (G-2a): the connection-local cancel notification (`{ requestId }`)
 * for an in-flight `credential.probe`, so a caller that abandons a re-probe
 * stops it before it sends the key. It writes nothing, so the caller settles
 * at once.
 */
export const CORE_INTEGRATION_MODEL_GATEWAY_CREDENTIAL_PROBE_CANCEL =
  'core.integration.modelGateway.credential.probe.cancel';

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
    // Peer-only, as the custody grant is: a candidate key never needs a
    // saved slot (a gateway being added has none), a saved key does; the
    // build's egress allowance applies to both before any socket.
    'core.integration.modelGateway.credential.probe': defineCanopyInstruction({
      ...custody,
      params: ModelGatewayCredentialProbeParamsSchema,
      result: ModelGatewayCredentialProbeResultSchema,
      error: inherentOperationErrorSchema([
        ...READ_CODES,
        MODEL_GATEWAY_OUTSIDE_ACCOUNT_POLICY_CODE,
      ]),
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
    'core.integration.modelGateway.device.adopt': defineCanopyInstruction({
      ...custody,
      params: ModelGatewayDeviceAdoptParamsSchema,
      result: ModelGatewayDeviceAdoptResultSchema,
      error: inherentOperationErrorSchema(UNSAFE_REPLAY_WRITE_CODES),
      idempotency: 'inherent',
      requiredGrants: [CORE_INTEGRATION_MODEL_GATEWAY_CUSTODY_GRANT],
    }),
    'core.integration.modelGateway.device.update': defineCanopyInstruction({
      ...custody,
      params: ModelGatewayDeviceUpdateParamsSchema,
      result: ModelGatewayDeviceUpdateResultSchema,
      error: inherentOperationErrorSchema([
        ...UNSAFE_REPLAY_WRITE_CODES,
        C.invalidConfig,
        C.staleConfig,
      ]),
      idempotency: 'inherent',
      requiredGrants: [CORE_INTEGRATION_MODEL_GATEWAY_CUSTODY_GRANT],
    }),
    'core.integration.modelGateway.device.clear': defineCanopyInstruction({
      ...custody,
      params: ModelGatewayDeviceClearParamsSchema,
      result: ModelGatewayDeviceClearResultSchema,
      error: inherentOperationErrorSchema(UNSAFE_REPLAY_WRITE_CODES),
      idempotency: 'inherent',
      requiredGrants: [CORE_INTEGRATION_MODEL_GATEWAY_CUSTODY_GRANT],
    }),
    'core.integration.modelGateway.device.choice.record':
      defineCanopyInstruction({
        ...custody,
        params: ModelGatewayDeviceChoiceRecordParamsSchema,
        result: ModelGatewayDeviceChoiceRecordResultSchema,
        error: inherentOperationErrorSchema(UNSAFE_REPLAY_WRITE_CODES),
        idempotency: 'inherent',
        requiredGrants: [CORE_INTEGRATION_MODEL_GATEWAY_CUSTODY_GRANT],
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
