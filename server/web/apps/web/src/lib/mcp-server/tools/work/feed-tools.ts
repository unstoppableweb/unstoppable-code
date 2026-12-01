import { Buffer } from 'node:buffer';
import { z } from 'zod';
import {
  LEDGER_LIMITS,
  LEDGER_ATTRIBUTION_KINDS,
  LEDGER_V1_ENTRY_TYPES,
  LEDGER_STATUSES,
  LedgerActorFilterSchema,
  LedgerAttributionKindSchema,
  LedgerV1EntryTypeSchema,
  LedgerFileRefSchema,
  LedgerSearchQuerySchema,
  LedgerSearchSortSchema,
  LedgerStatusSchema,
  LedgerTimeFilterSchema,
} from '@canopy/protocol/canopy-core';
import {
  LedgerMirrorActorLabelSchema,
  LedgerMirrorEntryResponseSchema,
  LedgerMirrorEntrySchema,
  type LedgerMirrorSearchRequest,
  type LedgerMirrorEntry,
  type LedgerMirrorActorLabel,
} from '@canopy/protocol/ledger-sync';
import { visibleMembershipWhere } from '@/lib/teams/personal-organization';
import { prisma } from '@/lib/prisma';
import { LedgerSyncError } from '@/lib/ledger/errors';
import { getLedgerMirrorEntry } from '@/lib/ledger/entry-service';
import { searchLedgerMirror } from '@/lib/ledger/search-service';
import { defineTool } from '../../define-tool';
import {
  organizationOwnerFilter,
  resolveOrganizationTarget,
} from '../../organization-target';
import { createToolCursor, readToolCursor } from '../../tool-cursors';
import { TOOL_RESULT_MAX_BYTES, toolError } from '../../tool-errors';
import type { ServerAuthorizedToolContext } from '../../types';
import { canonicalUuidSchema, organizationIdSchema } from '../org/common';

const WORK_FEED_SEARCH_DEFAULT_LIMIT = 5;
const WORK_FEED_SEARCH_MAX_LIMIT = 5;
const WORK_FEED_ENTRY_CONTENT_MAX = 128;
const WORK_FEED_HIGHLIGHT_MAX = 2;
const WORK_FEED_HIGHLIGHT_LENGTH_MAX = 64;
const WORK_FEED_ACTOR_NAME_MAX = 64;
const WORK_FEED_SOURCE_NAME_MAX = 64;
const RESULT_BYTE_BUDGET = TOOL_RESULT_MAX_BYTES - 1024;

const workFeedSearchInputSchema = z.strictObject({
  audience: z.enum(['mine', 'teammates']).optional(),
  organizationId: organizationIdSchema.optional(),
  includeArchived: z.boolean().default(false),
  query: LedgerSearchQuerySchema.optional(),
  entryIds: z
    .array(canonicalUuidSchema)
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
  sort: LedgerSearchSortSchema.default('created_desc'),
  limit: z
    .number()
    .int()
    .min(1)
    .max(WORK_FEED_SEARCH_MAX_LIMIT)
    .default(WORK_FEED_SEARCH_DEFAULT_LIMIT),
  cursor: canonicalUuidSchema.optional(),
});

const workFeedSearchEntrySchema = LedgerMirrorEntrySchema.extend({
  contentTruncated: z.boolean(),
  highlightsTruncated: z.boolean(),
  referenceFilesTruncated: z.boolean(),
  sourceTruncated: z.boolean(),
});

const workFeedSearchActorSchema = LedgerMirrorActorLabelSchema.extend({
  displayNameTruncated: z.boolean(),
});

const workFeedSearchOutputSchema = z.strictObject({
  entries: z.array(workFeedSearchEntrySchema).max(WORK_FEED_SEARCH_MAX_LIMIT),
  actors: z.array(workFeedSearchActorSchema).max(LEDGER_LIMITS.actorLabelsMax),
  nextCursor: canonicalUuidSchema.nullable(),
  hasMore: z.boolean(),
  truncatedEntryIds: z
    .array(canonicalUuidSchema)
    .max(WORK_FEED_SEARCH_MAX_LIMIT),
  truncatedActorIds: z
    .array(canonicalUuidSchema)
    .max(LEDGER_LIMITS.actorLabelsMax),
});

const workFeedSearchCursorPayloadSchema = z.strictObject({
  coreCursor: z.string().max(8192).nullable(),
});

