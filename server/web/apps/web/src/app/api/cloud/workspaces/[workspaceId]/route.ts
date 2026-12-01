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

/**
 * Archive a cloud workspace — the workspace settings dialog's delete action.
 *
 * A soft archive, matching the chat endpoint: the workspace and its chats leave
 * every listing, while Core keeps the sandbox's sessions and their transcripts.
 * Chat rows are deliberately left alone; every read path resolves a chat
 * through its workspace, so an archived workspace takes them out of reach
 * without a second write that would have to be undone to restore.
 */
export const DELETE = cloudRoute(
  'workspaces/[workspaceId]',
  async (request: Request, context: RouteContext) => {
    const auth = await getCurrentSessionUser(request, {
      allowAnonymous: true,
    });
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

/**
 * Update a cloud workspace's settings (REG-2847) — a partial patch over name,
 * description, color, and the two agent defaults. An absent key is left alone
 * and an explicit `null` clears; a body carrying none of the five is a 400,
 * not a no-op 200, so a client typo cannot read as a successful save.
 *
 * Instruction changes take effect for chats created AFTER them; plugin-default
 * changes reach every chat from its next turn — see `updateWorkspaceSettings`.
 * `expectedDefaultPluginSelectionsRevision` (REG-3015) makes a defaults write
 * conditional on the revision the caller read. A refused defaults write is a
 * 409 carrying a `code` beside `error`: `workspace_defaults_changed` (stale
 * revision) or `workspace_defaults_chats_busy` (a chat kept changing). Both
 * change nothing and clear on a reread and retry.
 *
 * `warnings` (REG-2859) is present exactly when the save succeeded but a
 * best-effort side effect — syncing host ports to the workspace's Core
 * sandbox — did not; the settings themselves are settled either way.
 */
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
