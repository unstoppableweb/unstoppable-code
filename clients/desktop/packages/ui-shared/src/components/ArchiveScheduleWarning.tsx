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
  'Where a schedule’s workflow calls another, duplicate the called workflow and call your copy instead.';

interface AffectedSchedule {
  readonly scheduleId: string;
  readonly scheduleName: string;
  readonly workflowName: string;
  /** `message`: a scheduled message sent from or into the chat. */
  readonly kind?: 'workflow' | 'message' | 'destination';
  /** The called workflow the dependency comes from, which is the one to duplicate. */
  readonly calledWorkflow?: { readonly id: string; readonly name: string };
}

/** What opening an affected schedule shows: its workflow, or itself. */
function openLabel(schedule: AffectedSchedule): string {
  if (schedule.kind === 'message' || schedule.kind === 'destination')
    return 'Open schedule';
  return schedule.calledWorkflow ? 'Open called workflow' : 'Open workflow';
}

/** What follows a schedule's name: its workflow and any workflow it calls. */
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
  /** `selection`: rows picked in the sidebar for a bulk removal. */
  readonly scope: 'chat' | 'chats' | 'task' | 'selection';
  readonly action?: 'archive' | 'delete';
  readonly onOpenWorkflow?: (schedule: T) => void;
}

export function ArchiveScheduleWarning<T extends AffectedSchedule>({
  schedules,
  scope,
  action = 'archive',
  onOpenWorkflow,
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
  // Each kind gets its own way out: a workflow schedule is duplicated to
  // run as the person; a scheduled message is changed or removed.
  const hasWorkflow = schedules.some(
    (schedule) =>
      schedule.kind !== 'message' &&
      schedule.kind !== 'destination' &&
      schedule.calledWorkflow === undefined,
  );
  const hasDestination = schedules.some(
    (schedule) => schedule.kind === 'destination',
  );
  const hasCalled = schedules.some(
    (schedule) => schedule.calledWorkflow !== undefined,
  );
  const hasMessage = schedules.some((schedule) => schedule.kind === 'message');
  // "May": a run whose steps never reach the chat still works, and the read
  // can't tell which kind each workflow is.
  return (
    <Stack gap="inline">
      <p className="text-pretty">
        {singular ? 'This schedule depends' : 'These schedules depend'} on{' '}
        {origin}. Future runs may fail if you {action}{' '}
        {scope === 'chat' ? 'it' : scope === 'task' ? 'this task' : 'them'}.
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
  ownerDocument,
}: ArchiveScheduleWarningProps<T> & {
  readonly onConfirm: () => void;
  readonly onCancel: () => void;
  /** The window the close happened in, such as a popped-out panel. */
  readonly ownerDocument?: Document;
}): JSX.Element {
  const [schedule] = schedules;
  const verb = action === 'archive' ? 'Archive' : 'Delete';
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
          onOpenWorkflow={schedules.length > 1 ? onOpenWorkflow : undefined}
        />
      }
      secondaryAction={
        onOpenWorkflow && schedule && schedules.length === 1
          ? {
              label: openLabel(schedule),
              onSelect: () => onOpenWorkflow(schedule),
            }
          : undefined
      }
      focusCancel
      destructive={action === 'delete'}
      confirmLabel={`${verb} anyway`}
      onConfirm={onConfirm}
      onCancel={onCancel}
      dataTestId="archive-schedule-warning"
      {...(ownerDocument ? { ownerDocument } : {})}
    />
  );
}
