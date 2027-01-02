'use client';

import { useState, type JSX } from 'react';
import {
  BotCreatorMark,
  useBotIdentity,
  type BotIdentity,
} from '@canopy/ui-shared';
import { BOT_CREATOR_COPY } from './bots-copy';
import { useBotMonitoring } from './bot-monitors-context';

export interface BotCreatorMarkSlotProps {
  readonly creatorBotId: string | undefined;
  readonly projectId: string;
  readonly taskId: string;
  readonly onOpenBot: (botId: string) => void;
  readonly testIdSuffix?: string;
}

export function useLiveCreatorBot(
  creatorBotId: string | undefined,
): BotIdentity | null {
  const named = useBotIdentity(creatorBotId);
  return named?.live ? named : null;
}

export function BotCreatorMarkSlot({
  creatorBotId,
  projectId,
  taskId,
  onOpenBot,
  testIdSuffix,
}: BotCreatorMarkSlotProps): JSX.Element | null {
  const identity = useLiveCreatorBot(creatorBotId);
  const { monitoring, store } = useBotMonitoring(
    identity ? { botId: identity.botId, projectId, taskId } : null,
  );
  const [stopPending, setStopPending] = useState(false);
  const [stopFailed, setStopFailed] = useState(false);
  if (!identity) return null;
  const botId = identity.botId;
  const stop = (): void => {
    if (!store || stopPending) return;
    setStopPending(true);
    setStopFailed(false);
    void store.stop({ botId, projectId, taskId }).then(
      (outcome) => {
        setStopPending(false);
        setStopFailed(!outcome.ok);
      },
      () => {
        setStopPending(false);
        setStopFailed(true);
      },
    );
  };
  return (
    <BotCreatorMark
      glyph={identity.glyph}
      botId={botId}
      name={identity.name}
      copy={{
        open: BOT_CREATOR_COPY.open,
        description:
          monitoring === true
            ? BOT_CREATOR_COPY.createdAndMonitoring(identity.name)
            : monitoring === 'failed'
              ? BOT_CREATOR_COPY.createdMonitoringUnknown(identity.name)
              : BOT_CREATOR_COPY.created(identity.name),
        stopLabel: BOT_CREATOR_COPY.stopMonitoring,
        stopError: stopFailed ? BOT_CREATOR_COPY.stopFailed : null,
      }}
      onOpen={() => onOpenBot(botId)}
      {...(monitoring === true && store ? { onStopMonitoring: stop } : {})}
      stopPending={stopPending}
      {...(testIdSuffix === undefined ? {} : { testIdSuffix })}
    />
  );
}
