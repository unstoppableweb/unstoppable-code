import { v1Route } from '@/lib/observability/api-route';
import { handleProjectDefaults } from '@/lib/capability-setup/project-defaults-route';

export const dynamic = 'force-dynamic';
const handler = async (
  request: Request,
  { params }: { params: Promise<{ orgId: string }> },
): Promise<Response> => handleProjectDefaults(request, (await params).orgId);
const name = 'settings/organization/[orgId]/project-defaults';
export const GET = v1Route(name, handler);
export const PUT = v1Route(name, handler);
