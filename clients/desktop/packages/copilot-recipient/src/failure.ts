import {
  CopilotSdkErrorTypeSchema,
  type CopilotRecipientRefusal,
  type CopilotSdkErrorType,
} from '@canopy/protocol/copilot-recipient';

export type CopilotFailureReason = Extract<
  CopilotRecipientRefusal,
  | 'provider_error'
  | 'limit'
  | 'auth'
  | 'start_timeout'
  | 'exited_during_startup'
  | 'version_mismatch'
  | 'not_installed'
  | 'refresh_failed'
>;

/**
 * A Copilot failure with a closed cause. The message stays local, for the
 * same callers and copy as before; only `reason` and `errorType` may cross
 * the recipient wire (CAN-7117).
 */
export class CopilotRecipientFailure extends Error {
  constructor(
    message: string,
    readonly reason: CopilotFailureReason,
    readonly errorType?: CopilotSdkErrorType,
  ) {
    super(message);
  }
}

/** An SDK `session.error` type when it is allowlisted, else `other`. */
export function copilotSdkErrorType(value: unknown): CopilotSdkErrorType {
  const parsed = CopilotSdkErrorTypeSchema.safeParse(value);
  return parsed.success ? parsed.data : 'other';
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
 * An organization or enterprise policy refusal inside the SDK's error. The
 * runtime folds the HTTP status and body into the message text, so the body
 * phrases are the only stable signal; a bare 403 is left alone because a
 * seat that does not exist answers the same way. The one copy of this policy
 * for Electron main and the daemon (CAN-10638).
 */
export function isCopilotPolicyRefusal(error: unknown): boolean {
  return POLICY_REFUSAL.some((pattern) => pattern.test(messageOf(error)));
}

/**
 * A refusal the service answered with 403 that isn't a policy refusal: as
 * above, a seat that doesn't exist answers 403 (CAN-7884). Check
 * {@link isCopilotPolicyRefusal} first.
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

function messageOf(error: unknown): string {
  return error instanceof Error
    ? error.message
    : typeof error === 'string'
      ? error
      : '';
}
