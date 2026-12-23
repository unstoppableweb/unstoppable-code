import { isCopilotPolicyRefusal } from '@canopy/copilot-recipient/failure';
import { classifyError } from '@canopy/protocol/app-errors/classification';

export {
  isCopilotNetworkFailure,
  isCopilotNoSeatRefusal,
} from '@canopy/copilot-recipient/failure';

/**
 * The Copilot service refused a request because an organization or
 * enterprise policy disables the feature for this seat. GitHub's CLI reports
 * the same condition as "Access denied by policy settings"; retrying cannot
 * fix it, only an organization owner can.
 */
export class CopilotPolicyError extends Error {
  constructor() {
    super(
      "An organization policy blocks Copilot CLI for this GitHub account. Ask an organization owner to enable Copilot CLI in the organization's Copilot policies, then connect again.",
    );
    this.name = 'CopilotPolicyError';
  }
}

/**
 * Copilot setup outcomes the person can act on (CAN-7884). Each is marked
 * with its catalog code where it is thrown, so the IPC boundary presents the
 * code's copy instead of recording a defect. Messages stay as they were.
 */
export function copilotSetupInProgressError(
  message = 'Copilot account setup is already in progress.',
): Error {
  return classifyError(new Error(message), 'external.setup_in_progress');
}

/**
 * The access probe's refusal. Only a refusal the service answered for a
 * missing seat (`noSeat`) is the person's to fix; any other refusal keeps
 * this message, carries its cause and stays a reported defect, so an
 * unexpected probe failure is never presented as a missing plan.
 */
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

/**
 * The access probe could not reach the service. Only network evidence
 * (`offline`) presents as offline; a runtime that closed or exited keeps
 * this message, carries its cause and stays a reported defect.
 */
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

/** A policy refusal met while connecting; elsewhere it stays unmarked. */
export function copilotPolicyBlockedError(
  error: CopilotPolicyError,
): CopilotPolicyError {
  return classifyError(error, 'external.copilot_policy_blocked');
}

/**
 * A setup ended by Cancel, by leaving the page, or by a disconnect that ran
 * while it saved (its connection generation moved). Named `AbortError` so the IPC boundary passes it through as
 * a cancellation, as it does the aborted signal's own reason.
 */
export class CopilotSetupCancelledError extends Error {
  constructor() {
    super('Copilot setup was cancelled.');
    this.name = 'AbortError';
  }
}

/**
 * Recognize a policy refusal inside the SDK's error. The phrases are
 * copilot-recipient's, shared with the daemon (CAN-10638).
 */
export function describeCopilotServiceRefusal(
  error: unknown,
): CopilotPolicyError | undefined {
  return isCopilotPolicyRefusal(error) ? new CopilotPolicyError() : undefined;
}

/** The original failure, kept as `cause` for diagnostics; never shown. */
function withCause(error: Error, cause: unknown): Error {
  return cause === undefined ? error : Object.assign(error, { cause });
}
