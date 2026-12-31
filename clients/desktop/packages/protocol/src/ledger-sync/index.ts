import { z } from 'zod';
import { LEDGER_LIMITS } from '../canopy-core/core/ledger/limits';
import {
  LEDGER_ATTRIBUTION_KINDS,
  LEDGER_ENTRY_TYPES,
  LEDGER_V1_ENTRY_TYPES,
  LEDGER_STATUSES,
  LedgerActorFilterSchema,
  LedgerActorLabelSchema,
  LedgerActorRefSchema,
  LedgerAttributionKindSchema,
  LedgerCursorSchema,
  LedgerDisplayNameSchema,
  LedgerEntrySchema,
  LedgerEntrySearchItemSchema,
  LedgerEntryTypeSchema,
  LedgerGlobalOwnerSchema,
  LedgerMutationSchema,
  LedgerV1EntrySchema,
  LedgerV1EntrySearchItemSchema,
  LedgerV1EntryTypeSchema,
  LedgerV1MutationSchema,
  LedgerOpaqueIdSchema,
  LedgerOrganizationIdSchema,
  LedgerScopeRefSchema,
  LedgerSearchQuerySchema,
  LedgerSearchSortSchema,
  LedgerSequenceSchema,
  LedgerSourceAvailabilitySchema,
  LedgerStatusSchema,
  LedgerTimeFilterSchema,
  LedgerTimestampSchema,
  LedgerUuidSchema,
} from '../canopy-core/core/ledger/schemas';
import { containsDisallowedControlCharacters } from '../canopy-core/core/ledger/text';

export const LEDGER_SYNC_SCHEMA_VERSION = 1;
export const LEDGER_SYNC_GLOBAL_SCHEMA_VERSION = 2;

export const LEDGER_MIRROR_VERSION_HEADER = 'X-Canopy-Ledger-Version';
export const LEDGER_MIRROR_READ_VERSIONS = [1, 2] as const;
export type LedgerMirrorReadVersion =
  (typeof LEDGER_MIRROR_READ_VERSIONS)[number];
export const LEDGER_MIRROR_GLOBAL_READ_VERSION = 2;

export function parseLedgerMirrorReadVersion(
  value: string | null | undefined,
): LedgerMirrorReadVersion {
  return value?.trim() === String(LEDGER_MIRROR_GLOBAL_READ_VERSION) ? 2 : 1;
}

export const LEDGER_SYNC_OPERATIONS_SCHEMA_VERSION = 3;
export const LEDGER_SYNC_GLOBAL_OPERATIONS_SCHEMA_VERSION = 4;

export type LedgerSyncPushVersion =
  | typeof LEDGER_SYNC_SCHEMA_VERSION
  | typeof LEDGER_SYNC_GLOBAL_SCHEMA_VERSION
  | typeof LEDGER_SYNC_OPERATIONS_SCHEMA_VERSION
  | typeof LEDGER_SYNC_GLOBAL_OPERATIONS_SCHEMA_VERSION;

export function ledgerSyncPushVersion(
  global: boolean,
  operations: boolean,
): LedgerSyncPushVersion {
  if (global) {
    return operations
      ? LEDGER_SYNC_GLOBAL_OPERATIONS_SCHEMA_VERSION
      : LEDGER_SYNC_GLOBAL_SCHEMA_VERSION;
  }
  return operations
    ? LEDGER_SYNC_OPERATIONS_SCHEMA_VERSION
    : LEDGER_SYNC_SCHEMA_VERSION;
}

export function isLedgerSyncGlobalVersion(version: number): boolean {
  return (
    version === LEDGER_SYNC_GLOBAL_SCHEMA_VERSION ||
    version === LEDGER_SYNC_GLOBAL_OPERATIONS_SCHEMA_VERSION
  );
}

export function isLedgerSyncOperationsVersion(version: number): boolean {
  return (
    version === LEDGER_SYNC_OPERATIONS_SCHEMA_VERSION ||
    version === LEDGER_SYNC_GLOBAL_OPERATIONS_SCHEMA_VERSION
  );
}

