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
  /** The row's recorded creator, when a Bot created it. */
  readonly creatorBotId: string | undefined;
  /** The task as monitors name it: its project and its worktree or entry id. */
  readonly projectId: string;
  readonly taskId: string;
  /** Opens the Bot's Primary chat. */
  readonly onOpenBot: (botId: string) => void;
  readonly testIdSuffix?: string;
}

/**
 * The Bot a creator mark names, or `null` when the mark renders nothing: no
 * creator, a Bot the directory cannot name (deleted or unknown), or an
 * archived Bot, whose monitors ended with the archive. A host that must know
 * whether the mark will render (a row reserving room for it, CAN-10133)
 * reads the same rule here.
 */
export function useLiveCreatorBot(
  creatorBotId: string | undefined,
): BotIdentity | null {
  const named = useBotIdentity(creatorBotId);
  return named?.live ? named : null;
}

/**
 * The creator mark a sidebar row passes to its `creatorSlot` (BOTS-21).
 * Nothing renders while Bots is off (the host gives no Bot directory), for a
 * row no Bot created, for a Bot the directory cannot name (deleted or
 * unknown), or for an archived Bot (`isBotLive`): the row then renders
 * exactly as before.
 */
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
  // A held task's hourglass is the row's own status (CAN-10389), not part
  // of the mark.
  return (
    <BotCreatorMark
      glyph={identity.glyph}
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
