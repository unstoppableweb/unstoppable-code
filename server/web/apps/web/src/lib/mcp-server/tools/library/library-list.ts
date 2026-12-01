import { z } from 'zod';
import { defineTool, type ToolServiceOutcome } from '../../define-tool';
import { createToolCursor, readToolCursor } from '../../tool-cursors';
import { toolError, type ToolError } from '../../tool-errors';
import { organizationOwnerFilter } from '../../organization-target';
import { canonicalUuidSchema } from '../org/common';
import {
  libraryApiUser,
  libraryKindSchema,
  requireAgentCapability,
} from './common';
import {
  libraryCursorPayloadSchema,
  libraryItemSummarySchema,
  listLibraryServicePage,
  type LibraryItemSummary,
} from './read-adapter';

const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 20;
const TOOL_NAME = 'library_list';

const inputSchema = z.strictObject({
  kind: libraryKindSchema,
  limit: z.number().int().min(1).max(MAX_LIMIT).default(DEFAULT_LIMIT),
  cursor: canonicalUuidSchema.optional(),
});

const outputSchema = z.strictObject({
  kind: libraryKindSchema,
  items: z.array(libraryItemSummarySchema).max(MAX_LIMIT),
  nextCursor: canonicalUuidSchema.nullable(),
  truncated: z.boolean(),
});

type LibraryListOutput = z.infer<typeof outputSchema>;

function missingCursor(): ToolServiceOutcome<LibraryListOutput> {
  return {
    ok: false,
    error: toolError('invalid_argument', 'The library list cursor is invalid.'),
  };
}

function failureFor(error: unknown): ToolError {
  if (
    typeof error === 'object' &&
    error !== null &&
    'status' in error &&
    typeof error.status === 'number'
  ) {
    if (error.status === 403 || error.status === 404) {
      return toolError('not_found', 'The library item was not found.');
    }
    if (error.status === 400) {
      return toolError(
        'invalid_argument',
        'The library list arguments are invalid.',
      );
    }
  }
  return toolError('internal_error', 'The library items could not be listed.');
}

function cursorBinding(kind: z.infer<typeof libraryKindSchema>, limit: number) {
  return { kind, limit };
}

export const libraryList = defineTool({
  name: TOOL_NAME,
  server: 'account',
  title: 'List library items',
  description:
    'Lists readable items of one library kind. Pages are bounded to 20 summaries; organization-owned items are filtered through live connection policy before paging.',
  group: 'library',
  access: 'read',
  requiredScope: 'library:read',
  minOrganizationRole: null,
  lapsedOrganization: 'allowed',
  backingStatus: 'existing',
  featureGates: [],
  hostSupport: null,
  hostFeatureGates: null,
  requiredHostCapability: null,
  paging: {
    kind: 'cursor',
    defaultLimit: DEFAULT_LIMIT,
    maxLimit: MAX_LIMIT,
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
    path: 'apps/web/src/lib/mcp-server/tools/__tests__/library/reads.test.ts',
    testCase: 'lists and reads %s through the existing services',
  },
  shippingPreconditions: [],
  shippingSlice: 'S7',
  input: inputSchema,
  output: outputSchema,
  run: async (
    input,
    context,
  ): Promise<ToolServiceOutcome<LibraryListOutput>> => {
    let apiUser: Awaited<ReturnType<typeof libraryApiUser>>;
    try {
      apiUser = await libraryApiUser(context);
    } catch {
      return {
        ok: false,
        error: toolError('not_found', 'The library item was not found.'),
      };
    }

    if (input.kind === 'agent') {
      const capabilityError = await requireAgentCapability(
        context,
        'read',
        apiUser,
      );
      if (capabilityError !== null)
        return { ok: false, error: capabilityError };
    }

    // Keep one live connection-policy resolver for the complete MCP request,
    // including any additional backing pages consumed to fill the visible page.
    const canReadOwner = organizationOwnerFilter(context, 'read');

    const binding = cursorBinding(input.kind, input.limit);
    let serviceCursor: string | undefined;
    let pluginOffset = 0;
    if (input.cursor !== undefined) {
      let payload: unknown;
      try {
        payload = await readToolCursor(context, {
          toolName: TOOL_NAME,
          cursor: input.cursor,
          binding,
        });
      } catch {
        return {
          ok: false,
          error: toolError(
            'internal_error',
            'The library list cursor could not be loaded.',
          ),
        };
      }
      const parsed = libraryCursorPayloadSchema.safeParse(payload);
      if (!parsed.success) return missingCursor();
      if (input.kind === 'plugin') {
        if (!('pluginOffset' in parsed.data)) return missingCursor();
        pluginOffset = parsed.data.pluginOffset;
      } else {
        if (!('serviceCursor' in parsed.data)) return missingCursor();
        serviceCursor = parsed.data.serviceCursor;
      }
    }

    try {
      let items: LibraryItemSummary[];
      let hasMore: boolean;
      if (input.kind === 'plugin') {
        const page = await listLibraryServicePage(
          input.kind,
          context,
          apiUser,
          {
            limit: input.limit,
            canReadOwner,
          },
        );
        items = page.items.slice(pluginOffset, pluginOffset + input.limit);
        hasMore = pluginOffset + items.length < page.items.length;
      } else {
        // Several library services page before the connection's owner filter
        // can run. Consume additional backing pages until we fill the MCP
        // page or exhaust the source, keeping the cursor after every scanned
        // row (including rows hidden by organization policy).
        items = [];
        let nextServiceCursor = serviceCursor ?? null;
        const seenServiceCursors = new Set<string>();
        if (nextServiceCursor !== null)
          seenServiceCursors.add(nextServiceCursor);
        while (items.length < input.limit) {
          const page = await listLibraryServicePage(
            input.kind,
            context,
            apiUser,
            {
              limit: input.limit - items.length,
              canReadOwner,
              ...(nextServiceCursor === null
                ? {}
                : { cursor: nextServiceCursor }),
            },
          );
          items.push(...page.items);
          nextServiceCursor = page.nextCursor;
          if (nextServiceCursor === null) break;
          if (seenServiceCursors.has(nextServiceCursor)) {
            return {
              ok: false,
              error: toolError(
                'internal_error',
                'The library service did not advance its list cursor.',
              ),
            };
          }
          seenServiceCursors.add(nextServiceCursor);
        }
        serviceCursor = nextServiceCursor ?? undefined;
        hasMore = serviceCursor !== undefined;
      }
      const nextCursor = hasMore
        ? await createToolCursor(context, {
            toolName: TOOL_NAME,
            binding,
            payload:
              input.kind === 'plugin'
                ? { pluginOffset: pluginOffset + items.length }
                : { serviceCursor },
          })
        : null;

      return {
        ok: true,
        output: {
          kind: input.kind,
          items,
          nextCursor,
          truncated: nextCursor !== null,
        },
        text:
          `Returned ${items.length} readable ${input.kind} item${items.length === 1 ? '' : 's'}.` +
          (nextCursor === null
            ? ' There are no additional results.'
            : ' More results are available through nextCursor.'),
      };
    } catch (error) {
      return { ok: false, error: failureFor(error) };
    }
  },
});
