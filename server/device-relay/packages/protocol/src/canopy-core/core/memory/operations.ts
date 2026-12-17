import { z } from 'zod';

import {
  CanopyQueryRequestMetadataSchema,
  CanopyRequestMetadataSchema,
  CanopyWorkspaceScopeSchema,
} from '../../common';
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
import { BotIdSchema } from '../bots/record';
import {
  inherentOperationErrorSchema,
  keyedOperationErrorSchema,
} from '../shared';

export const MEMORY_GRANTS = {
  read: 'core.memory.read',
  write: 'core.memory.write',
  learn: 'core.memory.learn',
} as const;

const ID = z.string().min(1).max(512);

/**
 * Whose memory: the user's own, the calling chat's project, or the calling
 * Bot's own memory. The Bot always comes from the calling chat, never from a
 * field of the request; only the desktop serves `bot`, and the web core
 * refuses it (BOTS-25).
 */
export const MemoryScopeKindSchema = z.enum(['user', 'workspace', 'bot']);
export type MemoryScopeKind = z.output<typeof MemoryScopeKindSchema>;

/** Chat learning writes only user or project memory, never a Bot's. */
export const ChatLearningMemorySchema = z.enum(['user', 'workspace']);
export type ChatLearningMemory = z.output<typeof ChatLearningMemorySchema>;

export const MemoryChatsLearnParamsSchema = z.strictObject({
  memory: ChatLearningMemorySchema,
  workspaceId: ID.optional(),
  _meta: CanopyRequestMetadataSchema.optional(),
});
export type MemoryChatsLearnParams = z.output<
  typeof MemoryChatsLearnParamsSchema
>;

export const MemoryChatsLearnResultSchema = z.strictObject({
  status: z.enum(['learned', 'skipped']),
  notes: z.number().int().nonnegative(),
});
export type MemoryChatsLearnResult = z.output<
  typeof MemoryChatsLearnResultSchema
>;

/** The calling chat's place; the core resolves the project's memory policy from it. */
const CallerScopeSchema = CanopyWorkspaceScopeSchema;

/** A live memory file or an archived note/import key returned by search. */
const FileKeySchema = z.string().min(1).max(512);

