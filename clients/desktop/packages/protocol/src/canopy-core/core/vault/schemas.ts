import { z } from 'zod';

const VaultOpaqueIdSchema = z.string().min(1).max(512);
const VaultTimestampSchema = z.iso.datetime({ offset: true });

export const VaultRevisionSchema = z.number().int().nonnegative();
export type VaultRevision = z.output<typeof VaultRevisionSchema>;

export const VaultSecretRefSchema = z.strictObject({
  vaultId: VaultOpaqueIdSchema,
  entryId: VaultOpaqueIdSchema,
});
export type VaultSecretRef = z.output<typeof VaultSecretRefSchema>;

export const VaultSecretPinSchema = z.strictObject({
  ref: VaultSecretRefSchema,
  revision: VaultRevisionSchema,
});
export type VaultSecretPin = z.output<typeof VaultSecretPinSchema>;

export const VaultFamilySchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[a-z][a-z0-9_]*(?:[.-][a-z0-9_]+)*$/);

export const VaultLabelSchema = z.string().min(1).max(256);

export const VaultBackendSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-z][a-z0-9_]*$/);

export const VAULT_BACKENDS = {
  macosKeychain: 'macos_keychain',
  windowsCredentialManager: 'windows_credential_manager',
  windowsDpapi: 'windows_dpapi',
  linuxSecretService: 'linux_secret_service',
  serverFile: 'server_file',
} as const;

export const VAULT_PROTECTION_UNAVAILABLE_REASONS = [
  'no_backend',
  'unsupported_session',
  'backend_failed',
  'authority_unavailable',
] as const;

export const VAULT_PROTECTION_LOAD_FAILURES = [
  'identity_mismatch',
  'prepare_failed',
  'aborted',
  'owner_failed',
] as const;
export type VaultProtectionLoadFailure =
  (typeof VAULT_PROTECTION_LOAD_FAILURES)[number];

const lockedProtection = {
  state: z.literal('locked'),
  backend: VaultBackendSchema,
  evidence: z.enum(['reported', 'inferred']),
};
const deniedProtection = {
  state: z.literal('denied'),
  backend: VaultBackendSchema,
};
const unavailableProtection = {
  state: z.literal('unavailable'),
  backend: VaultBackendSchema.nullable(),
  reason: z.enum(VAULT_PROTECTION_UNAVAILABLE_REASONS),
  loadFailure: z.enum(VAULT_PROTECTION_LOAD_FAILURES).optional(),
};

export const VaultProtectionStatusSchema = z.discriminatedUnion('state', [
  z.object({
    state: z.literal('unknown'),
    backend: VaultBackendSchema.nullable(),
  }),
  z.object({ state: z.literal('available'), backend: VaultBackendSchema }),
  z.object(lockedProtection),
  z.object(deniedProtection),
  z.object(unavailableProtection),
  z.object({ state: z.literal('key_missing'), backend: VaultBackendSchema }),
]);
export type VaultProtectionStatus = z.output<
  typeof VaultProtectionStatusSchema
>;
export type VaultProtectionState = VaultProtectionStatus['state'];

export const VaultBlockingProtectionSchema = z.discriminatedUnion('state', [
  z.strictObject(lockedProtection),
  z.strictObject(deniedProtection),
  z.strictObject(unavailableProtection),
]);
export type VaultBlockingProtection = z.output<
  typeof VaultBlockingProtectionSchema
>;

export const VAULT_ENTRY_STATES = [
  'available',
  'locked',
  'denied',
  'unavailable',
  'corrupt',
  'key_missing',
  'expired',
  'unconfirmed',
  'delete_unconfirmed',
] as const;
export const VaultEntryStateSchema = z.enum(VAULT_ENTRY_STATES);
export type VaultEntryState = z.output<typeof VaultEntryStateSchema>;

export const VaultEntryMetadataSchema = z.object({
  ref: VaultSecretRefSchema,
  family: VaultFamilySchema,
  label: VaultLabelSchema,
  revision: VaultRevisionSchema,
  state: VaultEntryStateSchema,
  expiresAt: VaultTimestampSchema.nullable(),
  createdAt: VaultTimestampSchema,
  updatedAt: VaultTimestampSchema,
});
export type VaultEntryMetadata = z.output<typeof VaultEntryMetadataSchema>;

export function toVaultEntryMetadata(
  record: VaultEntryMetadata,
): VaultEntryMetadata {
  return {
    ref: { vaultId: record.ref.vaultId, entryId: record.ref.entryId },
    family: record.family,
    label: record.label,
    revision: record.revision,
    state: record.state,
    expiresAt: record.expiresAt,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

export const VAULT_LIST_PAGE_MAX = 500;
const VaultCursorSchema = z.string().min(1).max(2_048);

export const VaultStatusGetParamsSchema = z.strictObject({});

export const VaultStatusGetResultSchema = z.object({
  protection: VaultProtectionStatusSchema,
  observedAt: VaultTimestampSchema.nullable(),
  initialized: z.boolean().nullable().optional(),
});
export type VaultStatusGetResult = z.output<typeof VaultStatusGetResultSchema>;

export const VaultEntryListParamsSchema = z.strictObject({
  family: VaultFamilySchema.optional(),
  pageSize: z.number().int().min(1).max(VAULT_LIST_PAGE_MAX).default(100),
  cursor: VaultCursorSchema.optional(),
});

export const VaultEntryListResultSchema = z.object({
  items: z.array(VaultEntryMetadataSchema).max(VAULT_LIST_PAGE_MAX),
  nextCursor: VaultCursorSchema.nullable(),
});
export type VaultEntryListResult = z.output<typeof VaultEntryListResultSchema>;

export const VaultEntryGetParamsSchema = z.strictObject({
  ref: VaultSecretRefSchema,
});

const VaultSecretMaterialSchema = z
  .string()
  .min(1)
  .max(1_000_000)
  .meta({ writeOnly: true });

export const VaultEntryCreateParamsSchema = z.strictObject({
  entryId: z.null(),
  expectedRevision: z.null(),
  family: VaultFamilySchema,
  label: VaultLabelSchema,
  secret: VaultSecretMaterialSchema,
  expiresAt: VaultTimestampSchema.nullable(),
});

export const VaultEntryReplaceParamsSchema = z.strictObject({
  ref: VaultSecretRefSchema,
  expectedRevision: VaultRevisionSchema,
  label: VaultLabelSchema,
  secret: VaultSecretMaterialSchema,
  expiresAt: VaultTimestampSchema.nullable(),
});

export const VaultEntryPutParamsSchema = z.union([
  VaultEntryCreateParamsSchema,
  VaultEntryReplaceParamsSchema,
]);
export type VaultEntryPutParams = z.output<typeof VaultEntryPutParamsSchema>;

export const VaultEntryDeleteParamsSchema = z.strictObject({
  ref: VaultSecretRefSchema,
  expectedRevision: VaultRevisionSchema,
});
export type VaultEntryDeleteParams = z.output<
  typeof VaultEntryDeleteParamsSchema
>;

export const VaultEntryDeleteResultSchema = z.object({
  ref: VaultSecretRefSchema,
  tombstoneRevision: VaultRevisionSchema,
  revokedGrantCount: z.number().int().nonnegative(),
});
export type VaultEntryDeleteResult = z.output<
  typeof VaultEntryDeleteResultSchema
>;
