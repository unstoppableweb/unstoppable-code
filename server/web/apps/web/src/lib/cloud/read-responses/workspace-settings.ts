import { WORKSPACE_LABEL } from '@canopy/protocol';
import type { CurrentAccountUser } from '@/lib/account/auth-gate-service';
import { workspaceSettingsDefaultsUnavailable } from '@/lib/capabilities/workspace-default-unavailability';
import {
  CloudNotFoundError,
  getWorkspaceSettings,
} from '@/lib/cloud/cloud-service';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';

export async function readCloudWorkspaceSettings(
  request: Request,
  user: CurrentAccountUser,
  workspaceId: string,
) {
  const workspace = await getWorkspaceSettings(user.id, workspaceId);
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
    if (error instanceof CloudNotFoundError) {
      return jsonError(404, `${WORKSPACE_LABEL} not found.`);
    }
    throw error;
  }
}
