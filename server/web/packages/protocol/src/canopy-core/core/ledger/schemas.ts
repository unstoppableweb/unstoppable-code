import { z } from 'zod';

import { LEDGER_LIMITS } from './limits';
import {
  containsDisallowedControlCharacters,
  countCodePoints,
  isPortableRelativePath,
  isWithinLedgerRequestLimit,
  normalizeLedgerFileRefs,
} from './text';

export const LEDGER_V1_ENTRY_TYPES = [
  'TASK',
  'ACTION',
  'DECISION',
  'OBSERVATION',
  'SUMMARY',
] as const;

export const LedgerV1EntryTypeSchema = z.enum(LEDGER_V1_ENTRY_TYPES);
export type LedgerV1EntryType = z.output<typeof LedgerV1EntryTypeSchema>;

export const LEDGER_ENTRY_TYPES = [
  ...LEDGER_V1_ENTRY_TYPES,
  'OPERATION',
] as const;

export const LedgerEntryTypeSchema = z.enum(LEDGER_ENTRY_TYPES);
export type LedgerEntryType = z.output<typeof LedgerEntryTypeSchema>;

export const LEDGER_PUBLIC_ENTRY_TYPES = [
  'TASK',
  'ACTION',
  'DECISION',
  'OBSERVATION',
  'OPERATION',
] as const;

export const LedgerPublicEntryTypeSchema = z.enum(LEDGER_PUBLIC_ENTRY_TYPES);
export type LedgerPublicEntryType = z.output<
  typeof LedgerPublicEntryTypeSchema
>;

export const LEDGER_OPEN_CHILDREN_CHOICES = [
  'complete',
  'fail',
  'detach',
] as const;

export const LedgerOpenChildrenChoiceSchema = z.enum(
  LEDGER_OPEN_CHILDREN_CHOICES,
);
export type LedgerOpenChildrenChoice = z.output<
  typeof LedgerOpenChildrenChoiceSchema
>;

export const LEDGER_LEFT_OPEN_REASONS = [
  'delegate_settled',
  'pipeline_step_finished',
  'chat_archived',
] as const;

export const LedgerLeftOpenReasonSchema = z.enum(LEDGER_LEFT_OPEN_REASONS);
export type LedgerLeftOpenReason = z.output<typeof LedgerLeftOpenReasonSchema>;

export const LEDGER_STATUSES = [
  'TODO',
  'IN_PROGRESS',
  'COMPLETED',
  'FAILED',
  'BLOCKED',
  'NEEDS_REVIEW',
  'INFO',
] as const;

export const LedgerStatusSchema = z.enum(LEDGER_STATUSES);
export type LedgerStatus = z.output<typeof LedgerStatusSchema>;

export const LEDGER_TERMINAL_STATUSES = [
  'COMPLETED',
  'FAILED',
  'INFO',
] as const;

export function isLedgerTerminalStatus(status: LedgerStatus): boolean {
  return LEDGER_TERMINAL_STATUSES.some(
    (terminalStatus: (typeof LEDGER_TERMINAL_STATUSES)[number]): boolean =>
      terminalStatus === status,
  );
}

export const LEDGER_DEFAULT_STATUS_BY_TYPE: {
  readonly [Type in LedgerEntryType]: LedgerStatus;
} = {
  TASK: 'TODO',
  ACTION: 'IN_PROGRESS',
  DECISION: 'INFO',
  OBSERVATION: 'INFO',
  SUMMARY: 'INFO',
  OPERATION: 'TODO',
};

export const LEDGER_ACTOR_KINDS = [
  'user',
  'chat',
  'pipeline_agent',
  'managed_delegation',
  'background',
  'ledger_sidecar',
] as const;

export const LedgerActorKindSchema = z.enum(LEDGER_ACTOR_KINDS);
export type LedgerActorKind = z.output<typeof LedgerActorKindSchema>;

export const LEDGER_ATTRIBUTION_KINDS = [
  'self_reported',
  'user',
  'system',
  'sidecar',
] as const;

export const LedgerAttributionKindSchema = z.enum(LEDGER_ATTRIBUTION_KINDS);
export type LedgerAttributionKind = z.output<
  typeof LedgerAttributionKindSchema
>;

export const LEDGER_SYNC_STATES = [
  'pending',
  'mirrored',
  'local_only',
  'policy_restricted',
  'repair_needed',
] as const;

export const LedgerSyncStateSchema = z.enum(LEDGER_SYNC_STATES);
export type LedgerSyncState = z.output<typeof LedgerSyncStateSchema>;

export const LEDGER_SOURCE_AVAILABILITIES = [
  'available',
  'archived',
  'not_on_this_device',
  'access_denied',
  'deleted',
  'expired',
  'anchor_missing',
] as const;

export const LedgerSourceAvailabilitySchema = z.enum(
  LEDGER_SOURCE_AVAILABILITIES,
);
export type LedgerSourceAvailability = z.output<
  typeof LedgerSourceAvailabilitySchema
>;

export const LEDGER_SOURCE_KINDS = ['chat', 'pipeline', 'summary'] as const;

export const LedgerSourceKindSchema = z.enum(LEDGER_SOURCE_KINDS);
export type LedgerSourceKind = z.output<typeof LedgerSourceKindSchema>;

export const LEDGER_SEARCH_SORTS = ['created_desc', 'updated_desc'] as const;

export const LedgerSearchSortSchema = z.enum(LEDGER_SEARCH_SORTS);
export type LedgerSearchSort = z.output<typeof LedgerSearchSortSchema>;

