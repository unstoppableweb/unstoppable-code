import { z } from 'zod';

import {
  CanopyStreamCursorSchema,
  CanopyStreamEndSchema,
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
  defineCanopyStream,
  defineCanopyStreamRegistry,
} from '../../definitions';
import { inherentOperationErrorSchema } from '../shared';

export const CORE_CATALOG_SKILL_SUGGESTION_GRANTS = {
  host: 'core.catalog.skillSuggestion.host',
} as const;
const ERROR_CODES = [
  'core.catalog.skillSuggestion.failed',
  'core.catalog.skillSuggestion.unconfigured',
] as const;
export const CORE_CATALOG_SKILL_SUGGESTION_MAX_PENDING = 1024;
export const CORE_CATALOG_SKILL_SUGGESTION_MAX_ORGANIZATIONS = 1024;

export type SkillSuggestionKind = 'prompt' | 'chain';
export type SkillSuggestionState =
  | 'confirmed'
  | 'shown'
  | 'accepted'
  | 'dismissed'
  | 'expired';
export type OpenSkillSuggestionState = Extract<
  SkillSuggestionState,
  'confirmed' | 'shown'
>;
export type SkillSuggestionResolution = 'shown' | 'dismissed' | 'accepted';
export interface SkillSuggestionOrigin {
  projectId: string;
  worktreeId: string;
  chatId: string;
}
export type SkillSuggestionOwner =
  | { kind: 'personal' }
  | { kind: 'organization'; organizationId: string };
export interface SkillSuggestion {
  id: string;
  kind: SkillSuggestionKind;
  title: string;
  occurrenceCount: number;
  summary: string;
  proposedSkillName: string;
  proposedDescription: string;
  parameters: string[];
  chainSkills: string[];
  examples: string[];
  owner: SkillSuggestionOwner;
  ownerLabel: string;
  isPrivate: boolean;
  lastSeenAt: number;
  state: OpenSkillSuggestionState;
}
export interface PendingSkillSuggestion {
  id: string;
  suggestion: SkillSuggestion;
  state: 'pending' | 'shown';
}
export const SKILL_SUGGESTION_MODAL_SOURCE = 'suggestions_modal';
export type ResolveSkillSuggestionRequest =
  | (SkillSuggestionOrigin & {
      source: 'banner';
      pendingId: string;
      suggestionId: string;
      resolution: SkillSuggestionResolution;
    })
  | {
      source: typeof SKILL_SUGGESTION_MODAL_SOURCE;
      suggestionId: string;
      resolution: Exclude<SkillSuggestionResolution, 'shown'>;
    };
export interface SkillSuggestionChangedEvent {
  origin?: SkillSuggestionOrigin;
}

const IdSchema = z.string().min(1).max(256);
const PartitionSchema = z.string().min(1).max(1024);
const TextSchema = z.string().max(4096);
const TimestampSchema = z.number();
const CountSchema = z.int().min(0).max(Number.MAX_SAFE_INTEGER);
const EpochSchema = z.int().min(0).max(Number.MAX_SAFE_INTEGER);
const MatchIdSchema = z.string().min(1).max(4096);
const OriginSchema = z.strictObject({
  projectId: IdSchema,
  worktreeId: IdSchema,
  chatId: IdSchema,
});
const WindowIdSchema = z
  .int()
  .min(0)
  .max(2 ** 31 - 1);
const OrganizationsSchema = z
  .array(z.strictObject({ id: IdSchema, name: TextSchema }))
  .max(CORE_CATALOG_SKILL_SUGGESTION_MAX_ORGANIZATIONS);
const KindSchema = z.enum(['prompt', 'chain']);
const StateSchema = z.enum([
  'confirmed',
  'shown',
  'accepted',
  'dismissed',
  'expired',
]);
const ShapeSchema = z.strictObject({
  tokens: z.array(z.string().max(1024)).max(1024),
  tools: z.array(z.string().max(1024)).max(256),
});

const StoredSuggestionSchema = z.strictObject({
  id: IdSchema,
  kind: KindSchema,
  state: StateSchema,
  partition: PartitionSchema,
  title: TextSchema,
  summary: TextSchema,
  proposedSkillName: TextSchema,
  proposedDescription: TextSchema,
  parameters: z.array(TextSchema).max(5),
  chainSkills: z.array(TextSchema).max(64),
  exemplars: z.array(TextSchema).max(3),
  members: z.array(ShapeSchema).max(15),
  matchedTurnIds: z.array(MatchIdSchema).max(10_000),
  showCount: CountSchema,
  createdAt: TimestampSchema,
  lastMatchedAt: TimestampSchema,
  resolvedAt: TimestampSchema.optional(),
});

const BackfillCursorSchema = z.strictObject({
  done: z.boolean(),
  nextChatIndex: CountSchema,
  chatIdsSnapshot: z.array(z.string().max(4096)).max(10_000).optional(),
});

