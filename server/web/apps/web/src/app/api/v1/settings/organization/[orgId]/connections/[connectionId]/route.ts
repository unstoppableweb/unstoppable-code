import { v1Route } from '@/lib/observability/api-route';
import { handleOrganizationConnection } from '@/lib/shared-connections/settings-route';

export const dynamic = 'force-dynamic';
const handler = async (
  request: Request,
  { params }: { params: Promise<{ orgId: string; connectionId: string }> },
): Promise<Response> => {
  const { orgId, connectionId } = await params;
  return handleOrganizationConnection(request, orgId, connectionId, 'remove');
};
export const DELETE = v1Route(
  'settings/organization/[orgId]/connections/[connectionId]',
  handler,
);
