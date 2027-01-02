'use client';

import type { JSX, ReactNode } from 'react';
import { Dot } from '../../primitives/Badge';
import { HourglassIcon } from '../../icons/AppIcons';
import { StatusGlyph } from '../../primitives/StatusGlyph';
import type { StatusGlyphState } from '../../lib/status-glyph';
import { Button } from '../../primitives/Button';
import {
  TranscriptCard,
  TranscriptCardHeader,
  TranscriptCardHeading,
} from '../chat/TranscriptCard';
import { REPLAY_BLOCK_CLASS } from '../../lib/replay-privacy';

export type WorkCardStatus =
  | 'working'
  | 'waiting'
  | 'replied'
  | 'done'
  | 'needs-you'
  | 'failed'
  | 'started'
  | 'queued'
  | 'held'
  | 'stopped';

const STATUS_LABEL: Record<WorkCardStatus, string> = {
  working: 'Working',
  waiting: 'Waiting',
  replied: 'Replied',
  done: 'Done',
  'needs-you': 'Needs you',
  failed: 'Failed',
  started: 'Started',
  queued: 'Queued',
  held: 'Waiting',
  stopped: 'Stopped',
};

function statusGlyphState(
  status: WorkCardStatus,
  unread: boolean,
): StatusGlyphState {
  switch (status) {
    case 'working':
    case 'waiting':
      return 'running';
    case 'replied':
      return unread ? 'ready' : 'done';
    case 'done':
      return 'done';
    case 'needs-you':
      return 'needs-you';
    case 'failed':
      return 'failed';
    case 'stopped':
      return 'cancelled';
    case 'held':
    case 'started':
    case 'queued':
      return 'queued';
  }
}

function WorkCardStatusBlock({
  status,
  label,
  unread,
}: {
  readonly status: WorkCardStatus;
  readonly label: string;
  readonly unread: boolean;
}): JSX.Element {
  return (
    <span className="flex shrink-0 items-center gap-2.5 text-xs font-medium fg-secondary">
      <span className="whitespace-nowrap">{label}</span>
      <span className="flex size-3.5 items-center justify-center">
        {status === 'needs-you' ? (
          <Dot tone="attention" />
        ) : status === 'held' ? (
          <span className="inline-flex fg-tertiary">
            <HourglassIcon size="sm" />
          </span>
        ) : (
          <StatusGlyph
            state={statusGlyphState(status, unread)}
            size={14}
            spinnerSize={12}
            {...(status === 'replied' && unread ? { label: 'Unread' } : {})}
          />
        )}
      </span>
    </span>
  );
}

export interface WorkCardRow {
  readonly label: string;
  readonly value: string;
}

export interface WorkCardProps {
  readonly icon: ReactNode;
  readonly kind: string;
  readonly title: string;
  readonly status: WorkCardStatus;
  readonly rows?: readonly WorkCardRow[];
  readonly unread?: boolean;
  readonly onOpen?: () => void;
  readonly openLabel?: string;
  readonly testId?: string;
}

function WorkCardDetail({
  kind,
  rows,
}: {
  readonly kind: string;
  readonly rows: readonly WorkCardRow[];
}): JSX.Element {
  const full = [kind, ...rows.map((row) => `${row.label}: ${row.value}`)].join(
    ' · ',
  );
  return (
    <span className={REPLAY_BLOCK_CLASS} title={full}>
      {kind}
      {rows.map((row) => (
        <span key={row.label}>
          <span aria-hidden="true"> · </span>
          {row.value}
        </span>
      ))}
    </span>
  );
}

export function WorkCard({
  icon,
  kind,
  title,
  status,
  rows = [],
  unread = false,
  onOpen,
  openLabel = 'Open',
  testId = 'work-card',
}: WorkCardProps): JSX.Element {
  return (
    <div className="pt-1" data-work-card-item="">
      <TranscriptCard data-testid={testId} data-work-card-status={status}>
        <TranscriptCardHeader>
          <TranscriptCardHeading
            icon={icon}
            title={
              <span className={REPLAY_BLOCK_CLASS} title={title}>
                {title}
              </span>
            }
            detail={<WorkCardDetail kind={kind} rows={rows} />}
          />
          <span className="ml-auto flex shrink-0 items-center gap-6 pr-1.5">
            <WorkCardStatusBlock
              status={status}
              label={STATUS_LABEL[status]}
              unread={unread}
            />
            <Button
              variant="secondary"
              size="compact"
              data-testid={`${testId}-open`}
              disabled={onOpen === undefined}
              onClick={onOpen}
            >
              {openLabel}
            </Button>
          </span>
        </TranscriptCardHeader>
      </TranscriptCard>
    </div>
  );
}
