import type { FeedItemPermalinkResponse } from '@canopy/protocol';
import { resolveFeedScope } from '@/lib/feed/feed-scope';
import { decodeFeedCursor } from '@/lib/feed/feed-cursor';
import { getFeedItemPermalink } from '@/lib/feed/feed-service';
import { TeamServiceError } from '@/lib/teams/team-service';
import { defineTool } from '../../define-tool';
import { toolError, type ToolError } from '../../tool-errors';
import { resolveOrgRead } from './common';
import { encodeActivityCursor } from './activity-cursor';
import {
  orgActivityItemGetInputSchema,
  orgActivityItemGetOutputSchema,
  projectActivityFeedItem,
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
    'The organization activity item could not be loaded.',
  );
}

function encodePermalinkCursor(cursor: string | null): string | null | false {
  if (cursor === null) return null;
  const payload = decodeFeedCursor(cursor);
  if (payload === null) return false;
  return encodeActivityCursor(payload) ?? false;
}

function projectPermalink(
  response: FeedItemPermalinkResponse,
  origin: string,
): {
  anchor: ReturnType<typeof projectActivityFeedItem>;
  newer: ReturnType<typeof projectActivityFeedItem>[];
  older: ReturnType<typeof projectActivityFeedItem>[];
  forwardCursor: string | null | false;
  backwardCursor: string | null | false;
} {
  return {
    anchor: projectActivityFeedItem(response.anchor, origin),
    newer: response.newer.map((item) => projectActivityFeedItem(item, origin)),
    older: response.older.map((item) => projectActivityFeedItem(item, origin)),
    forwardCursor: encodePermalinkCursor(response.forwardCursor),
    backwardCursor: encodePermalinkCursor(response.backwardCursor),
  };
}

/** Resolves one native Feed item id only inside the current organization/team scope. */
export const orgActivityItemGet = defineTool({
  name: 'org_activity_item_get',
  server: 'account',
  title: 'Get organization activity item',
  description:
    'Gets an activity item and its surrounding organization feed window using the item’s native Feed id.',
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
    path: 'apps/web/src/lib/mcp-server/tools/__tests__/org/activity.test.ts',
    testCase:
      'matches the organization feed item route and hides out-of-scope items',
  },
  shippingPreconditions: [],
  shippingSlice: 'S4',
  input: orgActivityItemGetInputSchema,
  output: orgActivityItemGetOutputSchema,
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
      const permalink = await getFeedItemPermalink(scope, input.itemId, {
        before: input.before,
        after: input.after,
      });
      if (permalink === null) {
        return {
          ok: false,
          error: toolError('not_found', 'The activity item was not found.'),
        };
      }

      const output = projectPermalink(permalink, context.origin);
      if (output.forwardCursor === false || output.backwardCursor === false) {
        return {
          ok: false,
          error: toolError(
            'internal_error',
            'The organization activity cursor could not be encoded.',
          ),
        };
      }
      return {
        ok: true,
        output,
        text: 'Returned the activity item and its surrounding feed window.',
      };
    } catch (error) {
      return { ok: false, error: activityError(error) };
    }
  },
});
