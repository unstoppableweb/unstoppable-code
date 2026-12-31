/**
 * A Bot's setup facts on desktop: the one reader behind the Bot's empty chat
 * (`DesktopBotEmptyState`) and the Bots table, so they never disagree. How
 * it starts comes from its stored triggers (while Bot triggers are released)
 * and its schedules; where it works from its pins; its mode while Bot modes
 * are on. The default Bot (the Orchestrator) reads the same way (CAN-10646).
 */
import { useMemo, type JSX, type ReactNode } from 'react';
import type { BotTriggerSettings } from '@canopy/protocol/bots/bot-triggers';
import type { BotRecord } from '@canopy/protocol/canopy-core/core';
import {
  BOT_MODE_COPY,
  botStartsWhen,
  type BotSetupFacts,
  type BotStartsWhen,
} from '@canopy/ui-app/bots';
import { useDesktopBotSchedules } from '@/lib/bots/desktop-bot-schedules';
import {
  useDesktopBotMode,
  useDesktopBotModesEnabled,
  type DesktopBotModeState,
} from '@/lib/bots/desktop-bot-mode';
import {
  useDesktopBotTriggers,
  useDesktopBotTriggersEnabled,
} from '@/lib/bots/desktop-bot-triggers';

/** A project a pin can name. */
export interface FactsProject {
  readonly id: string;
  readonly name: string;
}

/**
 * Renders the facts; `mode` is the Bot's mode read while Bot modes are on
 * (the empty chat's Mode pencil opens it), null otherwise.
 */
type Render = (
  facts: BotSetupFacts,
  mode: DesktopBotModeState | null,
) => ReactNode;

/** The schedules read never acts on a row here, so nothing closes. */
function keepOpen(): void {}

function WithMode({
  bot,
  isDefault,
  projects,
  startsWhen,
  triggersTab,
  render,
}: {
  readonly bot: BotRecord;
  readonly isDefault: boolean;
  readonly projects: readonly FactsProject[];
  readonly startsWhen: BotStartsWhen;
  readonly triggersTab: boolean;
  readonly render: Render;
}): ReactNode {
  const modesOn = useDesktopBotModesEnabled();
  const modeState = useDesktopBotMode(bot.botId, modesOn);
  const mode = modesOn ? modeState.view?.effective.mode : undefined;
  const pinNames = bot.pins.flatMap((pin) => {
    const name = projects.find((project) => project.id === pin.projectId)?.name;
    return name === undefined ? [] : [name];
  });
  return render(
    {
      isDefault,
      pinCount: bot.pins.length,
      pinNames: pinNames.length === bot.pins.length ? pinNames : null,
      startsWhen,
      triggersTab,
      ...(mode === undefined
        ? {}
        : { mode: { label: BOT_MODE_COPY[mode].label } }),
    },
    modesOn ? modeState : null,
  );
}

function WithSchedules({
  bot,
  isDefault,
  projects,
  triggers,
  answersTelegram,
  triggersTab,
  render,
}: {
  readonly bot: BotRecord;
  readonly isDefault: boolean;
  readonly projects: readonly FactsProject[];
  readonly triggers: BotTriggerSettings | null;
  readonly answersTelegram: boolean | null;
  readonly triggersTab: boolean;
  readonly render: Render;
}): JSX.Element {
  const { schedules } = useDesktopBotSchedules(bot.botId, keepOpen);
  const rows = schedules.status === 'ok' ? schedules.rows : null;
  const startsWhen = useMemo(
    () => botStartsWhen({ triggers, answersTelegram, schedules: rows }),
    [answersTelegram, rows, triggers],
  );
  return (
    <WithMode
      bot={bot}
      isDefault={isDefault}
      projects={projects}
      startsWhen={startsWhen}
      triggersTab={triggersTab}
      render={render}
    />
  );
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
      triggersTab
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
      triggersTab={false}
      render={render}
    />
  );
}