export const LEDGER_ERROR_REASONS = [
  'INVALID_INPUT',
  'NOT_FOUND',
  'FORBIDDEN',
  'TERMINAL_ENTRY',
  'REVISION_CONFLICT',
  'OWNER_UNAVAILABLE',
  'SCOPE_RETIRED',
  'IDEMPOTENCY_KEY_REUSED',
  'CURSOR_EXPIRED',
  'UNSUPPORTED_SCHEMA',
  'STORAGE_UNAVAILABLE',
  'RATE_LIMITED',
  'WRITER_UNAVAILABLE',
  'PARENT_INVALID',
  'PARENT_CLOSED',
  'OPEN_CHILDREN',
] as const;

export const LedgerErrorReasonSchema = z.enum(LEDGER_ERROR_REASONS);
export type LedgerErrorReason = z.output<typeof LedgerErrorReasonSchema>;

export const LEDGER_ERROR_CODES = {
  INVALID_INPUT: 'core.ledger.invalidInput',
  NOT_FOUND: 'core.ledger.notFound',
  FORBIDDEN: 'core.ledger.forbidden',
  TERMINAL_ENTRY: 'core.ledger.terminalEntry',
  REVISION_CONFLICT: 'core.ledger.revisionConflict',
  OWNER_UNAVAILABLE: 'core.ledger.ownerUnavailable',
  SCOPE_RETIRED: 'core.ledger.scopeRetired',
  IDEMPOTENCY_KEY_REUSED: 'core.ledger.idempotencyKeyReused',
  CURSOR_EXPIRED: 'core.ledger.cursorExpired',
  UNSUPPORTED_SCHEMA: 'core.ledger.unsupportedSchema',
  STORAGE_UNAVAILABLE: 'core.ledger.storageUnavailable',
  RATE_LIMITED: 'core.ledger.rateLimited',
  WRITER_UNAVAILABLE: 'core.ledger.writerUnavailable',
  PARENT_INVALID: 'core.ledger.parentInvalid',
  PARENT_CLOSED: 'core.ledger.parentClosed',
  OPEN_CHILDREN: 'core.ledger.openChildren',
} as const satisfies { readonly [Reason in LedgerErrorReason]: string };

const LEDGER_ERROR_CODE_VALUES = [
  'core.ledger.invalidInput',
  'core.ledger.notFound',
  'core.ledger.forbidden',
  'core.ledger.terminalEntry',
  'core.ledger.revisionConflict',
  'core.ledger.ownerUnavailable',
  'core.ledger.scopeRetired',
  'core.ledger.idempotencyKeyReused',
  'core.ledger.cursorExpired',
  'core.ledger.unsupportedSchema',
  'core.ledger.storageUnavailable',
  'core.ledger.rateLimited',
  'core.ledger.writerUnavailable',
  'core.ledger.parentInvalid',
  'core.ledger.parentClosed',
  'core.ledger.openChildren',
] as const;

export const LedgerErrorCodeSchema = z.enum(LEDGER_ERROR_CODE_VALUES);
export type LedgerErrorCode = z.output<typeof LedgerErrorCodeSchema>;

export const LedgerUuidSchema = z.uuid();
export const LedgerOpaqueIdSchema = z
  .string()
  .min(1)
  .refine(
    (value: string): boolean =>
      countCodePoints(value) <= LEDGER_LIMITS.opaqueIdMaxCodePoints,
    `Must be at most ${LEDGER_LIMITS.opaqueIdMaxCodePoints} code points`,
  )
  .meta({ maxLength: LEDGER_LIMITS.opaqueIdMaxCodePoints });
export const LedgerSequenceSchema = z.string().regex(/^(0|[1-9][0-9]{0,19})$/);
export const LedgerTimestampSchema = z.iso.datetime();
export const LedgerTimeFilterSchema = z.iso.datetime({ offset: true });
export const LedgerCursorSchema = z
  .string()
  .min(1)
  .max(LEDGER_LIMITS.cursorMaxLength);
export const LedgerEligibilityTokenSchema = z
  .string()
  .min(1)
  .max(LEDGER_LIMITS.eligibilityTokenMaxLength);
export const LedgerRequestKeySchema = z
  .string()
  .min(1)
  .max(LEDGER_LIMITS.requestKeyMaxLength);

function ledgerTextSchema(
  maxCodePoints: number,
  allowLineBreaks: boolean,
): z.ZodType<string> {
  return z
    .string()
    .trim()
    .min(1)
    .refine(
      (value: string): boolean => countCodePoints(value) <= maxCodePoints,
      `Must be at most ${maxCodePoints} code points`,
    )
    .refine(
      (value: string): boolean =>
        !containsDisallowedControlCharacters(value, { allowLineBreaks }),
      'Control characters are not allowed',
    )
    .meta({ maxLength: maxCodePoints });
}

export const LedgerTitleSchema = ledgerTextSchema(
  LEDGER_LIMITS.titleMaxCodePoints,
  false,
);
export const LedgerContentSchema = ledgerTextSchema(
  LEDGER_LIMITS.contentMaxCodePoints,
  true,
);
export const LedgerHighlightSchema = ledgerTextSchema(
  LEDGER_LIMITS.highlightMaxCodePoints,
  false,
);
export const LedgerDisplayNameSchema = ledgerTextSchema(
  LEDGER_LIMITS.displayNameMaxCodePoints,
  false,
);
export const LedgerSearchQuerySchema = ledgerTextSchema(
  LEDGER_LIMITS.searchQueryMaxCodePoints,
  false,
);

export const LedgerSettingValueSchema = z
  .string()
  .min(1)
  .refine(
    (value: string): boolean =>
      countCodePoints(value) <= LEDGER_LIMITS.settingMaxCodePoints,
    `Must be at most ${LEDGER_LIMITS.settingMaxCodePoints} code points`,
  )
  .meta({ maxLength: LEDGER_LIMITS.settingMaxCodePoints });

