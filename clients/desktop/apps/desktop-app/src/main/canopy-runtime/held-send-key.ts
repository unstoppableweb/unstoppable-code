import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import { z } from 'zod';

export function refusalReason(error: unknown): string | undefined {
  if (!(error instanceof CanopyOperationError)) return undefined;
  return z.object({ reason: z.string() }).safeParse(error.payload.details).data
    ?.reason;
}

export const isKeyHeld = (error: unknown): boolean =>
  error instanceof CanopyOperationError &&
  error.payload.kind === 'conflict' &&
  error.payload.code === undefined &&
  refusalReason(error) === undefined;
