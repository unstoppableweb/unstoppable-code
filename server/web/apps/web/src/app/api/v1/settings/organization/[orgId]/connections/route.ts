import { v1Route } from '@/lib/observability/api-route';
import { handleOrganizationConnections } from '@/lib/shared-connections/settings-route';

export const dynamic = 'force-dynamic';
const handler = async (
  request: Request,
  { params }: { params: Promise<{ orgId: string }> },
): Promise<Response> =>
  handleOrganizationConnections(request, (await params).orgId);
const name = 'settings/organization/[orgId]/connections';
export const GET = v1Route(name, handler);
export const POST = v1Route(name, handler);
