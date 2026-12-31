import { useEffect, useRef, type JSX, type Ref } from 'react';
import { AudioWaveform } from '../AudioWaveform';
import { ControlButton } from '../../primitives/Button';
import { LoadingSpinner } from '../../primitives/LoadingSpinner';
import { Tooltip } from '../../primitives/Tooltip';
import { CheckIcon, CloseLargeIcon, VoiceModeIcon } from '../../icons/AppIcons';
import { useReducedMotion } from '../../lib/reduced-motion';
import { ComposerIconButton } from './ComposerIconButton';
import type { ComposerSendButtonTapTarget } from '../../primitives/control-button-shared';

export interface VoiceModeButtonProps {
  readonly active: boolean;
  readonly disabled?: boolean;
  readonly primary?: boolean;
  readonly tapTarget?: ComposerSendButtonTapTarget;
  readonly buttonRef?: Ref<HTMLButtonElement>;
  readonly onToggle: () => void;
}

export function VoiceModeButton({
  active,
  disabled = false,
  primary = false,
  tapTarget = 'compact',
  buttonRef,
  onToggle,
}: VoiceModeButtonProps): JSX.Element {
  const action = active ? 'End voice mode' : 'Voice mode';
  if (primary && !active) {
    return (
      <Tooltip label={action}>
        <ControlButton
          ref={buttonRef}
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
    <Tooltip label={action}>
      <ComposerIconButton
        ref={buttonRef}
        tone="strong"
        active={active}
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

function dictationStatusLine(
  phase: Exclude<DictationRowPhase, 'finishing'>,
  percent: number | null,
): string {
  switch (phase) {
    case 'preparing':
      return percent === null
        ? 'Getting voice ready…'
        : `Getting voice ready, ${percent}%`;
    case 'starting':
      return 'Connecting…';
    case 'listening':
      return 'Listening…';
  }
}

const GLOW_BLOBS = [
  { left: '8%', width: '46%', drift: 36, period: 7_000, phase: 0 },
  { left: '32%', width: '40%', drift: 48, period: 9_000, phase: 2.1 },
  { left: '54%', width: '38%', drift: 32, period: 8_000, phase: 4.2 },
] as const;
const GLOW_REST = 0.12;
const GLOW_PEAK = 0.5;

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
      level += (heard - level) * (heard > level ? 0.3 : 0.05);
      GLOW_BLOBS.forEach((blob, index) => {
        const node = blobs.current[index];
        if (!node) return;
        const angle = (now / blob.period) * Math.PI * 2 + blob.phase;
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

export type DictationRowPhase =
  | 'preparing'
  | 'starting'
  | 'listening'
  | 'finishing';

export interface DictationComposerRowProps {
  readonly phase: DictationRowPhase;
  readonly percent: number | null;
  readonly readLevel: () => number;
  readonly inline: boolean;
  readonly onCancel: () => void;
  readonly onAccept: () => void;
}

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
            Getting voice ready
            <span aria-hidden="true">, {percent}%</span>
          </>
        ) : (
          dictationStatusLine(phase, percent)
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
          aria-label="Discard"
          data-testid="voice-recording-cancel"
          onClick={onCancel}
        >
          <CloseLargeIcon size="sm" />
        </ComposerIconButton>
      </Tooltip>
      <Tooltip label="Keep" delay="long">
        <ComposerIconButton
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
