import { cloudTrashGate, parseRemovalMode } from '@/lib/cloud/cloud-trash-gate';
import { setWorkspaceLifecycle } from '@/lib/cloud/cloud-lifecycle-service';
import { CloudLifecycleConflictError } from '@/lib/cloud/cloud-errors';
import { WORKSPACE_LABEL } from '@canopy/protocol';
import { cloudRoute } from '@/lib/observability/api-route';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';
import {
  CloudNotFoundError,
  archiveWorkspace,
  updateWorkspaceSettings,
} from '@/lib/cloud/cloud-service';
import { readJsonObjectBody } from '@/lib/cloud/request-body';
import { parseWorkspaceSettingsPatch } from '@/lib/cloud/workspace-settings-input';
import { workspaceSettingsErrorResponse } from '@/lib/cloud/workspace-settings-error-response';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

interface RouteContext {
  params: Promise<{ workspaceId: string }>;
}

export const DELETE = cloudRoute(
  'workspaces/[workspaceId]',
  async (request: Request, context: RouteContext) => {
    const auth = await getCurrentSessionUser(request);
    if (!auth.ok) return auth.response;
    const { workspaceId } = await context.params;

    try {
      const mode = parseRemovalMode(
        new URL(request.url).searchParams.get('mode'),
      );
      if (mode === null) return jsonError(400, 'invalid removal mode');
      if (mode === 'delete') {
        const gate = await cloudTrashGate(auth.user);
        if (gate) return gate;
        await setWorkspaceLifecycle(auth.user.id, workspaceId, 'deleted');
      } else await archiveWorkspace(auth.user.id, workspaceId);
      return Response.json({ archived: true, mode });
    } catch (error) {
      if (error instanceof CloudLifecycleConflictError)
        return jsonError(409, error.message);
      if (error instanceof CloudNotFoundError) {
        return jsonError(404, `${WORKSPACE_LABEL} not found.`);
      }
      throw error;
    }
  },
);

export const PATCH = cloudRoute(
  'workspaces/[workspaceId]',
  async (request: Request, context: RouteContext) => {
    const auth = await getCurrentSessionUser(request);
    if (!auth.ok) return auth.response;
    const { workspaceId } = await context.params;

    const parsed = await readJsonObjectBody(request);
    if (!parsed.ok) return parsed.response;
    if (parsed.body.deletionRetentionDays !== undefined) {
      const gate = await cloudTrashGate(auth.user);
      if (gate) return gate;
    }
    const patch = parseWorkspaceSettingsPatch(parsed.body);
    if (!patch.ok) return jsonError(400, patch.error);

    try {
      const result = await updateWorkspaceSettings(
        auth.user,
        workspaceId,
        patch.patch,
        {
          expectedDefaultPluginSelectionsRevision:
            patch.expectedDefaultPluginSelectionsRevision,
        },
      );
      return Response.json({
        workspace: result.settings,
        ...(result.warnings === undefined ? {} : { warnings: result.warnings }),
      });
    } catch (error) {
      const response = workspaceSettingsErrorResponse(error);
      if (response) return response;
      throw error;
    }
  },
);
