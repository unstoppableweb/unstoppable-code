import type { JSX } from 'react';
import { VoiceErrorModal } from './VoiceErrorModal';
import type { VoiceErrorGuidance } from '../../lib/voice/voice-error';

interface VoiceDictationErrorModalProps {
  guidance: VoiceErrorGuidance | null;
  onDismiss: () => void;
}

export function VoiceDictationErrorModal({
  guidance,
  onDismiss,
}: VoiceDictationErrorModalProps): JSX.Element | null {
  if (!guidance) {
    return null;
  }
  const settingsUrl = guidance.settingsUrl;
  return (
    <VoiceErrorModal
      guidance={guidance}
      onClose={onDismiss}
      onOpenSettings={
        settingsUrl
          ? (): void => {
              void window.api.voice.openSettings({ url: settingsUrl });
              onDismiss();
            }
          : undefined
      }
    />
  );
}
