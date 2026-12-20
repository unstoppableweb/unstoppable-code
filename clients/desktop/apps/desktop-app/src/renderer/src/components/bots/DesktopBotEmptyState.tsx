/**
 * Every Bot chat's empty state in the Bot renderer (the Bot window and the
 * docked Bot page), the Orchestrator's included (CAN-10615): the shared
 * `BotEmptyState` with the shown Bot's setup as read. How it starts comes
 * from its stored triggers (only while Bot triggers are released) and its
 * schedules; nothing else. Each pencil opens the Bot's settings at the tab
 * that changes it; the Mode tile opens the chat header's Bot mode dialog.
 */
import { useMemo, useState, type JSX, type ReactNode } from 'react';
import { useSharedBotsSnapshot } from '@canopy/app-state/bots';
import type { BotTriggerSettings } from '@canopy/protocol/bots/bot-triggers';
import { APP_ADVISOR_BOT_ID } from '@canopy/protocol/chat-targets';
import type { BotRecord } from '@canopy/protocol/canopy-core/core';
import { BOTS_EXPERIMENT_ID } from '@canopy/protocol/experiments';
import {
  BOT_EMPTY_STATE_COPY,
  BOT_MODE_COPY,
  BotEmptyState,
  NOTHING_STARTS_BOT,
  botStartsWhen,
  type BotEmptyStateTab,
  type BotStartsWhen,
} from '@canopy/ui-app/bots';
import { OrchestratorGlyph } from '@canopy/ui-app/orchestrator/OrchestratorGlyph';
import {
  OrchestratorName,
  useOrchestratorName,
} from '@canopy/ui-app/orchestrator/OrchestratorName';
import { BotGlyph } from '@canopy/ui-shared/components';
import { REPLAY_MASK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import { BotEmptyStateContext } from '@/components/chat/botEmptyStateContext';
import { useDesktopBotSchedules } from '@/lib/bots/desktop-bot-schedules';
import {
  useDesktopBotTriggers,
  useDesktopBotTriggersEnabled,
} from '@/lib/bots/desktop-bot-triggers';
import {
  useDesktopBotMode,
  useDesktopBotModesEnabled,
} from '@/lib/bots/desktop-bot-mode';
import { useLabsExperimentEnabled } from '@/stores/labsExperimentsStore';
import { DesktopBotModeDialog } from './DesktopBotModeControl';
import { useBotPinProjects } from './useBotPinProjects';
import { useActiveCustomBot } from './useBotWorkspace';

type OpenSettings = (tab: BotEmptyStateTab) => void;

/** The schedules read never acts on a row here, so nothing closes. */
function keepOpen(): void {}

function BotEmptyStateBody({
  bot,
  startsWhen,
  triggersTab,
  onOpenSettings,
}: {
  readonly bot: BotRecord;
  readonly startsWhen: BotStartsWhen;
  readonly triggersTab: boolean;
  readonly onOpenSettings: OpenSettings;
}): JSX.Element {
  const isDefault = bot.botId === APP_ADVISOR_BOT_ID;
  const orchestratorName = useOrchestratorName();
  const { all: projects } = useBotPinProjects();
  const modesOn = useDesktopBotModesEnabled();
  const modeState = useDesktopBotMode(bot.botId, modesOn);
  const mode = modesOn ? modeState.view?.effective.mode : undefined;
  const [modeOpen, setModeOpen] = useState(false);
  const pinNames = bot.pins.flatMap((pin) => {
    const name = projects.find((project) => project.id === pin.projectId)?.name;
    return name === undefined ? [] : [name];
  });
  const botName = isDefault ? orchestratorName : bot.name;
  return (
    <>
      <BotEmptyState
        avatar={
          isDefault ? (
            <OrchestratorGlyph
              size="md"
              fallback={<BotGlyph value={{ kind: 'default' }} size="md" />}
            />
          ) : (
            <BotGlyph value={bot.glyph} size="md" />
          )
        }
        name={
          isDefault ? (
            <OrchestratorName />
          ) : (
            <span className={REPLAY_MASK_CLASS}>{bot.name}</span>
          )
        }
        isDefault={isDefault}
        description={bot.description ?? null}
        pinCount={bot.pins.length}
        pinNames={pinNames.length === bot.pins.length ? pinNames : null}
        startsWhen={startsWhen}
        triggersTab={triggersTab}
        {...(mode === undefined
          ? {}
          : {
              mode: {
                label: BOT_MODE_COPY[mode].label,
                onEdit: (): void => {
                  // Opening reads again: another window may have changed it.
                  modeState.retry();
                  setModeOpen(true);
                },
              },
            })}
        onEdit={onOpenSettings}
        hint={BOT_EMPTY_STATE_COPY.hint}
      />
      {modeOpen ? (
        <DesktopBotModeDialog
          botId={bot.botId}
          botName={botName}
          state={modeState}
          onClose={(): void => setModeOpen(false)}
        />
      ) : null}
    </>
  );
}

/** A custom Bot, with its schedules read and its triggers as given. */
function CustomBotEmptyState({
  bot,
  triggers,
  answersTelegram,
  triggersTab,
  onOpenSettings,
}: {
  readonly bot: BotRecord;
  readonly triggers: BotTriggerSettings | null;
  readonly answersTelegram: boolean | null;
  readonly triggersTab: boolean;
  readonly onOpenSettings: OpenSettings;
}): JSX.Element {
  const { schedules } = useDesktopBotSchedules(bot.botId, keepOpen);
  const rows = schedules.status === 'ok' ? schedules.rows : null;
  const startsWhen = useMemo(
    () => botStartsWhen({ triggers, answersTelegram, schedules: rows }),
    [answersTelegram, rows, triggers],
  );
  return (
    <BotEmptyStateBody
      bot={bot}
      startsWhen={startsWhen}
      triggersTab={triggersTab}
      onOpenSettings={onOpenSettings}
    />
  );
}

/** A custom Bot while Bot triggers are released: its stored triggers too. */
function CustomBotWithTriggers({
  bot,
  onOpenSettings,
}: {
  readonly bot: BotRecord;
  readonly onOpenSettings: OpenSettings;
}): JSX.Element {
  const read = useDesktopBotTriggers(bot.botId);
  return (
    <CustomBotEmptyState
      bot={bot}
      triggers={read.triggers}
      answersTelegram={read.answersTelegram}
      triggersTab
      onOpenSettings={onOpenSettings}
    />
  );
}

function DesktopBotEmptyState({
  bot,
  onOpenSettings,
}: {
  readonly bot: BotRecord;
  readonly onOpenSettings: OpenSettings;
}): JSX.Element {
  const triggersOn = useDesktopBotTriggersEnabled();
  // The Orchestrator starts only when you message it.
  if (bot.botId === APP_ADVISOR_BOT_ID)
    return (
      <BotEmptyStateBody
        bot={bot}
        startsWhen={NOTHING_STARTS_BOT}
        triggersTab={false}
        onOpenSettings={onOpenSettings}
      />
    );
  return triggersOn ? (
    <CustomBotWithTriggers bot={bot} onOpenSettings={onOpenSettings} />
  ) : (
    <CustomBotEmptyState
      bot={bot}
      triggers={null}
      answersTelegram={null}
      triggersTab={false}
      onOpenSettings={onOpenSettings}
    />
  );
}

/**
 * The Bot renderer's empty, loaded Bot chats show the shown Bot's setup
 * (the Orchestrator's when no custom Bot shows). Nothing while Bots Labs
 * are off, so the generic placeholder stays.
 */
export function BotEmptyStateProvider({
  onOpenSettings,
  children,
}: {
  /** Stable: the chats re-render when it changes. */
  readonly onOpenSettings: OpenSettings;
  readonly children: ReactNode;
}): JSX.Element {
  const botsOn = useLabsExperimentEnabled(BOTS_EXPERIMENT_ID);
  const custom = useActiveCustomBot();
  const snapshot = useSharedBotsSnapshot();
  const orchestrator =
    snapshot.status === 'ready'
      ? (snapshot.bots.find((bot) => bot.botId === APP_ADVISOR_BOT_ID) ?? null)
      : null;
  const bot = botsOn ? (custom ?? orchestrator) : null;
  const value = useMemo(
    (): ReactNode =>
      bot === null ? null : (
        <DesktopBotEmptyState
          key={bot.botId}
          bot={bot}
          onOpenSettings={onOpenSettings}
        />
      ),
    [bot, onOpenSettings],
  );
  return (
    <BotEmptyStateContext.Provider value={value}>
      {children}
    </BotEmptyStateContext.Provider>
  );
}
