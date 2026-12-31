'use client';

import type { JSX } from 'react';
import { REPLAY_MASK_CLASS } from '../lib/replay-privacy';
import { Button } from '../primitives/Button';
import { ConfirmDialog } from '../primitives/ConfirmDialog';
import { OverlayScrollArea } from '../primitives/OverlayScrollArea';
import { Stack } from '../primitives/Stack';

export const DUPLICATE_WORKFLOW_TO_RUN_AS_YOURS =
  'Duplicate the workflow to run it as yours.';

const CHANGE_SCHEDULED_MESSAGES =
  'Change or remove the scheduled messages first.';

const CHANGE_WHERE_THEY_RUN = 'Change where the schedules run first.';

const DUPLICATE_CALLED_WORKFLOW =
  "Where a schedule's workflow calls another, duplicate the called workflow and call your copy instead.";

function makeYoursSentence(count: 'one' | 'all' | 'some'): string {
  if (count === 'some')
    return "Make yours keeps the workflow schedules running with your access instead of the agent's.";
  const them = count === 'one' ? 'it' : 'them';
  return `Make ${them} yours to keep ${them} running with your access instead of the agent's.`;
}

export type ArchiveMakeYoursProblem =
  | { readonly kind: 'changed' }
  | { readonly kind: 'unchecked' }
  | { readonly kind: 'refused'; readonly message: string };

export function archiveMakeYoursProblemMessage(
  problem: ArchiveMakeYoursProblem,
): string {
  switch (problem.kind) {
    case 'changed':
      return 'These schedules changed since this warning opened. Check them, then try again.';
    case 'unchecked':
      return "The schedules couldn't be checked again, so nothing was archived. Try again.";
    case 'refused':
      return problem.message;
  }
}

export const AGENT_GRANT_ENDS =
  'Its runs lose the plugins and approval mode the agent was granted. Settings in the workflow itself still apply.';

interface AffectedSchedule {
  readonly scheduleId: string;
  readonly scheduleName: string;
  readonly workflowName: string;
  readonly kind?: 'workflow' | 'message' | 'destination';
  readonly calledWorkflow?: { readonly id: string; readonly name: string };
  readonly takeover?: { readonly agentGranted?: true };
}

function openLabel(schedule: AffectedSchedule): string {
  if (schedule.kind === 'message' || schedule.kind === 'destination')
    return 'Open schedule';
  return schedule.calledWorkflow ? 'Open called workflow' : 'Open workflow';
}

function scheduleDetail(schedule: AffectedSchedule): string | null {
  const parts = [
    ...(schedule.workflowName !== schedule.scheduleName
      ? [schedule.workflowName]
      : []),
    ...(schedule.calledWorkflow
      ? [`calls ${schedule.calledWorkflow.name}`]
      : []),
  ];
  return parts.length === 0 ? null : ` (${parts.join(', ')})`;
}

interface ArchiveScheduleWarningProps<T extends AffectedSchedule> {
  readonly schedules: readonly T[];
  readonly scope: 'chat' | 'chats' | 'task' | 'selection';
  readonly action?: 'archive' | 'delete';
  readonly onOpenWorkflow?: (schedule: T) => void;
  readonly makeYours?: boolean;
  readonly busy?: boolean;
  readonly madeYoursCount?: number;
}

