'use client';

import type { JSX, ReactNode } from 'react';
import type { BotsClient } from '@canopy/app-core';
import type { BotWorkItem, BotWorkLink } from '@canopy/protocol/canopy-core';
import {
  useBotWorkController,
  type BotWorkChange,
  type useBotWorkRecord,
} from './bot-work-controller';
import { botWorkSection, type BotWorkDecisionEntry } from './BotWorkPanel';
import type { ActivityCardRow } from '../../code/activity/ActivityCardView';
import { BotWorkItemView } from './BotWorkItemView';

export interface BotWorkPanelConnectedProps extends BotWorkDecisionEntry {
  readonly bots: BotsClient | undefined;
  readonly botId: string;
  readonly record: ReturnType<typeof useBotWorkRecord>;
  readonly selectedItemId: string | null;
  readonly onSelectItem: (itemId: string | null) => void;
  readonly children: (work: ActivityCardRow | undefined) => ReactNode;
  readonly originLabel?: (item: BotWorkItem) => string | null;
  readonly onOpenLink?: (item: BotWorkItem, link: BotWorkLink) => void;
  readonly onOpenOrigin?: (item: BotWorkItem) => void;
  readonly onChanged?: (event: BotWorkChange) => void;
  readonly testIdPrefix?: string;
}

export function BotWorkPanelConnected({
  bots,
  botId,
  record,
  decisionWaits,
  onOpenDecision,
  selectedItemId,
  onSelectItem,
  children,
  originLabel,
  onOpenLink,
  onOpenOrigin,
  onChanged,
  testIdPrefix = 'bot-work',
}: BotWorkPanelConnectedProps): JSX.Element {
  const { item, actions, busy, problem } = useBotWorkController({
    bots,
    botId,
    record,
    selectedItemId,
    onSelectItem,
    onChanged,
  });
  const decisions: BotWorkDecisionEntry = {
    ...(decisionWaits === undefined ? {} : { decisionWaits }),
    ...(onOpenDecision === undefined ? {} : { onOpenDecision }),
  };
  const { state, refresh } = record;

  const dismiss = (): void => onSelectItem(null);
  return (
    <>
      {children(
        bots?.botWork
          ? botWorkSection(
              state,
              onSelectItem,
              refresh,
              testIdPrefix,
              decisions,
            )
          : undefined,
      )}
      {item && state.status === 'ready' && (
        <BotWorkItemView
          key={item.itemId}
          item={item}
          now={Date.now()}
          checkInsEnabled={state.checkIns.enabled}
          {...decisions}
          {...(actions ? { actions } : {})}
          busy={busy}
          problem={problem}
          originLabel={originLabel?.(item) ?? null}
          {...(onOpenLink
            ? {
                onOpenLink: (link: BotWorkLink) => {
                  if (link.kind === 'chat') dismiss();
                  onOpenLink(item, link);
                },
              }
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
    </>
  );
}
