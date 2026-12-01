import { z } from 'zod';
import { prisma } from '@/lib/prisma';
import { consumeMemorySearchRateLimit } from '@/lib/memory/rate-limit';
import type { ExplorerEvidenceType } from '@/lib/memory-explorer/types';
import { TeamServiceError } from '@/lib/teams/team-service';
import { defineTool } from '../../define-tool';
import { createToolCursor, readToolCursor } from '../../tool-cursors';
import { toolError, type ToolError } from '../../tool-errors';
import type { ServerAuthorizedToolContext } from '../../types';
import { resolveMemoryTarget } from './common';
import { requireConnectionMemoryExplorerAccess } from '@/lib/memory-explorer/connection-facts';
import { listFacts, searchFacts } from '@/lib/memory-explorer/facts-service';
import {
  MEMORY_FACTS_LIST_DEFAULT_LIMIT,
  MEMORY_FACTS_LIST_MAX_LIMIT,
  memoryFactsListInputSchema,
  memoryFactsListOutputSchema,
  projectExplorerFact,
  type MemoryFactsListInput,
  type MemoryFactsListOutput,
} from './explorer-schemas';

const TOOL_NAME = 'memory_facts_list';

const cursorPayloadSchema = z.strictObject({
  backendCursor: z.string().min(1).max(8_192),
});

const opaqueNotFound = (): ToolError =>
  toolError('not_found', 'Memory facts were not found.');

const invalidCursor = (): ToolError =>
  toolError(
    'invalid_argument',
    'This memory facts cursor is invalid or expired.',
  );

function internalError(): ToolError {
  return toolError('internal_error', 'Memory facts could not be loaded.');
}

function isFactTruncated(
  fact: ReturnType<typeof projectExplorerFact>,
): boolean {
  return (
    fact.factTextTruncated ||
    fact.evidenceQuoteTruncated ||
    fact.entitiesTruncated
  );
}

function toDate(value: string | undefined): Date | undefined {
  return value === undefined ? undefined : new Date(value);
}

async function actorUserId(
  context: ServerAuthorizedToolContext,
  actorExternalId: string | undefined,
): Promise<number | null | undefined> {
  if (actorExternalId === undefined) return undefined;
  const db = context.db ?? prisma;
  const user = await db.user.findUnique({
    where: { externalId: actorExternalId },
    select: { id: true },
  });
  return user?.id ?? null;
}

type MemoryFactsCursorBinding = {
  organizationId: string;
  query: string | null;
  evidenceType: ExplorerEvidenceType | null;
  liveness: 'live' | 'superseded' | 'all';
  actorExternalId: string | null;
  from: string | null;
  to: string | null;
};

function filtersForBinding(
  input: MemoryFactsListInput,
): MemoryFactsCursorBinding {
  return {
    organizationId: input.organizationId,
    query: input.query?.trim() || null,
    evidenceType: input.evidenceType ?? null,
    liveness: input.liveness ?? 'live',
    actorExternalId: input.actorExternalId ?? null,
    from: input.from ?? null,
    to: input.to ?? null,
  };
}