export const LEDGER_MIRROR_CAPABILITIES_HEADER = 'X-Canopy-Ledger-Capabilities';
export const LEDGER_MIRROR_OPERATIONS_CAPABILITY = 'operations';

export function hasLedgerMirrorOperationsCapability(
  value: string | null | undefined,
): boolean {
  if (value === null || value === undefined) return false;
  return value
    .split(',')
    .some(
      (token) =>
        token.trim().toLowerCase() === LEDGER_MIRROR_OPERATIONS_CAPABILITY,
    );
}

export const LEDGER_SYNC_LIMITS = {
  pushEventsMax: 100,
  pushRequestMaxBytes: 512 * 1024,
  requestMaxBytes: 16 * 1024,
  deviceIdMaxLength: 128,
  installationGenerationMax: 2_147_483_647,
  originKeyMaxCodePoints: 1_024,
  audienceLeaseMs: 72 * 60 * 60 * 1000,
  audienceReconfirmMs: 6 * 60 * 60 * 1000,
  searchCursorLifetimeMs: LEDGER_LIMITS.cursorLifetimeMs,
  historyPageMax: LEDGER_LIMITS.historyPageMax,
} as const;

export const LEDGER_SYNC_ERROR_CODES = [
  'ledger_invalid_request',
  'ledger_ingest_disabled',
  'ledger_scope_prohibited',
  'ledger_audience_forbidden',
  'ledger_stale_binding',
  'ledger_stale_writer',
  'ledger_scope_not_registered',
  'ledger_sequence_gap',
  'ledger_divergent_event',
  'ledger_illegal_event',
  'ledger_cursor_expired',
  'ledger_not_found',
] as const;
export const LedgerSyncErrorCodeSchema = z.enum(LEDGER_SYNC_ERROR_CODES);
export type LedgerSyncErrorCode = z.output<typeof LedgerSyncErrorCodeSchema>;

export const LedgerSyncRetrySchema = z.enum([
  'later',
  'after_register',
  'never',
]);
export type LedgerSyncRetry = z.output<typeof LedgerSyncRetrySchema>;

export const LedgerSyncErrorResponseSchema = z.strictObject({
  error: z.strictObject({
    code: LedgerSyncErrorCodeSchema,
    message: z.string().max(512),
    retry: LedgerSyncRetrySchema,
    expectedSequence: LedgerSequenceSchema.optional(),
  }),
});
export type LedgerSyncErrorResponse = z.output<
  typeof LedgerSyncErrorResponseSchema
>;

export const LEDGER_TASK_SCOPE_KINDS = [
  'code_worktree',
  'cowork_entry',
  'advisor_entry',
] as const;
export const LedgerTaskScopeKindSchema = z.enum(LEDGER_TASK_SCOPE_KINDS);
export type LedgerTaskScopeKind = z.output<typeof LedgerTaskScopeKindSchema>;

export const LEDGER_SCOPE_KINDS = [
  ...LEDGER_TASK_SCOPE_KINDS,
  'global',
] as const;
export const LedgerScopeKindSchema = z.enum(LEDGER_SCOPE_KINDS);
export type LedgerScopeKind = z.output<typeof LedgerScopeKindSchema>;

export const LedgerDeviceIdSchema = z
  .string()
  .min(1)
  .max(LEDGER_SYNC_LIMITS.deviceIdMaxLength)
  .refine(
    (value: string): boolean =>
      !containsDisallowedControlCharacters(value, { allowLineBreaks: false }),
    'Expected a device ID without control characters',
  );

export const LedgerWriterSessionSchema = z.strictObject({
  deviceId: LedgerDeviceIdSchema,
  installationGeneration: z
    .int()
    .min(0)
    .max(LEDGER_SYNC_LIMITS.installationGenerationMax),
  nonce: LedgerUuidSchema,
});
export type LedgerWriterSession = z.output<typeof LedgerWriterSessionSchema>;

export const LedgerWriterEpochSchema = z.string().regex(/^[1-9][0-9]{0,15}$/);

const LedgerPrivateAudienceSchema = z.strictObject({
  kind: z.literal('private'),
});

