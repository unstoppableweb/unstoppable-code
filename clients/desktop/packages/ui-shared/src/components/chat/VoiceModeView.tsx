'use client';

import { forwardRef, type JSX, type ReactNode } from 'react';
import { Button, ControlButton } from '../../primitives/Button';
import { KbdChip } from '../../primitives/KbdChip';
import { Surface } from '../../primitives/Surface';
import { Tooltip } from '../../primitives/Tooltip';
import { useMediaQuery } from '../../primitives/useMediaQuery';
import type { VoiceModeDockTone } from '../../primitives/control-button-shared';
import {
  CloseLargeIcon,
  MicIcon,
  MicOffIcon,
  RestoreIcon,
  SpeakerIcon,
} from '../../icons/AppIcons';
import {
  REPLAY_BLOCK_CLASS,
  REPLAY_MASK_CLASS,
} from '../../lib/replay-privacy';
import { useElapsed } from './use-elapsed';
import { VoiceModeFocal, type VoiceModeIdentity } from './VoiceModeFocal';
import {
  voiceModeTurnLine,
  type VoiceModeRowPhase,
} from './voice-mode-turn-line';

export interface VoiceModeViewProposal {
  readonly title: string;
  readonly request?: string;
}

export interface VoiceModeViewProps {
  readonly phase: VoiceModeRowPhase;
  readonly percent: number | null;
  readonly agentText: string;
  readonly liveText: string;
  readonly startedAt: number | null;
  readonly title?: string | null;
  readonly computerName?: string | null;
  readonly identity: VoiceModeIdentity;
  readonly proposal: VoiceModeViewProposal | null;
  readonly answering: boolean;
  readonly handoffWorking: boolean;
  readonly readLevel: () => number;
  readonly readOutputLevel: () => number;
  readonly onMutedChange: (muted: boolean) => void;
  readonly onEnd: () => void;
  readonly onMinimize: () => void;
  readonly onAnswerProposal: (send: boolean) => void;
  readonly onChooseAudio?: () => void;
}

function DockControl({
  label,
  accessibleLabel,
  tone,
  pressed,
  disabled,
  shortcut,
  testId,
  onClick,
  children,
}: {
  readonly label: string;
  readonly accessibleLabel: string;
  readonly tone: VoiceModeDockTone;
  readonly pressed?: boolean;
  readonly disabled?: boolean;
  readonly shortcut?: string;
  readonly testId: string;
  readonly onClick: () => void;
  readonly children: ReactNode;
}): JSX.Element {
  return (
    <div className="flex w-20 flex-col items-center gap-2">
      <ControlButton
        presentation="voice-mode-dock"
        appearance={{ tone }}
        aria-label={accessibleLabel}
        {...(pressed === undefined ? {} : { 'aria-pressed': pressed })}
        disabled={disabled}
        data-testid={testId}
        onClick={onClick}
      >
        {children}
      </ControlButton>
      <span
        aria-hidden
        className="flex items-center gap-1.5 text-xs fg-secondary"
      >
        {label}
        {shortcut ? <KbdChip shortcut={shortcut} /> : null}
      </span>
    </div>
  );
}

