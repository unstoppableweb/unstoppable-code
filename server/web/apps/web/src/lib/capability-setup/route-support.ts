// ---------------------------------------------------------------------------
// What the capability setup compatibility routes share (CAN-6237, CAN-6239):
// the settings error contract for the service's refusals, and the web core
// operations' keyed write, so a browser save and a desktop save of the same
// setup replay and conflict alike. The browser does not reach the web core
// connection from Settings yet (CAN-4094).
// ---------------------------------------------------------------------------

import 'server-only';
import type { z, ZodType } from 'zod';
import {
  CAPABILITY_SETUP_INVALID_ITEM_CODE,
  CAPABILITY_SETUP_REVISION_CONFLICT_CODE,
} from '@canopy/protocol/settings/operations-organization';
import { WebCoreError } from '@/lib/web-core/operations';
import { withTransactionalIdempotency } from '@/lib/web-core/idempotency';
import { loggerFor } from '@/lib/logger';
import type { Prisma } from '../../../generated/client';
import { createPrismaCapabilitySetupStore } from './prisma-store';
import { CapabilitySetupError, type CapabilitySetupStore } from './service';

const log = loggerFor('capability-setup/routes');

export const NO_STORE = { 'cache-control': 'private, no-store' };

export function errorBody(
  status: number,
  error: string,
  code?: string,
): Response {
  return Response.json(code === undefined ? { error } : { error, code }, {
    status,
    headers: NO_STORE,
  });
}

/** The settings error a failed read or save answers with. */
export function capabilitySetupRefusal(error: unknown, what: string): Response {
  if (error instanceof CapabilitySetupError)
    switch (error.code) {
      case 'notFound':
        return errorBody(404, error.message);
      case 'permissionDenied':
        return errorBody(403, error.message);
      case 'invalidItem':
        return errorBody(
          400,
          error.message,
          CAPABILITY_SETUP_INVALID_ITEM_CODE,
        );
      case 'revisionConflict':
        return errorBody(
          409,
          error.message,
          CAPABILITY_SETUP_REVISION_CONFLICT_CODE,
        );
    }
  // The keyed store's refusals: a key reused with other params, or an
  // outcome it could not store (the same key may run again).
  if (error instanceof WebCoreError)
    return error.payload.kind === 'invalid_argument'
      ? errorBody(400, error.payload.message)
      : errorBody(503, error.payload.message);
  log.error(`${what} request failed`, {
    errorName: error instanceof Error ? error.name : typeof error,
  });
  return errorBody(500, `${what} request failed`);
}

/**
 * A save under its web core operation's keyed write: the setup, its revision
 * and the outcome `key` replays commit in one transaction, keyed by the
 * caller's principal and `operation.name`, as the operation keys them.
 */
export function keyedCapabilitySetupWrite<Result extends ZodType>(
  principalId: string,
  operation: { readonly name: string; readonly result: Result },
  key: string,
  params: unknown,
  write: (store: CapabilitySetupStore) => Promise<z.output<Result>>,
): Promise<z.output<Result>> {
  return withTransactionalIdempotency(
    { principalId },
    operation,
    key,
    params,
    (tx: Prisma.TransactionClient) =>
      write(createPrismaCapabilitySetupStore(tx)),
  );
}