export const LedgerFilePathSchema = z
  .string()
  .min(1)
  .refine(
    (value: string): boolean =>
      countCodePoints(value) <= LEDGER_LIMITS.pathMaxCodePoints,
    `Must be at most ${LEDGER_LIMITS.pathMaxCodePoints} code points`,
  )
  .refine(isPortableRelativePath, 'Expected a normalized relative POSIX path')
  .meta({ maxLength: LEDGER_LIMITS.pathMaxCodePoints });

export const LedgerOrganizationIdSchema = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);

export const LedgerGlobalOwnerSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('personal') }),
  z.strictObject({
    kind: z.literal('organization'),
    organizationId: LedgerOrganizationIdSchema,
  }),
]);
export type LedgerGlobalOwner = z.output<typeof LedgerGlobalOwnerSchema>;

export const LedgerGlobalContainerSchema = z.strictObject({
  kind: z.literal('global'),
  owner: LedgerGlobalOwnerSchema,
});
export type LedgerGlobalContainer = z.output<
  typeof LedgerGlobalContainerSchema
>;

const LEDGER_PERSONAL_OWNER_KEY = 'personal';
const LEDGER_ORGANIZATION_OWNER_PREFIX = 'org:';

export function ledgerGlobalOwnerKey(owner: LedgerGlobalOwner): string {
  return owner.kind === 'personal'
    ? LEDGER_PERSONAL_OWNER_KEY
    : `${LEDGER_ORGANIZATION_OWNER_PREFIX}${owner.organizationId.toLowerCase()}`;
}

export function isSameLedgerGlobalOwner(
  left: LedgerGlobalOwner,
  right: LedgerGlobalOwner,
): boolean {
  return ledgerGlobalOwnerKey(left) === ledgerGlobalOwnerKey(right);
}

const LEDGER_SIGNED_OUT_ACCOUNT_KEY = 'signed_out';
const LEDGER_ACCOUNT_KEY_PREFIX = 'account:';

export function ledgerGlobalAccountKey(accountId: string | null): string {
  return accountId === null
    ? LEDGER_SIGNED_OUT_ACCOUNT_KEY
    : `${LEDGER_ACCOUNT_KEY_PREFIX}${accountId}`;
}

export type LedgerGlobalOwnerParseResult =
  | { readonly ok: true; readonly owner: LedgerGlobalOwner }
  | { readonly ok: false; readonly reason: 'malformed_owner' };

export function parseLedgerGlobalOwner(
  executionContext: string | null | undefined,
): LedgerGlobalOwnerParseResult {
  if (executionContext === null || executionContext === undefined) {
    return { ok: true, owner: { kind: 'personal' } };
  }
  if (executionContext === LEDGER_PERSONAL_OWNER_KEY) {
    return { ok: true, owner: { kind: 'personal' } };
  }
  if (executionContext.startsWith(LEDGER_ORGANIZATION_OWNER_PREFIX)) {
    const organizationId = LedgerOrganizationIdSchema.safeParse(
      executionContext
        .slice(LEDGER_ORGANIZATION_OWNER_PREFIX.length)
        .trim()
        .toLowerCase(),
    );
    if (organizationId.success) {
      return {
        ok: true,
        owner: { kind: 'organization', organizationId: organizationId.data },
      };
    }
  }
  return { ok: false, reason: 'malformed_owner' };
}

export const LedgerContainerSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('code_worktree'),
    workspaceId: LedgerOpaqueIdSchema,
    worktreeId: LedgerOpaqueIdSchema,
  }),
  z.strictObject({
    kind: z.literal('cowork_entry'),
    workspaceId: LedgerOpaqueIdSchema,
    entryId: LedgerOpaqueIdSchema,
  }),
  z.strictObject({
    kind: z.literal('advisor_entry'),
    appWorkspaceId: z.literal('app-advisor'),
    entryId: LedgerOpaqueIdSchema,
  }),
  LedgerGlobalContainerSchema,
]);
export type LedgerContainer = z.output<typeof LedgerContainerSchema>;

export function isLedgerGlobalContainer(
  container: LedgerContainer,
): container is LedgerGlobalContainer {
  return container.kind === 'global';
}

export const LedgerScopeRefSchema = z.strictObject({
  ledgerId: LedgerUuidSchema,
  authorityId: LedgerOpaqueIdSchema,
  container: LedgerContainerSchema,
});
export type LedgerScopeRef = z.output<typeof LedgerScopeRefSchema>;

export const LedgerActorRefSchema = z.strictObject({
  actorId: LedgerUuidSchema,
  kind: LedgerActorKindSchema,
  authorityId: LedgerOpaqueIdSchema,
});
export type LedgerActorRef = z.output<typeof LedgerActorRefSchema>;

export const LedgerActorLabelSchema = z.strictObject({
  actorId: LedgerUuidSchema,
  kind: LedgerActorKindSchema,
  displayName: LedgerDisplayNameSchema,
});
export type LedgerActorLabel = z.output<typeof LedgerActorLabelSchema>;

export const LedgerAuthorDetailsSchema = z.strictObject({
  harness: LedgerSettingValueSchema.nullable(),
  model: LedgerSettingValueSchema.nullable(),
  thinkingEffort: LedgerSettingValueSchema.nullable(),
  mode: LedgerSettingValueSchema.nullable(),
  pipelineExecutionId: LedgerOpaqueIdSchema.nullable(),
  settingsRevision: LedgerSettingValueSchema.nullable(),
  unavailableReason: z.enum(['not_applicable', 'not_recorded']).nullable(),
});
export type LedgerAuthorDetails = z.output<typeof LedgerAuthorDetailsSchema>;