/** Revision 2 (CAN-9910, core-daemon only): the account whose replica serves. */
const ReplicaAccountIdSchema = z
  .stringFormat(
    'uuid', // lower case only, as MemoryAccountIdSchema, JSON-visible
    /^([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$/,
  )
  .optional();

export const MemoryEntryAppendParamsSchema = z.strictObject({
  scope: CallerScopeSchema,
  memory: MemoryScopeKindSchema,
  /** The agent note limit: SaveMemory's 2,000 characters. */
  content: z.string().min(1).max(2000),
  source: z.strictObject({
    provider: z.string().min(1).max(128),
    chatId: ID,
    sessionId: ID.optional(),
  }),
  replicaAccountId: ReplicaAccountIdSchema,
  _meta: CanopyRequestMetadataSchema.extend({ idempotencyKey: ID }),
});
export type MemoryEntryAppendParams = z.output<
  typeof MemoryEntryAppendParamsSchema
>;

export const MemoryEntryAppendResultSchema = z.strictObject({
  memory: MemoryScopeKindSchema,
  fileKey: FileKeySchema,
});

/** Revision 2 (CAN-9910): the memory tools take `replicaAccountId`. */
export const CORE_MEMORY_TOOLS_REPLICA_SCHEMA_REVISION = 2;

// Revision 2 adds bounded cloud continuation; v1 desktop calls are unchanged.
export const MEMORY_READ_SCHEMA_REVISION = 2;
const MemoryPageSchema = z.strictObject({
  nextCursor: z.string().max(4096).nullable(),
  incomplete: z.boolean(),
  notice: z.string().max(1024),
});

export const MemorySearchParamsSchema = z.strictObject({
  scope: CallerScopeSchema,
  query: z.string().min(1).max(100_000),
  cursor: z.string().min(1).max(4096).optional(),
  replicaAccountId: ReplicaAccountIdSchema,
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});

export const MemorySearchResultSchema = z.strictObject({
  page: MemoryPageSchema.optional(),
  hits: z.array(
    z.strictObject({
      memory: MemoryScopeKindSchema,
      /**
       * The project a `workspace` hit came from when it is not the calling
       * chat's own: a project the calling Bot is pinned to (BOTS-25 phase 03,
       * D29). Read it back with `core.memory.entry.get` and this `projectId`.
       */
      projectId: ID.optional(),
      fileKey: FileKeySchema,
      heading: z.string().nullable(),
      snippet: z.string().max(8192),
    }),
  ),
});
export type MemorySearchResult = z.output<typeof MemorySearchResultSchema>;

export const MemoryEntryGetParamsSchema = z.strictObject({
  scope: CallerScopeSchema,
  memory: MemoryScopeKindSchema,
  /**
   * Another project's memory to read, with `memory: workspace`: only a project
   * the calling Bot is pinned to now, read-only (BOTS-25 phase 03, D29). Only
   * the desktop serves it; the web core refuses it.
   */
  projectId: ID.optional(),
  fileKey: FileKeySchema,
  cursor: z.string().min(1).max(4096).optional(),
  replicaAccountId: ReplicaAccountIdSchema,
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});

export const MemoryEntryGetResultSchema = z.strictObject({
  page: MemoryPageSchema.optional(),
  memory: MemoryScopeKindSchema,
  fileKey: FileKeySchema,
  content: z.string(),
});

export type MemoryEntryGetResult = z.output<typeof MemoryEntryGetResultSchema>;

/**
 * The memory scopes beyond user and project memory that the person can browse
 * on this computer: each Bot's memory while the `bots` experiment is on, none
 * while it is off (BOTS-25 phase 03). Bot IDs only; names come from the Bot
 * identity directory.
 */
export const MemoryScopesListParamsSchema = z.strictObject({
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});

export const MemoryScopesListResultSchema = z.strictObject({
  botIds: z.array(BotIdSchema),
});
export type MemoryScopesListResult = z.output<
  typeof MemoryScopesListResultSchema
>;

/** Agent history access always names the calling chat, never a search target. */
const ChatHistoryCallerScopeSchema = CanopyWorkspaceScopeSchema.extend({
  workspaceId: ID,
  worktreeId: ID,
  chatId: ID,
});

export const MemoryChatSearchParamsSchema = z.strictObject({
  scope: ChatHistoryCallerScopeSchema,
  query: z.string().trim().min(1).max(1000),
  limit: z.number().int().min(1).max(10).default(5),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});

// Revision 2 adds cloud coverage and exact message provenance; desktop v1 is unchanged.
export const MEMORY_CHAT_READ_SCHEMA_REVISION = 2;
const MemoryChatSourceSchema = z.strictObject({
  kind: z.literal('cloud'),
  chatId: ID,
  messageId: ID,
  role: z.enum(['USER', 'ASSISTANT']),
});
export const MemoryChatSearchResultSchema = z.strictObject({
  coverage: z
    .strictObject({
      incomplete: z.boolean(),
      scannedChats: z.number().int().min(0).max(20),
      scannedPages: z.number().int().min(0).max(8),
      notice: z.string().max(1024),
    })
    .optional(),
  hits: z
    .array(
      z.strictObject({
        matchId: z.string().uuid(),
        title: z.string().max(512),
        date: z.iso.datetime(),
        snippet: z.string().max(1200),
        source: MemoryChatSourceSchema.optional(),
      }),
    )
    .max(10),
});

export const MemoryChatExcerptParamsSchema = z.strictObject({
  scope: ChatHistoryCallerScopeSchema,
  matchId: z.string().uuid(),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});

export const MemoryChatExcerptResultSchema = z.strictObject({
  title: z.string().max(512),
  date: z.iso.datetime(),
  excerpt: z.string().max(6000),
  source: MemoryChatSourceSchema.optional(),
});

export type MemoryChatSearchParams = z.output<
  typeof MemoryChatSearchParamsSchema
>;
export type MemoryChatSearchResult = z.output<
  typeof MemoryChatSearchResultSchema
>;
export type MemoryChatExcerptResult = z.output<
  typeof MemoryChatExcerptResultSchema
>;

/** Refusals every memory operation shares; their messages are the tools' text. */
const POLICY_CODES = [
  'core.memory.disabled',
  'core.memory.policyUnavailable',
  'core.memory.scopeUnavailable',
] as const;

const BASE = {
  plane: 'core',
  domain: 'memory',
  version: 1,
  placement: 'core-only',
} as const;

// Desktop and core-daemon serve the memory tools over local memory (CAN-5993,
// CAN-9910 M1b). Web core additionally serves search and entry.get with
// revision-2 pagination (CAN-6464). They stay outside the shared registries.
export const CORE_MEMORY_QUERY_DEFINITIONS = defineCanopyQueryRegistry('core', {
  'core.memory.chats.search': defineCanopyQuery({
    ...BASE,
    idempotency: 'inherent',
    requiredGrants: [MEMORY_GRANTS.read],
    params: MemoryChatSearchParamsSchema,
    result: MemoryChatSearchResultSchema,
    error: inherentOperationErrorSchema(POLICY_CODES),
  }),
  'core.memory.chats.excerpt': defineCanopyQuery({
    ...BASE,
    idempotency: 'inherent',
    requiredGrants: [MEMORY_GRANTS.read],
    params: MemoryChatExcerptParamsSchema,
    result: MemoryChatExcerptResultSchema,
    error: inherentOperationErrorSchema([
      ...POLICY_CODES,
      'core.memory.chats.matchUnavailable',
    ]),
  }),
  'core.memory.search': defineCanopyQuery({
    ...BASE,
    idempotency: 'inherent',
    requiredGrants: [MEMORY_GRANTS.read],
    params: MemorySearchParamsSchema,
    result: MemorySearchResultSchema,
    error: inherentOperationErrorSchema(POLICY_CODES),
  }),
  'core.memory.entry.get': defineCanopyQuery({
    ...BASE,
    idempotency: 'inherent',
    requiredGrants: [MEMORY_GRANTS.read],
    params: MemoryEntryGetParamsSchema,
    result: MemoryEntryGetResultSchema,
    error: inherentOperationErrorSchema([
      ...POLICY_CODES,
      'core.memory.entry.notFound',
    ]),
  }),
  // Desktop only, for the memory Explorer; not agent-facing. The web core
  // answers capability_unavailable (BOTS-25 phase 03).
  'core.memory.scopes.list': defineCanopyQuery({
    ...BASE,
    idempotency: 'inherent',
    requiredGrants: [MEMORY_GRANTS.read],
    params: MemoryScopesListParamsSchema,
    result: MemoryScopesListResultSchema,
    error: inherentOperationErrorSchema(['core.memory.policyUnavailable']),
  }),
});

export const CORE_MEMORY_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.memory.chats.learn': defineCanopyInstruction({
      ...BASE,
      idempotency: 'inherent',
      requiredGrants: [MEMORY_GRANTS.learn],
      params: MemoryChatsLearnParamsSchema,
      result: MemoryChatsLearnResultSchema,
      error: inherentOperationErrorSchema([
        'core.memory.disabled',
        'core.memory.workspace.notFound',
      ]),
    }),
    'core.memory.entry.append': defineCanopyInstruction({
      ...BASE,
      idempotency: 'keyed',
      requiredGrants: [MEMORY_GRANTS.write],
      params: MemoryEntryAppendParamsSchema,
      result: MemoryEntryAppendResultSchema,
      error: keyedOperationErrorSchema([
        ...POLICY_CODES,
        'core.memory.scopeReadOnly',
      ]),
    }),
  });

