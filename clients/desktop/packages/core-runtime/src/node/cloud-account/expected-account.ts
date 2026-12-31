import type { CanopyOperationCode } from '@canopy/protocol/canopy-core';
import { CanopyOperationError } from '../../runtime/errors';
import type { CanopyHandlerContext } from '../../runtime/types';

/*
 * CAN-9911: account binding between a client and the daemon's own cloud
 * credential. Electron main sends the account it is signed in as in the
 * host-reserved `_meta.expectedCloudAccountId`; a daemon handler that calls
 * the cloud with its provisioned credential checks it here, before any cloud
 * call, so an account switch or a stale provisioning never runs a read or a
 * write under another account or labels one account's results as another's.
 *
 * A call without the member (CLI, older desktop) is not bound and passes.
 */

/**
 * Refuses with `failed_precondition` / `code` unless the request's expected
 * cloud account, when present, is `actualAccountId`. Call it after reading the
 * credential the handler will send and before any cloud effect.
 */
export function assertExpectedCloudAccount(
  metadata: CanopyHandlerContext['metadata'] | undefined,
  actualAccountId: string | null | undefined,
  code: CanopyOperationCode,
): void {
  const expected = metadata?.expectedCloudAccountId?.trim();
  if (expected === undefined) return;
  // Both sides trimmed: whitespace drift must not silently decline every call.
  if (expected !== '' && actualAccountId?.trim() === expected) return;
  throw new CanopyOperationError({
    kind: 'failed_precondition',
    code,
    message:
      "The background service's cloud account is not the signed-in account.",
    retry: { kind: 'never' },
  });
}