export const VoiceModeView = forwardRef<HTMLDivElement, VoiceModeViewProps>(
  function VoiceModeView(
    {
      phase,
      percent,
      agentText,
      liveText,
      startedAt,
      title,
      computerName,
      identity,
      proposal,
      answering,
      handoffWorking,
      readLevel,
      readOutputLevel,
      onMutedChange,
      onEnd,
      onMinimize,
      onAnswerProposal,
      onChooseAudio,
    },
    ref,
  ): JSX.Element {
    const coarse = useMediaQuery('(pointer: coarse)');
    const elapsed = useElapsed(startedAt);
    const muted = phase === 'muted';
    const ready = phase !== 'preparing' && phase !== 'starting';
    const live = muted ? '' : liveText.trim();
    const agent = agentText.trim();
    const turnLine = voiceModeTurnLine({
      phase,
      percent,
      computerName: computerName ?? null,
      proposal: proposal !== null,
      handoffWorking,
    });
    const chatTitle = title?.trim();
    return (
      <Surface variant="pane" className="absolute inset-0 z-40 flex">
        <div
          ref={ref}
          role="region"
          aria-label="Voice mode"
          tabIndex={-1}
          data-testid="voice-mode-view"
          data-phase={phase}
          className="flex min-h-0 min-w-0 flex-1 flex-col outline-none pt-[env(safe-area-inset-top)] pr-[env(safe-area-inset-right)] pl-[env(safe-area-inset-left)]"
        >
          <div className="flex h-14 shrink-0 items-center gap-2 px-3">
            <Tooltip label="Minimize">
              <Button
                variant="ghost"
                size="md"
                iconOnly
                aria-label="Minimize"
                data-testid="voice-mode-minimize"
                onClick={onMinimize}
              >
                <RestoreIcon size="md" />
              </Button>
            </Tooltip>
            <span
              className={`min-w-0 flex-1 truncate text-center text-s fg-primary ${REPLAY_MASK_CLASS}`}
            >
              {chatTitle}
            </span>
            <span
              data-testid="voice-mode-timer"
              className="w-12 shrink-0 text-right text-xs tabular-nums fg-tertiary"
            >
              {elapsed}
            </span>
          </div>
          <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-6 overflow-hidden px-6">
            <VoiceModeFocal
              phase={phase}
              percent={percent}
              readLevel={readLevel}
              readOutputLevel={readOutputLevel}
              handoffWorking={handoffWorking}
              identity={identity}
            />
            <div className="flex w-full max-w-md flex-col items-center gap-2 text-center">
              {agent ? (
                <div className="flex max-h-18 w-full flex-col justify-end overflow-hidden">
                  <p
                    data-testid="voice-mode-agent-text"
                    className={`text-m text-pretty fg-primary ${REPLAY_BLOCK_CLASS}`}
                  >
                    {agent}
                  </p>
                </div>
              ) : null}
              {live ? (
                <div className="flex max-h-16 w-full flex-col justify-end overflow-hidden">
                  <p
                    data-testid="voice-mode-live-text"
                    className={`text-s italic text-pretty fg-secondary ${REPLAY_BLOCK_CLASS}`}
                  >
                    {live}
                  </p>
                </div>
              ) : null}
            </div>
          </div>
          <div className="flex shrink-0 flex-col items-center gap-4 px-4 pb-[max(1.5rem,env(safe-area-inset-bottom))]">
            <p
              aria-live="polite"
              data-testid="voice-mode-turn-line"
              className={`text-s text-pretty text-center fg-secondary ${REPLAY_MASK_CLASS}`}
            >
              {turnLine}
            </p>
            {proposal ? (
              <Surface
                variant="subtle"
                corner="16"
                padding="default"
                gap="item"
                data-testid="voice-mode-proposal"
                className="w-full max-w-md"
              >
                <div className="flex min-w-0 flex-col gap-1">
                  <p
                    className={`line-clamp-2 text-s font-medium text-pretty fg-primary ${REPLAY_BLOCK_CLASS}`}
                  >
                    {proposal.title}
                  </p>
                  {proposal.request ? (
                    <p
                      className={`line-clamp-3 text-xs text-pretty fg-secondary ${REPLAY_BLOCK_CLASS}`}
                    >
                      {proposal.request}
                    </p>
                  ) : null}
                </div>
                <div className="flex gap-2">
                  <Button
                    variant="secondary"
                    size="lg"
                    className="flex-1"
                    disabled={answering}
                    data-testid="voice-mode-proposal-decline"
                    onClick={() => onAnswerProposal(false)}
                  >
                    Don't send
                  </Button>
                  <Button
                    variant="primary"
                    size="lg"
                    className="flex-1"
                    disabled={answering}
                    data-testid="voice-mode-proposal-send"
                    onClick={() => onAnswerProposal(true)}
                  >
                    Send
                  </Button>
                </div>
              </Surface>
            ) : null}
            <div className="flex items-start justify-center gap-4">
              <DockControl
                label={muted ? 'Unmute' : 'Mute'}
                accessibleLabel={muted ? 'Unmute' : 'Mute'}
                tone={muted ? 'pressed' : 'default'}
                pressed={muted}
                disabled={!ready}
                testId="voice-mode-mute"
                onClick={() => onMutedChange(!muted)}
              >
                {muted ? <MicOffIcon size="2xl" /> : <MicIcon size="2xl" />}
              </DockControl>
              <DockControl
                label="End"
                accessibleLabel="End voice mode"
                tone="end"
                {...(coarse ? {} : { shortcut: 'Esc' })}
                testId="voice-mode-stop"
                onClick={onEnd}
              >
                <CloseLargeIcon size="2xl" />
              </DockControl>
              {onChooseAudio ? (
                <DockControl
                  label="Audio"
                  accessibleLabel="Audio output"
                  tone="default"
                  testId="voice-mode-audio"
                  onClick={onChooseAudio}
                >
                  <SpeakerIcon size="2xl" />
                </DockControl>
              ) : null}
            </div>
          </div>
        </div>
      </Surface>
    );
  },
);
