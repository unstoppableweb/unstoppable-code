import { v1Route } from '@/lib/observability/api-route';
import { handleRecommendedConnectorCandidates } from '@/lib/capability-setup/recommended-connector-candidates-route';

export const dynamic = 'force-dynamic';
export const GET = v1Route(
  'settings/projects/[projectId]/setup/recommended-connector-candidates',
  async (
    request: Request,
    { params }: { params: Promise<{ projectId: string }> },
  ): Promise<Response> =>
    handleRecommendedConnectorCandidates(request, {
      kind: 'project',
      projectId: (await params).projectId,
    }),
);