export const LedgerRequestedTaskAudienceSchema = z.discriminatedUnion('kind', [
  LedgerPrivateAudienceSchema,
  z.strictObject({
    kind: z.literal('organization'),
    trackedWorkspaceId: LedgerUuidSchema,
  }),
]);

export const LedgerRequestedGlobalAudienceSchema = z.discriminatedUnion(
  'kind',
  [
    LedgerPrivateAudienceSchema,
    z.strictObject({
      kind: z.literal('organization_global'),
      organizationId: LedgerOrganizationIdSchema,
    }),
  ],
);
export type LedgerRequestedTaskAudience = z.output<
  typeof LedgerRequestedTaskAudienceSchema
>;
export type LedgerRequestedGlobalAudience = z.output<
  typeof LedgerRequestedGlobalAudienceSchema
>;

export const LedgerRequestedAudienceSchema = z.discriminatedUnion('kind', [
  LedgerPrivateAudienceSchema,
  z.strictObject({
    kind: z.literal('organization'),
    trackedWorkspaceId: LedgerUuidSchema,
  }),
  z.strictObject({
    kind: z.literal('organization_global'),
    organizationId: LedgerOrganizationIdSchema,
  }),
]);
export type LedgerRequestedAudience = z.output<
  typeof LedgerRequestedAudienceSchema
>;

const ledgerScopeRegisterFields = {
  ledgerId: LedgerUuidSchema,
  accountId: LedgerUuidSchema,
} as const;
const ledgerScopeRegisterSessionFields = {
  session: LedgerWriterSessionSchema,
  writerEpoch: LedgerWriterEpochSchema.optional(),
} as const;

export const LedgerTaskScopeRegisterRequestSchema = z.strictObject({
  schemaVersion: z.literal(LEDGER_SYNC_SCHEMA_VERSION),
  ...ledgerScopeRegisterFields,
  scopeKind: LedgerTaskScopeKindSchema,
  ...ledgerScopeRegisterSessionFields,
  audience: LedgerRequestedTaskAudienceSchema,
});
export type LedgerTaskScopeRegisterRequest = z.output<
  typeof LedgerTaskScopeRegisterRequestSchema
>;

export const LedgerGlobalScopeRegisterRequestSchema = z.strictObject({
  schemaVersion: z.literal(LEDGER_SYNC_GLOBAL_SCHEMA_VERSION),
  ...ledgerScopeRegisterFields,
  scopeKind: z.literal('global'),
  globalOwner: LedgerGlobalOwnerSchema,
  ...ledgerScopeRegisterSessionFields,
  audience: LedgerRequestedGlobalAudienceSchema,
});
export type LedgerGlobalScopeRegisterRequest = z.output<
  typeof LedgerGlobalScopeRegisterRequestSchema
>;

export const LedgerScopeRegisterRequestSchema = z.discriminatedUnion(
  'schemaVersion',
  [
    LedgerTaskScopeRegisterRequestSchema,
    LedgerGlobalScopeRegisterRequestSchema,
  ],
);
export type LedgerScopeRegisterRequest = z.output<
  typeof LedgerScopeRegisterRequestSchema
>;

export const LedgerScopeAudienceSchema = z.discriminatedUnion('kind', [
  LedgerPrivateAudienceSchema,
  z.strictObject({
    kind: z.literal('organization'),
    organizationId: LedgerUuidSchema,
    trackedWorkspaceId: LedgerUuidSchema,
    expiresAt: LedgerTimestampSchema,
  }),
  z.strictObject({
    kind: z.literal('organization_global'),
    organizationId: LedgerOrganizationIdSchema,
    expiresAt: LedgerTimestampSchema,
  }),
]);
export type LedgerScopeAudience = z.output<typeof LedgerScopeAudienceSchema>;

export const LedgerScopeRegisterResponseSchema = z.strictObject({
  ledgerId: LedgerUuidSchema,
  writerEpoch: LedgerWriterEpochSchema,
  acknowledgedSequence: LedgerSequenceSchema,
  audience: LedgerScopeAudienceSchema,
});
export type LedgerScopeRegisterResponse = z.output<
  typeof LedgerScopeRegisterResponseSchema
>;

