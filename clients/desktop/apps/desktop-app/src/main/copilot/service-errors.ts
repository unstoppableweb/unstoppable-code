import { classifyError } from '@canopy/protocol/app-errors/classification';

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

// Each phrase has an observed source; add one only with the same evidence.
const POLICY_REFUSAL = [
  // The Copilot service's 403 body for a seat under a disabled Copilot CLI
  // policy, as the pinned runtime (Copilot CLI 1.0.89, 2026-10-14) folds it
  // into the models.list request error.
  /not authorized to use this copilot feature/i,
  // The CLI's own wording for the same condition ("Access denied by policy
  // settings"), per GitHub's Copilot CLI authentication troubleshooting page.
  /access denied by (?:copilot )?policy/i,
];

/**
 * Recognize a policy refusal inside the SDK's error. The runtime folds the
 * HTTP status and body into the message text, so the body phrases are the
 * only stable signal; a bare 403 is left alone because a seat that does not
 * exist answers the same way.
 */
export function describeCopilotServiceRefusal(
  error: unknown,
): CopilotPolicyError | undefined {
  return POLICY_REFUSAL.some((pattern) => pattern.test(messageOf(error)))
    ? new CopilotPolicyError()
    : undefined;
}

/**
 * A refusal the service answered with 403 that isn't a policy refusal: as
 * above, a seat that doesn't exist answers 403 (CAN-7884). Check
 * {@link describeCopilotServiceRefusal} first.
 */
export function isCopilotNoSeatRefusal(error: unknown): boolean {
  return /\b403\b/.test(messageOf(error));
}

/**
 * Network evidence in a failed request, as opposed to a runtime that closed
 * or exited, which is not the network (CAN-7884).
 */
export function isCopilotNetworkFailure(error: unknown): boolean {
  return /fetch failed|ECONN|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ENETUNREACH|socket hang up|network/i.test(
    messageOf(error),
  );
}

/** The original failure, kept as `cause` for diagnostics; never shown. */
function withCause(error: Error, cause: unknown): Error {
  return cause === undefined ? error : Object.assign(error, { cause });
}

function messageOf(error: unknown): string {
  return error instanceof Error
    ? error.message
    : typeof error === 'string'
      ? error
      : '';
}
