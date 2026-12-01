import { cloudRoute } from '@/lib/observability/api-route';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';
import {
  cloudTrashGate,
  parseLifecycleState,
} from '@/lib/cloud/cloud-trash-gate';
import { setWorkspaceLifecycle } from '@/lib/cloud/cloud-lifecycle-service';
import {
  CloudNotFoundError,
  CloudLifecycleConflictError,
} from '@/lib/cloud/cloud-errors';
import { readJsonObjectBody } from '@/lib/cloud/request-body';
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const POST = cloudRoute(
  'workspaces/[workspaceId]/lifecycle',
  async (
    request: Request,
    context: { params: Promise<{ workspaceId: string }> },
  ): Promise<Response> => {
    const auth = await getCurrentSessionUser(request);
    if (!auth.ok) return auth.response;
    const gate = await cloudTrashGate(auth.user);
    if (gate) return gate;
    const parsed = await readJsonObjectBody(request);
    if (!parsed.ok) return parsed.response;
    const state = parseLifecycleState(parsed.body.state);
    if (!state) return jsonError(400, 'invalid lifecycle state');
    try {
      await setWorkspaceLifecycle(
        auth.user.id,
        (await context.params).workspaceId,
        state,
      );
      return Response.json({ state });
    } catch (error) {
      if (error instanceof CloudNotFoundError)
        return jsonError(404, 'not found');
      if (error instanceof CloudLifecycleConflictError)
        return jsonError(409, error.message);
      throw error;
    }
  },
);
