import { cloudRoute } from '@/lib/observability/api-route';
import { respondCloudWorkspaceSettings } from '@/lib/cloud/read-responses/workspace-settings';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

interface RouteContext {
  params: Promise<{ workspaceId: string }>;
}

export const GET = cloudRoute(
  'workspaces/[workspaceId]/settings',
  async (request: Request, context: RouteContext) =>
    respondCloudWorkspaceSettings(request, (await context.params).workspaceId),
);
