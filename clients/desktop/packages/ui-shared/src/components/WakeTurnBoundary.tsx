import type { JSX, ReactNode } from 'react';
import { AppAdvisorWatcherIcon } from '../icons/AppIcons';
import type { ChatWatcherFiredInfo } from '@canopy/protocol/remote-control/shell';
import { Button } from '../primitives/Button';
import { REPLAY_BLOCK_CLASS, REPLAY_MASK_CLASS } from '../lib/replay-privacy';
import { TranscriptEventRow } from './chat/TranscriptEventRow';
import {
  BotTriggerEventRow,
  botTriggerEventView,
} from './chat/BotTriggerEventRow';

export interface WakeTurnBoundaryProps {
  taskLabel?: string;
  event?: boolean;
  scheduled?: boolean;
  toolsLoaded?: boolean;
  peerMessage?: boolean;
  watcher?: ChatWatcherFiredInfo;
  followUp?: string;
  timestamp?: number;
  forceOpen?: boolean;
  onShowSpawningTurn?: () => void;
  queued?: boolean;
  status?: ReactNode;
  actions?: ReactNode;
  extraDetails?: ReactNode;
}

export function watcherWakeSummary(watcher: ChatWatcherFiredInfo): string {
  const count = watcher.combinedWatchers?.length ?? 0;
  return count > 1 ? `${count} watchers` : watcher.kind;
}

export function WakeTurnBoundary({
  taskLabel,
  event,
  scheduled,
  toolsLoaded,
  peerMessage,
  watcher,
  followUp,
  timestamp,
  forceOpen,
  onShowSpawningTurn,
  queued = false,
  status,
  actions,
  extraDetails,
}: WakeTurnBoundaryProps): JSX.Element {
  const watchers = watcher?.combinedWatchers ?? [];
  const summary = watcher
    ? watcherWakeSummary(watcher)
    : peerMessage
      ? 'Message from another chat'
      : toolsLoaded
        ? 'Loaded tools'
        : scheduled
          ? 'Scheduled prompt'
          : event
            ? 'Background task reported'
            : 'Background task finished';
  const time =
    timestamp !== undefined && Number.isFinite(timestamp)
      ? new Date(timestamp).toLocaleTimeString([], {
          hour: 'numeric',
          minute: '2-digit',
        })
      : undefined;

  const triggerEvent = botTriggerEventView(watcher, followUp);
  if (triggerEvent !== null)
    return (
      <BotTriggerEventRow
        event={triggerEvent}
        detail={time}
        forceOpen={forceOpen}
        queued={queued}
        status={status}
        actions={actions}
        extraDetails={extraDetails}
      />
    );

  return (
    <TranscriptEventRow
      dataTestId="wake-turn-boundary"
      forceOpen={forceOpen}
      status={status ?? (queued ? 'Queued' : undefined)}
      actions={actions}
      icon={<AppAdvisorWatcherIcon size="sm" aria-hidden="true" />}
      label={
        <>
          {queued ? 'Will wake:' : 'Woke up:'}{' '}
          <span className={watcher ? REPLAY_MASK_CLASS : undefined}>
            {summary}
          </span>
        </>
      }
      detail={
        taskLabel ? (
          <>
            <span className={REPLAY_BLOCK_CLASS}>{taskLabel}</span>
            {time ? <> · {time}</> : null}
          </>
        ) : (
          time
        )
      }
    >
      {taskLabel ||
      followUp ||
      watchers.length > 0 ||
      onShowSpawningTurn ||
      extraDetails != null ? (
        <div className="flex min-w-0 flex-col items-start gap-2">
          {extraDetails}
          {taskLabel ? (
            <div className={REPLAY_BLOCK_CLASS}>{taskLabel}</div>
          ) : null}
          {watchers.length > 0 ? (
            watchers.map(({ kind, text }, index) => (
              <div key={`${kind}-${index}`} className="min-w-0">
                <div className={REPLAY_MASK_CLASS}>{kind}</div>
                <div
                  className={`${REPLAY_BLOCK_CLASS} whitespace-pre-wrap break-words`}
                >
                  {text}
                </div>
              </div>
            ))
          ) : followUp ? (
            <div
              className={`${REPLAY_BLOCK_CLASS} whitespace-pre-wrap break-words`}
            >
              {followUp}
            </div>
          ) : null}
          {onShowSpawningTurn ? (
            <Button
              variant="link"
              data-testid="wake-turn-boundary-show-spawning-turn"
              onClick={onShowSpawningTurn}
            >
              Show where it started
            </Button>
          ) : null}
        </div>
      ) : null}
    </TranscriptEventRow>
  );
}
