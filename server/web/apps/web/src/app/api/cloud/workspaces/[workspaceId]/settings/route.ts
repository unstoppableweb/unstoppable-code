import { cloudRoute } from '@/lib/observability/api-route';
import { respondCloudWorkspaceSettings } from '@/lib/cloud/read-responses/workspace-settings';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

interface RouteContext {
  params: Promise<{ workspaceId: string }>;
}

/**
 * Read one cloud workspace's full settings (REG-2847) — the settings dialog's
 * load.
 *
 * Its own endpoint rather than a fatter workspaces listing: the default agent
 * instructions run to 16 KiB and the default selections snapshot is unbounded
 * in shape, so folding them into `CloudWorkspaceSummary` would multiply both
 * across every workspace on every sidebar refresh to serve a dialog that is
 * open for one workspace at a time.
 */
export const GET = cloudRoute(
  'workspaces/[workspaceId]/settings',
  async (request: Request, context: RouteContext) =>
    respondCloudWorkspaceSettings(request, (await context.params).workspaceId),
);
