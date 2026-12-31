import { z } from 'zod';

import { CanopyWorkspaceScopeSchema } from '../../common';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import {
  CanopyErrorPayloadSchema,
  CanopyQueryRetryDirectiveSchema,
} from '../../errors';

export const CORE_SEARCH_GRANTS = {
  read: 'core.search.read',
  /**
   * The index refresh and delete (CAN-9199 B1). Only the launching desktop's
   * proven peer holds it, never a window, the renderer relay, Remote Control
   * or the CLI.
   */
  index: 'core.search.index',
} as const;

/** CAN-9199 B2: the `core.events` family the daemon's search index changes go out in. */
export const CORE_SEARCH_EVENT_FAMILY = 'core.search';
/**
 * One burst of daemon chat search index writes, debounced; its payload is
 * `{ indexRevision }`. A reader re-queries; nothing else is carried.
 */
export const CORE_SEARCH_INDEX_CHANGED_EVENT = 'core.search.indexChanged';

export const CORE_SEARCH_SOURCES = [
  'live_chat',
  'chat_archive',
  'cowork_archive',
  'archived_container',
  'plan',
] as const;
export const CORE_SEARCH_REF_KINDS = [
  'workspace',
  'worktree',
  'chat',
  'turn',
  'plan',
  'pipeline_execution',
  'agent_session',
  'artifact',
  'archive',
  'review',
] as const;
export const CORE_SEARCH_REVIEW_STATUSES = [
  'draft',
  'in_review',
  'approved',
  'changes_requested',
  'dismissed',
] as const;
export const CORE_SEARCH_TITLE_MAX = 1024;
export const CORE_SEARCH_DESCRIPTION_MAX = 4096;
export const CORE_SEARCH_PROVIDER_MAX = 128;
export const CORE_SEARCH_SNIPPET_MAX = 8192;

const OpaqueIdSchema = z
  .string()
  .min(1)
  .max(512)
  .describe('Stable opaque identifier.');
const TimestampSchema = z.iso
  .datetime({ offset: true })
  .describe('RFC 3339 timestamp with an offset.');

// The palette needs the exact index coordinates, including retained child
// locators. A portable document ref alone cannot reopen those results.
const palette = z.strictObject({
  linkedPersonalWorkspaceIds: z.array(OpaqueIdSchema).max(2000),
});
const catalogRow = z.strictObject({
  docId: z.string(),
  projectId: OpaqueIdSchema,
  worktreeId: OpaqueIdSchema,
  chatId: OpaqueIdSchema,
  source: z.enum([
    'live',
    'worktree-archive',
    'cowork-archive',
    'archived-container',
    'plan',
  ]),
  documentKind: z
    .enum(['chat', 'chat-child', 'plan', 'archived-container'])
    .optional(),
  childLocator: z
    .strictObject({
      delegationId: OpaqueIdSchema,
      runGeneration: z.number().int(),
    })
    .optional(),
  title: z.string(),
  description: z.string().nullish(),
  providerType: z.string().nullish(),
  updatedAt: z.number(),
  archivedAt: z.number().nullish(),
  expiresAt: z.number().nullish(),
  messageCount: z.number(),
  reviewStatus: z.enum(['pending', 'approved', 'dismissed']).nullish(),
});
const paletteResult = catalogRow.extend({
  snippet: z.string(),
  matchRanges: z.array(
    z.strictObject({
      start: z.number().int().nonnegative(),
      end: z.number().int().nonnegative(),
    }),
  ),
});
export const CoreSearchCatalogParamsSchema = z.strictObject({
  scope: z.strictObject({ organizationId: OpaqueIdSchema.optional() }),
  linkedPersonalWorkspaceIds:
    palette.shape.linkedPersonalWorkspaceIds.optional(),
  chatIds: z.array(OpaqueIdSchema).max(500).optional(),
});
export const CoreSearchCatalogResultSchema = z.strictObject({
  entries: z.array(catalogRow).max(2000),
});

export const CoreSearchQueryParamsSchema = z.strictObject({
  palette: palette.optional(),
  query: z.string().min(1).max(4096),
  scope: CanopyWorkspaceScopeSchema,
  sources: z.array(z.enum(CORE_SEARCH_SOURCES)).max(CORE_SEARCH_SOURCES.length),
  cursor: OpaqueIdSchema.nullable(),
  limit: z.number().int().min(1).max(200),
});

