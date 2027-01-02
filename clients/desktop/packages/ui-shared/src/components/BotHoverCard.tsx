import type { JSX, ReactNode } from 'react';
import {
  AppAdvisorWatcherIcon,
  CircleCheckIcon,
  QuestionMarkIcon,
  TimeFliesIcon,
} from '../icons/AppIcons';
import { formatCompactAge } from '../lib/format-relative-time';
import { REPLAY_MASK_CLASS } from '../lib/replay-privacy';
import { useMinuteClock } from '../lib/useMinuteClock';
import { Dot } from '../primitives/Badge';
import { DOT_BASE_CLASS } from '../lib/badge';
import { CometSpinner } from '../primitives/CometSpinner';
import { HoverCardIconSlot } from './HoverCardIconSlot';
import {
  PR_STATUS_ICONS,
  prHasSuccessIndicator,
  prStatusColorClass,
  prStatusIconKind,
  type WorktreeRowPrStatus,
} from './pr-status-glyph';

export interface BotHoverCardTask {
  readonly id: string;
  readonly title: string;
  readonly pr?: WorktreeRowPrStatus;
}

export interface BotHoverCardFacts {
  readonly working: boolean | null;
  readonly workingTitle?: string;
  readonly workingSince?: number;
  readonly lastReplyAt?: number;
  readonly unreadCount: number;
  readonly needsYou: boolean;
  readonly tasks: readonly BotHoverCardTask[] | null;
  readonly nextRun?: { readonly name: string; readonly when: string };
  readonly scheduleCount: number;
  readonly watcherCount: number;
}

const MAX_TASKS = 3;

function Line({
  icon,
  children,
  testId,
  iconClassName = 'fg-tertiary',
}: {
  icon: ReactNode;
  children: ReactNode;
  testId: string;
  iconClassName?: string;
}): JSX.Element {
  return (
    <div className="flex min-w-0 items-start gap-2" data-testid={testId}>
      <HoverCardIconSlot>
        <span className={`inline-flex ${iconClassName}`}>{icon}</span>
      </HoverCardIconSlot>
      <span className="min-w-0 break-words fg-secondary">{children}</span>
    </div>
  );
}

function Divider(): JSX.Element {
  return (
    <div
      aria-hidden="true"
      className="-my-0.5 h-[var(--border-hairline)] shrink-0 bg-line-quaternary"
    />
  );
}

function TaskLine({ task }: { task: BotHoverCardTask }): JSX.Element {
  const pr = task.pr;
  const glyph = pr
    ? { ...pr, checkStatus: pr.ciStatus ?? pr.checkStatus }
    : null;
  const PrIcon = glyph ? PR_STATUS_ICONS[prStatusIconKind(glyph)] : null;
  const passing = prHasSuccessIndicator(pr);
  return (
    <div
      className="flex min-w-0 items-center gap-2"
      data-testid="bot-hover-card-task"
    >
      <HoverCardIconSlot>
        {glyph && PrIcon ? (
          <span
            className={`inline-flex ${passing ? 'fg-success' : prStatusColorClass(glyph, 'fg-tertiary')}`}
          >
            {passing ? <CircleCheckIcon size={14} /> : <PrIcon size={14} />}
          </span>
        ) : (
          <span className={`${DOT_BASE_CLASS} bg-line-secondary`} />
        )}
      </HoverCardIconSlot>
      <span className={`${REPLAY_MASK_CLASS} truncate-fade fg-secondary`}>
        {task.title}
      </span>
    </div>
  );
}

export function BotHoverCardBody({
  name,
  glyph,
  facts,
}: {
  name: string;
  glyph: ReactNode;
  facts: BotHoverCardFacts;
}): JSX.Element {
  const now = useMinuteClock();
  const tasks = facts.tasks;
  const shown = tasks?.slice(0, MAX_TASKS) ?? [];
  const more = (tasks?.length ?? 0) - shown.length;
  const age = (at: number): string => formatCompactAge(at, now);
  const status: ReactNode =
    facts.working === null ? null : facts.working ? (
      <>
        {facts.workingTitle ? (
          <>
            Working on{' '}
            <span className={REPLAY_MASK_CLASS}>{facts.workingTitle}</span>
          </>
        ) : (
          'Working'
        )}
        {facts.workingSince !== undefined && ` · ${age(facts.workingSince)}`}
      </>
    ) : facts.lastReplyAt !== undefined ? (
      `Idle · last reply ${age(facts.lastReplyAt)} ago`
    ) : null;
  const hasStatus = status !== null || facts.needsYou || facts.unreadCount > 0;
  const hasActivity =
    tasks === null ||
    shown.length > 0 ||
    facts.nextRun !== undefined ||
    facts.watcherCount > 0;
  return (
    <div
      className="flex select-text flex-col gap-2.5 text-xs"
      data-testid="bot-hover-card"
      data-bot-name-only={!hasStatus && !hasActivity ? '' : undefined}
    >
      <div className="flex min-w-0 items-center gap-2">
        <HoverCardIconSlot>{glyph}</HoverCardIconSlot>
        <span
          className={`${REPLAY_MASK_CLASS} min-w-0 break-words font-medium fg-primary`}
        >
          {name}
        </span>
      </div>
      {hasStatus && <Divider />}
      {status !== null && (
        <Line
          icon={
            facts.working ? (
              <CometSpinner sizePx={12} tone="primary" />
            ) : (
              <span className={`${DOT_BASE_CLASS} bg-line-secondary`} />
            )
          }
          testId="bot-hover-card-status"
        >
          {status}
        </Line>
      )}
      {facts.needsYou && (
        <Line
          icon={<QuestionMarkIcon size={14} />}
          iconClassName="fg-warning"
          testId="bot-hover-card-needs-you"
        >
          Needs you: a question or approval is waiting
        </Line>
      )}
      {facts.unreadCount > 0 && (
        <Line icon={<Dot tone="unread" />} testId="bot-hover-card-unread">
          {facts.unreadCount === 1
            ? '1 unread reply'
            : `${facts.unreadCount} unread replies`}
        </Line>
      )}
      {hasActivity && <Divider />}
      {tasks === null ? (
        <span className="fg-tertiary" data-testid="bot-hover-card-tasks-failed">
          Couldn’t read the tasks this Bot is driving
        </span>
      ) : (
        shown.length > 0 && (
          <div className="flex flex-col gap-1.5">
            <span className="text-2xs fg-tertiary">
              {tasks.length === 1
                ? 'Driving 1 task'
                : `Driving ${tasks.length} tasks`}
            </span>
            {shown.map((task) => (
              <TaskLine key={task.id} task={task} />
            ))}
            {more > 0 && (
              <span className="pl-6 text-2xs fg-tertiary">{`+${more} more`}</span>
            )}
          </div>
        )
      )}
      {facts.nextRun !== undefined && (
        <Line
          icon={<TimeFliesIcon size={14} />}
          testId="bot-hover-card-next-run"
        >
          <span>
            Next run: {facts.nextRun.when}
            <span className="block text-2xs fg-tertiary">
              <span className={REPLAY_MASK_CLASS}>{facts.nextRun.name}</span>
              {facts.scheduleCount > 1
                ? ` · ${facts.scheduleCount} schedules`
                : ''}
            </span>
          </span>
        </Line>
      )}
      {facts.watcherCount > 0 && (
        <Line
          icon={<AppAdvisorWatcherIcon size="sm" />}
          testId="bot-hover-card-watchers"
        >
          {facts.watcherCount === 1
            ? '1 watcher active'
            : `${facts.watcherCount} watchers active`}
        </Line>
      )}
    </div>
  );
}
