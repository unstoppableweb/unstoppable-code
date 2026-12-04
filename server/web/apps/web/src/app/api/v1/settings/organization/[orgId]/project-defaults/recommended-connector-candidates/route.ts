import { v1Route } from '@/lib/observability/api-route';
import { handleRecommendedConnectorCandidates } from '@/lib/capability-setup/recommended-connector-candidates-route';

export const dynamic = 'force-dynamic';
export const GET = v1Route(
  'settings/organization/[orgId]/project-defaults/recommended-connector-candidates',
  async (
    request: Request,
    { params }: { params: Promise<{ orgId: string }> },
  ): Promise<Response> =>
    handleRecommendedConnectorCandidates(request, {
      kind: 'organization',
      organizationId: (await params).orgId,
    }),
);
