import { MEMORY_CONSTANTS } from '@canopy/memory-engine';
import type { MemorySearchResponse } from '@canopy/protocol';
import { z } from 'zod';
import { searchConnectionMemory } from '@/lib/memory/connection-search';
import { isCanonicalUuid } from '@/lib/uuid';
import { defineTool } from '../../define-tool';
import {
  TOOL_RESULT_MAX_BYTES,
  toolError,
  toolSuccessResult,
} from '../../tool-errors';
import { resolveMemoryTarget } from './common';
import { canonicalUuidSchema, organizationIdSchema } from '../org/common';

const MAX_QUERY_CHARS = 2000;
const TEXT_BLOCK_MAX_CHARACTERS = 8192;
const SUMMARY_SOURCE_LIMIT = 16;

const inputSchema = z.strictObject({
  organizationId: organizationIdSchema,
  query: z.string().min(1).max(MAX_QUERY_CHARS),
  lexicalQuery: z.string().max(MAX_QUERY_CHARS).optional(),
  limit: z
    .number()
    .int()
    .min(1)
    .max(MEMORY_CONSTANTS.MAX_INJECTED_FACTS)
    .optional(),
  debug: z.boolean().optional(),
});

const outputSchema = z.strictObject({
  searchId: canonicalUuidSchema.optional(),
  facts: z.array(
    z.strictObject({
      factId: canonicalUuidSchema.optional(),
      factText: z.string(),
      validAt: z.string().nullable(),
      sourceTurnIds: z.array(canonicalUuidSchema),
      factTextTruncated: z.boolean().optional(),
      sourceTurnIdsTruncated: z.boolean().optional(),
    }),
  ),
  renderedBlock: z.string().nullable(),
  renderedBlockOmitted: z.boolean().optional(),
  truncated: z.boolean().optional(),
  diagnostics: z
    .strictObject({
      laneCounts: z.strictObject({
        vector: z.number(),
        fts: z.number(),
        trigram: z.number(),
        graph: z.number().optional(),
      }),
      rerankUsed: z.boolean(),
      topRerankScore: z.number().nullable(),
      topCosineScore: z.number().nullable(),
      gatePassed: z.boolean(),
      latencyMs: z.number(),
    })
    .optional(),
  /** True when the human-readable text block is shortened. */
  textTruncated: z.boolean(),
});

type SearchInput = z.infer<typeof inputSchema>;
type SearchOutput = z.infer<typeof outputSchema>;

function responseText(response: MemorySearchResponse): string {
  const factText = response.facts
    .map((fact) => '- ' + fact.factText)
    .join('\n');
  const body = response.renderedBlock ?? factText;
  const lines = [
    ...(response.searchId === undefined
      ? []
      : ['Search ID: ' + response.searchId]),
    response.facts.length === 0 ? 'No matching memory facts were found.' : body,
  ];
  return lines.join('\n');
}

function memorySearchOutcome(
  response: MemorySearchResponse,
):
  | { ok: true; output: SearchOutput; text: string }
  | { ok: false; error: ReturnType<typeof toolError> } {
  // Transcript provenance can carry internal numeric turn IDs; only canonical
  // external UUIDs are exposed, so other source IDs are dropped.
  const facts = response.facts.map((fact) => ({
    ...fact,
    sourceTurnIds: fact.sourceTurnIds.filter(isCanonicalUuid),
  }));
  let text = responseText(response);
  let output: SearchOutput = {
    facts,
    renderedBlock: response.renderedBlock,
    textTruncated: text.length > TEXT_BLOCK_MAX_CHARACTERS,
    ...(response.searchId === undefined ? {} : { searchId: response.searchId }),
    ...(response.diagnostics === undefined
      ? {}
      : { diagnostics: response.diagnostics }),
  };
  // Preserve fact identities and the committed occurrence even when a legacy
  // fact has oversized text or provenance. Normal responses stay route-shaped.
  if (toolSuccessResult(output, text).isError) {
    output = {
      ...output,
      facts: facts.map((fact) => ({
        ...fact,
        factText: fact.factText.slice(0, MEMORY_CONSTANTS.MAX_FACT_TEXT_CHARS),
        factTextTruncated:
          fact.factText.length > MEMORY_CONSTANTS.MAX_FACT_TEXT_CHARS,
        sourceTurnIds: fact.sourceTurnIds.slice(0, SUMMARY_SOURCE_LIMIT),
        sourceTurnIdsTruncated:
          fact.sourceTurnIds.length > SUMMARY_SOURCE_LIMIT,
      })),
      renderedBlock: null,
      renderedBlockOmitted: response.renderedBlock !== null,
      truncated: true,
    };
    text = responseText(output);
    output.textTruncated = text.length > TEXT_BLOCK_MAX_CHARACTERS;
  }
  if (toolSuccessResult(output, text).isError) {
    return {
      ok: false,
      error: toolError(
        'resource_exhausted',
        'The complete memory search result exceeds the 64 KiB tool-result limit. Try a narrower query or smaller limit.',
        {
          details: {
            result_too_large: true,
            max_result_bytes: TOOL_RESULT_MAX_BYTES,
          },
        },
      ),
    };
  }
  return { ok: true, output, text };
}

/** Search organization memory for the authenticated connection user. */
export const memorySearch = defineTool({
  name: 'memory_search',
  server: 'account',
  title: 'Search organization memory',
  description:
    'Search an explicitly selected organization for memory facts available to the connection user. Ineligible or disabled organizations return an empty result. Diagnostics require debug and server opt-in outside production. Human-readable text is capped at 8192 characters with textTruncated. Results above 64 KiB omit renderedBlock and cap each fact to 500 text characters and 16 source IDs, with truncated, renderedBlockOmitted, factTextTruncated and sourceTurnIdsTruncated flags; fact IDs and the committed search ID are preserved. Source turn IDs list only canonical external IDs.',
  group: 'memory',
  access: 'read',
  requiredScope: 'memory:read',
  minOrganizationRole: 'MEMBER',
  lapsedOrganization: 'requires_teams',
  backingStatus: 'partial',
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
    path: 'apps/web/src/lib/mcp-server/tools/__tests__/memory/memory-search.test.ts',
    testCase:
      'matches the memory route for eligible searches and opaque ineligible results',
  },
  shippingSlice: 'S7',
  shippingPreconditions: [],
  input: inputSchema,
  output: outputSchema,
  run: async (input: SearchInput, context) => {
    let target: Awaited<ReturnType<typeof resolveMemoryTarget>>;
    try {
      target = await resolveMemoryTarget(context, input.organizationId, 'read');
    } catch {
      return {
        ok: false,
        error: toolError(
          'internal_error',
          'The memory search could not complete.',
        ),
      };
    }
    if (!target.ok) return target;
    if (target.organization === null) {
      return memorySearchOutcome({ facts: [], renderedBlock: null });
    }

    const result = await searchConnectionMemory({
      userId: context.user.id,
      organizationExternalId: target.organization.externalId,
      query: input.query,
      ...(input.lexicalQuery === undefined
        ? {}
        : { lexicalQuery: input.lexicalQuery }),
      ...(input.limit === undefined ? {} : { limit: input.limit }),
      ...(input.debug === undefined ? {} : { debug: input.debug }),
    });
    if (!result.ok) return result;
    return memorySearchOutcome(result.response);
  },
});