export const LedgerFileRefSchema = z.strictObject({
  rootId: LedgerOpaqueIdSchema,
  path: LedgerFilePathSchema,
  startLine: z.int().min(1).optional(),
});
export type LedgerFileRef = z.output<typeof LedgerFileRefSchema>;

export const LedgerOriginSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('chat'),
    ledgerId: LedgerUuidSchema,
    chatId: LedgerOpaqueIdSchema,
    messageId: LedgerOpaqueIdSchema.optional(),
    turnId: LedgerOpaqueIdSchema.optional(),
    toolCallId: LedgerOpaqueIdSchema.optional(),
  }),
  z.strictObject({
    kind: z.literal('pipeline_agent'),
    ledgerId: LedgerUuidSchema,
    executionId: LedgerOpaqueIdSchema,
    physicalJobId: LedgerOpaqueIdSchema,
    logicalJobId: LedgerOpaqueIdSchema,
    stepId: LedgerOpaqueIdSchema,
    attempt: z.int().min(1),
    iteration: z.int().min(0),
    agentSessionId: LedgerOpaqueIdSchema,
    predecessorAgentSessionId: LedgerOpaqueIdSchema.optional(),
    checkpointId: LedgerOpaqueIdSchema.optional(),
    transcriptEventId: LedgerOpaqueIdSchema.optional(),
  }),
  z.strictObject({
    kind: z.literal('managed_delegation'),
    ledgerId: LedgerUuidSchema,
    delegationId: LedgerOpaqueIdSchema,
    parentActorId: LedgerUuidSchema,
    root: z.discriminatedUnion('kind', [
      z.strictObject({
        kind: z.literal('chat'),
        chatId: LedgerOpaqueIdSchema,
      }),
      z.strictObject({
        kind: z.literal('pipeline_agent'),
        executionId: LedgerOpaqueIdSchema,
      }),
    ]),
    runGeneration: z.int().min(1),
    eventId: LedgerOpaqueIdSchema.optional(),
    resultIndex: z.int().min(1).optional(),
  }),
  z.strictObject({
    kind: z.literal('summary'),
    ledgerId: LedgerUuidSchema,
    snapshotId: LedgerOpaqueIdSchema,
    generationId: LedgerOpaqueIdSchema,
    helperActorId: LedgerUuidSchema,
    observedTaskId: LedgerOpaqueIdSchema.optional(),
    summaryArtifactId: LedgerOpaqueIdSchema.optional(),
  }),
  z.strictObject({
    kind: z.literal('user'),
    ledgerId: LedgerUuidSchema,
    userActorId: LedgerUuidSchema,
  }),
]);
export type LedgerOrigin = z.output<typeof LedgerOriginSchema>;

export function ledgerSourceKindOfOrigin(
  origin: LedgerOrigin,
): LedgerSourceKind | undefined {
  switch (origin.kind) {
    case 'chat':
      return 'chat';
    case 'managed_delegation':
      return origin.root.kind === 'chat' ? 'chat' : 'pipeline';
    case 'pipeline_agent':
      return 'pipeline';
    case 'summary':
      return 'summary';
    case 'user':
      return undefined;
  }
}

export const LedgerAttributionSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('self_reported'),
    effectiveActor: LedgerActorRefSchema,
    recordedBy: LedgerActorRefSchema,
    executorDetails: LedgerAuthorDetailsSchema,
  }),
  z.strictObject({
    kind: z.literal('user'),
    effectiveActor: LedgerActorRefSchema,
    recordedBy: LedgerActorRefSchema,
    executorDetails: LedgerAuthorDetailsSchema,
  }),
  z.strictObject({
    kind: z.literal('system'),
    effectiveActor: LedgerActorRefSchema,
    recordedBy: LedgerActorRefSchema,
    executorDetails: LedgerAuthorDetailsSchema,
  }),
  z.strictObject({
    kind: z.literal('sidecar'),
    effectiveActor: LedgerActorRefSchema,
    recordedBy: LedgerActorRefSchema,
    executorDetails: LedgerAuthorDetailsSchema,
    sidecarSessionId: LedgerOpaqueIdSchema,
    primaryActorId: LedgerUuidSchema,
    batchId: LedgerOpaqueIdSchema,
    evidenceEventIds: z
      .array(LedgerOpaqueIdSchema)
      .max(LEDGER_LIMITS.evidenceEventIdsMax),
  }),
]);
export type LedgerAttribution = z.output<typeof LedgerAttributionSchema>;

const LedgerV1EntryObjectSchema = z.strictObject({
  schemaVersion: z.literal(1),
  entryId: LedgerUuidSchema,
  scope: LedgerScopeRefSchema,
  createdAt: LedgerTimestampSchema,
  updatedAt: LedgerTimestampSchema,
  revision: z.int().min(1),
  author: LedgerActorRefSchema,
  authorDetails: LedgerAuthorDetailsSchema,
  owner: LedgerActorRefSchema,
  type: LedgerV1EntryTypeSchema,
  title: LedgerTitleSchema,
  content: LedgerContentSchema,
  highlights: z.array(LedgerHighlightSchema).max(LEDGER_LIMITS.highlightsMax),
  referenceFiles: z
    .array(LedgerFileRefSchema)
    .max(LEDGER_LIMITS.referenceFilesMax),
  status: LedgerStatusSchema,
  origin: LedgerOriginSchema,
  attribution: LedgerAttributionSchema,
  supersedesEntryId: LedgerUuidSchema.optional(),
});

