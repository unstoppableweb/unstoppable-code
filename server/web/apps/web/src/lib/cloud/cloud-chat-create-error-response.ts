// ---------------------------------------------------------------------------
// The response for a failure while creating a cloud chat. Server-only (route
// handlers).
//
// Shared by every route that creates a chat through `createChat`: the chats
// POST, and the worktrees POST (REG-3022 A8), whose first chat is created by
// the same service with the same policy, billing and capacity gates. One
// mapping, so the two answer the same failure the same way. A failure that is
// not a known outcome of a chat create answers `null` and the caller rethrows
// it (the family wrapper maps `CoreApiError` and typed worktree refusals).
// ---------------------------------------------------------------------------

import { CapabilityBundleTooLargeError } from '@/lib/capabilities/cloud-chat-capabilities';
import { INSTRUMENTED_ERROR_CODE_HEADER } from '@/lib/observability/instrumented-route';
import { jsonError } from '@/lib/session-user';
import { ModelPolicyDeniedError } from '@/lib/model-policy/model-policy-service';
import {
  ModelRoutingDigestConflictError,
  ModelRoutingInProgressError,
} from '@/lib/model-routing/model-routing-service';
import { WorkOwnerRefusedError } from '@/lib/work-owner/verified-work-owner';
import { CloudAutoModelReplayUnavailableError } from './auto-model-routing';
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
  CloudModelRoutingUnavailableError,
  CloudNotFoundError,
  CloudProvisioningLimitError,
  CloudWorkspaceProvisioningError,
} from './cloud-service';
import { GuestModelUnavailableError } from './guest-model-error';

/** The nested `{ error: { code, message } }` envelope the cloud client reads. */
function codedResponse(
  error: { readonly code: string; readonly message: string },
  init: ResponseInit,
): Response {
  return Response.json(
    { error: { code: error.code, message: error.message } },
    init,
  );
}

/**
 * What the create's own inputs and state can refuse: an over-ceiling bundle, a
 * workspace or task the caller cannot see, a lifecycle race, drifting project
 * defaults, a model that is not selectable, Auto routing, a guest with no
 * allowed model.
 */
function inputErrorResponse(error: unknown): Response | null {
  // The deferred bundle resolver runs inside `createChat` (behind its
  // gates), so an over-ceiling bundle surfaces here: request content too
  // big, not a server fault.
  if (error instanceof CapabilityBundleTooLargeError) {
    return jsonError(413, error.message);
  }
  // A workspace (or task chat) the caller cannot see is indistinguishable
  // from one that does not exist.
  if (error instanceof CloudNotFoundError) return jsonError(404, 'not found');
  // The task (for a tab) or the project was archived under this create,
  // and the claim or settle lost to it under the workspace lock
  // (CAN-2849). A conflict, the same one the lifecycle routes answer.
  if (error instanceof CloudLifecycleConflictError) {
    return jsonError(409, error.message);
  }
  // The workspace defaults kept changing under every attempt. Nothing
  // was provisioned, so a retry starts from the defaults as they stand.
  if (error instanceof CloudWorkspaceDefaultsConflictError) {
    return codedResponse(error, {
      status: error.status,
      headers: { 'Retry-After': '1' },
    });
  }
  if (error instanceof CloudInvalidModelError) {
    return jsonError(400, error.message);
  }
  if (
    error instanceof CloudModelRoutingUnavailableError ||
    error instanceof ModelRoutingDigestConflictError
  ) {
    return jsonError(409, error.message);
  }
  if (error instanceof CloudAutoModelReplayUnavailableError) {
    return codedResponse(error, { status: 409 });
  }
  if (error instanceof ModelRoutingInProgressError) {
    return codedResponse(error, {
      status: 409,
      headers: { 'Retry-After': String(error.retryAfterSeconds) },
    });
  }
  // No guest-allowed model exists in this environment right now. A
  // transient server-side gap, not a bad request — and never a silent
  // fallback onto whatever Core would have picked.
  if (error instanceof GuestModelUnavailableError) {
    return jsonError(503, error.message);
  }
  // Core is not ready for a v2 chat; nothing was created, so a retry is safe.
  if (error instanceof CloudConversationV2UnavailableError) {
    return codedResponse(error, { status: 503 });
  }
  return null;
}

/**
 * What the create's gates can refuse: the repository project's typed refusal,
 * the work owner, the model policy, the spend gate and the sandbox capacity.
 */
function gateErrorResponse(error: unknown): Response | null {
  // A repository project (REG-3021): the nested cloud envelope, 409.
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
    // Nested envelope, matching every other coded error on the chat routes:
    // the cloud client extracts the code from `error.code`, so a flat
    // `{ error: string, code }` reads to it as an uncoded 403.
    return codedResponse(error, { status: 403 });
  }
  if (error instanceof CloudBillingError) {
    return Response.json(
      { error: cloudBillingErrorBody(error) },
      { status: 402 },
    );
  }
  // Capacity, not payment: the create would have provisioned one sandbox
  // too many for this user inside the sandbox lifetime window.
  if (error instanceof CloudProvisioningLimitError) {
    return codedResponse(error, {
      status: 429,
      headers: { 'Retry-After': String(error.retryAfterSeconds) },
    });
  }
  // Another request is still binding this workspace's sandbox. Retryable and
  // imminent — answered as such so a client can obey it, instead of as the
  // 500 an unmapped throw would produce.
  if (error instanceof CloudWorkspaceProvisioningError) {
    return codedResponse(error, {
      status: 503,
      headers: { 'Retry-After': String(error.retryAfterSeconds) },
    });
  }
  return null;
}

/** The response for `error`, or null when it is not a known chat-create outcome. */
export function cloudChatCreateErrorResponse(error: unknown): Response | null {
  return gateErrorResponse(error) ?? inputErrorResponse(error);
}
