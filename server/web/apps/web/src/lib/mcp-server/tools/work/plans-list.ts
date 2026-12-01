import { z } from 'zod';
import { getCanopyApiUserById } from '@/lib/plans/plan-web-session';
import { listReadableSharedPlans } from '@/lib/plans/plan-service';
import { PlanServiceError } from '@/lib/plans/plan-errors';
import { defineTool, type ToolServiceOutcome } from '../../define-tool';
import {
  organizationOwnerFilter,
  resolveOrganizationTarget,
} from '../../organization-target';
import { toolError, type ToolError } from '../../tool-errors';
import { createToolCursor, readToolCursor } from '../../tool-cursors';
import { canonicalUuidSchema, organizationIdSchema } from '../org/common';

const MAX_LIMIT = 25;
const DEFAULT_LIMIT = 10;
const TOOL_NAME = 'work_plans_list';
const OMITTED_FIELDS = [
  'content',
  'comments',
  'diagrams',
  'repositories',
  'creator details',
] as const;

const inputSchema = z.strictObject({
  organizationId: organizationIdSchema,
  limit: z.number().int().min(1).max(MAX_LIMIT).default(DEFAULT_LIMIT),
  cursor: canonicalUuidSchema.optional(),
});

const outputSchema = z.strictObject({
  items: z
    .array(
      z.strictObject({
        id: canonicalUuidSchema,
        title: z.string().max(256),
        shareScope: z.enum(['private', 'team', 'organization']),
        updatedAt: z.string().datetime(),
      }),
    )
    .max(MAX_LIMIT),
  nextCursor: canonicalUuidSchema.nullable(),
  truncated: z.boolean(),
  omittedFields: z.array(z.enum(OMITTED_FIELDS)).length(OMITTED_FIELDS.length),
});

const cursorPayloadSchema = z.strictObject({
  keysetCursor: z.string().min(1).max(512),
});

function failureFor(error: unknown): ToolError {
  if (error instanceof PlanServiceError && error.status === 400) {
    return toolError('invalid_argument', 'The plan list cursor is invalid.');
  }
  return toolError('internal_error', 'Shared plans could not be listed.');
}

function cursorBinding(organizationId: string, limit: number) {
  return { organizationId, limit };
}

/** Lists plans readable by the connection user in one explicitly chosen org. */
export const workPlansList = defineTool({
  name: TOOL_NAME,
  server: 'account',
  title: 'List shared plans',
  description:
    'Lists plans you can read in an explicitly selected organization. Results are bounded and paged; content, comments, diagrams, repositories, and creator details are omitted.',
  group: 'work',
  access: 'read',
  requiredScope: 'work:read',
  minOrganizationRole: null,
  lapsedOrganization: 'allowed',
  backingStatus: 'new',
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
    path: 'apps/web/src/lib/mcp-server/tools/__tests__/work/plans-list.test.ts',
    testCase:
      'uses the readable plan list service within the explicitly authorized organization',
  },
  shippingPreconditions: [],
  shippingSlice: 'S7',
  input: inputSchema,
  output: outputSchema,
  run: async (
    input,
    context,
  ): Promise<ToolServiceOutcome<z.infer<typeof outputSchema>>> => {
    const resolved = await resolveOrganizationTarget(
      context,
      input.organizationId,
      { access: 'read', minRole: null },
    );
    if (!resolved.ok) return resolved;

    const owningOrganization = await organizationOwnerFilter(
      context,
      'read',
    )(resolved.organization.externalId);
    if (
      owningOrganization === null ||
      owningOrganization.id !== resolved.organization.id
    ) {
      return {
        ok: false,
        error: toolError('not_found', 'This organization was not found.'),
      };
    }

    let apiUser;
    try {
      apiUser = await getCanopyApiUserById(context.user.id);
    } catch {
      return {
        ok: false,
        error: toolError(
          'internal_error',
          'The connection user could not be loaded.',
        ),
      };
    }
    if (apiUser === null || apiUser.externalId !== context.user.externalId) {
      return {
        ok: false,
        error: toolError(
          'not_found',
          'The connection user could not be found.',
        ),
      };
    }

    const binding = cursorBinding(input.organizationId, input.limit);
    let keysetCursor: string | undefined;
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
            'The plan list cursor could not be loaded.',
          ),
        };
      }
      const parsedPayload = cursorPayloadSchema.safeParse(payload);
      if (!parsedPayload.success) {
        return {
          ok: false,
          error: toolError(
            'invalid_argument',
            'The plan list cursor is invalid.',
          ),
        };
      }
      keysetCursor = parsedPayload.data.keysetCursor;
    }

    try {
      const page = await listReadableSharedPlans(
        apiUser,
        resolved.organization.id,
        { limit: input.limit, cursor: keysetCursor },
      );
      const nextCursor =
        page.nextCursor === null
          ? null
          : await createToolCursor(context, {
              toolName: TOOL_NAME,
              binding,
              payload: { keysetCursor: page.nextCursor },
            });

      return {
        ok: true,
        output: {
          items: page.items,
          nextCursor,
          truncated: nextCursor !== null,
          omittedFields: [...OMITTED_FIELDS],
        },
        text:
          `Returned ${page.items.length} readable plans. Plan content, comments, diagrams, repositories, and creator details are omitted.` +
          (nextCursor === null
            ? ' There are no additional results.'
            : ' More results are available through nextCursor.'),
      };
    } catch (error) {
      return { ok: false, error: failureFor(error) };
    }
  },
});
