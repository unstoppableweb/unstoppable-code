/**
 * Every Bot chat's empty state in the Bot renderer (the Bot window and the
 * docked Bot page), the Orchestrator's included (CAN-10615): the shared
 * `BotEmptyState` with the shown Bot's setup, read through the same facts
 * reader as the Bots table (`DesktopBotFacts`). Each pencil opens the Bot's
 * settings at the tab that changes it; the Mode tile opens the chat
 * header's Bot mode dialog.
 */
import { useMemo, useState, type JSX, type ReactNode } from 'react';
import { useSharedBotsSnapshot } from '@canopy/app-state/bots';
import { APP_ADVISOR_BOT_ID } from '@canopy/protocol/chat-targets';
import type { BotRecord } from '@canopy/protocol/canopy-core/core';
import { BOTS_EXPERIMENT_ID } from '@canopy/protocol/experiments';
import {
  BOT_EMPTY_STATE_COPY,
  BotEmptyState,
  type BotEmptyStateTab,
  type BotSetupFacts,
} from '@canopy/ui-app/bots';
import { OrchestratorGlyph } from '@canopy/ui-app/orchestrator/OrchestratorGlyph';
import {
  OrchestratorName,
  useOrchestratorName,
} from '@canopy/ui-app/orchestrator/OrchestratorName';
import { BotGlyph } from '@canopy/ui-shared/components';
import { REPLAY_MASK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import { BotEmptyStateContext } from '@/components/chat/botEmptyStateContext';
import type { DesktopBotModeState } from '@/lib/bots/desktop-bot-mode';
import { useLabsExperimentEnabled } from '@/stores/labsExperimentsStore';
import { DesktopBotFacts } from './DesktopBotFacts';
import { DesktopBotModeDialog } from './DesktopBotModeControl';
import { useBotPinProjects } from './useBotPinProjects';
import { useActiveCustomBot } from './useBotWorkspace';

type OpenSettings = (tab: BotEmptyStateTab) => void;

function BotEmptyStateBody({
  bot,
  facts,
  modeState,
  onOpenSettings,
}: {
  readonly bot: BotRecord;
  readonly facts: BotSetupFacts;
  readonly modeState: DesktopBotModeState | null;
  readonly onOpenSettings: OpenSettings;
}): JSX.Element {
  const isDefault = facts.isDefault;
  const orchestratorName = useOrchestratorName();
  const [modeOpen, setModeOpen] = useState(false);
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
        pinCount={facts.pinCount}
        pinNames={facts.pinNames}
        startsWhen={facts.startsWhen}
        triggersTab={facts.triggersTab}
        {...(facts.mode === undefined || modeState === null
          ? {}
          : {
              mode: {
                label: facts.mode.label,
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
      {modeOpen && modeState !== null ? (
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

/**
 * A Bot's empty chat, read through the one facts reader the Bots table uses
 * (`DesktopBotFacts`), so the two never disagree.
 */
function DesktopBotEmptyState({
  bot,
  onOpenSettings,
}: {
  readonly bot: BotRecord;
  readonly onOpenSettings: OpenSettings;
}): JSX.Element {
  const { all: projects } = useBotPinProjects();
  return (
    <DesktopBotFacts
      bot={bot}
      isDefault={bot.botId === APP_ADVISOR_BOT_ID}
      projects={projects}
      render={(facts, modeState): ReactNode => (
        <BotEmptyStateBody
          bot={bot}
          facts={facts}
          modeState={modeState}
          onOpenSettings={onOpenSettings}
        />
      )}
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