export const LedgerV1EntrySchema = LedgerV1EntryObjectSchema.superRefine(
  (entry, context): void => {
    if (
      normalizeLedgerFileRefs(entry.referenceFiles).length !==
      entry.referenceFiles.length
    ) {
      context.addIssue({
        code: 'custom',
        message: 'Reference files must be unique',
        path: ['referenceFiles'],
      });
    }

    const effectiveActor = entry.attribution.effectiveActor;
    if (
      entry.author.actorId !== effectiveActor.actorId ||
      entry.author.kind !== effectiveActor.kind ||
      entry.author.authorityId !== effectiveActor.authorityId
    ) {
      context.addIssue({
        code: 'custom',
        message: 'Author must match the effective attribution actor',
        path: ['author'],
      });
    }

    if (entry.type === 'SUMMARY' && entry.status !== 'INFO') {
      context.addIssue({
        code: 'custom',
        message: 'Summary entries must have INFO status',
        path: ['status'],
      });
    }
  },
);
export type LedgerV1Entry = z.output<typeof LedgerV1EntrySchema>;

const LedgerEntryObjectSchema = z.strictObject({
  schemaVersion: z.literal(1),
  entryId: LedgerUuidSchema,
  scope: LedgerScopeRefSchema,
  createdAt: LedgerTimestampSchema,
  updatedAt: LedgerTimestampSchema,
  revision: z.int().min(1),
  author: LedgerActorRefSchema,
  authorDetails: LedgerAuthorDetailsSchema,
  owner: LedgerActorRefSchema,
  type: LedgerEntryTypeSchema,
  title: LedgerTitleSchema,
  content: LedgerContentSchema,
  highlights: z.array(LedgerHighlightSchema).max(LEDGER_LIMITS.highlightsMax),
  referenceFiles: z
    .array(LedgerFileRefSchema)
    .max(LEDGER_LIMITS.referenceFilesMax),
  status: LedgerStatusSchema,
  origin: LedgerOriginSchema,
  attribution: LedgerAttributionSchema,
  supersedesEntryId: LedgerUuidSchema.optional(),
  parentEntryId: LedgerUuidSchema.optional(),
});

export const LedgerEntrySchema = LedgerEntryObjectSchema.superRefine(
  (entry, context): void => {
    if (
      normalizeLedgerFileRefs(entry.referenceFiles).length !==
      entry.referenceFiles.length
    ) {
      context.addIssue({
        code: 'custom',
        message: 'Reference files must be unique',
        path: ['referenceFiles'],
      });
    }

    const effectiveActor = entry.attribution.effectiveActor;
    if (
      entry.author.actorId !== effectiveActor.actorId ||
      entry.author.kind !== effectiveActor.kind ||
      entry.author.authorityId !== effectiveActor.authorityId
    ) {
      context.addIssue({
        code: 'custom',
        message: 'Author must match the effective attribution actor',
        path: ['author'],
      });
    }

    if (entry.type === 'SUMMARY' && entry.status !== 'INFO') {
      context.addIssue({
        code: 'custom',
        message: 'Summary entries must have INFO status',
        path: ['status'],
      });
    }

    if (
      (entry.type === 'OPERATION' || entry.type === 'SUMMARY') &&
      entry.parentEntryId !== undefined
    ) {
      context.addIssue({
        code: 'custom',
        message: 'Operation and Summary entries cannot have a parent entry',
        path: ['parentEntryId'],
      });
    }
  },
);
export type LedgerEntry = z.output<typeof LedgerEntrySchema>;

export const LedgerMutationSchema = z.strictObject({
  mutationId: LedgerUuidSchema,
  entryId: LedgerUuidSchema,
  kind: z.enum(['create', 'update']),
  revision: z.int().min(1),
  previousRevision: z.int().min(1).nullable(),
  occurredAt: LedgerTimestampSchema,
  status: z
    .strictObject({
      from: LedgerStatusSchema.nullable(),
      to: LedgerStatusSchema,
    })
    .optional(),
  owner: z
    .strictObject({
      from: LedgerActorRefSchema.nullable(),
      to: LedgerActorRefSchema,
    })
    .optional(),
  parent: z
    .strictObject({
      from: LedgerUuidSchema.nullable(),
      to: LedgerUuidSchema.nullable(),
    })
    .optional(),
  leftOpen: LedgerLeftOpenReasonSchema.optional(),
  attribution: LedgerAttributionSchema,
  invocationOrigin: LedgerOriginSchema,
});
export type LedgerMutation = z.output<typeof LedgerMutationSchema>;

export const LedgerV1MutationSchema = z.strictObject({
  mutationId: LedgerUuidSchema,
  entryId: LedgerUuidSchema,
  kind: z.enum(['create', 'update']),
  revision: z.int().min(1),
  previousRevision: z.int().min(1).nullable(),
  occurredAt: LedgerTimestampSchema,
  status: z
    .strictObject({
      from: LedgerStatusSchema.nullable(),
      to: LedgerStatusSchema,
    })
    .optional(),
  owner: z
    .strictObject({
      from: LedgerActorRefSchema.nullable(),
      to: LedgerActorRefSchema,
    })
    .optional(),
  attribution: LedgerAttributionSchema,
  invocationOrigin: LedgerOriginSchema,
});
export type LedgerV1Mutation = z.output<typeof LedgerV1MutationSchema>;

export const LedgerCommandReceiptSchema = z.strictObject({
  entry: LedgerEntrySchema,
  changed: z.boolean(),
  mutationId: LedgerUuidSchema.nullable(),
  localSequence: LedgerSequenceSchema,
  syncState: LedgerSyncStateSchema,
});
export type LedgerCommandReceipt = z.output<typeof LedgerCommandReceiptSchema>;

export const LedgerOwnerTargetSchema = z.union([
  z.literal('self'),
  z.strictObject({
    actorId: LedgerUuidSchema,
    eligibilityToken: LedgerEligibilityTokenSchema,
  }),
]);
export type LedgerOwnerTarget = z.output<typeof LedgerOwnerTargetSchema>;

