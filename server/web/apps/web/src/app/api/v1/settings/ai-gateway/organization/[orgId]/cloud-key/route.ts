import { v1Route } from '@/lib/observability/api-route';
import { handleCloudKey } from '@/lib/model-gateway/cloud-key-handler';

export const dynamic = 'force-dynamic';
const handler = async (
  request: Request,
  { params }: { params: Promise<{ orgId: string }> },
): Promise<Response> =>
  handleCloudKey(request, { organizationId: (await params).orgId });
const name = 'settings/ai-gateway/organization/[orgId]/cloud-key';
export const GET = v1Route(name, handler);
export const PUT = v1Route(name, handler);
export const DELETE = v1Route(name, handler);