type WorkFeedSearchInput = z.output<typeof workFeedSearchInputSchema>;
type WorkFeedSearchEntry = z.output<typeof workFeedSearchEntrySchema>;
type WorkFeedSearchActor = z.output<typeof workFeedSearchActorSchema>;
type WorkFeedSearchOutput = z.output<typeof workFeedSearchOutputSchema>;

const workFeedEntryGetInputSchema = z.strictObject({
  entryId: canonicalUuidSchema,
  beforeRevision: z
    .number()
    .int()
    .min(1)
    .max(Number.MAX_SAFE_INTEGER)
    .optional(),
  historyLimit: z
    .number()
    .int()
    .min(1)
    .max(LEDGER_LIMITS.historyPageMax)
    .default(LEDGER_LIMITS.historyPageDefault),
});

const workFeedEntryGetOutputSchema = LedgerMirrorEntryResponseSchema.extend({
  actors: z.array(workFeedSearchActorSchema).max(LEDGER_LIMITS.actorLabelsMax),
  contentTruncated: z.boolean(),
  referenceFilesTruncated: z.boolean(),
  sourceTruncated: z.boolean(),
  truncatedActorIds: z
    .array(canonicalUuidSchema)
    .max(LEDGER_LIMITS.actorLabelsMax),
  historyTruncated: z.boolean(),
});

type WorkFeedEntryGetOutput = z.output<typeof workFeedEntryGetOutputSchema>;

function truncateText(
  value: string,
  maxCodePoints: number,
): { readonly value: string; readonly truncated: boolean } {
  const codePoints = Array.from(value);
  return codePoints.length > maxCodePoints
    ? { value: codePoints.slice(0, maxCodePoints).join(''), truncated: true }
    : { value, truncated: false };
}

function projectReferenceFiles(
  files: readonly z.output<typeof LedgerFileRefSchema>[],
) {
  return {
    files: [],
    truncated: files.length > 0,
  };
}

function projectSearchEntry(entry: LedgerMirrorEntry): WorkFeedSearchEntry {
  const content = truncateText(entry.content, WORK_FEED_ENTRY_CONTENT_MAX);
  const highlights = entry.highlights
    .slice(0, WORK_FEED_HIGHLIGHT_MAX)
    .map((highlight) =>
      truncateText(highlight, WORK_FEED_HIGHLIGHT_LENGTH_MAX),
    );
  const referenceFiles = projectReferenceFiles(entry.referenceFiles);
  let sourceTruncated = false;
  const source =
    entry.source.kind === 'mine'
      ? (() => {
          const deviceLabel = truncateText(entry.source.deviceLabel, 64);
          sourceTruncated = deviceLabel.truncated;
          return { ...entry.source, deviceLabel: deviceLabel.value };
        })()
      : (() => {
          const teammateName = truncateText(entry.source.teammateName, 64);
          const organizationName = truncateText(
            entry.source.organizationName,
            64,
          );
          sourceTruncated =
            teammateName.truncated || organizationName.truncated;
          return {
            ...entry.source,
            teammateName: teammateName.value,
            organizationName: organizationName.value,
          };
        })();
  return {
    ...entry,
    content: content.value,
    contentTruncated: content.truncated,
    highlights: highlights.map(({ value }) => value),
    highlightsTruncated:
      entry.highlights.length > highlights.length ||
      highlights.some((highlight) => highlight.truncated),
    referenceFiles: referenceFiles.files,
    referenceFilesTruncated: referenceFiles.truncated,
    source,
    sourceTruncated,
  };
}

function projectSearchActor(
  actor: LedgerMirrorActorLabel,
): WorkFeedSearchActor {
  const name = truncateText(actor.displayName, WORK_FEED_ACTOR_NAME_MAX);
  return {
    ...actor,
    displayName: name.value,
    displayNameTruncated: name.truncated,
  };
}

function actorsForEntries(
  entries: readonly WorkFeedSearchEntry[],
  actors: readonly LedgerMirrorActorLabel[],
): WorkFeedSearchActor[] {
  const needed = new Set<string>();
  for (const entry of entries) {
    needed.add(`${entry.ledgerId}:${entry.owner.actorId}`);
    needed.add(`${entry.ledgerId}:${entry.author.actorId}`);
  }
  return actors
    .filter((actor) => needed.has(`${actor.ledgerId}:${actor.actorId}`))
    .map(projectSearchActor);
}

