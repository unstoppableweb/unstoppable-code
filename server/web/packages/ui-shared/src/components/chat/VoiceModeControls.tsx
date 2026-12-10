import { useLayoutEffect, useRef, useState, type JSX } from 'react';
import { AudioWaveform } from '../AudioWaveform';
import { Button, ControlButton } from '../../primitives/Button';
import { LoadingSpinner } from '../../primitives/LoadingSpinner';
import { Tooltip } from '../../primitives/Tooltip';
import {
  CheckIcon,
  CloseLargeIcon,
  MicIcon,
  MicOffIcon,
  VoiceModeIcon,
} from '../../icons/AppIcons';
import { REPLAY_BLOCK_CLASS } from '../../lib/replay-privacy';
import { ComposerIconButton } from './ComposerIconButton';
import type { ComposerSendButtonTapTarget } from '../../primitives/control-button-shared';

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
  /**
   * The composer's primary action while the draft is empty: it takes Send's
   * place and Send's solid look, so the last slot never moves or changes
   * weight as the person types. A failure keeps its own tone so it still
   * reads.
   */
  readonly primary?: boolean;
  /** Send's tap target, for the primary look. */
  readonly tapTarget?: ComposerSendButtonTapTarget;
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
  primary = false,
  tapTarget = 'compact',
  onToggle,
}: VoiceModeButtonProps): JSX.Element {
  const action = active ? 'End voice mode' : 'Voice mode';
  if (primary && !active && !failure) {
    return (
      <Tooltip label={action}>
        <ControlButton
          type="button"
          presentation="composer-send"
          appearance={{ tapTarget }}
          data-testid="voice-mode-button"
          data-state="off"
          data-emphasis="primary"
          aria-label={action}
          aria-pressed={false}
          disabled={disabled}
          onClick={onToggle}
        >
          <VoiceModeIcon size="sm" />
        </ControlButton>
      </Tooltip>
    );
  }
  return (
    <Tooltip label={failure ?? action}>
      <ComposerIconButton
        tone={failure ? 'destructive' : 'strong'}
        active={active}
        capsule
        data-testid="voice-mode-button"
        data-state={active ? 'on' : 'off'}
        aria-label={action}
        {...(failure ? { 'aria-description': failure } : {})}
        aria-pressed={active}
        disabled={disabled}
        onClick={onToggle}
      >
        <VoiceModeIcon size="sm" />
      </ComposerIconButton>
    </Tooltip>
  );
}

/** Whether the element's text sits on one line, rechecked as it resizes. */
function useFitsOneLine(): {
  readonly ref: (node: HTMLParagraphElement | null) => void;
  readonly fits: boolean;
} {
  const [node, setNode] = useState<HTMLParagraphElement | null>(null);
  const [fits, setFits] = useState(true);
  const lastFits = useRef(true);
  useLayoutEffect(() => {
    if (!node || typeof ResizeObserver === 'undefined') return undefined;
    const check = (): void => {
      const style = getComputedStyle(node);
      const lineHeight = Number.parseFloat(style.lineHeight);
      const padding =
        (Number.parseFloat(style.paddingTop) || 0) +
        (Number.parseFloat(style.paddingBottom) || 0);
      const next =
        !Number.isFinite(lineHeight) ||
        node.clientHeight - padding <= lineHeight * 1.5;
      if (next === lastFits.current) return;
      lastFits.current = next;
      setFits(next);
    };
    check();
    const observer = new ResizeObserver(check);
    observer.observe(node);
    return (): void => observer.disconnect();
  }, [node]);
  return { ref: setNode, fits };
}

