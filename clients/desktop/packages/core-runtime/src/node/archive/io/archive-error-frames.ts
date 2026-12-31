import { appErrorNativeFrames } from '@canopy/protocol/app-errors/native-frames';

const restoredFrames = new WeakMap<object, readonly string[]>();

export function isArchiveErrorFrame(value: unknown): value is string {
  return (
    typeof value === 'string' && /^\s+at /.test(value) && !/[\r\n]/.test(value)
  );
}

export function archiveErrorFrames(error: unknown): string[] {
  return appErrorNativeFrames(error).filter(isArchiveErrorFrame);
}

export function archiveErrorWithFrames(
  message: string,
  frames: readonly string[],
): Error {
  const error = new Error(message);
  const acceptedFrames = Object.freeze(frames.filter(isArchiveErrorFrame));
  restoredFrames.set(error, acceptedFrames);
  error.stack = [error.toString(), ...acceptedFrames].join('\n');
  return error;
}

export function restoredArchiveErrorFrames(
  error: unknown,
): readonly string[] | undefined {
  return typeof error === 'object' && error !== null
    ? restoredFrames.get(error)
    : undefined;
}
