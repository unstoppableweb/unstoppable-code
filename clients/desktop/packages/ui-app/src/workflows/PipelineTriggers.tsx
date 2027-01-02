'use client';

import { Fragment, type JSX, type ReactNode } from 'react';
import { ORCHESTRATOR_LABEL, REMOTE_CONTROL_LABEL } from '@canopy/protocol';
import {
  ListRow,
  Button,
  Disclosure,
  Divider,
  Heading,
  Notice,
  NoticeButton,
  SettingsRowsGroup,
  Surface,
  ToggleSwitch,
} from '@canopy/ui-shared/components';
import { ChevronRightIcon } from '@canopy/ui-shared/icons';
import { REPLAY_MASK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import {
  WORKFLOW_TRIGGER_LABELS,
  type WorkflowTriggerKind,
} from './workflow-library-model';
import { useBotsOn } from './use-bots-on';
import type { WorkflowHistoryRowActor } from './workflow-history-model';

export type PipelineStartKind = Extract<
  WorkflowTriggerKind,
  'manual' | 'plan-approved' | 'task-ready' | 'workflow'
>;

export const PIPELINE_START_KINDS: readonly PipelineStartKind[] = [
  'workflow',
  'manual',
  'plan-approved',
  'task-ready',
];

function pipelineStartDescription(
  kind: PipelineStartKind,
  botsOn: boolean,
): string {
  switch (kind) {
    case 'manual':
      return `Run button, ${botsOn ? 'a Bot' : ORCHESTRATOR_LABEL} or ${REMOTE_CONTROL_LABEL}`;
    case 'plan-approved':
      return 'From an approved plan';
    case 'task-ready':
      return 'From a new task in workflow mode';
    case 'workflow':
      return 'On its schedules';
  }
}

export interface PipelineTriggerHookRow {
  readonly key: string;
  readonly eventLabel: string;
  readonly where: string;
}

export interface PipelineTriggerAutomationRow {
  readonly key: string;
  readonly name: string;
  readonly scheduleText: string;
  readonly enabled: boolean;
}

export interface PipelineTriggerScheduleRow {
  readonly key: string;
  readonly summary: string;
  readonly location?: string;
  readonly enabled: boolean;
  readonly busy?: boolean;
  readonly dirty?: boolean;
  readonly notice?: ReactNode;
  readonly addedBy?: Exclude<WorkflowHistoryRowActor, { kind: 'none' }>;
  readonly skipsTriggers?: boolean;
  readonly error?: string;
}

export interface PipelineTriggerSchedules {
  readonly rows: readonly PipelineTriggerScheduleRow[];
  readonly expandedKey: string | null;
  readonly onExpand: (key: string | null) => void;
  readonly onToggle: (row: PipelineTriggerScheduleRow, next: boolean) => void;
  readonly renderBody: (row: PipelineTriggerScheduleRow) => ReactNode;
  readonly onAdd?: () => void;
  readonly addBlockedReason?: string;
}

export interface PipelineTriggerWorkflowApproval {
  readonly onApprove?: () => void;
  readonly blockedReason?: string;
  readonly busy?: boolean;
  readonly error?: string;
}

export interface PipelineTriggersProps {
  readonly starts: readonly PipelineStartKind[];
  readonly hooks: readonly PipelineTriggerHookRow[];
  readonly automations: readonly PipelineTriggerAutomationRow[];
  readonly onOpenHook: (row: PipelineTriggerHookRow) => void;
  readonly onOpenAutomation: (row: PipelineTriggerAutomationRow) => void;
  readonly onEditStarts?: () => void;
  readonly schedules?: PipelineTriggerSchedules;
  readonly workflowApproval?: PipelineTriggerWorkflowApproval;
  readonly webhooks?: PipelineTriggerWebhooks;
}

export interface PipelineTriggerWebhooks {
  readonly rows: ReactNode;
  readonly blockedReason?: string;
}

function WorkflowApprovalNotice({
  approval,
}: {
  readonly approval: PipelineTriggerWorkflowApproval;
}): JSX.Element {
  return (
    <Notice
      intent={approval.error ? 'destructive' : 'attention'}
      errorSource="pipeline-trigger-workflow-approval"
      data-testid="pipeline-trigger-workflow-approval"
      title="Its schedules won't run this version yet."
      actions={
        approval.onApprove ? (
          <NoticeButton
            variant="primary"
            disabled={approval.busy}
            onClick={approval.onApprove}
            data-testid="pipeline-trigger-workflow-approve"
          >
            Approve for schedules
          </NoticeButton>
        ) : undefined
      }
    >
      {approval.error ??
        approval.blockedReason ??
        'An agent wrote or changed it since a person last saved it. Review it, then approve it so its schedules run it.'}
    </Notice>
  );
}

function Section({
  id,
  title,
  action,
  children,
}: {
  readonly id: string;
  readonly title: string;
  readonly action?: ReactNode;
  readonly children: ReactNode;
}): JSX.Element {
  const headingId = `pipeline-trigger-${id}-heading`;
  return (
    <section className="flex flex-col gap-2" aria-labelledby={headingId}>
      <div className="flex min-h-7 items-center gap-2">
        <Heading level={2} variant="title" id={headingId}>
          {title}
        </Heading>
        {action ? <div className="ml-auto">{action}</div> : null}
      </div>
      {children}
    </section>
  );
}

function EmptyRow({
  testId,
  children,
}: {
  readonly testId: string;
  readonly children: ReactNode;
}): JSX.Element {
  return (
    <Surface variant="outline">
      <p className="px-4 py-3 text-s fg-tertiary" data-testid={testId}>
        {children}
      </p>
    </Surface>
  );
}

function RowButton({
  onClick,
  children,
  ...data
}: {
  readonly onClick: () => void;
  readonly children: ReactNode;
  readonly [dataAttribute: `data-${string}`]: string;
}): JSX.Element {
  return (
    <ListRow
      size="lg"
      onClick={onClick}
      trailing={<ChevronRightIcon size="sm" aria-hidden="true" />}
      {...data}
    >
      <span className="flex min-w-0 items-center gap-4">{children}</span>
    </ListRow>
  );
}

export function ScheduleAddedByLine({
  actor,
}: {
  readonly actor: NonNullable<PipelineTriggerScheduleRow['addedBy']>;
}): JSX.Element {
  let who: ReactNode;
  if (actor.kind === 'you') who = 'you';
  else if (actor.kind === 'bot')
    who = (
      <>
        <span className={REPLAY_MASK_CLASS}>{actor.name}</span>
        {actor.deleted ? ' (deleted)' : null}
      </>
    );
  else if (actor.projectName === undefined) who = 'an agent';
  else
    who = (
      <>
        an agent in{' '}
        <span className={REPLAY_MASK_CLASS}>{actor.projectName}</span>
      </>
    );
  return (
    <span
      className="truncate text-xs fg-tertiary"
      data-testid="pipeline-trigger-schedule-added-by"
    >
      Added by {who}
    </span>
  );
}

function ScheduleRow({
  row,
  expanded,
  schedules,
}: {
  readonly row: PipelineTriggerScheduleRow;
  readonly expanded: boolean;
  readonly schedules: PipelineTriggerSchedules;
}): JSX.Element {
  return (
    <li
      data-testid="pipeline-trigger-schedule"
      data-schedule-key={row.key}
      data-on={String(row.enabled)}
      className="flex flex-col gap-2 px-4 py-3"
    >
      <div className="flex items-start gap-3">
        <Disclosure
          className="min-w-0 flex-1"
          label={
            <span className="flex min-w-0 items-center gap-3">
              <span className="fg-primary">Schedule</span>
              <span className="truncate">{row.summary}</span>
              {row.location ? (
                <span
                  className="shrink-0 text-xs fg-tertiary"
                  data-testid="pipeline-trigger-schedule-location"
                >
                  {row.location}
                </span>
              ) : null}
            </span>
          }
          {...(row.dirty ? { hint: 'Unsaved' } : {})}
          open={expanded}
          onOpenChange={(open): void =>
            schedules.onExpand(open ? row.key : null)
          }
          dataTestId="pipeline-trigger-schedule-disclosure"
          toggleTestId="pipeline-trigger-schedule-expand"
        >
          <div data-testid="pipeline-trigger-schedule-body">
            {schedules.renderBody(row)}
          </div>
        </Disclosure>
        <ToggleSwitch
          checked={row.enabled}
          disabled={row.busy}
          busy={row.busy}
          label={`Schedule ${row.summary} is ${row.enabled ? 'on' : 'off'}`}
          dataTestId="pipeline-trigger-schedule-toggle"
          onChange={(next): void => schedules.onToggle(row, next)}
        />
      </div>
      {row.addedBy ? <ScheduleAddedByLine actor={row.addedBy} /> : null}
      {row.error && !expanded ? (
        <Notice
          errorSource="pipeline-trigger-schedule-error"
          intent="destructive"
          data-testid="pipeline-trigger-schedule-error"
        >
          {row.error}
        </Notice>
      ) : null}
      {row.notice ?? null}
    </li>
  );
}

function SchedulesSection({
  schedules,
}: {
  readonly schedules: PipelineTriggerSchedules;
}): JSX.Element {
  return (
    <Section
      id="schedules"
      title="Schedules"
      action={
        schedules.onAdd ? (
          <Button
            variant="ghost"
            size="compact"
            onClick={schedules.onAdd}
            data-testid="pipeline-trigger-add-schedule"
          >
            Add schedule
          </Button>
        ) : undefined
      }
    >
      {schedules.rows.length === 0 ? (
        <EmptyRow testId="pipeline-trigger-schedules-empty">
          No schedules. It runs only when it's started.
        </EmptyRow>
      ) : (
        <Surface
          as="ul"
          variant="outline"
          data-testid="pipeline-trigger-schedules"
        >
          {schedules.rows.map((row, index) => (
            <Fragment key={row.key}>
              {index > 0 ? <Divider aria-hidden /> : null}
              <ScheduleRow
                row={row}
                expanded={schedules.expandedKey === row.key}
                schedules={schedules}
              />
            </Fragment>
          ))}
        </Surface>
      )}
      {schedules.addBlockedReason ? (
        <p
          className="text-xs fg-tertiary"
          data-testid="pipeline-trigger-add-schedule-blocked"
        >
          {schedules.addBlockedReason}
        </p>
      ) : null}
    </Section>
  );
}

export function PipelineTriggers({
  starts,
  hooks,
  automations,
  onOpenHook,
  onOpenAutomation,
  onEditStarts,
  schedules,
  workflowApproval,
  webhooks,
}: PipelineTriggersProps): JSX.Element {
  const botsOn = useBotsOn();
  const manual = starts.includes('manual');
  const scheduleCount =
    schedules?.rows.filter((row) => row.skipsTriggers !== true).length ?? 0;
  const scheduleTrigger: PipelineStartKind = starts.includes('workflow')
    ? 'workflow'
    : 'manual';
  const shownKinds = schedules
    ? PIPELINE_START_KINDS.filter(
        (kind) =>
          (kind !== 'plan-approved' && kind !== 'task-ready') ||
          starts.includes(kind),
      )
    : PIPELINE_START_KINDS;
  return (
    <div className="flex flex-col gap-6" data-testid="pipeline-triggers">
      <Section
        id="starts"
        title="Starts from"
        action={
          onEditStarts ? (
            <Button
              variant="ghost"
              size="compact"
              onClick={onEditStarts}
              data-testid="pipeline-trigger-edit-starts"
            >
              Edit
            </Button>
          ) : undefined
        }
      >
        <Surface variant="outline">
          <ul className="divide-y" data-testid="pipeline-trigger-starts">
            {shownKinds.map((kind) => {
              const on = starts.includes(kind);
              return (
                <li
                  key={kind}
                  className="flex items-center gap-4 px-4 py-3 text-s"
                  data-testid="pipeline-trigger-start"
                  data-trigger={kind}
                  data-on={String(on)}
                >
                  <span
                    className={`w-32 shrink-0 ${on ? 'fg-primary' : 'fg-tertiary'}`}
                  >
                    {WORKFLOW_TRIGGER_LABELS[kind]}
                  </span>
                  <span className="min-w-0 flex-1 truncate fg-secondary">
                    {pipelineStartDescription(kind, botsOn)}
                    {kind === scheduleTrigger && on && scheduleCount > 0
                      ? ` · Used by ${String(scheduleCount)} ${scheduleCount === 1 ? 'schedule' : 'schedules'}`
                      : null}
                  </span>
                  <span
                    className={`w-10 shrink-0 text-xs ${on ? 'fg-secondary' : 'fg-tertiary'}`}
                  >
                    {on ? 'On' : 'Off'}
                  </span>
                  <span className="w-3.5 shrink-0" aria-hidden="true" />
                </li>
              );
            })}
          </ul>
        </Surface>
        {workflowApproval && starts.includes('workflow') ? (
          <WorkflowApprovalNotice approval={workflowApproval} />
        ) : null}
      </Section>

      <Section id="hooks" title="Hooks">
        {hooks.length === 0 ? (
          <EmptyRow testId="pipeline-trigger-hooks-empty">
            {manual
              ? 'No hooks run this workflow.'
              : 'Hooks only run workflows with a Manual trigger.'}
          </EmptyRow>
        ) : (
          <Surface variant="outline">
            <ul className="divide-y" data-testid="pipeline-trigger-hooks">
              {hooks.map((row) => (
                <li key={row.key}>
                  <RowButton
                    onClick={(): void => onOpenHook(row)}
                    data-testid="pipeline-trigger-hook"
                    data-hook-key={row.key}
                  >
                    <span className="min-w-0 flex-1 truncate fg-primary">
                      {row.eventLabel}
                    </span>
                    <span
                      className={`min-w-0 flex-1 truncate fg-secondary ${REPLAY_MASK_CLASS}`}
                    >
                      {row.where}
                    </span>
                  </RowButton>
                </li>
              ))}
            </ul>
          </Surface>
        )}
      </Section>

      {schedules ? <SchedulesSection schedules={schedules} /> : null}

      {webhooks ? (
        <Section id="webhooks" title="Webhooks">
          <SettingsRowsGroup dataTestId="pipeline-trigger-webhooks">
            {webhooks.rows}
          </SettingsRowsGroup>
          {webhooks.blockedReason ? (
            <p
              className="text-xs fg-tertiary"
              data-testid="pipeline-trigger-webhooks-blocked"
            >
              {webhooks.blockedReason}
            </p>
          ) : null}
        </Section>
      ) : null}

      {schedules ? null : (
        <Section id="automations" title="Schedules">
          {automations.length === 0 ? (
            <EmptyRow testId="pipeline-trigger-automations-empty">
              {manual
                ? 'No schedules run this workflow.'
                : 'Schedules only run workflows with a Manual trigger.'}
            </EmptyRow>
          ) : (
            <Surface variant="outline">
              <ul
                className="divide-y"
                data-testid="pipeline-trigger-automations"
              >
                {automations.map((row) => (
                  <li key={row.key}>
                    <RowButton
                      onClick={(): void => onOpenAutomation(row)}
                      data-testid="pipeline-trigger-automation"
                      data-activity-id={row.key}
                    >
                      <span
                        className={`min-w-0 flex-1 truncate fg-primary ${REPLAY_MASK_CLASS}`}
                      >
                        {row.name}
                      </span>
                      <span className="min-w-0 flex-1 truncate fg-secondary">
                        {row.scheduleText}
                      </span>
                      <span className="w-10 shrink-0 text-xs fg-secondary">
                        {row.enabled ? 'On' : 'Off'}
                      </span>
                    </RowButton>
                  </li>
                ))}
              </ul>
            </Surface>
          )}
        </Section>
      )}
    </div>
  );
}
