import { v1Route } from '@/lib/observability/api-route';
import { handleOrganizationRecommendedConnectorsList } from '@/lib/capability-setup/recommended-connectors-admin-route';

export const dynamic = 'force-dynamic';
const handler = async (
  request: Request,
  { params }: { params: Promise<{ orgId: string }> },
): Promise<Response> => {
  const { orgId } = await params;
  return handleOrganizationRecommendedConnectorsList(request, orgId);
};
export const GET = v1Route(
  'settings/organization/[orgId]/recommended-connectors',
  handler,
);
