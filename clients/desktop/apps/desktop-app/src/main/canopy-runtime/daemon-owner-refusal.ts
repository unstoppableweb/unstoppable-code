import { CanopyClientError } from '@canopy/core-client';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';

const stillRunning = new WeakSet<object>();
const claimsNotOffered = new WeakSet<object>();
const otherAppCopies = new WeakSet<object>();

export const OWNER_STILL_RUNNING_MESSAGE =
  'Another app window still owns the background service. Quit it, then try again.';

export function ownerStillRunningError(): CanopyClientError {
  const error = new CanopyClientError({
    kind: 'failed_precondition',
    message: OWNER_STILL_RUNNING_MESSAGE,
    retry: { kind: 'never' },
  });
  stillRunning.add(error);
  return error;
}

export function isOwnerStillRunning(error: unknown): boolean {
  return typeof error === 'object' && error !== null && stillRunning.has(error);
}

export function otherAppCopyRunsWorkflows(
  pid: number | null,
): CanopyOperationError {
  const copy =
    pid === null
      ? 'Another copy of the app'
      : `Another copy of the app (process ${pid})`;
  const error = new CanopyOperationError({
    kind: 'failed_precondition',
    message: `${copy} is open and runs the workflows, so this one can't run here. Quit that copy, then try again.`,
    retry: { kind: 'never' },
  });
  otherAppCopies.add(error);
  return error;
}

export function isOtherAppCopyRefusal(error: unknown): boolean {
  return (
    typeof error === 'object' && error !== null && otherAppCopies.has(error)
  );
}

export function markOwnerClaimNotOffered(error: CanopyClientError): void {
  claimsNotOffered.add(error);
}

export function isOwnerClaimNotOffered(error: unknown): boolean {
  return (
    typeof error === 'object' && error !== null && claimsNotOffered.has(error)
  );
}
