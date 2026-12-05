'use client';

import type { JSX, ReactNode } from 'react';
import { Badge, Dot, type BadgeTone } from '../../primitives/Badge';
import { Button } from '../../primitives/Button';
import { Fact, FactList } from '../../primitives/FactList';
import { Surface } from '../../primitives/Surface';
import { REPLAY_BLOCK_CLASS } from '../../lib/replay-privacy';

/**
 * Where the work a Bot started stands. `working`: an agent turn
 * runs (or a message waits for one). `waiting`: no turn runs but a
 * background job of the agent does. `replied`: the turn ended and nothing is
 * known to run; the agent may come back. `done` and `failed` are real
 * terminal states (a workflow run). `started` and `queued` are what the
 * start receipt said when the host has nothing live to read.
 */
export type WorkCardStatus =
  | 'working'
  | 'waiting'
  | 'replied'
  | 'done'
  | 'needs-you'
  | 'failed'
  | 'started'
  | 'queued';

const STATUS_LABEL: Record<WorkCardStatus, string> = {
  working: 'Working',
  waiting: 'Waiting',
  replied: 'Replied',
  done: 'Done',
  'needs-you': 'Needs you',
  failed: 'Failed',
  started: 'Started',
  queued: 'Queued',
};

const STATUS_TONE: Record<WorkCardStatus, BadgeTone> = {
  working: 'info',
  waiting: 'neutral',
  replied: 'neutral',
  done: 'success',
  'needs-you': 'warning',
  failed: 'danger',
  started: 'neutral',
  queued: 'neutral',
};

export interface WorkCardRow {
  readonly label: string;
  readonly value: string;
  /** A branch, an id or a path. */
  readonly mono?: boolean;
}

export interface WorkCardProps {
  /** The 14px kind glyph. */
  readonly icon: ReactNode;
  /** "Task", "Worktree", "Workflow run", or a project's name. */
  readonly kind: string;
  readonly title: string;
  readonly status: WorkCardStatus;
  /**
   * Replaces the status pill's text, keeping its tone: "Replied ↓" when the
   * work's result was posted below in this chat.
   */
  readonly statusLabel?: string;
  readonly rows?: readonly WorkCardRow[];
  /** The work has unread chats: a dot after the status pill. */
  readonly unread?: boolean;
  /** Opens the work. Omit where the host can't open it; no button shows. */
  readonly onOpen?: () => void;
  /** The button's label: "Open" by default; a host passes "View" when the
   * button scrolls to the work's reply in this chat instead of opening it. */
  readonly openLabel?: string;
  readonly testId?: string;
}

/**
 * One piece of work a Bot started from this chat (a Task, a chat, a
 * worktree, a workflow run), shown in the transcript where the Bot started
 * it. Pure display: the host reads the status and opens the work.
 */
export function WorkCard({
  icon,
  kind,
  title,
  status,
  statusLabel,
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
      <Surface
        variant="base"
        corner="16"
        padding="compact"
        data-testid={testId}
        data-work-card-status={status}
        className="max-w-xl"
      >
        <div className="flex items-end gap-3">
          <div className="flex min-w-0 flex-1 flex-col gap-1.5">
            <div className="flex min-w-0 items-center gap-1.5 text-xs fg-tertiary">
              <span className="flex flex-shrink-0 items-center" aria-hidden>
                {icon}
              </span>
              <span className={`truncate ${REPLAY_BLOCK_CLASS}`}>{kind}</span>
            </div>
            <div
              className={`truncate text-s font-medium fg-primary ${REPLAY_BLOCK_CLASS}`}
              title={title}
            >
              {title}
            </div>
            <FactList rowGap="0.5" columnGap="3">
              <Fact label="Status">
                <span className="inline-flex items-center gap-1.5">
                  <Badge tone={STATUS_TONE[status]}>
                    {statusLabel ?? STATUS_LABEL[status]}
                  </Badge>
                  {unread ? <Dot tone="unread" label="Unread" /> : null}
                </span>
              </Fact>
              {rows.map((row) => (
                <Fact
                  key={row.label}
                  label={row.label}
                  mono={row.mono}
                  title={row.value}
                  fit="truncate"
                >
                  <span className={REPLAY_BLOCK_CLASS}>{row.value}</span>
                </Fact>
              ))}
            </FactList>
          </div>
          {onOpen !== undefined ? (
            <Button
              variant="secondary"
              size="compact"
              className="flex-shrink-0"
              data-testid={`${testId}-open`}
              onClick={onOpen}
            >
              {openLabel}
            </Button>
          ) : null}
        </div>
      </Surface>
    </div>
  );
}