const ScanStateSchema = z.strictObject({
  suggestions: z.array(StoredSuggestionSchema).max(100_000),
  lastScanAt: z.record(PartitionSchema, TimestampSchema),
  backfill: BackfillCursorSchema,
});
export type CatalogSkillSuggestionScanState = z.output<typeof ScanStateSchema>;

const OwnerSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('personal') }),
  z.strictObject({ kind: z.literal('organization'), organizationId: IdSchema }),
]);
const SuggestionSchema = z.strictObject({
  id: IdSchema,
  kind: KindSchema,
  title: TextSchema,
  occurrenceCount: CountSchema,
  summary: TextSchema,
  proposedSkillName: TextSchema,
  proposedDescription: TextSchema,
  parameters: z.array(TextSchema).max(5),
  chainSkills: z.array(TextSchema).max(64),
  examples: z.array(TextSchema).max(3),
  owner: OwnerSchema,
  ownerLabel: TextSchema,
  isPrivate: z.boolean(),
  lastSeenAt: TimestampSchema,
  state: z.enum(['confirmed', 'shown']),
});

const ResolveRequestSchema = z.discriminatedUnion('source', [
  z.strictObject({
    source: z.literal('banner'),
    projectId: IdSchema,
    worktreeId: IdSchema,
    chatId: IdSchema,
    pendingId: IdSchema,
    suggestionId: IdSchema,
    resolution: z.enum(['shown', 'dismissed', 'accepted']),
  }),
  z.strictObject({
    source: z.literal(SKILL_SUGGESTION_MODAL_SOURCE),
    suggestionId: IdSchema,
    resolution: z.enum(['dismissed', 'accepted']),
  }),
]);

const TurnSchema = z.strictObject({
  origin: OriginSchema,
  partition: PartitionSchema,
  turnId: MatchIdSchema,
  chainId: MatchIdSchema,
  shape: ShapeSchema,
  chain: z.array(TextSchema).max(1024).nullable(),
});

const EventSchema = z.strictObject({
  pendingOrigins: z
    .array(OriginSchema)
    .max(CORE_CATALOG_SKILL_SUGGESTION_MAX_PENDING),
  changed: OriginSchema.nullable(),
});
export type CatalogSkillSuggestionEvent = z.output<typeof EventSchema>;

const errorSchema = inherentOperationErrorSchema(ERROR_CODES);
const EmptyResultSchema = z.strictObject({});
const AppliedResultSchema = z.strictObject({ applied: z.boolean() });

const common = {
  plane: 'core',
  domain: 'catalog',
  version: 1,
  placement: 'core-only',
  requiredGrants: [CORE_CATALOG_SKILL_SUGGESTION_GRANTS.host],
  error: errorSchema,
} as const;

export const CORE_CATALOG_SKILL_SUGGESTION_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.catalog.skillSuggestion.getPending': defineCanopyQuery({
      ...common,
      idempotency: 'inherent',
      params: z.strictObject({
        origin: OriginSchema,
        windowId: WindowIdSchema,
      }),
      result: z.strictObject({
        daemonId: IdSchema,
        pending: z
          .strictObject({
            id: IdSchema,
            suggestion: SuggestionSchema,
            state: z.enum(['pending', 'shown']),
          })
          .nullable(),
      }),
    }),
    'core.catalog.skillSuggestion.list': defineCanopyQuery({
      ...common,
      idempotency: 'inherent',
      params: z.strictObject({}),
      result: z.strictObject({
        suggestions: z.array(SuggestionSchema).max(100_000),
      }),
    }),
    'core.catalog.skillSuggestion.readScanState': defineCanopyQuery({
      ...common,
      idempotency: 'inherent',
      params: z.strictObject({}),
      result: z.strictObject({ state: ScanStateSchema }),
    }),
  });

