import {
  startClientOperation,
  succeedClientOperation,
} from '@canopy/desktop-instrumentation/client';
import type { ChatMessageSendSurface } from '../chatMessageSendTelemetry';
import {
  VoiceMicrophoneError,
  VoicePermissionError,
  VoiceUnsupportedError,
} from './voice-types';

const OPERATION_NAME = 'canopy.dictation_session';

export type DictationSurface = Exclude<ChatMessageSendSurface, 'home'>;

export type DictationOutcome = 'sent' | 'inserted' | 'discarded' | 'failed';

export type DictationFailureReason =
  | 'permission_denied'
  | 'microphone_unavailable'
  | 'unsupported'
  | 'start_failed'
  | 'helper_error'
  | 'stop_failed'
  | 'insert_failed'
  | 'unknown';

export type DictationSessionEnd =
  | { outcome: Exclude<DictationOutcome, 'failed'> }
  | { outcome: 'failed'; failureReason: DictationFailureReason };

export interface DictationSessionTelemetry {
  end: (result: DictationSessionEnd) => void;
}

export function dictationFailureReasonForStartError(
  error: unknown,
): DictationFailureReason {
  if (error instanceof VoiceMicrophoneError) {
    switch (error.reason) {
      case 'denied':
      case 'restricted':
      case 'not-determined':
        return 'permission_denied';
      case 'no-input-device':
      case 'device-unavailable':
        return 'microphone_unavailable';
      case 'unavailable':
        return 'unknown';
    }
  }
  if (error instanceof VoicePermissionError) return 'unknown';
  if (error instanceof VoiceUnsupportedError) return 'unsupported';
  return 'start_failed';
}

let nextSessionKey = 0;

export function beginDictationSession(
  surface: DictationSurface,
): DictationSessionTelemetry {
  const operationKey = `dictation-session-${(nextSessionKey += 1)}`;
  let ended = false;
  startClientOperation(OPERATION_NAME, { operationKey });
  return {
    end: (result): void => {
      if (ended) return;
      ended = true;
      const context = {
        outcome: result.outcome,
        ...(result.outcome === 'failed'
          ? { failure_reason: result.failureReason }
          : {}),
        chat_surface: surface,
      };
      succeedClientOperation(OPERATION_NAME, { operationKey, context });
    },
  };
}