function searchEntryIsTruncated(entry: WorkFeedSearchEntry): boolean {
  return (
    entry.contentTruncated ||
    entry.highlightsTruncated ||
    entry.referenceFilesTruncated ||
    entry.sourceTruncated
  );
}

function searchActorIsTruncated(actor: WorkFeedSearchActor): boolean {
  return actor.displayNameTruncated;
}

function resultFits(output: WorkFeedSearchOutput, text: string): boolean {
  const result = {
    content: [{ type: 'text' as const, text }],
    structuredContent: output,
    isError: false,
  };
  return Buffer.byteLength(JSON.stringify(result), 'utf8') < RESULT_BYTE_BUDGET;
}

async function permittedAudienceOrganizations(
  context: ServerAuthorizedToolContext,
): Promise<{
  readonly ids: number[];
  readonly externalIds: ReadonlySet<string>;
}> {
  const db = context.db ?? prisma;
  const memberships = await db.organizationUser.findMany({
    where: visibleMembershipWhere(context.user.id),
    select: {
      organization: { select: { id: true, externalId: true } },
    },
  });
  const canReadOwner = organizationOwnerFilter(context, 'read');
  const resolved = await Promise.all(
    memberships.map(({ organization }) =>
      canReadOwner(organization.externalId),
    ),
  );
  const allowed = resolved.flatMap((organization) =>
    organization === null ? [] : [organization],
  );
  allowed.sort((left, right) => left.id - right.id);
  return {
    ids: allowed.map((organization) => organization.id),
    externalIds: new Set(
      allowed.map((organization) => organization.externalId),
    ),
  };
}

function searchFailure(error: unknown) {
  if (error instanceof LedgerSyncError) {
    if (error.status === 400) {
      return toolError(
        'invalid_argument',
        'The Feed search is invalid or expired.',
      );
    }
    if (error.status === 403 || error.status === 404) {
      return toolError('not_found', 'Feed entries were not found.');
    }
  }
  return toolError('internal_error', 'The Feed could not be loaded.');
}

/** Searches the hosted Ledger mirror using the live connection user and policy. */
export const workFeedSearch = defineTool<
  WorkFeedSearchInput,
  WorkFeedSearchOutput
