'use client';

import { useLayoutEffect, useRef, useState, type JSX, type Ref } from 'react';
import { AudioWaveform } from '../AudioWaveform';
import { Button } from '../../primitives/Button';
import { LoadingSpinner } from '../../primitives/LoadingSpinner';
import { Tooltip } from '../../primitives/Tooltip';
import { useMediaQuery } from '../../primitives/useMediaQuery';
import { MaximizeIcon, MicIcon, MicOffIcon } from '../../icons/AppIcons';
import {
  REPLAY_BLOCK_CLASS,
  REPLAY_MASK_CLASS,
} from '../../lib/replay-privacy';
import { ComposerIconButton } from './ComposerIconButton';
import { useElapsed } from './use-elapsed';
import {
  VoiceModeIdentityGlyph,
  type VoiceModeIdentity,
} from './VoiceModeFocal';
import {
  voiceModeTurnLine,
  type VoiceModeRowPhase,
} from './voice-mode-turn-line';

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

export interface VoiceModeBarProps {
  readonly phase: VoiceModeRowPhase;
  readonly percent: number | null;
  readonly liveText: string;
  readonly agentText: string;
  readonly startedAt: number | null;
  readonly computerName?: string | null;
  readonly proposal: boolean;
  readonly handoffWorking: boolean;
  readonly identity: VoiceModeIdentity;
  readonly readLevel: () => number;
  readonly onMutedChange: (muted: boolean) => void;
  readonly onStop: () => void;
  readonly onExpand: () => void;
  readonly expandButtonRef?: Ref<HTMLButtonElement>;
}

export function VoiceModeBar({
  phase,
  percent,
  liveText,
  agentText,
  startedAt,
  computerName,
  proposal,
  handoffWorking,
  identity,
  readLevel,
  onMutedChange,
  onStop,
  onExpand,
  expandButtonRef,
}: VoiceModeBarProps): JSX.Element {
  const coarse = useMediaQuery('(pointer: coarse)');
  const elapsed = useElapsed(startedAt);
  const muted = phase === 'muted';
  const live = muted ? '' : liveText.trim();
  const agent = phase === 'speaking' ? agentText.trim() : '';
  const caption = live || agent;
  const ready = phase !== 'preparing' && phase !== 'starting';
  const turnLine = voiceModeTurnLine({
    phase,
    percent,
    computerName: computerName ?? null,
    proposal,
    handoffWorking,
  });
  const oneLine = useFitsOneLine();
  return (
    <div
      className="relative flex w-full min-w-0 items-end gap-2 p-2"
      data-testid="voice-mode-bar"
      data-phase={phase}
      data-voice-one-line={oneLine.fits ? '' : undefined}
    >
      <span aria-live="polite" className={`sr-only ${REPLAY_MASK_CLASS}`}>
        {turnLine}
      </span>
      <span className="flex h-8 shrink-0 items-center">
        {phase === 'preparing' ? (
          <span className="flex h-8 w-8 items-center justify-center">
            <LoadingSpinner decorative />
          </span>
        ) : (
          <VoiceModeIdentityGlyph identity={identity} size="bar" />
        )}
      </span>
      <div className="flex max-h-32 min-w-0 flex-1 flex-col justify-end overflow-hidden">
        <p
          ref={oneLine.ref}
          data-testid="voice-mode-live-text"
          aria-hidden={caption ? undefined : true}
          className={`whitespace-pre-wrap break-words px-1 py-1.5 text-s text-pretty ${
            live
              ? `italic fg-secondary ${REPLAY_BLOCK_CLASS}`
              : agent
                ? `fg-primary ${REPLAY_BLOCK_CLASS}`
                : `fg-tertiary ${REPLAY_MASK_CLASS}`
          }`}
        >
          {caption || turnLine}
        </p>
      </div>
      {elapsed !== null ? (
        <span
          data-testid="voice-mode-timer"
          className="flex h-8 shrink-0 items-center text-xs tabular-nums fg-tertiary"
        >
          {elapsed}
        </span>
      ) : null}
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
          aria-label={muted ? 'Unmute' : 'Mute'}
          aria-pressed={muted}
          disabled={!ready}
          data-testid="voice-mode-mute"
          onClick={() => onMutedChange(!muted)}
        >
          {muted ? <MicOffIcon size="sm" /> : <MicIcon size="sm" />}
        </ComposerIconButton>
      </Tooltip>
      <Tooltip label="Expand">
        <ComposerIconButton
          ref={expandButtonRef}
          aria-label="Expand"
          data-testid="voice-mode-expand"
          onClick={onExpand}
        >
          <MaximizeIcon size="sm" />
        </ComposerIconButton>
      </Tooltip>
      <Button
        size="md"
        variant="secondary"
        {...(coarse ? {} : { shortcut: 'Esc' })}
        aria-label="End voice mode"
        onClick={onStop}
        data-testid="voice-mode-stop"
      >
        End
      </Button>
    </div>
  );
}