export const LedgerActorFilterSchema = z.union([
  z.literal('self'),
  z.strictObject({ actorId: LedgerUuidSchema }),
]);
export type LedgerActorFilter = z.output<typeof LedgerActorFilterSchema>;

export const LedgerOwnerPipelineAgentSchema = z.strictObject({
  executionId: LedgerOpaqueIdSchema,
  jobId: LedgerOpaqueIdSchema,
  stepId: LedgerOpaqueIdSchema,
  attempt: z.int().min(1),
  checkpointId: LedgerOpaqueIdSchema,
  pausedAt: LedgerTimestampSchema.nullable(),
});
export type LedgerOwnerPipelineAgent = z.output<
  typeof LedgerOwnerPipelineAgentSchema
>;

export function isSameLedgerPipelinePause(
  left: LedgerOwnerPipelineAgent | undefined,
  right: LedgerOwnerPipelineAgent | undefined,
): boolean {
  if (left === undefined || right === undefined) return left === right;
  return (
    left.executionId === right.executionId &&
    left.jobId === right.jobId &&
    left.stepId === right.stepId &&
    left.attempt === right.attempt &&
    left.checkpointId === right.checkpointId
  );
}

export const LedgerOwnerCandidateSchema = z.strictObject({
  actor: LedgerActorRefSchema,
  displayName: LedgerDisplayNameSchema,
  eligibilityToken: LedgerEligibilityTokenSchema,
  isSelf: z.boolean(),
  pipelineAgent: LedgerOwnerPipelineAgentSchema.optional(),
});
export type LedgerOwnerCandidate = z.output<typeof LedgerOwnerCandidateSchema>;

export const LedgerOwnerCandidatePageSchema = z.strictObject({
  candidates: z
    .array(LedgerOwnerCandidateSchema)
    .max(LEDGER_LIMITS.ownersPageMax),
  nextCursor: LedgerCursorSchema.nullable(),
});
export type LedgerOwnerCandidatePage = z.output<
  typeof LedgerOwnerCandidatePageSchema
>;

export const LEDGER_MAX_OPEN_CHILD_ENTRY_IDS = 1_000;

export const LedgerErrorDetailsSchema = z.strictObject({
  reason: LedgerErrorReasonSchema,
  field: z.string().min(1).max(256).optional(),
  limit: z.int().min(0).optional(),
  currentEntry: LedgerEntrySchema.optional(),
  openChildEntryIds: z
    .array(LedgerUuidSchema)
    .max(LEDGER_MAX_OPEN_CHILD_ENTRY_IDS)
    .optional(),
});
export type LedgerErrorDetails = z.output<typeof LedgerErrorDetailsSchema>;

export function limitLedgerRequest<Schema extends z.ZodType>(
  schema: Schema,
): z.ZodPreprocess<Schema> {
  return z.preprocess((value: unknown, context): unknown => {
    if (!isWithinLedgerRequestLimit(value)) {
      context.addIssue({
        code: 'custom',
        message: `Request must be at most ${LEDGER_LIMITS.requestMaxBytes} bytes`,
        input: value,
      });
    }
    return value;
  }, schema);
}

export const LedgerV1EntrySearchItemSchema = z.strictObject({
  entryId: LedgerUuidSchema,
  revision: z.int().min(1),
  type: LedgerV1EntryTypeSchema,
  title: LedgerTitleSchema,
  content: LedgerContentSchema,
  highlights: z.array(LedgerHighlightSchema).max(LEDGER_LIMITS.highlightsMax),
  referenceFiles: z
    .array(LedgerFileRefSchema)
    .max(LEDGER_LIMITS.referenceFilesMax),
  status: LedgerStatusSchema,
  owner: LedgerActorRefSchema,
  author: LedgerActorRefSchema,
  attributionKind: LedgerAttributionKindSchema,
  createdAt: LedgerTimestampSchema,
  updatedAt: LedgerTimestampSchema,
  supersedesEntryId: LedgerUuidSchema.optional(),
  sourceAvailability: LedgerSourceAvailabilitySchema,
  sourceKind: LedgerSourceKindSchema.optional(),
  syncState: LedgerSyncStateSchema.optional(),
  titlePending: z.literal(true).optional(),
});
export type LedgerV1EntrySearchItem = z.output<
  typeof LedgerV1EntrySearchItemSchema
>;

export const LedgerLeftOpenSchema = z.strictObject({
  reason: LedgerLeftOpenReasonSchema,
  at: LedgerTimestampSchema,
});
export type LedgerLeftOpen = z.output<typeof LedgerLeftOpenSchema>;

export const LedgerEntrySearchItemSchema = z.strictObject({
  entryId: LedgerUuidSchema,
  revision: z.int().min(1),
  type: LedgerEntryTypeSchema,
  title: LedgerTitleSchema,
  content: LedgerContentSchema,
  highlights: z.array(LedgerHighlightSchema).max(LEDGER_LIMITS.highlightsMax),
  referenceFiles: z
    .array(LedgerFileRefSchema)
    .max(LEDGER_LIMITS.referenceFilesMax),
  status: LedgerStatusSchema,
  owner: LedgerActorRefSchema,
  author: LedgerActorRefSchema,
  attributionKind: LedgerAttributionKindSchema,
  createdAt: LedgerTimestampSchema,
  updatedAt: LedgerTimestampSchema,
  supersedesEntryId: LedgerUuidSchema.optional(),
  parentEntryId: LedgerUuidSchema.optional(),
  sourceAvailability: LedgerSourceAvailabilitySchema,
  sourceKind: LedgerSourceKindSchema.optional(),
  syncState: LedgerSyncStateSchema.optional(),
  titlePending: z.literal(true).optional(),
  leftOpen: LedgerLeftOpenSchema.optional(),
});
export type LedgerEntrySearchItem = z.output<
  typeof LedgerEntrySearchItemSchema
