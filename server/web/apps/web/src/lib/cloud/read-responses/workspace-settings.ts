import { WORKSPACE_LABEL } from '@canopy/protocol';
import type { CurrentAccountUser } from '@/lib/account/auth-gate-service';
import { workspaceSettingsDefaultsUnavailable } from '@/lib/capabilities/workspace-default-unavailability';
import {
  CloudNotFoundError,
  getWorkspaceSettings,
} from '@/lib/cloud/cloud-service';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';

/**
 * The settings GET's body, shared with `core.workspace.get` revision 2
 * (CAN-6093). Throws `CloudNotFoundError` for a project the caller can't see.
 */
export async function readCloudWorkspaceSettings(
  request: Request,
  user: CurrentAccountUser,
  workspaceId: string,
) {
  const workspace = await getWorkspaceSettings(user.id, workspaceId);
  // Default plugins the project's chats cannot use (REG-3042), so the
  // dialog lists each with its status and Remove.
  const unavailable = await workspaceSettingsDefaultsUnavailable(
    request,
    user,
    workspaceId,
  );
  return {
    workspace,
    ...(unavailable.length === 0
      ? {}
      : { defaultPluginSelectionsUnavailable: unavailable }),
  };
}

/**
 * `GET /api/cloud/workspaces/:workspaceId/settings`; shared with the first
 * screen (see `workspaces.ts`).
 */
export async function respondCloudWorkspaceSettings(
  request: Request,
  workspaceId: string,
): Promise<Response> {
  const auth = await getCurrentSessionUser(request);
  if (!auth.ok) return auth.response;

  try {
    return Response.json(
      await readCloudWorkspaceSettings(request, auth.user, workspaceId),
    );
  } catch (error) {
    // A workspace the caller cannot see is indistinguishable from one that
    // does not exist.
    if (error instanceof CloudNotFoundError) {
      return jsonError(404, `${WORKSPACE_LABEL} not found.`);
    }
    throw error;
  }
}