export const CoreSearchHitSchema = z.strictObject({
  document: z.strictObject({
    documentId: OpaqueIdSchema,
    ref: z.strictObject({
      kind: z.enum(CORE_SEARCH_REF_KINDS),
      id: OpaqueIdSchema,
      revision: z.number().int().min(0).optional(),
      digest: z
        .string()
        .regex(/^[a-f0-9]{64}$/)
        .optional(),
    }),
    source: z.enum(CORE_SEARCH_SOURCES),
    title: z.string().max(CORE_SEARCH_TITLE_MAX),
    description: z.string().max(CORE_SEARCH_DESCRIPTION_MAX).nullable(),
    provider: z.string().max(CORE_SEARCH_PROVIDER_MAX).nullable(),
    updatedAt: TimestampSchema,
    archivedAt: TimestampSchema.nullable(),
    messageCount: z.number().int().min(0),
    reviewStatus: z.enum(CORE_SEARCH_REVIEW_STATUSES).nullable(),
  }),
  score: z.number().min(0),
  snippet: z.string().max(CORE_SEARCH_SNIPPET_MAX),
  matches: z.array(
    z.strictObject({
      start: z.number().int().min(0),
      end: z.number().int().min(0),
    }),
  ),
});

export const CoreSearchQueryResultSchema = z.strictObject({
  results: z.array(paletteResult).max(200).optional(),
  indexRevision: z.number().int().min(0),
  hits: z.array(CoreSearchHitSchema),
  nextCursor: z
    .string()
    .min(1)
    .max(512)
    .describe('Opaque pagination cursor.')
    .nullable(),
});

// The page's error data predates the frozen payload (CAN-4162 precedent); the
// served errors carry no operation code.
const CoreSearchErrorSchema = CanopyErrorPayloadSchema.omit({
  code: true,
}).extend({ retry: CanopyQueryRetryDirectiveSchema });

export const CORE_SEARCH_QUERY_DEFINITIONS = defineCanopyQueryRegistry('core', {
  'core.search.catalog': defineCanopyQuery({
    plane: 'core',
    domain: 'search',
    version: 1,
    placement: 'core-only',
    idempotency: 'inherent',
    params: CoreSearchCatalogParamsSchema,
    result: CoreSearchCatalogResultSchema,
    error: CoreSearchErrorSchema,
    requiredGrants: [CORE_SEARCH_GRANTS.read],
  }),
  'core.search.query': defineCanopyQuery({
    plane: 'core',
    domain: 'search',
    version: 1,
    placement: 'core-only',
    params: CoreSearchQueryParamsSchema,
    result: CoreSearchQueryResultSchema,
    error: CoreSearchErrorSchema,
    idempotency: 'inherent',
    requiredGrants: [CORE_SEARCH_GRANTS.read],
  }),
});

/**
 * What a `core.search.index.refresh` re-reads (CAN-9199 B1). B2 serves
 * `archived_container` (a `containerId` names one) and `active_turn`.
 */
export const CORE_SEARCH_INDEX_SOURCES = [
  'live',
  'archive',
  'plan',
  'cowork_archive',
  'archived_container',
  'active_turn',
] as const;

const indexScope = {
  workspaceId: OpaqueIdSchema,
  worktreeId: OpaqueIdSchema.optional(),
  containerId: OpaqueIdSchema.optional(),
};

export const CoreSearchIndexRefreshParamsSchema = z.strictObject({
  ...indexScope,
  sources: z
    .array(z.enum(CORE_SEARCH_INDEX_SOURCES))
    .min(1)
    .max(CORE_SEARCH_INDEX_SOURCES.length),
});
export const CoreSearchIndexDeleteParamsSchema = z.strictObject(indexScope);
export const CoreSearchIndexResultSchema = z.strictObject({
  indexRevision: z.number().int().min(0),
});

/**
 * The daemon's chat search index writes Electron main sends (CAN-9199 B1):
 * the daemon re-reads a source from disk, or drops a deleted scope's rows.
 * Both are refused `failed_precondition` while the storage rows do not make
 * the daemon the index's writer; nothing is written then.
 */
export const CORE_SEARCH_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.search.index.refresh': defineCanopyInstruction({
      plane: 'core',
      domain: 'search',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      params: CoreSearchIndexRefreshParamsSchema,
      result: CoreSearchIndexResultSchema,
      error: CoreSearchErrorSchema,
      requiredGrants: [CORE_SEARCH_GRANTS.index],
    }),
    'core.search.index.delete': defineCanopyInstruction({
      plane: 'core',
      domain: 'search',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      params: CoreSearchIndexDeleteParamsSchema,
      result: CoreSearchIndexResultSchema,
      error: CoreSearchErrorSchema,
      requiredGrants: [CORE_SEARCH_GRANTS.index],
    }),
  });

export type CoreSearchHit = z.output<typeof CoreSearchHitSchema>;
export type CoreSearchQueryParams = z.output<
  typeof CoreSearchQueryParamsSchema
>;
export type CoreSearchQueryResult = z.output<
  typeof CoreSearchQueryResultSchema
>;
export type CoreSearchIndexRefreshParams = z.output<
  typeof CoreSearchIndexRefreshParamsSchema
>;
export type CoreSearchIndexDeleteParams = z.output<
  typeof CoreSearchIndexDeleteParamsSchema
>;
export type CoreSearchIndexResult = z.output<
  typeof CoreSearchIndexResultSchema
>;