const MemoryScopeEventsTargetSchema = z.discriminatedUnion('scope', [
  z.strictObject({ scope: z.literal('user') }),
  z.strictObject({ scope: z.literal('workspace'), workspaceId: ID }),
  z.strictObject({ scope: z.literal('bot'), botId: BotIdSchema }),
]);

/**
 * Subscribe to change notifications for one local memory scope.
 * Emits a debounced `changed` item whenever an internal daemon write or an
 * external filesystem edit touches the scope directory.
 */
export const MemoryScopeEventsParamsSchema = z.strictObject({
  target: MemoryScopeEventsTargetSchema,
  cursor: CanopyStreamCursorSchema.nullable().optional(),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export type MemoryScopeEventsParams = z.output<
  typeof MemoryScopeEventsParamsSchema
>;

export const MemoryScopeEventsOpenResultSchema = z.strictObject({
  subscriptionId: ID,
  acceptedCursor: CanopyStreamCursorSchema.nullable(),
});
export type MemoryScopeEventsOpenResult = z.output<
  typeof MemoryScopeEventsOpenResultSchema
>;

export const MemoryScopeEventsItemSchema = z.strictObject({
  kind: z.literal('changed'),
  target: MemoryScopeEventsTargetSchema,
});
export type MemoryScopeEventsItem = z.output<
  typeof MemoryScopeEventsItemSchema
>;

export const MemoryScopeEventsErrorSchema = inherentOperationErrorSchema([
  'core.memory.disabled',
  'core.memory.policyUnavailable',
  'core.memory.scopeUnavailable',
  'core.memory.workspace.notFound',
]);

export const MemoryScopeEventsEndSchema = CanopyStreamEndSchema.extend({
  error: MemoryScopeEventsErrorSchema.nullable(),
});
export type MemoryScopeEventsEnd = z.output<typeof MemoryScopeEventsEndSchema>;

/**
 * Desktop-only scope change stream served by the core daemon (CAN-9910 M1b);
 * replaces main's in-process `local-memory:watch` / `unwatch` / `changed`
 * filesystem watcher loop on selected hosts.
 */
export const CORE_MEMORY_STREAM_DEFINITIONS = defineCanopyStreamRegistry(
  'core',
  {
    'core.memory.scope.events': defineCanopyStream({
      plane: 'core',
      domain: 'memory',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [MEMORY_GRANTS.read],
      params: MemoryScopeEventsParamsSchema,
      openResult: MemoryScopeEventsOpenResultSchema,
      item: MemoryScopeEventsItemSchema,
      end: MemoryScopeEventsEndSchema,
      error: MemoryScopeEventsErrorSchema,
    }),
  },
);
