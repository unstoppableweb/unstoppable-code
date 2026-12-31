import { resolveClientAppError } from '@canopy/desktop-instrumentation/client';
import { toAppError } from '@canopy/protocol/app-errors';
import { extractIpcErrorMessage } from './errors';

export async function withIpcErrorMessage<T>(
  run: () => Promise<T>,
): Promise<T> {
  try {
    return await run();
  } catch (error) {
    const appError = toAppError(resolveClientAppError(error));
    throw Object.assign(
      new Error(extractIpcErrorMessage(error)),
      appError?.recordedBy === undefined ? {} : { appError },
    );
  }
}
