import { CapabilityBundleTooLargeError } from '@/lib/capabilities/cloud-chat-capabilities';
import { INSTRUMENTED_ERROR_CODE_HEADER } from '@/lib/observability/instrumented-route';
import { jsonError } from '@/lib/session-user';
import { ModelPolicyDeniedError } from '@/lib/model-policy/model-policy-service';
import { WorkOwnerRefusedError } from '@/lib/work-owner/verified-work-owner';
import { CloudBillingError, cloudBillingErrorBody } from './cloud-billing';
import {
  CloudLifecycleConflictError,
  CloudWorkspaceDefaultsConflictError,
} from './cloud-errors';
import { CloudRepositoryError } from './cloud-repository-errors';
import { cloudRepositoryErrorResponse } from './cloud-repository-responses';
import {
  CloudConversationV2UnavailableError,
  CloudInvalidModelError,
  CloudNotFoundError,
  CloudProvisioningLimitError,
  CloudWorkspaceProvisioningError,
} from './cloud-service';
import { GuestModelUnavailableError } from './guest-model-error';

function codedResponse(
  error: { readonly code: string; readonly message: string },
  init: ResponseInit,
): Response {
  return Response.json(
    { error: { code: error.code, message: error.message } },
    init,
  );
}

function inputErrorResponse(error: unknown): Response | null {
  if (error instanceof CapabilityBundleTooLargeError) {
    return jsonError(413, error.message);
  }
  if (error instanceof CloudNotFoundError) return jsonError(404, 'not found');
  if (error instanceof CloudLifecycleConflictError) {
    return jsonError(409, error.message);
  }
  if (error instanceof CloudWorkspaceDefaultsConflictError) {
    return codedResponse(error, {
      status: error.status,
      headers: { 'Retry-After': '1' },
    });
  }
  if (error instanceof CloudInvalidModelError) {
    return jsonError(400, error.message);
  }
  if (error instanceof GuestModelUnavailableError) {
    return jsonError(503, error.message);
  }
  if (error instanceof CloudConversationV2UnavailableError) {
    return codedResponse(error, { status: 503 });
  }
  return null;
}

function gateErrorResponse(error: unknown): Response | null {
  if (error instanceof CloudRepositoryError) {
    return cloudRepositoryErrorResponse(error);
  }
  if (error instanceof WorkOwnerRefusedError) {
    return codedResponse(error, {
      status: error.status,
      headers: { [INSTRUMENTED_ERROR_CODE_HEADER]: error.code },
    });
  }
  if (error instanceof ModelPolicyDeniedError) {
    return codedResponse(error, { status: 403 });
  }
  if (error instanceof CloudBillingError) {
    return Response.json(
      { error: cloudBillingErrorBody(error) },
      { status: 402 },
    );
  }
  if (error instanceof CloudProvisioningLimitError) {
    return codedResponse(error, {
      status: 429,
      headers: { 'Retry-After': String(error.retryAfterSeconds) },
    });
  }
  if (error instanceof CloudWorkspaceProvisioningError) {
    return codedResponse(error, {
      status: 503,
      headers: { 'Retry-After': String(error.retryAfterSeconds) },
    });
  }
  return null;
}

export function cloudChatCreateErrorResponse(error: unknown): Response | null {
  return gateErrorResponse(error) ?? inputErrorResponse(error);
}
