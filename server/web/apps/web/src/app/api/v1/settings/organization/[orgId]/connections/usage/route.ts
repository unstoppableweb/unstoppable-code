import { v1Route } from '@/lib/observability/api-route';
import { handleOrganizationConnectionUsage } from '@/lib/shared-connections/settings-route';

export const dynamic = 'force-dynamic';
const handler = async (
  request: Request,
  { params }: { params: Promise<{ orgId: string }> },
): Promise<Response> => {
  const { orgId } = await params;
  return handleOrganizationConnectionUsage(request, orgId);
};
export const GET = v1Route(
  'settings/organization/[orgId]/connections/usage',
  handler,
);