>;

export function toLedgerEntrySearchItem(
  entry: LedgerV1Entry,
  sourceAvailability: LedgerSourceAvailability,
  syncState?: LedgerSyncState,
  titlePending?: boolean,
): LedgerV1EntrySearchItem;
export function toLedgerEntrySearchItem(
  entry: LedgerEntry,
  sourceAvailability: LedgerSourceAvailability,
  syncState?: LedgerSyncState,
  titlePending?: boolean,
): LedgerEntrySearchItem;
export function toLedgerEntrySearchItem(
  entry: LedgerV1Entry | LedgerEntry,
  sourceAvailability: LedgerSourceAvailability,
  syncState?: LedgerSyncState,
  titlePending?: boolean,
): LedgerEntrySearchItem {
  return {
    entryId: entry.entryId,
    revision: entry.revision,
    type: entry.type,
    title: entry.title,
    content: entry.content,
    highlights: entry.highlights,
    referenceFiles: entry.referenceFiles,
    status: entry.status,
    owner: entry.owner,
    author: entry.author,
    attributionKind: entry.attribution.kind,
    createdAt: entry.createdAt,
    updatedAt: entry.updatedAt,
    ...(entry.supersedesEntryId === undefined
      ? {}
      : { supersedesEntryId: entry.supersedesEntryId }),
    ...(!('parentEntryId' in entry) || entry.parentEntryId === undefined
      ? {}
      : { parentEntryId: entry.parentEntryId }),
    sourceAvailability,
    ...(syncState === undefined ? {} : { syncState }),
    ...(titlePending === true ? { titlePending: true } : {}),
  };
}

export const LedgerRollupLeafRefSchema = z.strictObject({
  entryId: LedgerUuidSchema,
  title: LedgerTitleSchema,
  owner: LedgerActorRefSchema,
});
export type LedgerRollupLeafRef = z.output<typeof LedgerRollupLeafRefSchema>;

export const LedgerRollupItemSchema = z.strictObject({
  entryId: LedgerUuidSchema,
  type: z.enum(['OPERATION', 'TASK']),
  title: LedgerTitleSchema,
  status: LedgerStatusSchema,
  owner: LedgerActorRefSchema,
  lastActivityAt: LedgerTimestampSchema,
  leafCounts: z.partialRecord(LedgerStatusSchema, z.int().min(0)),
  leafStatuses: z.array(LedgerStatusSchema).max(24),
  childCounts: z.partialRecord(LedgerStatusSchema, z.int().min(0)),
  childStatuses: z.array(LedgerStatusSchema).max(24),
  currentLeaf: LedgerRollupLeafRefSchema.optional(),
  firstBlockedLeaf: LedgerRollupLeafRefSchema.optional(),
  firstFailedLeaf: LedgerRollupLeafRefSchema.optional(),
  nextOpenLeaf: LedgerRollupLeafRefSchema.optional(),
  firstReviewLeaf: LedgerRollupLeafRefSchema.optional(),
  inProgressLeaves: z
    .array(LedgerRollupLeafRefSchema)
    .max(LEDGER_LIMITS.rollupInProgressLeavesMax),
  hasChildTasks: z.boolean(),
  openDescendantCount: z.int().min(0).default(0),
  originChat: z
    .strictObject({
      chatId: LedgerOpaqueIdSchema,
      viaDelegate: z.boolean(),
    })
    .optional(),
  openLeafOwnerCount: z.int().min(0),
  openLeafOwners: z
    .array(
      z.strictObject({
        owner: LedgerActorRefSchema,
        hasInProgress: z.boolean(),
      }),
    )
    .max(LEDGER_LIMITS.rollupOpenLeafOwnersMax),
  openNeedsReviewOwnedByCaller: z.int().min(0),
  leftOpen: LedgerLeftOpenSchema.optional(),
});
export type LedgerRollupItem = z.output<typeof LedgerRollupItemSchema>;

export const LedgerRollupScopeSchema = z.strictObject({
  ledgerId: LedgerUuidSchema,
  lastActivityAt: LedgerTimestampSchema.nullable(),
  openNeedsReviewOwnedByCaller: z.int().min(0),
  openBlockedOwnedByCaller: z.int().min(0),
  items: z.array(LedgerRollupItemSchema),
});
export type LedgerRollupScope = z.output<typeof LedgerRollupScopeSchema>;

const LedgerAddEntryToolParamsObjectSchema = z.strictObject({
  type: LedgerPublicEntryTypeSchema,
  title: LedgerTitleSchema.optional(),
  content: LedgerContentSchema,
  highlights: z
    .array(LedgerHighlightSchema)
    .max(LEDGER_LIMITS.highlightsMax)
    .optional(),
  referenceFiles: z
    .array(LedgerFileRefSchema)
    .max(LEDGER_LIMITS.referenceFilesMax)
    .optional(),
  status: LedgerStatusSchema.optional(),
  owner: LedgerOwnerTargetSchema.optional(),
  supersedesEntryId: LedgerUuidSchema.optional(),
  parentEntryId: LedgerUuidSchema.optional(),
});