export const memoryFactsList = defineTool({
  name: TOOL_NAME,
  server: 'account',
  title: 'List organization memory facts',
  description:
    'Lists facts from an explicitly selected organization’s Memory Explorer. Requires an organization owner or admin and an enabled organization-memory feature on a Teams organization. Text search uses the existing per-user paid-search limiter. Fact text, evidence, entities, and result counts are bounded; truncation flags identify shortened or omitted fields.',
  group: 'memory',
  access: 'read',
  requiredScope: 'memory:read',
  minOrganizationRole: 'ADMIN',
  lapsedOrganization: 'requires_teams',
  backingStatus: 'partial',
  featureGates: [],
  hostSupport: null,
  hostFeatureGates: null,
  requiredHostCapability: null,
  paging: {
    kind: 'cursor',
    defaultLimit: MEMORY_FACTS_LIST_DEFAULT_LIMIT,
    maxLimit: MEMORY_FACTS_LIST_MAX_LIMIT,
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
    openWorldHint: true,
  },
  idempotency: 'inherent',
  parityTestReference: {
    status: 'wired',
    path: 'apps/web/src/lib/mcp-server/tools/__tests__/memory/memory-explorer.test.ts',
    testCase:
      'matches the Memory Explorer facts list with opaque authorization and cursor behavior',
  },
  shippingPreconditions: [],
  shippingSlice: 'S7',
  input: memoryFactsListInputSchema,
  output: memoryFactsListOutputSchema,
  run: async (
    input: MemoryFactsListInput,
    context: ServerAuthorizedToolContext,
  ): Promise<
    | { ok: true; output: MemoryFactsListOutput; text: string }
    | { ok: false; error: ToolError }
  > => {
    try {
      const resolved = await resolveMemoryTarget(
        context,
        input.organizationId,
        'read',
      );
      if (!resolved.ok) return resolved;
      if (resolved.organization === null) {
        return { ok: false, error: opaqueNotFound() };
      }

      const access = await requireConnectionMemoryExplorerAccess(
        context,
        resolved.organization.externalId,
      );
      if (!access.ok) return access;

      const query = input.query?.trim() ?? '';
      if (query.length > 0 && input.cursor !== undefined) {
        return {
          ok: false,
          error: toolError(
            'invalid_argument',
            'Text search does not accept a page cursor.',
          ),
        };
      }

      if (query.length > 0) {
        const rateLimit = await consumeMemorySearchRateLimit(context.user.id);
        if (rateLimit.limited) {
          if ('unavailable' in rateLimit && rateLimit.unavailable === true) {
            return {
              ok: false,
              error: toolError(
                'unavailable',
                'Memory search is temporarily unavailable.',
                { retryAfterSeconds: rateLimit.retryAfterSeconds },
              ),
            };
          }
          return {
            ok: false,
            error: toolError(
              'rate_limited',
              'Memory search rate limit exceeded.',
              { retryAfterSeconds: rateLimit.retryAfterSeconds },
            ),
          };
        }
      }

      const actorId = await actorUserId(context, input.actorExternalId);
      const filtersForSearch = {
        ...(input.evidenceType === undefined
          ? {}
          : { evidenceType: input.evidenceType }),
        ...(input.liveness === undefined ? {} : { liveness: input.liveness }),
        ...(actorId === undefined || actorId === null
          ? {}
          : { actorUserId: actorId }),
        ...(input.from === undefined ? {} : { from: toDate(input.from) }),
        ...(input.to === undefined ? {} : { to: toDate(input.to) }),
      };

      if (actorId === null) {
        return {
          ok: true,
          output: { facts: [], nextCursor: null, truncated: false },
          text: 'Loaded 0 memory facts.',
        };
      }

      if (query.length > 0) {
        const ranked = await searchFacts(access.access.organizationId, query, {
          ...filtersForSearch,
          limit: input.limit + 1,
        });
        const returned = ranked.slice(0, input.limit).map(projectExplorerFact);
        const output: MemoryFactsListOutput = {
          facts: returned,
          nextCursor: null,
          truncated:
            ranked.length > input.limit || returned.some(isFactTruncated),
        };
        return {
          ok: true,
          output,
          text: `Loaded ${returned.length} memory facts.`,
        };
      }

      const binding = filtersForBinding(input);
      let backendCursor: string | undefined;
      if (input.cursor !== undefined) {
        const payload = cursorPayloadSchema.safeParse(
          await readToolCursor(context, {
            toolName: TOOL_NAME,
            cursor: input.cursor,
            binding,
          }),
        );
        if (!payload.success) {
          return { ok: false, error: invalidCursor() };
        }
        backendCursor = payload.data.backendCursor;
      }

      const page = await listFacts(access.access.organizationId, {
        ...filtersForSearch,
        limit: input.limit,
        ...(backendCursor === undefined ? {} : { cursor: backendCursor }),
      });
      const facts = page.facts.slice(0, input.limit).map(projectExplorerFact);
      const nextCursor =
        page.nextCursor === null
          ? null
          : await createToolCursor(context, {
              toolName: TOOL_NAME,
              binding,
              payload: { backendCursor: page.nextCursor },
            });
      return {
        ok: true,
        output: {
          facts,
          nextCursor,
          truncated:
            page.facts.length > input.limit || facts.some(isFactTruncated),
        },
        text: `Loaded ${facts.length} memory facts.`,
      };
    } catch (error) {
      if (error instanceof TeamServiceError && error.status === 404) {
        return { ok: false, error: opaqueNotFound() };
      }
      return { ok: false, error: internalError() };
    }
  },
});
