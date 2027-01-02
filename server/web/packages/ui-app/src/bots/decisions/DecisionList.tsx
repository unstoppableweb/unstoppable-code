'use client';

import type { JSX } from 'react';
import type {
  BotDecisionAnswer,
  BotDecisionView,
} from '@canopy/protocol/canopy-core';
import {
  Badge,
  BotGlyph,
  EmptyState,
  EmptyStateRow,
  Heading,
  Inline,
  ListRow,
  OverlayScrollArea,
  PageHeader,
  SegmentedControl,
  Select,
  Stack,
  Surface,
} from '@canopy/ui-shared/components';
import { useBotIdentity } from '@canopy/ui-shared';
import { REPLAY_BLOCK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import { DECISIONS_COPY } from './decisions-copy';
import {
  formatDuration,
  hasUndeliveredAnswer,
  ticketLabel,
  waitedMsNow,
  type DecisionTab,
} from './decisions-model';

export interface DecisionListSection {
  readonly key: string;
  readonly label: string | null;
  readonly decisions: readonly BotDecisionView[];
}

export interface DecisionListProps {
  readonly tab: DecisionTab;
  readonly onTabChange: (tab: DecisionTab) => void;
  readonly openCount: number;
  readonly sections: readonly DecisionListSection[];
  readonly selectedId: string | null;
  readonly onSelect: (decisionId: string) => void;
  readonly botIds: readonly string[];
  readonly botFilter: string | null;
  readonly onBotFilterChange: (botId: string | null) => void;
  readonly botName: (botId: string) => string;
  readonly answerKind: (
    decision: BotDecisionView,
  ) => BotDecisionAnswer['kind'] | null;
  readonly now: number;
  readonly emptyTitle: string;
  readonly emptyBody: string | null;
  readonly fillsPage: boolean;
}

const ALL_BOTS = '__all__';

function DecisionRowLabel({
  decision,
  now,
  tab,
  botName,
  answerKind,
}: {
  readonly decision: BotDecisionView;
  readonly now: number;
  readonly tab: DecisionTab;
  readonly botName: string;
  readonly answerKind: BotDecisionAnswer['kind'] | null;
}): JSX.Element | null {
  if (tab === 'answered') {
    if (hasUndeliveredAnswer(decision))
      return (
        <Badge tone="warning" size="compact">
          {DECISIONS_COPY.delivery.undeliverable(botName)}
        </Badge>
      );
    if (decision.state === 'withdrawn')
      return <Badge size="compact">{DECISIONS_COPY.withdrawn}</Badge>;
    if (decision.state === 'replaced')
      return <Badge size="compact">{DECISIONS_COPY.replaced}</Badge>;
    return answerKind === null ? null : (
      <Badge tone="success" size="compact">
        {DECISIONS_COPY.answerKinds[answerKind]}
      </Badge>
    );
  }
  const waited = formatDuration(waitedMsNow(decision, now));
  return (
    <Badge
      tone={decision.state === 'open' ? 'warning' : 'neutral'}
      size="compact"
    >
      {DECISIONS_COPY.waited(waited)}
    </Badge>
  );
}

function DecisionRow({
  decision,
  selected,
  onSelect,
  answerKind,
  now,
  tab,
}: {
  readonly decision: BotDecisionView;
  readonly selected: boolean;
  readonly onSelect: (decisionId: string) => void;
  readonly answerKind: BotDecisionAnswer['kind'] | null;
  readonly now: number;
  readonly tab: DecisionTab;
}): JSX.Element {
  const identity = useBotIdentity(decision.botId);
  const ticket = decision.content.links.ticket;
  const name = identity?.name ?? DECISIONS_COPY.botUnknown;
  const source = [name, ticket === undefined ? null : ticketLabel(ticket)]
    .filter((part) => part !== null)
    .join(' · ');
  return (
    <ListRow
      size="lg"
      selected={selected}
      onClick={(): void => onSelect(decision.decisionId)}
      aria-current={selected ? 'true' : undefined}
      data-testid={`decisions-row-${decision.decisionId}`}
      icon={
        identity === null ? undefined : (
          <BotGlyph value={identity.glyph} botId={identity.botId} size="xs" />
        )
      }
      trailing={
        <DecisionRowLabel
          decision={decision}
          now={now}
          tab={tab}
          botName={name}
          answerKind={answerKind}
        />
      }
      description={
        <span className={`${REPLAY_BLOCK_CLASS} line-clamp-2 text-pretty`}>
          {DECISIONS_COPY.blocks}: {decision.content.blocks}
        </span>
      }
    >
      <span className="block truncate text-xs fg-tertiary">{source}</span>
      <span className={`${REPLAY_BLOCK_CLASS} block text-pretty`}>
        {decision.content.title}
      </span>
    </ListRow>
  );
}

export function DecisionList({
  tab,
  onTabChange,
  openCount,
  sections,
  selectedId,
  onSelect,
  botIds,
  botFilter,
  onBotFilterChange,
  botName,
  answerKind,
  now,
  emptyTitle,
  emptyBody,
  fillsPage,
}: DecisionListProps): JSX.Element {
  const empty = sections.every((section) => section.decisions.length === 0);
  return (
    <div
      className="flex h-full min-h-0 flex-col gap-3"
      data-testid="decisions-list"
    >
      <Surface variant="section" padding="toolbar-compact" gap="item">
        <PageHeader
          title={DECISIONS_COPY.title}
          tabs={
            <SegmentedControl<DecisionTab>
              label={DECISIONS_COPY.title}
              semantics="tabs"
              width="content"
              value={tab}
              onChange={onTabChange}
              options={[
                {
                  value: 'open',
                  label: DECISIONS_COPY.tabs.open,
                  trailing:
                    openCount > 0 ? (
                      <span className="pl-1.5 tabular-nums fg-tertiary">
                        {openCount}
                      </span>
                    ) : undefined,
                  dataTestId: 'decisions-tab-open',
                },
                {
                  value: 'answered',
                  label: DECISIONS_COPY.tabs.answered,
                  dataTestId: 'decisions-tab-answered',
                },
              ]}
            />
          }
        />
        {botIds.length > 1 ? (
          <Inline gap="inline">
            <Select
              aria-label={DECISIONS_COPY.botFilterLabel}
              data-testid="decisions-bot-filter"
              value={botFilter ?? ALL_BOTS}
              onValueChange={(value): void =>
                onBotFilterChange(value === ALL_BOTS ? null : value)
              }
              options={[
                { value: ALL_BOTS, label: DECISIONS_COPY.allBots },
                ...botIds.map((botId) => ({
                  value: botId,
                  label: botName(botId),
                })),
              ]}
            />
          </Inline>
        ) : null}
      </Surface>
      {fillsPage ? (
        <div className="flex min-h-0 flex-1 items-center justify-center">
          <EmptyState
            title={emptyTitle}
            subtitle={emptyBody ?? undefined}
            testId="decisions-empty"
          />
        </div>
      ) : (
        <OverlayScrollArea className="min-h-0 flex-1">
          <div className="px-2 pb-4">
            {empty ? (
              <div className="px-2 py-4">
                <Stack gap="tight">
                  <Heading level={2} variant="title">
                    {emptyTitle}
                  </Heading>
                  {emptyBody === null ? null : (
                    <EmptyStateRow title={emptyBody} />
                  )}
                </Stack>
              </div>
            ) : (
              sections.map((section) =>
                section.decisions.length === 0 ? null : (
                  <section
                    key={section.key}
                    aria-label={section.label ?? undefined}
                    data-testid={`decisions-section-${section.key}`}
                  >
                    {section.label === null ? null : (
                      <div className="px-2 pt-3 pb-1">
                        <Heading level={2} variant="label">
                          {section.label}
                        </Heading>
                      </div>
                    )}
                    <Stack gap="tight" as="div">
                      {section.decisions.map((decision) => (
                        <DecisionRow
                          key={decision.decisionId}
                          decision={decision}
                          selected={decision.decisionId === selectedId}
                          onSelect={onSelect}
                          answerKind={answerKind(decision)}
                          now={now}
                          tab={tab}
                        />
                      ))}
                    </Stack>
                  </section>
                ),
              )
            )}
          </div>
        </OverlayScrollArea>
      )}
    </div>
  );
}
