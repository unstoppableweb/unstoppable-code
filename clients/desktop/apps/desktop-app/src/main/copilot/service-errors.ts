import { isCopilotPolicyRefusal } from '@canopy/copilot-recipient/failure';
import { classifyError } from '@canopy/protocol/app-errors/classification';

export {
  isCopilotNetworkFailure,
  isCopilotNoSeatRefusal,
} from '@canopy/copilot-recipient/failure';

export class CopilotPolicyError extends Error {
  constructor() {
    super(
      "An organization policy blocks Copilot CLI for this GitHub account. Ask an organization owner to enable Copilot CLI in the organization's Copilot policies, then connect again.",
    );
    this.name = 'CopilotPolicyError';
  }
}

export function copilotSetupInProgressError(
  message = 'Copilot account setup is already in progress.',
): Error {
  return classifyError(new Error(message), 'external.setup_in_progress');
}

export function copilotAccessRefusedError(
  cause: unknown,
  noSeat: boolean,
): Error {
  const error = withCause(
    new Error("This GitHub account doesn't have Copilot access."),
    cause,
  );
  return noSeat
    ? classifyError(error, 'external.copilot_access_required')
    : error;
}

export function copilotAccessCheckFailedError(
  cause: unknown,
  offline: boolean,
): Error {
  const error = withCause(
    new Error(
      "Couldn't check Copilot access. Check your connection and try again.",
    ),
    cause,
  );
  return offline ? classifyError(error, 'external.offline') : error;
}

export function copilotCredentialStoreUnavailableError(): Error {
  return classifyError(
    new Error("Couldn't store the Copilot sign-in on this device."),
    'external.credential_store_unavailable',
  );
}

export function copilotUnavailableError(message: string): Error {
  return classifyError(new Error(message), 'external.copilot_unavailable');
}

export function copilotPolicyBlockedError(
  error: CopilotPolicyError,
): CopilotPolicyError {
  return classifyError(error, 'external.copilot_policy_blocked');
}

export class CopilotSetupCancelledError extends Error {
  constructor() {
    super('Copilot setup was cancelled.');
    this.name = 'AbortError';
  }
}

export function describeCopilotServiceRefusal(
  error: unknown,
): CopilotPolicyError | undefined {
  return isCopilotPolicyRefusal(error) ? new CopilotPolicyError() : undefined;
}

function withCause(error: Error, cause: unknown): Error {
  return cause === undefined ? error : Object.assign(error, { cause });
}
