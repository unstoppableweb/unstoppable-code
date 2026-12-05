import { v1Route } from '@/lib/observability/api-route';
import { handleOrganizationRecommendedConnectorProjects } from '@/lib/capability-setup/recommended-connectors-admin-route';

export const dynamic = 'force-dynamic';
const handler = async (
  request: Request,
  { params }: { params: Promise<{ orgId: string }> },
): Promise<Response> => {
  const { orgId } = await params;
  return handleOrganizationRecommendedConnectorProjects(request, orgId);
};
export const POST = v1Route(
  'settings/organization/[orgId]/recommended-connectors/projects',
  handler,
);
