'use client';

import { useState, type JSX, type ReactNode } from 'react';
import type { CanopyClient } from '@canopy/app-core';
import type { BotRecord } from '@canopy/protocol/canopy-core/core';
import { BotGlyph } from '@canopy/ui-shared/components';
import type { RemoteControlAppAdvisorChatSummary } from '@canopy/protocol/remote-control/shell';
import {
  BotActivityHeader,
  BotActivityCard,
  BotWorkPanelConnected,
  type BotWorkPanelConnectedProps,
  BotWorkTrigger,
  botWorkNeedsYou,
  useBotWorkRecord,
} from '@canopy/ui-app/bots/work';

const TEST_ID_PREFIX = 'remote-control-bot-work';

export interface WebBotWork {
  readonly activityAction: ReactNode;
  readonly aside: ReactNode;
}

export function useWebBotWork(
  client: CanopyClient,
  bot: BotRecord,
  panelId: string,
  chats: readonly RemoteControlAppAdvisorChatSummary[] | undefined,
  commandsDisabled: boolean,
  onOpenSettings: (() => void) | undefined,
  onOpenBotsList: () => void,
): WebBotWork {
  const { botId } = bot;
  const [open, setOpen] = useState(false);
  const [selectedItemId, setSelectedItemId] = useState<string | null>(null);
  const bots = client.capabilities.bots === true ? client.bots : undefined;
  const read = bots?.botWork === undefined ? undefined : bots;
  const record = useBotWorkRecord(read, botId);
  const { state } = record;
  if (read === undefined || (state.status !== 'ready' && !open))
    return { activityAction: undefined, aside: null };
  const activityAction = (
    <BotWorkTrigger
      open={open}
      needsYou={state.status === 'ready' && botWorkNeedsYou(state.items)}
      onToggle={(): void => {
        setSelectedItemId(null);
        setOpen((current) => !current);
      }}
      panelId={panelId}
      testId={`${TEST_ID_PREFIX}-trigger`}
    >
      Activity
    </BotWorkTrigger>
  );
  const replies: Pick<BotWorkPanelConnectedProps, 'questions' | 'onAnswer'> =
    open && client.capabilities.appAdvisorChats === true
      ? {
          questions: (chats ?? []).flatMap(({ chatId, pendingQuestions }) =>
            (pendingQuestions ?? []).flatMap(
              ({ requestId, answered, questions }) => {
                const question = questions[0];
                return !answered && questions.length === 1 && question
                  ? [{ chatId, requestId, question }]
                  : [];
              },
            ),
          ),
          onAnswer: async (pending, answer): Promise<boolean> => {
            if (commandsDisabled || !chats) return false;
            const receipt = await client.command('appAdvisor.answerQuestion', {
              payload: {
                botId,
                chatId: pending.chatId,
                requestId: pending.requestId,
                answers: [answer],
              },
            });
            return receipt.ok === true && !receipt.error;
          },
        }
      : {};
  const aside: JSX.Element | null = open ? (
    <div
      id={panelId}
      className="flex h-1/2 min-h-0 w-full shrink-0 flex-col @3xl:h-auto @3xl:w-80"
      data-testid={`${TEST_ID_PREFIX}-aside`}
    >
      <BotWorkPanelConnected
        key={botId}
        bots={read}
        botId={botId}
        selectedItemId={selectedItemId}
        {...replies}
        onSelectItem={setSelectedItemId}
        record={record}
        offline={commandsDisabled || chats === undefined}
        testIdPrefix={TEST_ID_PREFIX}
      >
        {(work) => (
          <BotActivityCard
            work={work}
            onOpenBotsList={onOpenBotsList}
            header={
              <BotActivityHeader
                testIdPrefix="remote-control-bot"
                name={bot.name}
                glyph={
                  <BotGlyph value={bot.glyph} sidebarBotId={botId} size="xs" />
                }
                {...(onOpenSettings
                  ? {
                      onSettings: onOpenSettings,
                      settingsLabel: 'View Bot settings',
                    }
                  : {})}
              />
            }
          />
        )}
      </BotWorkPanelConnected>
    </div>
  ) : null;
  return { activityAction, aside };
}
