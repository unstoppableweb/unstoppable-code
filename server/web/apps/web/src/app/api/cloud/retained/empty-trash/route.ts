import { cloudRoute } from '@/lib/observability/api-route';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';
import {
  cloudTrashGate,
  parseTrashTargets,
} from '@/lib/cloud/cloud-trash-gate';
import { emptyCloudTrash } from '@/lib/cloud/cloud-lifecycle-service';
import { readJsonObjectBody } from '@/lib/cloud/request-body';
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const POST = cloudRoute(
  'retained/empty-trash',
  async (request: Request): Promise<Response> => {
    const auth = await getCurrentSessionUser(request);
    if (!auth.ok) return auth.response;
    const gate = await cloudTrashGate(auth.user);
    if (gate) return gate;
    const parsed = await readJsonObjectBody(request);
    if (!parsed.ok) return parsed.response;
    const { workspaceId } = parsed.body;
    if (
      workspaceId !== undefined &&
      (typeof workspaceId !== 'string' ||
        !workspaceId.trim() ||
        workspaceId.length > 128)
    )
      return jsonError(400, 'invalid workspaceId');
    const items = parseTrashTargets(parsed.body.items);
    if (!items) return jsonError(400, 'invalid trash items');
    return Response.json(
      await emptyCloudTrash(auth.user.id, {
        items,
        ...(typeof workspaceId === 'string'
          ? { workspaceExternalId: workspaceId }
          : {}),
      }),
    );
  },
);