>({
  name: 'work_feed_search',
  server: 'account',
  title: 'Search Feed',
  description:
    'Searches your Feed entries or entries shared by teammates in an organization. Content, highlights, names, and source labels are bounded; reference-file paths are omitted. Truncation flags identify abbreviated or omitted fields, and reading one entry also returns bounded content.',
  group: 'work',
  access: 'read',
  requiredScope: 'work:read',
  minOrganizationRole: null,
  lapsedOrganization: 'allowed',
  backingStatus: 'existing',
  featureGates: [],
  hostSupport: null,
  hostFeatureGates: null,
  requiredHostCapability: null,
  paging: {
    kind: 'cursor',
    defaultLimit: WORK_FEED_SEARCH_DEFAULT_LIMIT,
    maxLimit: WORK_FEED_SEARCH_MAX_LIMIT,
    cursorType: 'UUID',
  },
  confirmation: null,
  markers: {
    defaultOff: false,
    spendsCredits: false,
    sendsEmail: false,
    publicEffect: false,
    actsOnRemote: false,
  },
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  idempotency: 'inherent',
  parityTestReference: {
    status: 'wired',
    path: 'apps/web/src/lib/mcp-server/tools/__tests__/work/feed-tools.test.ts',
    testCase:
      'projects the authorized mirror search response using the connection user and filters owner organizations before paging',
  },
  shippingPreconditions: [],
  shippingSlice: 'S7',
  input: workFeedSearchInputSchema,
  output: workFeedSearchOutputSchema,
  run: async (input, context) => {
    const audience =
      input.audience ??
      (input.organizationId === undefined ? 'mine' : 'teammates');
    if (input.organizationId !== undefined && audience !== 'teammates') {
      return {
        ok: false,
        error: toolError(
          'invalid_argument',
          'organizationId is only available for the teammate audience.',
        ),
      };
    }

    let allowedOrganizationIds: number[] | undefined;
    let allowedOrganizationExternalIds: ReadonlySet<string> | undefined;
    if (audience === 'teammates' && input.organizationId !== undefined) {
      const target = await resolveOrganizationTarget(
        context,
        input.organizationId,
        { access: 'read', minRole: null },
      );
      if (!target.ok) return target;
      const owner = await organizationOwnerFilter(
        context,
        'read',
      )(target.organization.externalId);
      if (owner === null) {
        return {
          ok: false,
          error: toolError('not_found', 'The organization was not found.'),
        };
      }
      allowedOrganizationIds = [owner.id];
      allowedOrganizationExternalIds = new Set([owner.externalId]);
    } else if (audience === 'teammates') {
      const allowed = await permittedAudienceOrganizations(context);
      allowedOrganizationIds = allowed.ids;
      allowedOrganizationExternalIds = allowed.externalIds;
    }

    const binding = {
      audience,
      organizationId: input.organizationId ?? null,
      includeArchived: input.includeArchived,
      query: input.query ?? null,
      entryIds: input.entryIds ?? null,
      owner: input.owner ?? null,
      author: input.author ?? null,
      types: input.types ?? null,
      statuses: input.statuses ?? null,
      attribution: input.attribution ?? null,
      createdAfter: input.createdAfter ?? null,
      createdBefore: input.createdBefore ?? null,
      updatedAfter: input.updatedAfter ?? null,
      updatedBefore: input.updatedBefore ?? null,
      sort: input.sort,
    };

    let coreCursor: string | undefined;
    if (input.cursor !== undefined) {
      const cursor = workFeedSearchCursorPayloadSchema.safeParse(
        await readToolCursor(context, {
          toolName: 'work_feed_search',
          cursor: input.cursor,
          binding,
        }),
      );
      if (!cursor.success) {
        return {
          ok: false,
          error: toolError(
            'invalid_argument',
            'This cursor is invalid or expired.',
          ),
        };
      }
      coreCursor = cursor.data.coreCursor ?? undefined;
    }

    const request: LedgerMirrorSearchRequest = {
      audience,
      includeArchived: input.includeArchived,
      limit: input.limit,
      sort: input.sort,
      ...(input.query === undefined ? {} : { query: input.query }),
      ...(input.entryIds === undefined ? {} : { entryIds: input.entryIds }),
      ...(input.owner === undefined ? {} : { owner: input.owner }),
      ...(input.author === undefined ? {} : { author: input.author }),
      ...(input.types === undefined ? {} : { types: input.types }),
      ...(input.statuses === undefined ? {} : { statuses: input.statuses }),
      ...(input.attribution === undefined
        ? {}
        : { attribution: input.attribution }),
      ...(input.createdAfter === undefined
        ? {}
        : { createdAfter: input.createdAfter }),
      ...(input.createdBefore === undefined
        ? {}
        : { createdBefore: input.createdBefore }),
      ...(input.updatedAfter === undefined
        ? {}
        : { updatedAfter: input.updatedAfter }),
      ...(input.updatedBefore === undefined
        ? {}
        : { updatedBefore: input.updatedBefore }),
      ...(coreCursor === undefined ? {} : { cursor: coreCursor }),
    };

    try {
      const page = await searchLedgerMirror(
        { id: context.user.id },
        request,
        context.now,
        allowedOrganizationIds === undefined
          ? {}
          : { organizationIds: allowedOrganizationIds },
      );
      const entries = page.entries.map(projectSearchEntry);
      if (
        audience === 'teammates' &&
        allowedOrganizationExternalIds !== undefined &&
        entries.some(
          (entry) =>
            entry.source.kind === 'teammate' &&
            !allowedOrganizationExternalIds.has(entry.source.organizationId),
        )
      ) {
        return {
          ok: false,
          error: toolError('internal_error', 'The Feed could not be loaded.'),
        };
      }
      const actors = actorsForEntries(entries, page.actors);
      const hasMore = page.nextCursor !== null;
      const nextCursor = hasMore
        ? await createToolCursor(context, {
            toolName: 'work_feed_search',
            binding,
            payload: { coreCursor: page.nextCursor },
          })
        : null;
      const output: WorkFeedSearchOutput = {
        entries,
        actors,
        nextCursor,
        hasMore,
        truncatedEntryIds: entries
          .filter(searchEntryIsTruncated)
          .map((entry) => entry.entryId),
        truncatedActorIds: actors
          .filter(searchActorIsTruncated)
          .map((actor) => actor.actorId),
      };
      const text = `Loaded ${entries.length} Feed entries.${
        output.truncatedEntryIds.length === 0 &&
        output.truncatedActorIds.length === 0
          ? ''
          : ' Some content, highlights, reference files, or display names were abbreviated; see the truncation ID lists.'
      }`;
      if (!resultFits(output, text)) {
        return {
          ok: false,
          error: toolError(
            'resource_exhausted',
            'The Feed page is too large to return safely.',
          ),
        };
      }
      return { ok: true, output, text };
    } catch (error) {
      return { ok: false, error: searchFailure(error) };
    }
  },
});