export const CORE_CATALOG_SKILL_SUGGESTION_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.catalog.skillSuggestion.resolve': defineCanopyInstruction({
      ...common,
      idempotency: 'none',
      params: z.strictObject({
        request: ResolveRequestSchema,
        windowId: WindowIdSchema,
        recovery: z
          .strictObject({ daemonId: IdSchema, epoch: EpochSchema })
          .optional(),
      }),
      result: z.strictObject({
        resolved: z.boolean(),
        action: z
          .strictObject({
            action: z.enum(['shown', 'dismissed', 'accepted']),
            occurrenceCount: CountSchema,
          })
          .nullable(),
      }),
    }),
    'core.catalog.skillSuggestion.matchTurn': defineCanopyInstruction({
      ...common,
      idempotency: 'none',
      params: z.strictObject({ epoch: EpochSchema, turn: TurnSchema }),
      result: EmptyResultSchema,
    }),
    'core.catalog.skillSuggestion.configure': defineCanopyInstruction({
      ...common,
      idempotency: 'none',
      params: z.strictObject({
        enabled: z.boolean(),
        epoch: EpochSchema,
        organizations: OrganizationsSchema,
        reset: z.boolean(),
        purgedWorkspaceIds: z.array(IdSchema).max(1024),
      }),
      result: EmptyResultSchema,
    }),
    'core.catalog.skillSuggestion.clear': defineCanopyInstruction({
      ...common,
      idempotency: 'inherent',
      params: z.strictObject({ origin: OriginSchema }),
      result: EmptyResultSchema,
    }),
    'core.catalog.skillSuggestion.expireStale': defineCanopyInstruction({
      ...common,
      idempotency: 'none',
      params: z.strictObject({
        epoch: EpochSchema,
        now: TimestampSchema,
        organizations: OrganizationsSchema,
      }),
      result: z.strictObject({
        applied: z.boolean(),
        expiredIds: z.array(IdSchema).max(100_000),
      }),
    }),
    'core.catalog.skillSuggestion.markScanned': defineCanopyInstruction({
      ...common,
      idempotency: 'inherent',
      params: z.strictObject({
        epoch: EpochSchema,
        partition: PartitionSchema,
        at: TimestampSchema,
      }),
      result: AppliedResultSchema,
    }),
    'core.catalog.skillSuggestion.commitScan': defineCanopyInstruction({
      ...common,
      idempotency: 'none',
      params: z.strictObject({
        epoch: EpochSchema,
        partition: PartitionSchema,
        suggestions: z.array(StoredSuggestionSchema).max(64),
      }),
      result: z.strictObject({
        applied: z.boolean(),
        confirmed: CountSchema,
      }),
    }),
    'core.catalog.skillSuggestion.backfillStart': defineCanopyInstruction({
      ...common,
      idempotency: 'inherent',
      params: z.strictObject({
        epoch: EpochSchema,
        chatIdsSnapshot: z.array(z.string().max(4096)).max(10_000),
      }),
      result: AppliedResultSchema,
    }),
    'core.catalog.skillSuggestion.backfillAdvance': defineCanopyInstruction({
      ...common,
      idempotency: 'inherent',
      params: z.strictObject({
        epoch: EpochSchema,
        nextChatIndex: CountSchema,
        chatIdsSnapshot: z.array(z.string().max(4096)).max(10_000),
      }),
      result: AppliedResultSchema,
    }),
    'core.catalog.skillSuggestion.backfillComplete': defineCanopyInstruction({
      ...common,
      idempotency: 'inherent',
      params: z.strictObject({ epoch: EpochSchema }),
      result: AppliedResultSchema,
    }),
    'core.catalog.skillSuggestion.resetForPreferenceOff':
      defineCanopyInstruction({
        ...common,
        idempotency: 'inherent',
        params: z.strictObject({}),
        result: z.strictObject({ changed: z.boolean() }),
      }),
    'core.catalog.skillSuggestion.purgeMissingWorkspaces':
      defineCanopyInstruction({
        ...common,
        idempotency: 'inherent',
        params: z.strictObject({
          liveWorkspaceIds: z.array(IdSchema).max(100_000),
        }),
        result: z.strictObject({
          purgedWorkspaceIds: z.array(IdSchema).max(100_000),
        }),
      }),
    'core.catalog.skillSuggestion.purgeWorkspace': defineCanopyInstruction({
      ...common,
      idempotency: 'inherent',
      params: z.strictObject({ workspaceId: IdSchema }),
      result: z.strictObject({
        suggestionsRemoved: CountSchema,
        matchesRemoved: CountSchema,
      }),
    }),
  });

export const CORE_CATALOG_SKILL_SUGGESTION_STREAM_DEFINITIONS =
  defineCanopyStreamRegistry('core', {
    'core.catalog.skillSuggestion.events': defineCanopyStream({
      ...common,
      idempotency: 'inherent',
      params: z.strictObject({
        cursor: CanopyStreamCursorSchema.nullable().optional(),
      }),
      openResult: z.strictObject({
        subscriptionId: z.string().min(1).max(512),
        acceptedCursor: CanopyStreamCursorSchema.nullable(),
      }),
      item: EventSchema,
      end: CanopyStreamEndSchema.extend({ error: errorSchema.nullable() }),
    }),
  });

export const CORE_CATALOG_SKILL_SUGGESTION_OPERATIONS: readonly string[] = [
  ...Object.keys(CORE_CATALOG_SKILL_SUGGESTION_QUERY_DEFINITIONS),
  ...Object.keys(CORE_CATALOG_SKILL_SUGGESTION_INSTRUCTION_DEFINITIONS),
  ...Object.keys(CORE_CATALOG_SKILL_SUGGESTION_STREAM_DEFINITIONS),
];
