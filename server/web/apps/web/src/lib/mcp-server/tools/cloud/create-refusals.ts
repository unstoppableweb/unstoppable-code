import { CoreApiError } from '@/lib/agentic-core/core-facade';
import { CloudChatActorInputError } from '@/lib/cloud/cloud-chat-actor';
import { CloudBillingError } from '@/lib/cloud/cloud-billing';
import {
  CloudAccountProvisioningError,
  CloudConversationV2UnavailableError,
  CloudInvalidModelError,
  CloudNotFoundError,
  CloudOwnerOrganizationNotFoundError,
  CloudProvisioningLimitError,
  CloudWorkspaceProvisioningError,
} from '@/lib/cloud/cloud-service';
import { definitivelyRejectedProvisioning } from '@/lib/cloud/provisioning-outcome';
import { ModelPolicyDeniedError } from '@/lib/model-policy/model-policy-service';
import { mapCloudReadError } from './common';
import { toolError, type ToolError } from '../../tool-errors';
import { WorkOwnerRefusedError } from '@/lib/work-owner/verified-work-owner';

const NOT_FOUND_MESSAGE = 'This project could not be found.';
const UNAVAILABLE_MESSAGE = 'The task could not be created.';

function unavailable(): ToolError {
  return toolError('unavailable', UNAVAILABLE_MESSAGE, {
    keyedMutation: true,
  });
}

export function createError(error: unknown): ToolError {
  if (error instanceof CloudBillingError) {
    return toolError(
      'insufficient_credits',
      'There are not enough credits to create this task.',
    );
  }
  if (error instanceof WorkOwnerRefusedError) {
    return toolError(
      'organization_policy_denied',
      'This organization does not allow this task write.',
    );
  }
  if (
    error instanceof CloudNotFoundError ||
    error instanceof CloudOwnerOrganizationNotFoundError
  ) {
    return toolError('not_found', NOT_FOUND_MESSAGE);
  }
  if (error instanceof CloudConversationV2UnavailableError)
    return unavailable();
  if (error instanceof CloudInvalidModelError) {
    return toolError(
      'invalid_argument',
      'The requested model is not available.',
    );
  }
  if (error instanceof ModelPolicyDeniedError) {
    return toolError(
      'organization_policy_denied',
      'This organization does not allow the requested model.',
    );
  }
  if (error instanceof CloudChatActorInputError) {
    return toolError('invalid_argument', 'The task request is not valid.');
  }
  if (error instanceof CloudProvisioningLimitError) {
    return toolError('rate_limited', 'Task creation is temporarily limited.', {
      retryAfterSeconds: error.retryAfterSeconds,
    });
  }
  if (
    error instanceof CloudAccountProvisioningError ||
    error instanceof CloudWorkspaceProvisioningError ||
    error instanceof CoreApiError
  ) {
    return unavailable();
  }
  try {
    return mapCloudReadError(error, {
      notFound: NOT_FOUND_MESSAGE,
      unavailable: UNAVAILABLE_MESSAGE,
    });
  } catch {
    return unavailable();
  }
}

export function isDefiniteCreateRefusal(error: unknown): boolean {
  return (
    error instanceof CloudBillingError ||
    error instanceof WorkOwnerRefusedError ||
    error instanceof CloudNotFoundError ||
    error instanceof CloudOwnerOrganizationNotFoundError ||
    error instanceof CloudConversationV2UnavailableError ||
    error instanceof CloudInvalidModelError ||
    error instanceof ModelPolicyDeniedError ||
    error instanceof CloudChatActorInputError ||
    error instanceof CloudProvisioningLimitError ||
    definitivelyRejectedProvisioning(error)
  );
}
