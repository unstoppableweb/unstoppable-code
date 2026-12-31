import { z } from 'zod';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import { canopyJsonValueSchemaWithin } from '../../errors';
import { boundedRecord } from '../../bounded-record';
import { inherentOperationErrorSchema } from '../shared';

export const CLOUD_ACCOUNT_TRUSTED_CONNECTION_GRANT =
  'core.integration.cloudAccount.trusted' as const;

export const CLOUD_ACCOUNT_ENTRY_MAX_BYTES = 900_000;
const EntryValueSchema = canopyJsonValueSchemaWithin(
  CLOUD_ACCOUNT_ENTRY_MAX_BYTES,
);

export const CloudAccountEntryJsonSchema = z
  .record(z.string(), EntryValueSchema)
  .refine(
    (entry) => EntryValueSchema.safeParse(entry).success,
    'The whole account entry exceeds the custody limit.',
  );

export function cloudAccountEndpointAuthority(endpoint: {
  readonly baseUrl: string;
  readonly wellKnownNamespace: string;
  readonly apiNamespace: string;
}): string {
  return JSON.stringify([
    new URL(endpoint.baseUrl).href.replace(/\/+$/, ''),
    endpoint.wellKnownNamespace,
    endpoint.apiNamespace,
  ]);
}

export const CLOUD_ACCOUNT_ENTRY_MAX_ENTRIES = 1_000;

export const CloudAccountCustodyEntrySchema = boundedRecord(
  CloudAccountEntryJsonSchema.refine(
    (entry) => typeof entry.apiKey === 'string' && entry.apiKey.length > 0,
    'An account entry carries its credential.',
  ).meta({ writeOnly: true }),
  CLOUD_ACCOUNT_ENTRY_MAX_ENTRIES,
);

export const CloudAccountRedactedEntrySchema =
  CloudAccountEntryJsonSchema.refine(
    (entry) => !('apiKey' in entry),
    'A redacted entry never carries the credential.',
  );

const DigestSchema = z.string().regex(/^[a-f0-9]{64}$/);

export const CLOUD_ACCOUNT_CUSTODY_STATES = [
  'inactive',
  'active',
  'unavailable',
] as const;

export const CLOUD_ACCOUNT_CUSTODY_UNAVAILABLE_REASONS = [
  'locked',
  'denied',
  'unavailable',
  'corrupt',
  'key_missing',
  'unconfirmed',
  'ambiguous',
  'endpoint_mismatch',
  'malformed',
  'outcome_unknown',
  'busy',
] as const;

export const CloudAccountCustodyViewSchema = z.strictObject({
  endpointAuthority: z.string().nullable(),
  state: z.enum(CLOUD_ACCOUNT_CUSTODY_STATES),
  unavailableReason: z
    .enum(CLOUD_ACCOUNT_CUSTODY_UNAVAILABLE_REASONS)
    .optional(),
  credentialGeneration: z.number().int().min(0).nullable(),
  credentialDigest: DigestSchema.nullable(),
  sessionExpired: z.boolean(),
  entry: CloudAccountRedactedEntrySchema.nullable(),
});

export type CloudAccountCustodyView = z.output<
  typeof CloudAccountCustodyViewSchema
>;

export const CoreCloudAccountProvisionParamsSchema = z.strictObject({
  endpointAuthority: z.string().nullable(),
  entry: CloudAccountCustodyEntrySchema.nullable(),
  expectedCredentialDigest: DigestSchema.nullable(),
  expectedCredentialGeneration: z.number().int().nonnegative().optional(),
  credentialRejected: z.boolean().optional(),
});

export const CLOUD_ACCOUNT_PROVISION_STATUSES = [
  'provisioned',
  'unchanged',
  'cleared',
  'superseded',
  'invalid',
] as const;

export const CoreCloudAccountProvisionResultSchema = z.strictObject({
  status: z.enum(CLOUD_ACCOUNT_PROVISION_STATUSES),
  custody: CloudAccountCustodyViewSchema,
});

export const CLOUD_ACCOUNT_REFRESH_OUTCOMES = [
  'applied',
  'superseded',
  'offline',
  'forbidden',
  'unauthenticated',
  'stale-probe',
  'no-key',
  'invalid-snapshot',
  'unavailable',
] as const;

export const CoreCloudAccountRefreshResultSchema = z.strictObject({
  outcome: z.enum(CLOUD_ACCOUNT_REFRESH_OUTCOMES),
  billingStatesRefreshed: z.boolean(),
  custody: CloudAccountCustodyViewSchema,
});

export const CORE_CLOUD_ACCOUNT_CUSTODY_ERROR_CODES = [
  'core.integration.cloudAccount.custodyInactive',
  'core.integration.cloudAccount.storageUnavailable',
  'core.integration.cloudAccount.busy',
  'core.integration.cloudAccount.outcomeUnknown',
] as const;

export const CORE_CLOUD_ACCOUNT_PROVISION_ERROR_CODES = [
  ...CORE_CLOUD_ACCOUNT_CUSTODY_ERROR_CODES,
  'core.integration.cloudAccount.fenceRequired',
] as const;

export type CoreCloudAccountProvisionParams = z.output<
  typeof CoreCloudAccountProvisionParamsSchema
>;
export type CoreCloudAccountProvisionResult = z.output<
  typeof CoreCloudAccountProvisionResultSchema
>;
export type CoreCloudAccountRefreshResult = z.output<
  typeof CoreCloudAccountRefreshResultSchema
>;

export const CORE_CLOUD_ACCOUNT_CUSTODY_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.integration.cloudAccount.custody.get': defineCanopyQuery({
      plane: 'core',
      domain: 'integration',
      version: 1,
      placement: 'core-only',
      params: z.strictObject({ endpointAuthority: z.string().optional() }),
      result: CloudAccountCustodyViewSchema,
      error: inherentOperationErrorSchema(
        CORE_CLOUD_ACCOUNT_CUSTODY_ERROR_CODES,
      ),
      idempotency: 'inherent',
      requiredGrants: [
        'core.integration.read',
        CLOUD_ACCOUNT_TRUSTED_CONNECTION_GRANT,
      ],
    }),
  });

export const CORE_CLOUD_ACCOUNT_CUSTODY_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.integration.cloudAccount.provision': defineCanopyInstruction({
      plane: 'core',
      domain: 'integration',
      version: 1,
      placement: 'core-only',
      params: CoreCloudAccountProvisionParamsSchema,
      result: CoreCloudAccountProvisionResultSchema,
      error: inherentOperationErrorSchema(
        CORE_CLOUD_ACCOUNT_PROVISION_ERROR_CODES,
      ),
      idempotency: 'none',
      requiredGrants: [
        'core.integration.write',
        CLOUD_ACCOUNT_TRUSTED_CONNECTION_GRANT,
      ],
    }),
    'core.integration.cloudAccount.refresh': defineCanopyInstruction({
      plane: 'core',
      domain: 'integration',
      version: 1,
      placement: 'core-only',
      params: z.strictObject({}),
      result: CoreCloudAccountRefreshResultSchema,
      error: inherentOperationErrorSchema(
        CORE_CLOUD_ACCOUNT_CUSTODY_ERROR_CODES,
      ),
      idempotency: 'inherent',
      requiredGrants: [
        'core.integration.write',
        CLOUD_ACCOUNT_TRUSTED_CONNECTION_GRANT,
      ],
    }),
  });
