import { WORKSPACE_LABEL } from '@canopy/protocol';
import {
  CloudLifecycleConflictError,
  CloudWorkspaceDefaultsConflictError,
} from '@/lib/cloud/cloud-errors';
import {
  CloudInvalidModelError,
  CloudNotFoundError,
} from '@/lib/cloud/cloud-service';
import { ModelPolicyDeniedError } from '@/lib/model-policy/model-policy-service';
import { jsonError } from '@/lib/session-user';

/**
 * The REST settings save's answer for a service refusal, or null for one its
 * `cloudRoute` wrapper answers. The web core's settings commands answer
 * through it too (CAN-6114).
 */
export function workspaceSettingsErrorResponse(
  error: unknown,
): Response | null {
  if (error instanceof CloudWorkspaceDefaultsConflictError)
    return Response.json(
      { error: error.message, code: error.code },
      { status: error.status },
    );
  if (error instanceof CloudLifecycleConflictError)
    return jsonError(409, error.message);
  if (error instanceof CloudNotFoundError)
    return jsonError(404, `${WORKSPACE_LABEL} not found.`);
  if (error instanceof CloudInvalidModelError)
    return jsonError(400, error.message);
  if (error instanceof ModelPolicyDeniedError)
    return Response.json(
      { error: { code: error.code, message: error.message } },
      { status: 403 },
    );
  return null;
}
