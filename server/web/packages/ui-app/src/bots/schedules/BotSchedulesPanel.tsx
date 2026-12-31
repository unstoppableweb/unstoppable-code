'use client';

import { Fragment, useMemo, type JSX, type ReactNode } from 'react';
import type { BotScheduleRow } from '@canopy/protocol/bots/bot-schedules';
import { describeSchedule } from '@canopy/ui-shared/lib/schedule-presets';
import { formatRelativeTime } from '@canopy/ui-shared/lib/format-relative-time';
import {
  DelayedLoadingPlaceholder,
  EmptyState,
  ErrorState,
  Notice,
  SettingsRowsRow,
  SettingsRowsSection,
  Skeleton,
  Stack,
  StatusLabel,
} from '@canopy/ui-shared/components';
import { ScheduleIcon } from '@canopy/ui-shared/icons/AppIcons';
import {
  REPLAY_BLOCK_CLASS,
  REPLAY_MASK_CLASS,
} from '@canopy/ui-shared/lib/replay-privacy';
import {
  formatNextRun,
  formatOneTimeTrigger,
} from '../../workflows/workflow-time';
import { BOT_SCHEDULES_COPY as COPY } from '../bots-copy';
import { friendlyTimeZone, knowsTimeZone } from './friendly-time-zone';

export type BotSchedulesState =
  | { readonly status: 'loading' }
  | { readonly status: 'ok'; readonly rows: readonly BotScheduleRow[] }
  | { readonly status: 'off' }
  | { readonly status: 'unreadable' };

export interface BotScheduleActions {
  readonly setEnabled: (id: string, enabled: boolean) => void;
  readonly review: (id: string) => void;
  readonly edit: (id: string) => void;
  readonly remove: (id: string) => void;
  readonly create: () => void;
}

export interface BotSchedulesPanelProps {
  readonly schedules: BotSchedulesState;
  readonly timeZone: string;
  readonly now: number;
  readonly onRetry: () => void;
  readonly testIdPrefix: string;
}

export function BotSchedulesPanel(props: BotSchedulesPanelProps): JSX.Element {
  const { schedules, timeZone, now, onRetry } = props;
  const prefix = `${props.testIdPrefix}-schedules`;
  const zone = useMemo(
    () => (knowsTimeZone(timeZone) ? timeZone : null),
    [timeZone],
  );

  let body: ReactNode;
  switch (schedules.status) {
    case 'loading':
      body = (
        <DelayedLoadingPlaceholder>
          <Skeleton loading label={COPY.loading} testId={`${prefix}-skeleton`}>
            <div className="min-h-32" />
          </Skeleton>
        </DelayedLoadingPlaceholder>
      );
      break;
    case 'off':
      body = (
        <Notice intent="neutral" data-testid={`${prefix}-off`}>
          {COPY.off}
        </Notice>
      );
      break;
    case 'unreadable':
      body = (
        <ErrorState
          space="panel"
          message={COPY.loadFailed}
          onRetry={onRetry}
          testId={`${prefix}-load-error`}
          retryTestId={`${prefix}-retry`}
        />
      );
      break;
    case 'ok':
      body =
        schedules.rows.length === 0 ? (
          <div className="flex min-h-64 flex-col items-center pb-8 pt-16">
            <EmptyState
              testId={`${prefix}-empty`}
              art={ScheduleIcon}
              title={COPY.emptyTitle}
              spacing="relaxed"
              subtitle={
                <Stack gap="tight" align="center">
                  <span
                    className="fg-tertiary"
                    data-testid={`${prefix}-time-zone`}
                  >
                    {COPY.timeZone(friendlyTimeZone(timeZone))}
                  </span>
                </Stack>
              }
              inset="none"
            />
          </div>
        ) : (
          <SettingsRowsSection dataTestId={`${prefix}-section`}>
            {schedules.rows.map((row) => (
              <ScheduleRow
                key={row.id}
                row={row}
                now={now}
                zone={zone}
                prefix={prefix}
              />
            ))}
          </SettingsRowsSection>
        );
      break;
  }

  return (
    <div data-testid={`${prefix}-panel`}>
      <Stack gap="section">
        <Notice
          intent="neutral"
          title={COPY.readOnly.title}
          data-testid={`${prefix}-read-only`}
        >
          {COPY.readOnly.body}
        </Notice>
        {body}
        {schedules.status === 'ok' && schedules.rows.length > 0 ? (
          <p
            className="text-xs fg-tertiary"
            data-testid={`${prefix}-time-zone`}
          >
            {COPY.timeZone(friendlyTimeZone(timeZone))}
          </p>
        ) : null}
      </Stack>
    </div>
  );
}

function ScheduleRow({
  row,
  now,
  zone,
  prefix,
}: {
  readonly row: BotScheduleRow;
  readonly now: number;
  readonly zone: string | null;
  readonly prefix: string;
}): JSX.Element {
  const id = `${prefix}-row-${row.id}`;
  const name = <span className={REPLAY_MASK_CLASS}>{row.name}</span>;
  return (
    <SettingsRowsRow
      label={name}
      description={
        <span className="flex flex-col">
          <span data-testid={`${id}-when`}>{whenLine(row, zone)}</span>
          <span data-testid={`${id}-status`}>{statusLine(row, now, zone)}</span>
        </span>
      }
      dataTestId={id}
    />
  );
}

function whenLine(row: BotScheduleRow, zone: string | null): ReactNode {
  const described = describeSchedule(row.schedule);
  switch (described.kind) {
    case 'cron': {
      const cron = (
        <code className={`font-mono ${REPLAY_BLOCK_CLASS}`}>
          {described.expression}
        </code>
      );
      if (described.words === null) return cron;
      return described.showCron ? (
        <>
          {described.words} · {cron}
        </>
      ) : (
        described.words
      );
    }
    case 'once': {
      const at =
        zone === null
          ? ''
          : formatOneTimeTrigger(Date.parse(described.runAt), undefined, zone);
      return at === '' ? COPY.onceUnknownTime : COPY.once(at);
    }
    case 'unknown':
      return COPY.unknownSchedule;
  }
}

function statusLine(
  row: BotScheduleRow,
  now: number,
  zone: string | null,
): ReactNode {
  const parts: ReactNode[] = [];
  const { status } = row;
  switch (status.kind) {
    case 'held':
      parts.push(COPY.statusOff, COPY.held[status.hold]);
      break;
    case 'off':
      parts.push(COPY.statusOff);
      if (status.reason !== undefined) parts.push(status.reason);
      break;
    case 'waiting-for-usage-limit':
      parts.push(COPY.waitingForUsageLimit);
      break;
    case 'waiting-for-credits':
      parts.push(
        <StatusLabel key="credits" tone="attention">
          {COPY.waitingForCredits}
        </StatusLabel>,
      );
      break;
    case 'on':
      parts.push(COPY.statusOn);
      break;
  }
  if (row.nextRunAt !== undefined && zone !== null) {
    const next = formatNextRun(Date.parse(row.nextRunAt), now, undefined, zone);
    if (next !== '') parts.push(COPY.next(next));
  }
  if (row.lastResult !== undefined) {
    const age = formatRelativeTime(row.lastResult.completedAt, now);
    parts.push(COPY.lastRun[row.lastResult.status](age));
  }
  return parts.flatMap((part, index) =>
    index === 0
      ? [part]
      : [<Fragment key={`sep-${String(index)}`}> · </Fragment>, part],
  );
}
