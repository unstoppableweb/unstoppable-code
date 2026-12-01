import { v1Route } from '@/lib/observability/api-route';
import { handleOrganizationConnectionTools } from '@/lib/shared-connections/settings-route';

export const dynamic = 'force-dynamic';
const handler = async (
  request: Request,
  { params }: { params: Promise<{ orgId: string; connectionId: string }> },
): Promise<Response> => {
  const { orgId, connectionId } = await params;
  return handleOrganizationConnectionTools(request, orgId, connectionId);
};
export const GET = v1Route(
  'settings/organization/[orgId]/connections/[connectionId]/tools',
  handler,
);
