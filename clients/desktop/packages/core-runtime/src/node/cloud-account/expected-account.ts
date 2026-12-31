import type { CanopyOperationCode } from '@canopy/protocol/canopy-core';
import { CanopyOperationError } from '../../runtime/errors';
import type { CanopyHandlerContext } from '../../runtime/types';

export function assertExpectedCloudAccount(
  metadata: CanopyHandlerContext['metadata'] | undefined,
  actualAccountId: string | null | undefined,
  code: CanopyOperationCode,
): void {
  const expected = metadata?.expectedCloudAccountId?.trim();
  if (expected === undefined) return;
  if (expected !== '' && actualAccountId?.trim() === expected) return;
  throw new CanopyOperationError({
    kind: 'failed_precondition',
    code,
    message:
      "The background service's cloud account is not the signed-in account.",
    retry: { kind: 'never' },
  });
}
