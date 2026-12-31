import type { AppError } from '@canopy/protocol/app-errors';

export function microphoneFailureStage(
  failure: AppError | undefined,
): 'microphone' | 'media' {
  const name = failure?.detail.name;
  return name === 'NotAllowedError' || name === 'SecurityError'
    ? 'microphone'
    : 'media';
}

export function voiceModeFailureReason(failure: AppError | undefined): string {
  const message = failure?.detail.message ?? '';
  return /voice_call_[a-z_]+/u.exec(message)?.[0] ?? 'media_failed';
}