export const LEDGER_SYNC_EVENT_KINDS = [
  'scope_registered',
  'actor_registered',
  'entry_revision',
  'scope_archived',
  'scope_restored',
] as const;
export const LedgerSyncEventKindSchema = z.enum(LEDGER_SYNC_EVENT_KINDS);
export type LedgerSyncEventKind = z.output<typeof LedgerSyncEventKindSchema>;

const LedgerOriginKeySchema = z
  .string()
  .min(1)
  .refine(
    (value: string): boolean =>
      Array.from(value).length <= LEDGER_SYNC_LIMITS.originKeyMaxCodePoints &&
      !containsDisallowedControlCharacters(value, { allowLineBreaks: false }),
    'Expected an origin key without control characters',
  );

export const LedgerScopeRegisteredPayloadSchema = z.strictObject({
  scope: LedgerScopeRefSchema,
  containerCreatedAt: LedgerTimestampSchema,
  accountId: LedgerOpaqueIdSchema.nullable(),
});

export const LedgerActorRegisteredPayloadSchema = z.strictObject({
  actor: LedgerActorRefSchema,
  originKey: LedgerOriginKeySchema,
  displayName: LedgerDisplayNameSchema,
});

export const LedgerEntryRevisionPayloadSchema = z.strictObject({
  entry: LedgerV1EntrySchema,
  mutation: LedgerV1MutationSchema,
  publication: z.strictObject({ sourceTruncated: z.boolean() }).optional(),
});

export const LedgerEntryRevisionPayloadV2Schema = z.strictObject({
  entry: LedgerEntrySchema,
  mutation: LedgerMutationSchema,
  publication: z.strictObject({ sourceTruncated: z.boolean() }).optional(),
});
export type LedgerEntryRevisionPayloadV2 = z.output<
  typeof LedgerEntryRevisionPayloadV2Schema
>;

export function ledgerEntryRevisionNeedsV2(
  payload: LedgerEntryRevisionPayloadV2,
): boolean {
  const { entry, mutation } = payload;
  return (
    entry.type === 'OPERATION' ||
    entry.parentEntryId !== undefined ||
    mutation.parent !== undefined ||
    mutation.leftOpen !== undefined
  );
}

export const LedgerScopeLifecyclePayloadSchema = z.strictObject({
  scope: LedgerScopeRefSchema,
  containerCreatedAt: LedgerTimestampSchema,
});

const LedgerPayloadHashSchema = z.string().regex(/^[0-9a-f]{64}$/);

export const LedgerSyncEventSchema = z.strictObject({
  eventId: LedgerUuidSchema,
  scopeSequence: LedgerSequenceSchema,
  kind: LedgerSyncEventKindSchema,
  entryId: LedgerUuidSchema.nullable(),
  entryRevision: z.int().min(1).nullable(),
  occurredAt: LedgerTimestampSchema,
  payloadHash: LedgerPayloadHashSchema,
  payload: z.record(z.string(), z.unknown()),
});
export type LedgerSyncEvent = z.output<typeof LedgerSyncEventSchema>;

export const LedgerSyncPushRequestSchema = z.strictObject({
  schemaVersion: z.union([
    z.literal(LEDGER_SYNC_SCHEMA_VERSION),
    z.literal(LEDGER_SYNC_GLOBAL_SCHEMA_VERSION),
    z.literal(LEDGER_SYNC_OPERATIONS_SCHEMA_VERSION),
    z.literal(LEDGER_SYNC_GLOBAL_OPERATIONS_SCHEMA_VERSION),
  ]),
  ledgerId: LedgerUuidSchema,
  accountId: LedgerUuidSchema,
  writerEpoch: LedgerWriterEpochSchema,
  acknowledgedSequence: LedgerSequenceSchema,
  events: z
    .array(LedgerSyncEventSchema)
    .min(1)
    .max(LEDGER_SYNC_LIMITS.pushEventsMax),
});
export type LedgerSyncPushRequest = z.output<
  typeof LedgerSyncPushRequestSchema
>;

export const LedgerSyncPushResponseSchema = z.strictObject({
  ledgerId: LedgerUuidSchema,
  acknowledgedSequence: LedgerSequenceSchema,
  applied: z.int().min(0),
  replayed: z.int().min(0),
});
export type LedgerSyncPushResponse = z.output<
  typeof LedgerSyncPushResponseSchema
