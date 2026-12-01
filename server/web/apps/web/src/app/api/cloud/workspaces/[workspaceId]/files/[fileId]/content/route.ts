import { workspaceFilesEnabled } from '@/lib/cloud/workspace-files-capability';
import { downloadCloudWorkspaceFile } from '@/lib/cloud/cloud-workspace-files';
import { cloudRoute } from '@/lib/observability/api-route';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';
import { workspaceFileErrorResponse } from '../../route';
export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';
interface RouteContext {
  params: Promise<{ workspaceId: string; fileId: string }>;
}
export const GET = cloudRoute(
  'workspaces/[workspaceId]/files/[fileId]/content',
  async (request: Request, context: RouteContext) => {
    const auth = await getCurrentSessionUser(request);
    if (!auth.ok) return auth.response;
    if (!workspaceFilesEnabled()) return jsonError(404, 'not found');
    const { workspaceId, fileId } = await context.params;
    try {
      const upstream = await downloadCloudWorkspaceFile({
        userId: auth.user.id,
        workspaceId,
        fileId,
        version: new URL(request.url).searchParams.get('version') ?? undefined,
        signal: request.signal,
      });
      const headers = new Headers({ 'cache-control': 'private, no-store' });
      for (const name of [
        'content-type',
        'content-length',
        'content-disposition',
      ]) {
        const value = upstream.headers.get(name);
        if (value !== null) headers.set(name, value);
      }
      return new Response(upstream.body, { status: 200, headers });
    } catch (error) {
      return workspaceFileErrorResponse(error);
    }
  },
);