export interface VoiceModeComposerRowProps {
  readonly phase: VoiceModeRowPhase;
  /** Download progress while `preparing`; null before the first. */
  readonly percent: number | null;
  /** What the person is saying now, before it becomes a turn. */
  readonly liveText: string;
  /** The microphone's level now, from 0 to 1; the meter polls it. */
  readonly readLevel: () => number;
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
      return 'Connecting…';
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
 * what the person is saying, live, in light italics as dictation shows
 * words not yet kept (or where voice mode stands, in plain quiet text), the
 * microphone's level, mute, and End in place of Send. There is no button
 * to stop a reply: talking over the agent stops it. The words
 * wrap as they grow, keeping the newest in view, and the controls stay on
 * the bottom line at the row's end. The level meter alone shows that the
 * person is heard.
 */
export function VoiceModeComposerRow({
  phase,
  percent,
  liveText,
  readLevel,
  onMutedChange,
  onStop,
}: VoiceModeComposerRowProps): JSX.Element {
  const muted = phase === 'muted';
  // A muted microphone hears nothing, so no earlier words linger.
  const live = muted ? '' : liveText.trim();
  const ready = phase !== 'preparing' && phase !== 'starting';
  const oneLine = useFitsOneLine();
  return (
    <div
      className="relative flex w-full min-w-0 items-end gap-2 p-2"
      data-testid="voice-mode-row"
      data-phase={phase}
      // The composer box stays a pill while this is set (see
      // CHAT_COMPOSER_SHELL_CLASS) and opens up once the words wrap.
      data-voice-one-line={oneLine.fits ? '' : undefined}
    >
      {/* Only a download takes long enough to need a spinner; connecting
          is a moment, and its words say enough. */}
      {phase === 'preparing' ? (
        <span className="flex h-8 shrink-0 items-center pl-2">
          <LoadingSpinner decorative />
        </span>
      ) : null}
      {/* Long speech wraps up to a few lines; past that the oldest words
          scroll off the top so the newest stay in view. */}
      <div className="flex max-h-32 min-w-0 flex-1 flex-col justify-end overflow-hidden">
        <p
          ref={oneLine.ref}
          aria-live="polite"
          data-testid="voice-mode-live-text"
          className={`whitespace-pre-wrap break-words px-1 py-1.5 text-s text-pretty ${
            live ? `italic fg-secondary ${REPLAY_BLOCK_CLASS}` : 'fg-tertiary'
          }`}
        >
          {live || statusLine(phase, percent)}
        </p>
      </div>
      {ready ? (
        <div className="w-16 shrink-0">
          <AudioWaveform
            readLevel={readLevel}
            paused={muted}
            dataTestId="voice-mode-level"
          />
        </div>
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
          {muted ? <MicOffIcon size="sm" /> : <MicIcon size="sm" />}
        </ComposerIconButton>
      </Tooltip>
      {/* "End", not "Stop": it ends voice mode. The label is visible, so
          the key rides in the button instead of a tooltip. It takes the
          composer's 32px control height, so every control on the row
          shares one center line. */}
      <Button
        size="md"
        variant="secondary"
        shortcut="Esc"
        aria-label="End voice mode"
        onClick={onStop}
        data-testid="voice-mode-stop"
      >
        End
      </Button>
    </div>
  );
}

/**
 * Where a dictation take stands in its composer, as the row shows it.
 * `preparing`: the speech model is downloading. `starting`: the engine and
 * the microphone are opening. `finishing`: the take was kept and its last
 * words are on their way.
 */
export type DictationRowPhase =
  | 'preparing'
  | 'starting'
  | 'listening'
  | 'finishing';

export interface DictationComposerRowProps {
  readonly phase: DictationRowPhase;
  /** Download progress while `preparing`; null before the first. */
  readonly percent: number | null;
  /** The microphone's level now, from 0 to 1; the meter polls it. */
  readonly readLevel: () => number;
  /**
   * The composer is on one line: the controls take the trailing slot beside
   * the text instead of a row of their own under it.
   */
  readonly inline: boolean;
  /** Throws the take away (or stops the download it waits for). */
  readonly onCancel: () => void;
  /** Ends the take and puts its words in the draft at the caret. */
  readonly onAccept: () => void;
}

/**
 * The composer's controls while dictating, pure display. The take's words
 * show in the text itself, at the caret (see the editor's pending text), so
 * the box keeps its size: these controls take the place of the toolbar, or
 * of the trailing controls on the one-line composer. While listening, the
 * microphone's level shows; before that, where the take stands. Discard throws the words away and the check keeps them.
 */
export function DictationComposerRow({
  phase,
  percent,
  readLevel,
  inline,
  onCancel,
  onAccept,
}: DictationComposerRowProps): JSX.Element {
  const listening = phase === 'listening';
  return (
    <div
      className={
        inline
          ? 'order-4 flex shrink-0 items-center gap-2'
          : 'flex w-full min-w-0 items-center justify-end gap-2 p-2'
      }
      data-testid="voice-recording-row"
      data-phase={phase}
    >
      {/* One live region through every phase, so a screen reader hears
          each change; while listening, the meter says it on screen. */}
      <span
        aria-live="polite"
        data-testid="voice-recording-status"
        className={
          listening
            ? 'sr-only'
            : 'flex h-8 min-w-0 items-center gap-2 truncate text-s fg-tertiary'
        }
      >
        {phase === 'preparing' || phase === 'finishing' ? (
          <LoadingSpinner decorative />
        ) : null}
        {phase === 'finishing' ? (
          'Finishing…'
        ) : phase === 'preparing' && percent !== null ? (
          <>
            {/* Announced once, not at every percent. */}
            Getting voice ready
            <span aria-hidden="true">, {percent}%</span>
          </>
        ) : (
          statusLine(phase, percent)
        )}
      </span>
      {listening ? (
        <div className="w-16 shrink-0">
          <AudioWaveform
            readLevel={readLevel}
            dataTestId="voice-recording-waveform"
          />
        </div>
      ) : null}
      <Tooltip label="Discard" shortcut="Esc" delay="long">
        <ComposerIconButton
          capsule
          aria-label="Discard"
          data-testid="voice-recording-cancel"
          onClick={onCancel}
        >
          <CloseLargeIcon size="sm" />
        </ComposerIconButton>
      </Tooltip>
      <Tooltip label="Keep" delay="long">
        <ComposerIconButton
          capsule
          aria-label="Keep"
          data-testid="voice-recording-accept"
          disabled={phase === 'preparing' || phase === 'finishing'}
          onClick={onAccept}
        >
          <CheckIcon size="sm" />
        </ComposerIconButton>
      </Tooltip>
    </div>
  );
}
