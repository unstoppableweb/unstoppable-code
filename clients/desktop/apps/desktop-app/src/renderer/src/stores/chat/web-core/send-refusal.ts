import type { CanopyErrorPayload } from '@canopy/protocol/canopy-core';
import { CoreCoworkRequestError } from '@canopy/app-state/core-cowork';

const REFUSAL_KINDS: ReadonlySet<CanopyErrorPayload['kind']> = new Set([
  'invalid_argument',
  'unauthenticated',
  'permission_denied',
  'not_found',
  'already_exists',
  'conflict',
  'failed_precondition',
  'capability_unavailable',
  'resource_exhausted',
]);

export class WebCoreSendRefusedError extends CoreCoworkRequestError {}

export class WebCoreSendUnknownError extends CoreCoworkRequestError {}

export const WEB_CORE_SEND_UNKNOWN_NOTICE =
  "Your message may have sent. It'll show here if it did.";

export { isUnknownKeyedWriteOutcome } from '@canopy/app-state/core-cowork';

export function isAccountChangedRefusal(error: unknown): boolean {
  return (
    error instanceof CoreCoworkRequestError &&
    error.payload.code === 'core.chat.message.accountChanged'
  );
}

export function sendFailure(
  payload: CanopyErrorPayload,
): CoreCoworkRequestError {
  return REFUSAL_KINDS.has(payload.kind)
    ? new WebCoreSendRefusedError(payload)
    : new CoreCoworkRequestError(payload);
}