>;

export const LEDGER_MIRROR_AUDIENCES = ['mine', 'teammates'] as const;
export const LedgerMirrorAudienceSchema = z.enum(LEDGER_MIRROR_AUDIENCES);
export type LedgerMirrorAudience = z.output<typeof LedgerMirrorAudienceSchema>;

export const LedgerMirrorSearchRequestSchema = z.strictObject({
  audience: LedgerMirrorAudienceSchema.optional(),
  deviceId: LedgerDeviceIdSchema.optional(),
  includeArchived: z.boolean().optional(),
  query: LedgerSearchQuerySchema.optional(),
  entryIds: z
    .array(LedgerUuidSchema)
    .min(1)
    .max(LEDGER_LIMITS.searchEntryIdsMax)
    .optional(),
  owner: LedgerActorFilterSchema.optional(),
  author: LedgerActorFilterSchema.optional(),
  types: z
    .array(LedgerV1EntryTypeSchema)
    .min(1)
    .max(LEDGER_V1_ENTRY_TYPES.length)
    .optional(),
  statuses: z
    .array(LedgerStatusSchema)
    .min(1)
    .max(LEDGER_STATUSES.length)
    .optional(),
  attribution: z
    .array(LedgerAttributionKindSchema)
    .min(1)
    .max(LEDGER_ATTRIBUTION_KINDS.length)
    .optional(),
  createdAfter: LedgerTimeFilterSchema.optional(),
  createdBefore: LedgerTimeFilterSchema.optional(),
  updatedAfter: LedgerTimeFilterSchema.optional(),
  updatedBefore: LedgerTimeFilterSchema.optional(),
  pipelineExecutionId: LedgerOpaqueIdSchema.optional(),
  sort: LedgerSearchSortSchema.optional(),
  limit: z.int().min(1).max(LEDGER_LIMITS.searchPageMax).optional(),
  cursor: LedgerCursorSchema.optional(),
});
export type LedgerMirrorSearchRequest = z.output<
  typeof LedgerMirrorSearchRequestSchema
>;

export const LedgerMirrorSearchRequestV2Schema =
  LedgerMirrorSearchRequestSchema.extend({
    types: z
      .array(LedgerEntryTypeSchema)
      .min(1)
      .max(LEDGER_ENTRY_TYPES.length)
      .optional(),
    parentEntryId: LedgerUuidSchema.nullable().optional(),
    rootEntryId: LedgerUuidSchema.optional(),
  });
export type LedgerMirrorSearchRequestV2 = z.output<
  typeof LedgerMirrorSearchRequestV2Schema
>;

export const LedgerMirrorSourceSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('mine'),
    deviceId: LedgerDeviceIdSchema,
    deviceLabel: z.string().min(1).max(256),
  }),
  z.strictObject({
    kind: z.literal('teammate'),
    teammateName: z.string().min(1).max(256),
    organizationId: LedgerUuidSchema,
    organizationName: z.string().min(1).max(256),
  }),
]);
export type LedgerMirrorSource = z.output<typeof LedgerMirrorSourceSchema>;

const LedgerMirrorGlobalFieldsShape = {
  globalOwner: LedgerGlobalOwnerSchema.optional(),
  organizationName: z.string().min(1).max(256).optional(),
};

export const LedgerMirrorEntrySchema = LedgerV1EntrySearchItemSchema.omit({
  syncState: true,
  sourceKind: true,
}).extend({
  ledgerId: LedgerUuidSchema,
  scopeKind: LedgerScopeKindSchema,
  scopeArchived: z.boolean(),
  source: LedgerMirrorSourceSchema,
  ...LedgerMirrorGlobalFieldsShape,
});
export type LedgerMirrorEntry = z.output<typeof LedgerMirrorEntrySchema>;

export const LedgerMirrorEntryV2Schema = LedgerEntrySearchItemSchema.omit({
  syncState: true,
  sourceKind: true,
}).extend({
  ledgerId: LedgerUuidSchema,
  scopeKind: LedgerScopeKindSchema,
  scopeArchived: z.boolean(),
  source: LedgerMirrorSourceSchema,
  ...LedgerMirrorGlobalFieldsShape,
});
export type LedgerMirrorEntryV2 = z.output<typeof LedgerMirrorEntryV2Schema>;

