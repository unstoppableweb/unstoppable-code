'use client';

import type { JSX, ReactNode } from 'react';
import type { BotsClient } from '@canopy/app-core';
import type {
  BotWorkItem,
  BotWorkLink,
  BotWorkQuestion,
} from '@canopy/protocol/canopy-core';
import {
  BotWorkQuestionDialog,
  type AnswerBotWorkQuestion,
} from './BotWorkQuestionDialog';
import {
  useBotWorkController,
  type BotWorkChange,
  type useBotWorkRecord,
} from './bot-work-controller';
import { botWorkSection } from './BotWorkPanel';
import type { ActivityCardRow } from '../../code/activity/ActivityCardView';
import { BotWorkItemView } from './BotWorkItemView';

export interface BotWorkPanelConnectedProps {
  readonly bots: BotsClient | undefined;
  readonly botId: string;
  readonly questions?: readonly BotWorkQuestion[];
  readonly onAnswer?: AnswerBotWorkQuestion;
  readonly record: ReturnType<typeof useBotWorkRecord>;
  readonly selectedItemId: string | null;
  readonly onSelectItem: (itemId: string | null) => void;
  readonly children: (work: ActivityCardRow | undefined) => ReactNode;
  readonly offline?: boolean;
  readonly originLabel?: (item: BotWorkItem) => string | null;
  readonly onOpenLink?: (item: BotWorkItem, link: BotWorkLink) => void;
  readonly onOpenOrigin?: (item: BotWorkItem) => void;
  readonly onChanged?: (event: BotWorkChange) => void;
  readonly testIdPrefix?: string;
}

export function BotWorkPanelConnected({
  bots,
  botId,
  questions,
  onAnswer,
  record,
  selectedItemId,
  onSelectItem,
  children,
  offline = false,
  originLabel,
  onOpenLink,
  onOpenOrigin,
  onChanged,
  testIdPrefix = 'bot-work',
}: BotWorkPanelConnectedProps): JSX.Element {
  const { item, actions, busy, problem, pending, canCompleteUnlinked } =
    useBotWorkController({
      bots,
      botId,
      questions,
      canAnswer: onAnswer !== undefined,
      record,
      selectedItemId,
      onSelectItem,
      offline,
      onChanged,
    });
  const { state, refresh } = record;

  const dismiss = (): void => onSelectItem(null);
  return (
    <>
      {children(
        bots?.botWork
          ? botWorkSection(state, onSelectItem, refresh, testIdPrefix)
          : undefined,
      )}
      {!pending && item && state.status === 'ready' && (
        <BotWorkItemView
          key={item.itemId}
          item={item}
          now={Date.now()}
          checkInsEnabled={state.checkIns.enabled}
          canCompleteUnlinked={canCompleteUnlinked}
          {...(actions ? { actions } : {})}
          busy={busy}
          problem={problem}
          originLabel={originLabel?.(item) ?? null}
          {...(onOpenLink
            ? { onOpenLink: (link: BotWorkLink) => onOpenLink(item, link) }
            : {})}
          {...(onOpenOrigin
            ? {
                onOpenOrigin: () => {
                  dismiss();
                  onOpenOrigin(item);
                },
              }
            : {})}
          onClose={dismiss}
          testIdPrefix={testIdPrefix}
        />
      )}
      {pending && item && onAnswer && (
        <BotWorkQuestionDialog
          key={pending.chatId + '/' + pending.requestId}
          offline={offline}
          pending={pending}
          {...(actions ? { actions } : {})}
          taskBusy={busy}
          problem={problem}
          testIdPrefix={testIdPrefix}
          item={item}
          onAnswer={onAnswer}
          onLateReply={refresh}
          onClose={() => {
            onSelectItem(null);
            refresh();
          }}
        />
      )}
    </>
  );
}