function projectDetailEntry(
  entry: WorkFeedEntryGetOutput['entry'],
  source: WorkFeedEntryGetOutput['source'],
) {
  const content = truncateText(entry.content, WORK_FEED_ENTRY_CONTENT_MAX);
  const referenceFiles = projectReferenceFiles(entry.referenceFiles);
  let sourceTruncated = false;
  const projectedSource =
    source.kind === 'mine'
      ? (() => {
          const deviceLabel = truncateText(
            source.deviceLabel,
            WORK_FEED_SOURCE_NAME_MAX,
          );
          sourceTruncated = deviceLabel.truncated;
          return { ...source, deviceLabel: deviceLabel.value };
        })()
      : (() => {
          const teammateName = truncateText(
            source.teammateName,
            WORK_FEED_SOURCE_NAME_MAX,
          );
          const organizationName = truncateText(
            source.organizationName,
            WORK_FEED_SOURCE_NAME_MAX,
          );
          sourceTruncated =
            teammateName.truncated || organizationName.truncated;
          return {
            ...source,
            teammateName: teammateName.value,
            organizationName: organizationName.value,
          };
        })();
  return {
    entry: {
      ...entry,
      content: content.value,
      referenceFiles: referenceFiles.files,
    },
    source: projectedSource,
    sourceTruncated,
    contentTruncated: content.truncated,
    referenceFilesTruncated: referenceFiles.truncated,
  };
}

function detailActors(
  entry: WorkFeedEntryGetOutput['entry'],
  mutations: readonly WorkFeedEntryGetOutput['history']['mutations'][number][],
  actors: readonly LedgerMirrorActorLabel[],
): WorkFeedSearchActor[] {
  const needed = new Set<string>([
    entry.author.actorId,
    entry.owner.actorId,
    entry.attribution.effectiveActor.actorId,
    entry.attribution.recordedBy.actorId,
  ]);
  for (const mutation of mutations) {
    needed.add(mutation.attribution.effectiveActor.actorId);
    needed.add(mutation.attribution.recordedBy.actorId);
    if (mutation.owner !== undefined) {
      needed.add(mutation.owner.to.actorId);
      if (mutation.owner.from !== null) needed.add(mutation.owner.from.actorId);
    }
  }
  return actors
    .filter(
      (actor) =>
        actor.ledgerId === entry.scope.ledgerId && needed.has(actor.actorId),
    )
    .map(projectSearchActor);
}

function detailResultFits(
  output: WorkFeedEntryGetOutput,
  text: string,
): boolean {
  const result = {
    content: [{ type: 'text' as const, text }],
    structuredContent: output,
    isError: false,
  };
  return Buffer.byteLength(JSON.stringify(result), 'utf8') < RESULT_BYTE_BUDGET;
}

function entryGetFailure(error: unknown) {
  if (error instanceof LedgerSyncError) {
    if (error.status === 404 || error.status === 403) {
      return toolError('not_found', 'The Feed entry was not found.');
    }
    if (error.status === 400) {
      return toolError(
        'invalid_argument',
        'The Feed entry request is invalid.',
      );
    }
  }
  return toolError('internal_error', 'The Feed entry could not be loaded.');
}

