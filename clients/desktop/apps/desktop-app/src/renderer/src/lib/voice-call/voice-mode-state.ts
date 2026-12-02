import type { AppError } from '@canopy/protocol/app-errors';

/**
 * Why opening or reading the microphone failed, from the classified error: a
 * refused permission is `microphone` (the call ends as denied); a missing or
 * busy device and anything else is `media`.
 */
export function microphoneFailureStage(
  failure: AppError | undefined,
): 'microphone' | 'media' {
  const name = failure?.detail.name;
  return name === 'NotAllowedError' || name === 'SecurityError'
    ? 'microphone'
    : 'media';
}

/** The refusal code in a failed voice mode request, as the control shows it. */
export function voiceModeFailureReason(failure: AppError | undefined): string {
  const message = failure?.detail.message ?? '';
  return /voice_call_[a-z_]+/u.exec(message)?.[0] ?? 'media_failed';
}
