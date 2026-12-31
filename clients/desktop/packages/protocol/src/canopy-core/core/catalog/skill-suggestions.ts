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

// Repeat-task skill suggestions (CAN-9911): core-daemon is the single writer
// of `<data>/skill-suggestions.json` and holds the per-chat pending banners.
// Electron main's scanner stays a client: every write it makes is one of the
// typed instructions below, never a read-modify-write of its own.

/** Only the launching desktop's proven peer holds it. */
export const CORE_CATALOG_SKILL_SUGGESTION_GRANTS = {
  host: 'core.catalog.skillSuggestion.host',
} as const;
// `unconfigured`: no gate from main yet (the daemon restarted).
const ERROR_CODES = [
  'core.catalog.skillSuggestion.failed',
  'core.catalog.skillSuggestion.unconfigured',
] as const;
export const CORE_CATALOG_SKILL_SUGGESTION_MAX_PENDING = 1024;
export const CORE_CATALOG_SKILL_SUGGESTION_MAX_ORGANIZATIONS = 1024;

// Moved from @canopy/desktop-shared/lib/skill-suggestions (CAN-9911), which
// re-exports them for the renderer and Electron main.
export type SkillSuggestionKind = 'prompt' | 'chain';
/** Open states are listed and matched; the rest are terminal. */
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
/** The owner whose work produced the suggestion, never mixed across owners. */
export type SkillSuggestionOwner =
  | { kind: 'personal' }
  | { kind: 'organization'; organizationId: string };
export interface SkillSuggestion {
  id: string;
  kind: SkillSuggestionKind;
  title: string;
  /** Cluster members plus every distinct later match. */
  occurrenceCount: number;
  summary: string;
  proposedSkillName: string;
  proposedDescription: string;
  parameters: string[];
  /** Skill names in invocation order; empty for prompt suggestions. */
  chainSkills: string[];
  /** Up to three redacted example requests; always empty for private work. */
  examples: string[];
  owner: SkillSuggestionOwner;
  /** Display label for the owner: Personal, an organization, or a workspace. */
  ownerLabel: string;
  /** Built from a private workspace: no examples, summary-only drafting. */
  isPrivate: boolean;
  lastSeenAt: number;
  state: OpenSkillSuggestionState;
}
export interface PendingSkillSuggestion {
  /** Identifies this chat's pending entry; a banner resolution echoes it. */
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
/**
 * Scan confirmations and modal resolutions carry no origin; the renderer
 * refetches `list` on every event and `getPending` on ones for its chat.
 */
export interface SkillSuggestionChangedEvent {
  origin?: SkillSuggestionOrigin;
}

const IdSchema = z.string().min(1).max(256);
/** Partition keys: `personal`, `org:<id>`, either + `/private:<workspace>`. */
const PartitionSchema = z.string().min(1).max(1024);
const TextSchema = z.string().max(4096);
const TimestampSchema = z.number();
const CountSchema = z.int().min(0).max(Number.MAX_SAFE_INTEGER);
/** Main's gate epoch; a write observed under another epoch is refused. */
const EpochSchema = z.int().min(0).max(Number.MAX_SAFE_INTEGER);
/** Fingerprint match ids: `turn:` or `chain:` plus JSON-encoded ids. */
const MatchIdSchema = z.string().min(1).max(4096);
const OriginSchema = z.strictObject({
  projectId: IdSchema,
  worktreeId: IdSchema,
  chatId: IdSchema,
});
/** Main's id for the asking window; a shown banner stays that window's. */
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
// The recorder's 1,000-character excerpts tokenize to at most a few hundred
// distinct tokens; the bounds leave room so no real shape is refused.
const ShapeSchema = z.strictObject({
  tokens: z.array(z.string().max(1024)).max(1024),
  tools: z.array(z.string().max(1024)).max(256),
});

/** One stored suggestion, as main's scan commits it and reads it back. */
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
export type CatalogStoredSkillSuggestion = z.output<
  typeof StoredSuggestionSchema
>;

const BackfillCursorSchema = z.strictObject({
  done: z.boolean(),
  nextChatIndex: CountSchema,
  chatIdsSnapshot: z.array(z.string().max(4096)).max(10_000).optional(),
});

/** Main's scan view: no member shapes or examples ever leave the daemon. */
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

/** A completed turn, as main's recorder fingerprinted it. */
const TurnSchema = z.strictObject({
  origin: OriginSchema,
  partition: PartitionSchema,
  turnId: MatchIdSchema,
  chainId: MatchIdSchema,
  shape: ShapeSchema,
  chain: z.array(TextSchema).max(1024).nullable(),
});

/** Every chat with a pending banner: on open, then after each change. */
const EventSchema = z.strictObject({
  pendingOrigins: z
    .array(OriginSchema)
    .max(CORE_CATALOG_SKILL_SUGGESTION_MAX_PENDING),
  /** The chat whose banner changed; null when the suggestion list did. */
  changed: OriginSchema.nullable(),
});
export type CatalogSkillSuggestionEvent = z.output<typeof EventSchema>;

const errorSchema = inherentOperationErrorSchema(ERROR_CODES);
const EmptyResultSchema = z.strictObject({});
/** `applied` is false when the gate closed or moved since main read it. */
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
        // Main keeps the issuing daemon's identity out of the renderer.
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
    // Main's scanner and backfill read the cursor, scan times and stored
    // suggestions (without member shapes or examples) through this.
    'core.catalog.skillSuggestion.readScanState': defineCanopyQuery({
      ...common,
      idempotency: 'inherent',
      params: z.strictObject({}),
      result: z.strictObject({ state: ScanStateSchema }),
    }),
  });

// Counts, shows and one-time resolutions are never replayed after a lost reply.
export const CORE_CATALOG_SKILL_SUGGESTION_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.catalog.skillSuggestion.resolve': defineCanopyInstruction({
      ...common,
      idempotency: 'none',
      params: z.strictObject({
        request: ResolveRequestSchema,
        windowId: WindowIdSchema,
        // Only main can attest that it delivered this banner to this window.
        recovery: z
          .strictObject({ daemonId: IdSchema, epoch: EpochSchema })
          .optional(),
      }),
      // `action` is the telemetry main records for a decided resolution.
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
      // `reset` drops every pending banner once per main start: its windows
      // are gone. A new epoch is a gate change: pending banners drop too.
      params: z.strictObject({
        enabled: z.boolean(),
        epoch: EpochSchema,
        organizations: OrganizationsSchema,
        reset: z.boolean(),
        // Workspaces main purged this run: a restarted daemon still refuses
        // a late scan commit, turn or scan time for them.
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
    // Scan pass writes (scan.ts): expiry before a pass, a partition's scan
    // time, and the model-confirmed suggestions.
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
    // Backfill cursor writes (backfill.ts).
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
    // Purges (index.ts): the preference was turned off, a workspace deleted.
    'core.catalog.skillSuggestion.resetForPreferenceOff':
      defineCanopyInstruction({
        ...common,
        idempotency: 'inherent',
        params: z.strictObject({}),
        result: z.strictObject({ changed: z.boolean() }),
      }),
    // Deletions whose purge never reached the daemon: every workspace the
    // state names that is not in `liveWorkspaceIds` is purged.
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
