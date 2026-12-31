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
  if (error instanceof WebCoreError)
    return error.payload.kind === 'invalid_argument'
      ? errorBody(400, error.payload.message)
      : errorBody(503, error.payload.message);
  log.error(`${what} request failed`, {
    errorName: error instanceof Error ? error.name : typeof error,
  });
  return errorBody(500, `${what} request failed`);
}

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
