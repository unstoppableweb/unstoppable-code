import { useMemo, type JSX, type ReactNode } from 'react';
import type { BotTriggerSettings } from '@canopy/protocol/bots/bot-triggers';
import type { BotRecord } from '@canopy/protocol/canopy-core/core';
import { botStartsWhen, type BotSetupFacts } from '@canopy/ui-app/bots';
import { useDesktopBotSchedules } from '@/lib/bots/desktop-bot-schedules';
import {
  useDesktopBotTriggers,
  useDesktopBotTriggersEnabled,
} from '@/lib/bots/desktop-bot-triggers';

export interface FactsProject {
  readonly id: string;
  readonly name: string;
}

type Render = (facts: BotSetupFacts) => ReactNode;

function keepOpen(next: () => void): void {
  next();
}

function WithSchedules({
  bot,
  isDefault,
  projects,
  triggers,
  answersTelegram,
  render,
}: {
  readonly bot: BotRecord;
  readonly isDefault: boolean;
  readonly projects: readonly FactsProject[];
  readonly triggers: BotTriggerSettings | null;
  readonly answersTelegram: boolean | null;
  readonly render: Render;
}): ReactNode {
  const { schedules } = useDesktopBotSchedules(bot.botId, keepOpen);
  const rows = schedules.status === 'ok' ? schedules.rows : null;
  const startsWhen = useMemo(
    () => botStartsWhen({ triggers, answersTelegram, schedules: rows }),
    [answersTelegram, rows, triggers],
  );
  const pinNames = bot.pins.flatMap((pin) => {
    const name = projects.find((project) => project.id === pin.projectId)?.name;
    return name === undefined ? [] : [name];
  });
  return render({
    isDefault,
    pinCount: bot.pins.length,
    pinNames: pinNames.length === bot.pins.length ? pinNames : null,
    startsWhen,
  });
}

function WithTriggers({
  bot,
  isDefault,
  projects,
  render,
}: {
  readonly bot: BotRecord;
  readonly isDefault: boolean;
  readonly projects: readonly FactsProject[];
  readonly render: Render;
}): JSX.Element {
  const read = useDesktopBotTriggers(bot.botId);
  return (
    <WithSchedules
      bot={bot}
      isDefault={isDefault}
      projects={projects}
      triggers={read.triggers}
      answersTelegram={read.answersTelegram}
      render={render}
    />
  );
}

export function DesktopBotFacts({
  bot,
  isDefault,
  projects,
  render,
}: {
  readonly bot: BotRecord;
  readonly isDefault: boolean;
  readonly projects: readonly FactsProject[];
  readonly render: Render;
}): JSX.Element {
  const triggersOn = useDesktopBotTriggersEnabled();
  return triggersOn ? (
    <WithTriggers
      bot={bot}
      isDefault={isDefault}
      projects={projects}
      render={render}
    />
  ) : (
    <WithSchedules
      bot={bot}
      isDefault={isDefault}
      projects={projects}
      triggers={null}
      answersTelegram={null}
      render={render}
    />
  );
}
