import type { JSX } from 'react';
import type { VoiceSessionState } from '../../lib/voice/voice-types';
import { LoadingSpinner } from './loading/spinners/LoadingSpinner';
import { Tooltip } from '@canopy/ui-shared';
import { MicIcon } from '@canopy/ui-shared/icons/AppIcons';
import {
  ComposerIconButton,
  type ComposerIconButtonTone,
} from './ComposerIconButton';

interface VoiceInputButtonProps {
  state: VoiceSessionState;
  error: string | null;
  onStart: () => void;
  onStop: () => void;
  disabled?: boolean;
  shortcut?: string;
  preparing?: boolean;
}

const PREPARING_LABEL = 'Downloading the speech model…';

export function VoiceInputButton({
  state,
  error,
  onStart,
  onStop,
  disabled = false,
  shortcut,
  preparing = false,
}: VoiceInputButtonProps): JSX.Element {
  const isActive = state === 'listening' || state === 'connecting';

  const handleClick = (): void => {
    if (disabled || preparing) {
      return;
    }
    if (isActive) {
      onStop();
    } else {
      onStart();
    }
  };

  const title = disabled
    ? 'Voice dictation is unavailable in terminal mode'
    : preparing
      ? PREPARING_LABEL
      : state === 'error' && error
        ? error
        : state === 'listening'
          ? 'Stop dictation'
          : state === 'connecting'
            ? 'Starting microphone…'
            : 'Start voice dictation';

  const idle =
    !disabled &&
    !preparing &&
    (state === 'idle' || (state === 'error' && !error));
  const tooltipLabel = idle ? 'Dictate' : title;
  const tooltipShortcut = idle ? shortcut : undefined;

  const tone: ComposerIconButtonTone = preparing
    ? 'pending'
    : state === 'listening' || state === 'error'
      ? 'destructive'
      : state === 'connecting'
        ? 'pending'
        : 'strong';

  return (
    <Tooltip
      label={tooltipLabel}
      {...(tooltipShortcut ? { shortcut: tooltipShortcut } : {})}
    >
      <ComposerIconButton
        tone={tone}
        active={state === 'listening'}
        data-testid="voice-input-button"
        data-state={preparing ? 'preparing' : state}
        onClick={handleClick}
        disabled={disabled}
        aria-label={title}
        aria-pressed={state === 'listening'}
        {...(preparing ? { 'aria-busy': true } : {})}
      >
        {preparing || state === 'connecting' ? (
          <LoadingSpinner />
        ) : (
          <MicIcon size="sm" />
        )}
      </ComposerIconButton>
    </Tooltip>
  );
}
