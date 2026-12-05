import { useEffect, useRef, type JSX } from 'react';
import { AudioWaveform } from '../AudioWaveform';
import { Button } from '../../primitives/Button';
import { LoadingSpinner } from '../../primitives/LoadingSpinner';
import { Tooltip } from '../../primitives/Tooltip';
import {
  CheckIcon,
  CloseLargeIcon,
  MicIcon,
  StopFilledIcon,
  VoiceModeIcon,
} from '../../icons/AppIcons';
import { useReducedMotion } from '../../lib/reduced-motion';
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

/** The glow's soft shapes: where each sits, its width, and how it drifts. */
const GLOW_BLOBS = [
  { left: '8%', width: '46%', drift: 36, period: 7_000, phase: 0 },
  { left: '32%', width: '40%', drift: 48, period: 9_000, phase: 2.1 },
  { left: '54%', width: '38%', drift: 32, period: 8_000, phase: 4.2 },
] as const;
/** Opacity at rest and at full voice. */
const GLOW_REST = 0.12;
const GLOW_PEAK = 0.5;

/**
 * A soft accent glow rising from behind the composer's top edge while voice
 * mode runs (CAN-8468): its shapes drift slowly and swell with the
 * microphone's level, so the person sees they're heard. Only `transform`
 * and `opacity` change, written straight to the shapes each frame, so it
 * never re-renders or re-lays out the row. While muted, or under reduced
 * motion, it rests, still and faint, and no frame loop runs.
 */
function VoiceModeGlow({
  readLevel,
  paused,
}: {
  readonly readLevel: () => number;
  readonly paused: boolean;
}): JSX.Element {
  const blobs = useRef<(HTMLSpanElement | null)[]>([]);
  const reducedMotion = useReducedMotion();
  useEffect(() => {
    if (paused || reducedMotion) {
      for (const node of blobs.current) {
        if (!node) continue;
        node.style.opacity = String(GLOW_REST);
        node.style.transform = '';
      }
      return undefined;
    }
    let level = 0;
    let frame = 0;
    const draw = (now: number): void => {
      const heard = Math.min(1, Math.max(0, readLevel()));
      // Rise quickly with the voice and settle slowly, as a meter does.
      level += (heard - level) * (heard > level ? 0.3 : 0.05);
      GLOW_BLOBS.forEach((blob, index) => {
        const node = blobs.current[index];
        if (!node) return;
        const angle = (now / blob.period) * Math.PI * 2 + blob.phase;
        // Each shape answers the voice a little differently, so the glow
        // shifts in intensity across its width instead of pulsing as one.
        const share = level * (0.7 + 0.3 * Math.sin(angle * 1.7));
        node.style.opacity = String(
          GLOW_REST + (GLOW_PEAK - GLOW_REST) * share,
        );
        node.style.transform = `translate3d(${Math.sin(angle) * blob.drift}px, ${(1 - share) * 12}px, 0) scale(${0.9 + share * 0.35})`;
      });
      frame = window.requestAnimationFrame(draw);
    };
    frame = window.requestAnimationFrame(draw);
    return (): void => window.cancelAnimationFrame(frame);
  }, [readLevel, paused, reducedMotion]);
  return (
    <div
      aria-hidden
      data-testid="voice-mode-glow"
      // Clipped at the composer's top edge, so it reads as light from
      // behind the box and never washes over the row's own controls.
      className="pointer-events-none absolute inset-x-6 bottom-full h-28 overflow-hidden"
    >
      {GLOW_BLOBS.map((blob, index) => (
        <span
          key={blob.left}
          ref={(node): void => {
            blobs.current[index] = node;
          }}
          className="absolute top-1/3 h-full rounded-full bg-accent will-change-[transform,opacity]"
          style={{
            left: blob.left,
            width: blob.width,
            opacity: GLOW_REST,
            maskImage: 'radial-gradient(closest-side, black, transparent)',
          }}
        />
      ))}
    </div>
  );
}

/**
 * The composer's row while voice mode runs in it (CAN-8468), pure display:
 * what the person is saying, live, in light italics (or where voice mode
 * stands), the microphone's level, mute, interrupt, and Stop in place of
 * Send. The words wrap as they grow, keeping the newest in view, and the
 * controls stay on the bottom line at the row's end. A soft accent glow
 * above the box follows the person's voice.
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
      className="relative flex w-full min-w-0 items-end gap-2 p-2"
      data-testid="voice-mode-row"
      data-phase={phase}
    >
      {ready ? <VoiceModeGlow readLevel={readLevel} paused={muted} /> : null}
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
          aria-live="polite"
          data-testid="voice-mode-live-text"
          className={`whitespace-pre-wrap break-words px-1 py-1.5 text-s italic text-pretty fg-tertiary${
            live ? ` ${REPLAY_BLOCK_CLASS}` : ''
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
 * of the trailing controls on the one-line composer. While listening, voice
 * mode's glow and the microphone's level show; before that, where the take
 * stands. Discard throws the words away and the check keeps them.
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
    // Not positioned itself: the glow anchors to the composer box around it,
    // so it rises from the box's top edge as in voice mode instead of
    // washing over the draft.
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
          each change; while listening, the glow and meter say it on screen. */}
      <span
        aria-live="polite"
        data-testid="voice-recording-status"
        className={
          listening
            ? 'sr-only'
            : 'flex h-8 min-w-0 items-center gap-2 truncate text-s italic fg-tertiary'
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
        <>
          <VoiceModeGlow readLevel={readLevel} paused={false} />
          <div className="w-16 shrink-0">
            <AudioWaveform
              readLevel={readLevel}
              dataTestId="voice-recording-waveform"
            />
          </div>
        </>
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
