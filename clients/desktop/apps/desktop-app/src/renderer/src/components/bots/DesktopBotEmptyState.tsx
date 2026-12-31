import { useMemo, useState, type JSX, type ReactNode } from 'react';
import { useSharedBotsSnapshot } from '@canopy/app-state/bots';
import { APP_ADVISOR_BOT_ID } from '@canopy/protocol/chat-targets';
import type { BotRecord } from '@canopy/protocol/canopy-core/core';
import { BOTS_EXPERIMENT_ID } from '@canopy/protocol/experiments';
import {
  BotEmptyState,
  type BotEmptyStateProps,
  type BotEmptyStateTab,
  BOT_MODE_COPY,
} from '@canopy/ui-app/bots';
import { OrchestratorGlyph } from '@canopy/ui-app/orchestrator/OrchestratorGlyph';
import {
  OrchestratorName,
  useOrchestratorName,
} from '@canopy/ui-app/orchestrator/OrchestratorName';
import { BotGlyph } from '@canopy/ui-shared/components';
import { REPLAY_MASK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import { BotEmptyStateContext } from '@/components/chat/botEmptyStateContext';
import {
  useDesktopBotMode,
  useDesktopBotModesEnabled,
} from '@/lib/bots/desktop-bot-mode';
import { useLabsExperimentEnabled } from '@/stores/labsExperimentsStore';
import { DesktopBotModeDialog } from './DesktopBotModeControl';
import { useActiveCustomBot } from './useBotWorkspace';

type OpenSettings = (tab: BotEmptyStateTab) => void;

function DesktopBotEmptyState({
  bot,
  onOpenSettings,
}: {
  readonly bot: BotRecord;
  readonly onOpenSettings: OpenSettings;
}): JSX.Element {
  const isDefault = bot.botId === APP_ADVISOR_BOT_ID;
  const modesOn = useDesktopBotModesEnabled();
  const modeState = useDesktopBotMode(bot.botId, modesOn);
  const mode = modesOn ? modeState.view?.effective.mode : undefined;
  const modeLoading =
    modesOn && modeState.view === null && !modeState.loadFailed;
  const orchestratorName = useOrchestratorName();
  const [modeOpen, setModeOpen] = useState(false);
  const heroMode: BotEmptyStateProps['mode'] =
    mode === undefined
      ? modeLoading
        ? 'loading'
        : undefined
      : {
          label: BOT_MODE_COPY[mode].label,
          onEdit: (): void => {
            modeState.retry();
            setModeOpen(true);
          },
        };
  const botName = isDefault ? orchestratorName : bot.name;
  return (
    <>
      <BotEmptyState
        avatar={
          isDefault ? (
            <OrchestratorGlyph
              size="xl"
              fallback={
                <BotGlyph
                  value={{ kind: 'default' }}
                  sidebarBotId={bot.botId}
                  size="xl"
                />
              }
            />
          ) : (
            <BotGlyph value={bot.glyph} sidebarBotId={bot.botId} size="xl" />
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
        {...(heroMode === undefined ? {} : { mode: heroMode })}
        onEdit={onOpenSettings}
      />
      {modeOpen && modesOn ? (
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

export function BotEmptyStateProvider({
  onOpenSettings,
  children,
}: {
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
