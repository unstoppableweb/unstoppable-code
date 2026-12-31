import { randomUUID } from 'node:crypto';

import { safeErrorMeta } from '@canopy/backend-logging';
import { unstable_rethrow } from 'next/navigation';

import { loggerFor } from '@/lib/logger';

import { runWithRequestLog } from './request-context';

export interface ServerActionLogOptions {
  isExpected?: (error: unknown) => boolean;
}

export async function withServerActionLog<T>(
  scope: string,
  fn: () => Promise<T>,
  options: ServerActionLogOptions = {},
): Promise<T> {
  const requestId = randomUUID();
  const log = loggerFor(scope).child({ requestId });
  try {
    return await runWithRequestLog({ log, requestId }, fn);
  } catch (error) {
    unstable_rethrow(error);
    if (options.isExpected?.(error) !== true) {
      log.error('server_action.failed', safeErrorMeta(error));
    }
    throw error;
  }
}
