import { v1Route } from '@/lib/observability/api-route';
import { handleProjectSetup } from '@/lib/capability-setup/project-setup-route';

export const dynamic = 'force-dynamic';
const handler = async (
  request: Request,
  { params }: { params: Promise<{ projectId: string }> },
): Promise<Response> => handleProjectSetup(request, (await params).projectId);
const name = 'settings/projects/[projectId]/setup';
export const GET = v1Route(name, handler);
export const PUT = v1Route(name, handler);
