import { WORKSPACE_LABEL } from '@canopy/protocol';
import { cloudRoute } from '@/lib/observability/api-route';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';
import { readJsonObjectBody } from '@/lib/cloud/request-body';
import { cloudItemGroupWriteSchema } from '@/lib/cloud/cloud-item-group-contract';
import { CloudNotFoundError } from '@/lib/cloud/cloud-errors';
import { CloudItemGroupConflictError } from '@/lib/cloud/cloud-item-group-model';
import {
  cloudItemGroups,
  CloudItemGroupRevisionError,
} from '@/lib/cloud/cloud-item-group-service';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';
interface Context {
  params: Promise<{ workspaceId: string }>;
}
async function handle(request: Request, context: Context): Promise<Response> {
  const auth = await getCurrentSessionUser(request);
  if (!auth.ok) return auth.response;
  const { workspaceId } = await context.params;
  try {
    if (request.method === 'GET')
      return Response.json(await cloudItemGroups(auth.user.id, workspaceId));
    const body = await readJsonObjectBody(request);
    if (!body.ok) return body.response;
    const parsed = cloudItemGroupWriteSchema.safeParse(body.body);
    if (!parsed.success)
      return jsonError(400, 'Invalid sidebar group request.');
    return Response.json(
      await cloudItemGroups(auth.user.id, workspaceId, parsed.data),
    );
  } catch (error) {
    if (error instanceof CloudNotFoundError)
      return jsonError(404, `${WORKSPACE_LABEL} not found.`);
    if (error instanceof CloudItemGroupRevisionError)
      return Response.json(
        { code: 'item_groups_changed', ...error.state },
        { status: 409 },
      );
    if (error instanceof CloudItemGroupConflictError)
      return Response.json(
        { code: error.code, error: error.message },
        { status: 409 },
      );
    throw error;
  }
}
export const GET = cloudRoute('workspaces/[workspaceId]/item-groups', handle);
export const POST = cloudRoute('workspaces/[workspaceId]/item-groups', handle);
