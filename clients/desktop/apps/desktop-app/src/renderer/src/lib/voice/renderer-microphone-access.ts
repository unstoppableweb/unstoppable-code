import {
  VoiceMicrophoneError,
  VoicePermissionError,
  type VoiceMicrophoneFailureReason,
} from './voice-types';

const MICROPHONE_CONSTRAINTS: MediaStreamConstraints = {
  audio: {
    channelCount: 1,
    echoCancellation: true,
    noiseSuppression: true,
    sampleRate: 48000,
  },
  video: false,
};

function reasonForGetUserMediaError(
  error: unknown,
): VoiceMicrophoneFailureReason | null {
  const name = error instanceof Error ? error.name : '';
  switch (name) {
    case 'NotAllowedError':
    case 'SecurityError':
      return 'denied';
    case 'NotFoundError':
    case 'OverconstrainedError':
      return 'no-input-device';
    case 'NotReadableError':
    case 'AbortError':
      return 'device-unavailable';
    default:
      return null;
  }
}

export async function openRendererMicrophoneStream(): Promise<MediaStream> {
  if (typeof navigator.mediaDevices?.getUserMedia !== 'function') {
    throw new VoicePermissionError('microphone unavailable');
  }

  try {
    return await navigator.mediaDevices.getUserMedia(MICROPHONE_CONSTRAINTS);
  } catch (error) {
    const message =
      error instanceof Error ? error.message : 'microphone unavailable';
    const reason = reasonForGetUserMediaError(error);
    if (reason) {
      throw new VoiceMicrophoneError(reason, message);
    }
    throw new VoicePermissionError(message);
  }
}
