import type { VoiceIsSupportedResponse } from '@canopy/desktop-shared/types';

export type VoiceSessionState = 'idle' | 'connecting' | 'listening' | 'error';

export interface VoiceTranscript {
  text: string;
  isFinal: boolean;
}

export interface VoiceProviderHandlers {
  onInterim: (text: string) => void;
  onFinal: (text: string) => void;
  onStopped: () => void;
  onError: (message: string) => void;
  onLevel?: (level: number) => void;
  onSpeechModelMissing?: () => void;
}

export interface VoiceTranscriptionProvider {
  readonly name: string;
  isSupported(): Promise<boolean>;
  start(handlers: VoiceProviderHandlers): Promise<void>;
  stop(): Promise<void>;
  cancel(): Promise<void>;
}

export class VoiceUnsupportedError extends Error {
  readonly code?: VoiceIsSupportedResponse['code'];

  constructor(
    message = 'Voice input is not supported',
    code?: VoiceIsSupportedResponse['code'],
  ) {
    super(message);
    this.name = 'VoiceUnsupportedError';
    if (code !== undefined) this.code = code;
  }
}

export class VoicePermissionError extends Error {
  constructor(message = 'Microphone permission denied') {
    super(message);
    this.name = 'VoicePermissionError';
  }
}

export type VoiceMicrophoneFailureReason =
  | 'denied'
  | 'restricted'
  | 'not-determined'
  | 'no-input-device'
  | 'device-unavailable'
  | 'unavailable';

export class VoiceMicrophoneError extends VoicePermissionError {
  readonly reason: VoiceMicrophoneFailureReason;

  constructor(reason: VoiceMicrophoneFailureReason, message?: string) {
    super(message ?? `Microphone unavailable (${reason})`);
    this.name = 'VoiceMicrophoneError';
    this.reason = reason;
  }
}