export const LedgerAddEntryParamsObjectSchema = z.strictObject({
  type: LedgerPublicEntryTypeSchema,
  title: LedgerTitleSchema.optional(),
  content: LedgerContentSchema,
  highlights: z
    .array(LedgerHighlightSchema)
    .max(LEDGER_LIMITS.highlightsMax)
    .optional(),
  referenceFiles: z
    .array(LedgerFileRefSchema)
    .max(LEDGER_LIMITS.referenceFilesMax)
    .optional(),
  status: LedgerStatusSchema.optional(),
  owner: LedgerOwnerTargetSchema.optional(),
  supersedesEntryId: LedgerUuidSchema.optional(),
  parentEntryId: LedgerUuidSchema.optional(),
});

export const LedgerAddEntryParamsSchema = limitLedgerRequest(
  LedgerAddEntryParamsObjectSchema,
);
export type LedgerAddEntryParams = z.output<typeof LedgerAddEntryParamsSchema>;

export const LedgerAddEntryToolInputSchema = limitLedgerRequest(
  LedgerAddEntryToolParamsObjectSchema.extend({
    title: LedgerTitleSchema,
    requestKey: LedgerRequestKeySchema.optional(),
  }),
);
export type LedgerAddEntryToolInput = z.output<
  typeof LedgerAddEntryToolInputSchema
>;

const LedgerUpdateEntryToolParamsObjectSchema = z.strictObject({
  entryId: LedgerUuidSchema,
  expectedRevision: z.int().min(1),
  status: LedgerStatusSchema.optional(),
  owner: LedgerOwnerTargetSchema.optional(),
  parentEntryId: LedgerUuidSchema.nullable().optional(),
  openChildren: LedgerOpenChildrenChoiceSchema.optional(),
});

export const LedgerUpdateEntryParamsObjectSchema = z.strictObject({
  entryId: LedgerUuidSchema,
  expectedRevision: z.int().min(1),
  status: LedgerStatusSchema.optional(),
  owner: LedgerOwnerTargetSchema.optional(),
  parentEntryId: LedgerUuidSchema.nullable().optional(),
  openChildren: LedgerOpenChildrenChoiceSchema.optional(),
});

type LedgerCoreUpdateMutationInput = {
  readonly status?: unknown;
  readonly owner?: unknown;
  readonly parentEntryId?: unknown;
};

export function ledgerCoreUpdateHasMutation(
  value: LedgerCoreUpdateMutationInput,
): boolean {
  return (
    value.status !== undefined ||
    value.owner !== undefined ||
    value.parentEntryId !== undefined
  );
}

export const LedgerUpdateEntryParamsSchema = limitLedgerRequest(
  LedgerUpdateEntryParamsObjectSchema.refine(
    ledgerCoreUpdateHasMutation,
    'At least one of status, owner or parentEntryId is required',
  ),
);
export type LedgerUpdateEntryParams = z.output<
  typeof LedgerUpdateEntryParamsSchema
>;

export const LedgerUpdateEntryToolInputSchema = limitLedgerRequest(
  LedgerUpdateEntryToolParamsObjectSchema.extend({
    requestKey: LedgerRequestKeySchema.optional(),
  }).refine(
    ledgerCoreUpdateHasMutation,
    'At least one of status, owner or parentEntryId is required',
  ),
);
export type LedgerUpdateEntryToolInput = z.output<
  typeof LedgerUpdateEntryToolInputSchema
>;

export const LedgerRootChatFilterSchema = z
  .strictObject({
    rootOnly: z.boolean(),
    chatId: LedgerOpaqueIdSchema.optional(),
  })
  .refine((filter) => filter.rootOnly || filter.chatId !== undefined, {
    message: 'A root chat filter needs rootOnly or a chatId',
  });
export type LedgerRootChatFilter = z.output<typeof LedgerRootChatFilterSchema>;

const LedgerSearchEntriesToolParamsObjectSchema = z.strictObject({
  query: LedgerSearchQuerySchema.optional(),
  entryIds: z
    .array(LedgerUuidSchema)
    .min(1)
    .max(LEDGER_LIMITS.searchEntryIdsMax)
    .optional(),
  owner: LedgerActorFilterSchema.optional(),
  author: LedgerActorFilterSchema.optional(),
  types: z
    .array(LedgerEntryTypeSchema)
    .min(1)
    .max(LEDGER_ENTRY_TYPES.length)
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
  sort: LedgerSearchSortSchema.optional(),
  limit: z.int().min(1).max(LEDGER_LIMITS.searchPageMax).optional(),
  cursor: LedgerCursorSchema.optional(),
  includeAssignableOwners: z.boolean().optional(),
  ownersCursor: LedgerCursorSchema.optional(),
  parentEntryId: LedgerUuidSchema.nullable().optional(),
  rootEntryId: LedgerUuidSchema.optional(),
  authorIn: z
    .array(LedgerUuidSchema)
    .min(1)
    .max(LEDGER_LIMITS.searchEntryIdsMax)
    .optional(),
});

export const LedgerSearchEntriesToolInputSchema = limitLedgerRequest(
  LedgerSearchEntriesToolParamsObjectSchema,
);
export type LedgerSearchEntriesToolInput = z.output<
  typeof LedgerSearchEntriesToolInputSchema
>;

export const LedgerSearchEntriesParamsObjectSchema =
  LedgerSearchEntriesToolParamsObjectSchema.extend({
    updatableByCaller: z.literal(true).optional(),
    ownerDelegationId: z.string().min(1).max(128).optional(),
    sourceKinds: z
      .array(LedgerSourceKindSchema)
      .min(1)
      .max(LEDGER_SOURCE_KINDS.length)
      .optional(),
    rootChat: LedgerRootChatFilterSchema.optional(),
  });

export const LedgerSearchEntriesParamsSchema = limitLedgerRequest(
  LedgerSearchEntriesParamsObjectSchema,
);
export type LedgerSearchEntriesParams = z.output<
  typeof LedgerSearchEntriesParamsSchema
>;
