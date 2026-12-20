'use client';

/**
 * A custom Bot's empty Primary chat in web Remote Control (CAN-10615): the
 * shared `BotEmptyState` with the Bot's setup as the paired computer reads
 * it (its triggers behind the release switch, its schedules). The Portal
 * can't change a Bot, so no tile has a pencil and the Mode tile isn't shown.
 */
import { useMemo, type JSX } from 'react';
import type { BotSchedulesRead, BotTriggersRead } from '@canopy/app-core';
import type { BotRecord } from '@canopy/protocol/canopy-core/core';
import { botTriggerSettingsFromRemote } from '@canopy/protocol/remote-control/bot-triggers-read';
import {
  BOT_EMPTY_STATE_COPY,
  BotEmptyState,
  botStartsWhen,
} from '@canopy/ui-app/bots';
import { BotGlyph } from '@canopy/ui-shared/components';
import { REPLAY_MASK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import { useWebBotSchedules } from './web-bot-schedules-tab';
import { useWebBotTriggers } from './web-bot-triggers-tab';

/** A computer that can't read them: nothing starts the Bot but you. */
function unread(): Promise<null> {
  return Promise.resolve(null);
}

export interface WebBotEmptyStateProps {
  readonly bot: BotRecord;
  /** The pinned projects' names; none when not every one is known. */
  readonly pinNames: readonly string[];
  readonly triggersRead:
    | ((botId: string) => Promise<BotTriggersRead | null>)
    | undefined;
  readonly schedulesRead:
    | ((botId: string) => Promise<BotSchedulesRead | null>)
    | undefined;
}

export function WebBotEmptyState({
  bot,
  pinNames,
  triggersRead,
  schedulesRead,
}: WebBotEmptyStateProps): JSX.Element {
  const triggers = useWebBotTriggers(triggersRead ?? unread, bot.botId).reply;
  const schedules = useWebBotSchedules(
    schedulesRead ?? unread,
    bot.botId,
  ).reply;
  const startsWhen = useMemo(
    () =>
      botStartsWhen({
        triggers:
          triggers?.status === 'ok'
            ? botTriggerSettingsFromRemote(triggers.triggers)
            : null,
        answersTelegram:
          triggers?.status === 'ok' ? (triggers.answersTelegram ?? null) : null,
        schedules: schedules?.status === 'ok' ? schedules.rows : null,
      }),
    [schedules, triggers],
  );
  return (
    <BotEmptyState
      avatar={<BotGlyph value={bot.glyph} size="md" />}
      name={<span className={REPLAY_MASK_CLASS}>{bot.name}</span>}
      isDefault={false}
      description={bot.description ?? null}
      pinCount={bot.pins.length}
      pinNames={pinNames.length === bot.pins.length ? pinNames : null}
      startsWhen={startsWhen}
      triggersTab={triggersRead !== undefined}
      hint={BOT_EMPTY_STATE_COPY.hintPlain}
    />
  );
}
