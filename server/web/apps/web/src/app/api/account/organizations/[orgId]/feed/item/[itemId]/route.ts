import {
  startTranscriptLinkAccess,
  withFeedTranscriptLinks,
} from '@/lib/org-transcripts/entry-points';
import { accountRoute } from '@/lib/observability/api-route';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';
import { teamErrorResponse } from '@/lib/teams/route-support';
import { resolveFeedScope } from '@/lib/feed/feed-scope';
import { getFeedItemPermalink } from '@/lib/feed/feed-service';

interface RouteContext {
  params: Promise<{ orgId: string; itemId: string }>;
}

function parseWindow(raw: string | null): number | undefined {
  if (raw === null) {
    return undefined;
  }
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : undefined;
}

export const GET = accountRoute(
  'organizations/[orgId]/feed/item/[itemId]',
  async (request: Request, { params }: RouteContext): Promise<Response> => {
    const authResult = await getCurrentSessionUser(request);
    if (!authResult.ok) {
      return authResult.response;
    }
    const { orgId, itemId } = await params;
    // Overlaps the permalink work; used only to decide whether to attach links.
    const linkAccess = startTranscriptLinkAccess(authResult.user.id, orgId);
    const url = new URL(request.url);
    const teamId = url.searchParams.get('teamId');
    const before = parseWindow(url.searchParams.get('before'));
    const after = parseWindow(url.searchParams.get('after'));

    try {
      const scope = await resolveFeedScope(authResult.user.id, orgId, teamId);
      const permalink = await getFeedItemPermalink(scope, itemId, {
        before,
        after,
      });
      if (!permalink) {
        return jsonError(404, 'Timeline item not found');
      }
      // Viewer-specific, so applied after the shared hydration.
      const linked = await withFeedTranscriptLinks(linkAccess, [
        permalink.anchor,
        ...permalink.newer,
        ...permalink.older,
      ]);
      const newerEnd = 1 + permalink.newer.length;
      return Response.json({
        ...permalink,
        anchor: linked[0] ?? permalink.anchor,
        newer: linked.slice(1, newerEnd),
        older: linked.slice(newerEnd),
      });
    } catch (error) {
      return teamErrorResponse(error);
    }
  },
);