/** Reads one current Feed entry; audience denial is indistinguishable from absence. */
export const workFeedEntryGet = defineTool({
  name: 'work_feed_entry_get',
  server: 'account',
  title: 'Read Feed entry',
  description:
    'Reads one Feed entry and its recent activity, not unbounded full content. Content, names, and source labels are bounded, reference-file paths are omitted, and truncation flags identify abbreviated or omitted fields. The entry and organization audience are rechecked for every call.',
  group: 'work',
  access: 'read',
  requiredScope: 'work:read',
  minOrganizationRole: null,
  lapsedOrganization: 'allowed',
  backingStatus: 'existing',
  featureGates: [],
  hostSupport: null,
  hostFeatureGates: null,
  requiredHostCapability: null,
  paging: null,
  confirmation: null,
  markers: {
    defaultOff: false,
    spendsCredits: false,
    sendsEmail: false,
    publicEffect: false,
    actsOnRemote: false,
  },
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  idempotency: 'inherent',
  parityTestReference: {
    status: 'wired',
    path: 'apps/web/src/lib/mcp-server/tools/__tests__/work/feed-tools.test.ts',
    testCase:
      'projects the authorized mirror entry response using the connection user and hides unreadable entries as not found',
  },
  shippingPreconditions: [],
  shippingSlice: 'S7',
  input: workFeedEntryGetInputSchema,
  output: workFeedEntryGetOutputSchema,
  run: async (input, context) => {
    try {
      const response = await getLedgerMirrorEntry(
        { id: context.user.id },
        input.entryId,
        {
          ...(input.beforeRevision === undefined
            ? {}
            : { beforeRevision: input.beforeRevision }),
          limit: input.historyLimit,
        },
        context.now,
      );
      if (response.source.kind === 'teammate') {
        const canReadOwner = organizationOwnerFilter(context, 'read');
        const owner = await canReadOwner(response.source.organizationId);
        if (owner === null) {
          return {
            ok: false,
            error: toolError('not_found', 'The Feed entry was not found.'),
          };
        }
      }

      const projectedEntry = projectDetailEntry(
        response.entry,
        response.source,
      );
      const text = `Loaded Feed entry ${response.entry.entryId}.`;
      const allMutations = response.history.mutations;
      const firstMutation = allMutations[0];
      let selectedMutations: WorkFeedEntryGetOutput['history']['mutations'] =
        [];
      let nextBeforeRevision =
        firstMutation === undefined
          ? response.history.nextBeforeRevision
          : firstMutation.revision + 1;
      let actors = detailActors(projectedEntry.entry, [], response.actors);
      let output: WorkFeedEntryGetOutput = {
        ...response,
        entry: projectedEntry.entry,
        source: projectedEntry.source,
        history: {
          ...response.history,
          mutations: selectedMutations,
          nextBeforeRevision,
        },
        actors,
        contentTruncated: projectedEntry.contentTruncated,
        referenceFilesTruncated: projectedEntry.referenceFilesTruncated,
        sourceTruncated: projectedEntry.sourceTruncated,
        truncatedActorIds: actors
          .filter(searchActorIsTruncated)
          .map((actor) => actor.actorId),
        historyTruncated: allMutations.length > 0,
      };
      if (!detailResultFits(output, text)) {
        const omittedActorIds = actors.map((actor) => actor.actorId);
        actors = [];
        output = {
          ...output,
          actors,
          truncatedActorIds: [
            ...new Set([...output.truncatedActorIds, ...omittedActorIds]),
          ],
        };
      }
      if (!detailResultFits(output, text)) {
        return {
          ok: false,
          error: toolError(
            'resource_exhausted',
            'The Feed entry is too large to return safely.',
          ),
        };
      }

      for (const mutation of allMutations) {
        const candidateMutations = [...selectedMutations, mutation];
        const candidateNextBeforeRevision =
          candidateMutations.length < allMutations.length
            ? mutation.revision
            : response.history.nextBeforeRevision;
        const candidateActors = detailActors(
          projectedEntry.entry,
          candidateMutations,
          response.actors,
        );
        const candidate: WorkFeedEntryGetOutput = {
          ...output,
          history: {
            ...response.history,
            mutations: candidateMutations,
            nextBeforeRevision: candidateNextBeforeRevision,
          },
          actors: candidateActors,
          truncatedActorIds: candidateActors
            .filter(searchActorIsTruncated)
            .map((actor) => actor.actorId),
          historyTruncated: candidateMutations.length < allMutations.length,
        };
        if (!detailResultFits(candidate, text)) break;
        selectedMutations = candidateMutations;
        nextBeforeRevision = candidateNextBeforeRevision;
        actors = candidateActors;
        output = candidate;
      }
      return { ok: true, output, text };
    } catch (error) {
      return { ok: false, error: entryGetFailure(error) };
    }
  },
});
