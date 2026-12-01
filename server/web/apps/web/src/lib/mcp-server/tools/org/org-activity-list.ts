import { resolveFeedScope } from '@/lib/feed/feed-scope';
import { decodeFeedCursor, encodeFeedCursor } from '@/lib/feed/feed-cursor';
import {
  getTeamActivityFeed,
  resolveActorInternalId,
} from '@/lib/feed/feed-service';
import type { FeedFilters } from '@/lib/feed/feed-types';
import { TeamServiceError } from '@/lib/teams/team-service';
import { defineTool } from '../../define-tool';
import { toolError, type ToolError } from '../../tool-errors';
import { resolveOrgRead } from './common';
import { decodeActivityCursor, encodeActivityCursor } from './activity-cursor';
import {
  ACTIVITY_PAGE_DEFAULT_LIMIT,
  orgActivityListInputSchema,
  orgActivityListOutputSchema,
  projectActivityFeedItem,
  type ActivityFeedItem,
} from './activity-schemas';

function activityError(error: unknown): ToolError {
  if (error instanceof TeamServiceError) {
    if (error.status === 400) {
      return toolError('invalid_argument', 'The activity cursor is invalid.');
    }
    if (error.status === 403) {
      return toolError(
        'role_required',
        'Organization activity is not available to this member.',
      );
    }
    if (error.status === 404) {
      return toolError('not_found', 'The organization activity was not found.');
    }
  }
  return toolError(
    'internal_error',
    'The organization activity feed could not be loaded.',
  );
}

function emptyPage(): { items: ActivityFeedItem[]; nextCursor: null } {
  return { items: [], nextCursor: null };
}

/** Lists organization activity using the same feed scope and filters as the browser route. */
export const orgActivityList = defineTool({
  name: 'org_activity_list',
  server: 'account',
  title: 'Organization activity',
  description:
    'Lists a member-visible organization activity stream, optionally narrowed to a team and the browser feed filters.',
  group: 'org',
  access: 'read',
  requiredScope: 'org:read',
  minOrganizationRole: 'MEMBER',
  lapsedOrganization: 'requires_teams',
  backingStatus: 'existing',
  featureGates: [],
  hostSupport: null,
  hostFeatureGates: null,
  requiredHostCapability: null,
  paging: {
    kind: 'cursor',
    defaultLimit: ACTIVITY_PAGE_DEFAULT_LIMIT,
    maxLimit: 100,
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
    path: 'apps/web/src/lib/mcp-server/tools/__tests__/org/activity.test.ts',
    testCase:
      'matches the organization feed route for paging, route filters, and MEMBER visibility',
  },
  shippingPreconditions: [],
  shippingSlice: 'S4',
  input: orgActivityListInputSchema,
  output: orgActivityListOutputSchema,
  run: async (input, context) => {
    const target = await resolveOrgRead(context, input.organizationId, {
      minRole: 'MEMBER',
    });
    if (!target.ok) return target;

    try {
      const scope = await resolveFeedScope(
        context.user.id,
        target.organization.externalId,
        input.teamId ?? null,
      );

      const decodedCursor =
        input.cursor === null || input.cursor === undefined
          ? undefined
          : decodeActivityCursor(input.cursor);
      if (decodedCursor === null) {
        return {
          ok: false,
          error: toolError(
            'invalid_argument',
            'The activity cursor is invalid.',
          ),
        };
      }

      let actorInternalId: number | undefined;
      if (input.actorId !== undefined) {
        const resolvedActorId = await resolveActorInternalId(input.actorId);
        if (resolvedActorId === null) {
          if (decodedCursor !== undefined) {
            return {
              ok: false,
              error: toolError(
                'invalid_argument',
                'The activity cursor is invalid for the selected filters.',
              ),
            };
          }
          const output = emptyPage();
          return {
            ok: true,
            output,
            text: 'Returned 0 activity items.',
          };
        }
        actorInternalId = resolvedActorId;
      }

      const types =
        input.types === undefined || input.types.length === 0
          ? undefined
          : new Set(input.types);
      const q = input.q && input.q.length > 0 ? input.q : undefined;
      const filters: FeedFilters = { types, q, actorInternalId };
      const serviceOptions = {
        limit: input.limit ?? ACTIVITY_PAGE_DEFAULT_LIMIT,
        filters,
        ...(decodedCursor === undefined
          ? {}
          : {
              cursor: encodeFeedCursor(decodedCursor),
              strictCursor: true,
            }),
      };
      const page = await getTeamActivityFeed(scope, serviceOptions);
      const items = page.items.map((item) =>
        projectActivityFeedItem(item, context.origin),
      );

      let nextCursor: string | null = null;
      if (page.nextCursor !== null) {
        const payload = decodeFeedCursor(page.nextCursor);
        nextCursor = payload === null ? null : encodeActivityCursor(payload);
        if (nextCursor === null) {
          return {
            ok: false,
            error: toolError(
              'internal_error',
              'The organization activity cursor could not be encoded.',
            ),
          };
        }
      }

      const output = { items, nextCursor };
      return {
        ok: true,
        output,
        text: `Returned ${items.length} activity item${items.length === 1 ? '' : 's'}.`,
      };
    } catch (error) {
      return { ok: false, error: activityError(error) };
    }
  },
});
