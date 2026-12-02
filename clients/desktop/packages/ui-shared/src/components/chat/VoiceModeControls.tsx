import type { JSX } from 'react';
import { AudioWaveform } from '../AudioWaveform';
import { Button } from '../../primitives/Button';
import { LoadingSpinner } from '../../primitives/LoadingSpinner';
import { Tooltip } from '../../primitives/Tooltip';
import { MicIcon, StopFilledIcon, VoiceModeIcon } from '../../icons/AppIcons';
import { REPLAY_BLOCK_CLASS } from '../../lib/replay-privacy';
import { ComposerIconButton } from './ComposerIconButton';

/**
 * Where voice mode stands in its composer (CAN-8468), as the row shows it.
 * `preparing`: the speech models are downloading. `starting`: the engines
 * and the microphone are opening.
 */
export type VoiceModeRowPhase =
  | 'preparing'
  | 'starting'
  | 'listening'
  | 'thinking'
  | 'speaking'
  | 'muted';

export interface VoiceModeButtonProps {
  /** Voice mode runs in this composer now. */
  readonly active: boolean;
  /** Why voice mode last ended early here; shown as the button's tip. */
  readonly failure?: string | null;
  readonly disabled?: boolean;
  readonly onToggle: () => void;
}

/**
 * The voice mode button beside the dictation microphone (CAN-8468), pure
 * display: starts voice mode in this composer, or ends it.
 */
export function VoiceModeButton({
  active,
  failure = null,
  disabled = false,
  onToggle,
}: VoiceModeButtonProps): JSX.Element {
  const action = active ? 'End voice mode' : 'Voice mode';
  return (
    <Tooltip label={failure ?? action}>
      <ComposerIconButton
        tone={failure ? 'destructive' : 'strong'}
        active={active}
        capsule
        data-testid="voice-mode-button"
        data-state={active ? 'on' : 'off'}
        aria-label={action}
        aria-pressed={active}
        disabled={disabled}
        onClick={onToggle}
      >
        <VoiceModeIcon size="sm" />
      </ComposerIconButton>
    </Tooltip>
  );
}

export interface VoiceModeComposerRowProps {
  readonly phase: VoiceModeRowPhase;
  /** Download progress while `preparing`; null before the first. */
  readonly percent: number | null;
  /** What the person is saying now, before it becomes a turn. */
  readonly liveText: string;
  /** The microphone's level now, from 0 to 1; the meter polls it. */
  readonly readLevel: () => number;
  readonly onInterrupt: () => void;
  readonly onMutedChange: (muted: boolean) => void;
  readonly onStop: () => void;
}

/** What the composer says when the person isn't talking. */
function statusLine(phase: VoiceModeRowPhase, percent: number | null): string {
  switch (phase) {
    case 'preparing':
      return percent === null
        ? 'Getting voice ready…'
        : `Getting voice ready, ${percent}%`;
    case 'starting':
      return 'Starting voice mode…';
    case 'thinking':
      return 'Thinking…';
    case 'speaking':
      return 'Speaking…';
    case 'muted':
      return 'Muted';
    case 'listening':
      return 'Listening…';
  }
}

/**
 * The composer's row while voice mode runs in it (CAN-8468), pure display:
 * what the person is saying, live, in light italics (or where voice mode
 * stands), the microphone's level, mute, interrupt, and Stop in place of
 * Send.
 */
export function VoiceModeComposerRow({
  phase,
  percent,
  liveText,
  readLevel,
  onInterrupt,
  onMutedChange,
  onStop,
}: VoiceModeComposerRowProps): JSX.Element {
  const muted = phase === 'muted';
  // A muted microphone hears nothing, so no earlier words linger.
  const live = muted ? '' : liveText.trim();
  const ready = phase !== 'preparing' && phase !== 'starting';
  return (
    <div
      className="flex min-w-0 items-center gap-2 p-2"
      data-testid="voice-mode-row"
      data-phase={phase}
    >
      {ready ? null : <LoadingSpinner decorative />}
      <p
        aria-live="polite"
        data-testid="voice-mode-live-text"
        className={`min-w-0 flex-1 truncate pl-1 text-s italic fg-tertiary${
          live ? ` ${REPLAY_BLOCK_CLASS}` : ''
        }`}
      >
        {live || statusLine(phase, percent)}
      </p>
      {ready ? (
        <div className="w-16 shrink-0">
          <AudioWaveform
            readLevel={readLevel}
            paused={muted}
            dataTestId="voice-mode-level"
          />
        </div>
      ) : null}
      {phase === 'speaking' ? (
        <Button
          size="compact"
          variant="ghost"
          onClick={onInterrupt}
          data-testid="voice-mode-interrupt"
        >
          Stop talking
        </Button>
      ) : null}
      <Tooltip label={muted ? 'Unmute' : 'Mute'}>
        <ComposerIconButton
          tone={muted ? 'destructive' : 'default'}
          active={muted}
          capsule
          aria-label={muted ? 'Unmute' : 'Mute'}
          aria-pressed={muted}
          disabled={!ready}
          data-testid="voice-mode-mute"
          onClick={() => onMutedChange(!muted)}
        >
          <MicIcon size="sm" />
        </ComposerIconButton>
      </Tooltip>
      <Tooltip label="End voice mode" shortcut="Esc">
        <Button
          size="compact"
          variant="secondary"
          onClick={onStop}
          data-testid="voice-mode-stop"
        >
          <StopFilledIcon size="sm" aria-hidden />
          Stop
        </Button>
      </Tooltip>
    </div>
  );
}
