import {
  startTranscriptLinkAccess,
  withExpensiveRunTranscriptLinks,
} from '@/lib/org-transcripts/entry-points';
import { accountRoute } from '@/lib/observability/api-route';
import {
  getTeamUsage,
  parseTeamUsageParams,
} from '@/lib/teams/team-usage-service';
import { teamErrorResponse } from '@/lib/teams/route-support';
import { getCurrentSessionUser } from '@/lib/session-user';

interface RouteContext {
  params: Promise<{ orgId: string }>;
}

export const GET = accountRoute(
  'organizations/[orgId]/usage',
  async (request: Request, { params }: RouteContext): Promise<Response> => {
    const authResult = await getCurrentSessionUser(request);
    if (!authResult.ok) {
      return authResult.response;
    }
    const { orgId } = await params;
    // Overlaps the rollups; used only to decide whether to attach links.
    const linkAccess = startTranscriptLinkAccess(authResult.user.id, orgId);
    try {
      const url = new URL(request.url);
      const usageParams = parseTeamUsageParams(url.searchParams);
      const usage = await getTeamUsage(authResult.user, orgId, usageParams);
      // Viewer-specific transcript links for the member profile's sessions.
      return Response.json({
        ...usage,
        mostExpensiveRuns: await withExpensiveRunTranscriptLinks(
          linkAccess,
          usage.mostExpensiveRuns,
        ),
      });
    } catch (error) {
      return teamErrorResponse(error);
    }
  },
);