export function ArchiveScheduleWarning<T extends AffectedSchedule>({
  schedules,
  scope,
  action = 'archive',
  onOpenWorkflow,
  makeYours = false,
  busy = false,
  madeYoursCount = 0,
}: ArchiveScheduleWarningProps<T>): JSX.Element | null {
  if (schedules.length === 0) return null;
  const singular = schedules.length === 1;
  const origin =
    scope === 'chat'
      ? 'this chat'
      : scope === 'chats'
        ? 'one of these chats'
        : scope === 'selection'
          ? 'a chat in your selection'
          : 'a chat in this task';
  const takenOver = makeYours
    ? schedules.filter((schedule) => schedule.takeover !== undefined)
    : [];
  const rest = makeYours
    ? schedules.filter((schedule) => schedule.takeover === undefined)
    : schedules;
  const hasWorkflow = rest.some(
    (schedule) =>
      schedule.kind !== 'message' &&
      schedule.kind !== 'destination' &&
      schedule.calledWorkflow === undefined,
  );
  const hasDestination = schedules.some(
    (schedule) => schedule.kind === 'destination',
  );
  const hasCalled = rest.some(
    (schedule) => schedule.calledWorkflow !== undefined,
  );
  const makeYoursCount =
    takenOver.length === 0
      ? undefined
      : rest.length > 0
        ? 'some'
        : singular
          ? 'one'
          : 'all';
  const grantEnds = takenOver.some(
    (schedule) => schedule.takeover?.agentGranted === true,
  );
  const hasMessage = schedules.some((schedule) => schedule.kind === 'message');
  return (
    <Stack gap="inline">
      {madeYoursCount > 0 ? (
        <p className="text-pretty" data-testid="archive-schedule-made-yours">
          {madeYoursCount === 1
            ? 'Made 1 schedule yours.'
            : `Made ${madeYoursCount} schedules yours.`}
        </p>
      ) : null}
      <p className="text-pretty">
        {singular ? 'This schedule depends' : 'These schedules depend'} on{' '}
        {origin}. Future runs may fail if you {action}{' '}
        {scope === 'chat' ? 'it' : scope === 'task' ? 'this task' : 'them'}.
        {makeYoursCount === undefined
          ? null
          : ` ${makeYoursSentence(makeYoursCount)}`}
        {grantEnds ? ` ${AGENT_GRANT_ENDS}` : null}
        {hasWorkflow ? ` ${DUPLICATE_WORKFLOW_TO_RUN_AS_YOURS}` : null}
        {hasCalled ? ` ${DUPLICATE_CALLED_WORKFLOW}` : null}
        {hasMessage ? ` ${CHANGE_SCHEDULED_MESSAGES}` : null}
        {hasDestination ? ` ${CHANGE_WHERE_THEY_RUN}` : null}
      </p>
      <OverlayScrollArea viewportClassName="max-h-36">
        <ul className="focus-rings-inset list-disc ps-5">
          {schedules.map((schedule) => (
            <li key={schedule.scheduleId} className="break-words">
              <span className={REPLAY_MASK_CLASS}>
                {schedule.scheduleName}
                {scheduleDetail(schedule)}
              </span>
              {onOpenWorkflow && (
                <Button
                  variant="ghost"
                  size="compact"
                  disabled={busy}
                  onClick={() => onOpenWorkflow(schedule)}
                >
                  {openLabel(schedule)}
                </Button>
              )}
            </li>
          ))}
        </ul>
      </OverlayScrollArea>
    </Stack>
  );
}

export function ArchiveScheduleConfirmDialog<T extends AffectedSchedule>({
  schedules,
  scope,
  action = 'archive',
  onOpenWorkflow,
  onConfirm,
  onCancel,
  onMakeYours,
  makingYours = false,
  makeYoursError,
  madeYoursCount = 0,
  ownerDocument,
}: Omit<ArchiveScheduleWarningProps<T>, 'makeYours' | 'busy'> & {
  readonly onConfirm: () => void;
  readonly onCancel: () => void;
  readonly onMakeYours?: () => void;
  readonly makingYours?: boolean;
  readonly makeYoursError?: string | null;
  readonly ownerDocument?: Document;
}): JSX.Element {
  const [schedule] = schedules;
  const verb = action === 'archive' ? 'Archive' : 'Delete';
  const makeYours =
    onMakeYours !== undefined &&
    schedules.some((candidate) => candidate.takeover !== undefined);
  const anyway = `${verb} anyway`;
  const archivesToo = schedules.every(
    (candidate) => candidate.takeover !== undefined,
  );
  const openInRows = schedules.length > 1 || makeYours;
  const confirm = makeYours ? (onMakeYours ?? onConfirm) : onConfirm;
  const object =
    scope === 'chat'
      ? 'this chat'
      : scope === 'chats'
        ? 'these chats'
        : 'this task';
  return (
    <ConfirmDialog
      title={`${verb} ${object}?`}
      message={
        <ArchiveScheduleWarning
          schedules={schedules}
          scope={scope}
          action={action}
          onOpenWorkflow={openInRows ? onOpenWorkflow : undefined}
          makeYours={makeYours}
          busy={makingYours}
          madeYoursCount={madeYoursCount}
        />
      }
      secondaryAction={
        makeYours
          ? {
              label: anyway,
              onSelect: onConfirm,
              testId: 'archive-schedule-warning-anyway',
            }
          : onOpenWorkflow && schedule && !openInRows
            ? {
                label: openLabel(schedule),
                onSelect: () => onOpenWorkflow(schedule),
              }
            : undefined
      }
      focusCancel
      destructive={action === 'delete'}
      confirmLabel={
        !makeYours
          ? anyway
          : archivesToo
            ? `Make yours and ${verb.toLowerCase()}`
            : 'Make yours'
      }
      busy={makingYours}
      busyLabel="Making yours…"
      errorMessage={makeYoursError}
      errorSource="archive-schedule-make-yours"
      confirmTestId={
        makeYours ? 'archive-schedule-warning-make-yours' : undefined
      }
      onConfirm={confirm}
      onCancel={onCancel}
      dataTestId="archive-schedule-warning"
      {...(ownerDocument ? { ownerDocument } : {})}
    />
  );
}
