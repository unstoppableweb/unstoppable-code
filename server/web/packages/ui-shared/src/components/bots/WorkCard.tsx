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

/**
 * Where the work a Bot started stands. `working`: an agent turn
 * runs (or a message waits for one). `waiting`: no turn runs but a
 * background job of the agent does. `replied`: the turn ended and nothing is
 * known to run; the agent may come back. `done` and `failed` are real
 * terminal states (a workflow run). `started` and `queued` are what the
 * start receipt said when the host has nothing live to read. `held`: a Bot's
 * task waiting for a free slot, before its first turn; `stopped`: the latest
 * turn was stopped rather than finished (CAN-10389).
 */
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

/**
 * The one glyph per state (docs/design/markers.md): a reply not yet read is
 * `ready`, a read one `done`. Needs you is drawn as the attention dot instead.
 */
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

/**
 * Where the work stands, never a Badge: the word, then a 14px indicator at
 * its right, flush against the Open button, so the indicators of stacked
 * cards line up in one column whatever the word's length (the named
 * deviation from name-after-glyph in docs/design/markers.md). Needs you is the
 * orange attention dot, the size of the blue unread one.
 */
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
          // The same hourglass the task's sidebar row shows (CAN-10389).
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
  /** The kind glyph, drawn at 16px in the card's tile. */
  readonly icon: ReactNode;
  /** "Task", "Worktree", "Workflow run", or a project's name. */
  readonly kind: string;
  readonly title: string;
  readonly status: WorkCardStatus;
  readonly rows?: readonly WorkCardRow[];
  /** The work has unread chats: a reply shows the blue unread dot. */
  readonly unread?: boolean;
  /** Opens the work. Omit where the host can't open it; the button shows
   * disabled, so stacked cards keep their status in one column. */
  readonly onOpen?: () => void;
  /** The button's label: "Open" by default; a host passes "View" when the
   * button scrolls to the work's reply in this chat instead of opening it. */
  readonly openLabel?: string;
  readonly testId?: string;
}

/**
 * The detail line: the kind, then each row's value, joined by `·`. The line
 * truncates, so one tooltip on the whole line names every part, and a long
 * project never hides the branch from it.
 */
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

/**
 * One piece of work a Bot started from this chat (a Task, a chat, a
 * worktree, a workflow run), shown in the transcript where the Bot started
 * it, as a changed-files-style card: the kind's tile, the title over its
 * kind and details, then its status and Open. Pure display: the host reads
 * the status and opens the work.
 */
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
    // `data-work-card-item` lets the host join back-to-back cards into one
    // stack (desktop: the work card stack rules in globals.css).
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
          {/* The 28px button centres in the title row: the heading's two
              lines make it 39px, so the button sits 17.5px from the card's
              top and bottom. 6px past the row's 12px inset puts its end
              18px from the edge, so it reads as evenly inset. */}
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
