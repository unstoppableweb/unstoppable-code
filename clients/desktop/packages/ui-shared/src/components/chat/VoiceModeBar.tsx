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

export interface VoiceModeBarProps {
  readonly phase: VoiceModeRowPhase;
  /** Download progress while `preparing`; null before the first. */
  readonly percent: number | null;
  /** What the person is saying now, before it becomes a turn. */
  readonly liveText: string;
  /** What the voice agent is saying, or last said. */
  readonly agentText: string;
  /** When the call first connected (epoch ms); null before. */
  readonly startedAt: number | null;
  /** The computer the call connects to; omitted for this computer. */
  readonly computerName?: string | null;
  /** A handoff waits for the person's yes or no. */
  readonly proposal: boolean;
  /** Work the person handed to the chat's agent is still running. */
  readonly handoffWorking: boolean;
  readonly identity: VoiceModeIdentity;
  /** The microphone's level now, from 0 to 1; the meter polls it. */
  readonly readLevel: () => number;
  readonly onMutedChange: (muted: boolean) => void;
  readonly onStop: () => void;
  /** Opens the voice view over the chat. */
  readonly onExpand: () => void;
  /** The Expand button, for a host that returns focus to it. */
  readonly expandButtonRef?: Ref<HTMLButtonElement>;
}

/**
 * The composer's bar while voice mode runs in it (CAN-8468), pure display:
 * the chat's identity, one line of words, the call's time, the microphone's
 * level, Mute, Expand into the voice view, and End in place of Send. The
 * words are the person's live words in light italics, the agent's words
 * while it speaks, or otherwise the turn line. Live words wrap as they
 * grow, keeping the newest in view, and the controls stay on the bottom
 * line at the bar's end. On a touch screen the controls take 44px and End
 * drops its Esc chip, which no touch screen can press.
 */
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
  // A muted microphone hears nothing, so no earlier words linger.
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
      // The composer box stays a pill while this is set (see
      // CHAT_COMPOSER_SHELL_CLASS) and opens up once the words wrap.
      data-voice-one-line={oneLine.fits ? '' : undefined}
    >
      {/* The one live region: captions change too often to announce. The
          turn line can name the computer, so it is masked from replay. */}
      <span aria-live="polite" className={`sr-only ${REPLAY_MASK_CLASS}`}>
        {turnLine}
      </span>
      <span className="flex h-8 shrink-0 items-center">
        {/* Only a download takes long enough to need a spinner; connecting
            is a moment, and its words say enough. */}
        {phase === 'preparing' ? (
          <span className="flex h-8 w-8 items-center justify-center">
            <LoadingSpinner decorative />
          </span>
        ) : (
          <VoiceModeIdentityGlyph identity={identity} size="bar" />
        )}
      </span>
      {/* Long speech wraps up to a few lines; past that the oldest words
          scroll off the top so the newest stay in view. */}
      <div className="flex max-h-32 min-w-0 flex-1 flex-col justify-end overflow-hidden">
        <p
          ref={oneLine.ref}
          data-testid="voice-mode-live-text"
          // The turn line is read from the live region above.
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
      <Tooltip label="Expand">
        <ComposerIconButton
          ref={expandButtonRef}
          capsule
          aria-label="Expand"
          data-testid="voice-mode-expand"
          onClick={onExpand}
        >
          <MaximizeIcon size="sm" />
        </ComposerIconButton>
      </Tooltip>
      {/* "End", not "Stop": it ends voice mode. The label is visible, so
          the key rides in the button instead of a tooltip, on a pointer
          that has a keyboard. It takes the composer's 32px control height,
          so every control on the bar shares one center line. */}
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
