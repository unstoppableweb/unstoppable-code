import {
  isBillingRequestId,
  isModelLibraryUnlockSource,
  type ModelLibraryUnlockSource,
} from '@canopy/protocol';
import { BillingServiceError } from './billing-errors';
export function topUpRequestOptions(body: unknown): {
  idempotencyKey?: string;
  unlockSource?: ModelLibraryUnlockSource;
  interactive: boolean;
} {
  if (typeof body !== 'object' || body === null)
    throw new BillingServiceError(400, 'Invalid top-up request');
  const result: {
    idempotencyKey?: string;
    unlockSource?: ModelLibraryUnlockSource;
    interactive: boolean;
  } = { interactive: false };
  if ('requestId' in body && body.requestId !== undefined) {
    if (!isBillingRequestId(body.requestId))
      throw new BillingServiceError(400, 'Invalid payment request identifier');
    result.idempotencyKey = body.requestId;
    result.interactive = true;
  }
  if ('source' in body && body.source !== undefined) {
    if (!isModelLibraryUnlockSource(body.source))
      throw new BillingServiceError(400, 'Invalid unlock source');
    result.unlockSource = body.source;
  }
  return result;
}
