import { toAuthDependencyFailure } from '@canopy/execution-engine/agent-failures';
import {
  CANOPY_AUTH_FAILURE_EVENT_TYPE,
  type CanopyAuthFailureEventData,
} from '@canopy/desktop-shared/types';
import type { AgentFailureClassification } from '@canopy/execution-engine/types/agent-failures';

export function buildProviderAuthFailureEvent(
  classification: AgentFailureClassification,
): CanopyAuthFailureEventData | null {
  if (classification.kind !== 'provider_authentication_required') {
    return null;
  }
  return {
    type: CANOPY_AUTH_FAILURE_EVENT_TYPE,
    failure: toAuthDependencyFailure(classification),
  };
}
