import { AppErrorSchema, toAppError } from '@canopy/protocol/app-errors';

export function isHostRecordedFailure(error: unknown): boolean {
  if (typeof error === 'object' && error !== null) {
    const carried = AppErrorSchema.safeParse(Reflect.get(error, 'appError'));
    if (carried.success && carried.data.recordedBy !== undefined) return true;
  }
  return toAppError(error)?.recordedBy !== undefined;
}