export const LedgerMirrorActorLabelSchema = LedgerActorLabelSchema.extend({
  ledgerId: LedgerUuidSchema,
});
export type LedgerMirrorActorLabel = z.output<
  typeof LedgerMirrorActorLabelSchema
>;

export const LedgerMirrorSearchResponseSchema = z.strictObject({
  entries: z.array(LedgerMirrorEntrySchema).max(LEDGER_LIMITS.searchPageMax),
  actors: z
    .array(LedgerMirrorActorLabelSchema)
    .max(LEDGER_LIMITS.actorLabelsMax),
  nextCursor: LedgerCursorSchema.nullable(),
  hasMore: z.boolean(),
});
export type LedgerMirrorSearchResponse = z.output<
  typeof LedgerMirrorSearchResponseSchema
>;

export const LedgerMirrorSearchResponseV2Schema =
  LedgerMirrorSearchResponseSchema.extend({
    entries: z
      .array(LedgerMirrorEntryV2Schema)
      .max(LEDGER_LIMITS.searchPageMax),
  });
export type LedgerMirrorSearchResponseV2 = z.output<
  typeof LedgerMirrorSearchResponseV2Schema
>;

export const LedgerMirrorEntryResponseSchema = z.strictObject({
  entry: LedgerV1EntrySchema,
  ledgerId: LedgerUuidSchema,
  scopeKind: LedgerScopeKindSchema,
  scopeArchived: z.boolean(),
  source: LedgerMirrorSourceSchema,
  ...LedgerMirrorGlobalFieldsShape,
  sourceAvailability: LedgerSourceAvailabilitySchema,
  history: z.strictObject({
    mutations: z
      .array(LedgerV1MutationSchema)
      .max(LEDGER_LIMITS.historyPageMax),
    nextBeforeRevision: z.int().min(1).nullable(),
  }),
  actors: z
    .array(LedgerMirrorActorLabelSchema)
    .max(LEDGER_LIMITS.actorLabelsMax),
});
export type LedgerMirrorEntryResponse = z.output<
  typeof LedgerMirrorEntryResponseSchema
>;

export const LedgerMirrorEntryResponseV2Schema =
  LedgerMirrorEntryResponseSchema.extend({
    entry: LedgerEntrySchema,
    history: z.strictObject({
      mutations: z
        .array(LedgerMutationSchema)
        .max(LEDGER_LIMITS.historyPageMax),
      nextBeforeRevision: z.int().min(1).nullable(),
    }),
  });
export type LedgerMirrorEntryResponseV2 = z.output<
  typeof LedgerMirrorEntryResponseV2Schema
>;

export type LedgerCanonicalValue =
  | null
  | boolean
  | number
  | string
  | readonly LedgerCanonicalValue[]
  | { readonly [key: string]: LedgerCanonicalValue | undefined };

export function isLedgerCanonicalValue(
  value: unknown,
): value is LedgerCanonicalValue {
  if (value === null) return true;
  switch (typeof value) {
    case 'boolean':
    case 'string':
      return true;
    case 'number':
      return Number.isFinite(value);
    case 'object':
      return Array.isArray(value)
        ? value.every(isLedgerCanonicalValue)
        : Object.values(value).every(isLedgerCanonicalValue);
    default:
      return false;
  }
}

function isCanonicalArray(
  value: LedgerCanonicalValue,
): value is readonly LedgerCanonicalValue[] {
  return Array.isArray(value);
}

export function toLedgerCanonicalJson(value: LedgerCanonicalValue): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (isCanonicalArray(value)) {
    return `[${value.map(toLedgerCanonicalJson).join(',')}]`;
  }
  const members: string[] = [];
  for (const key of Object.keys(value).sort()) {
    const member = value[key];
    if (member === undefined) continue;
    members.push(`${JSON.stringify(key)}:${toLedgerCanonicalJson(member)}`);
  }
  return `{${members.join(',')}}`;
}
