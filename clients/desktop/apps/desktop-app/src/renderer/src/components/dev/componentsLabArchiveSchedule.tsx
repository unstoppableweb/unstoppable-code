import { useState, type JSX } from 'react';
import type { ArchiveScheduleImpact } from '@canopy/protocol/automations';
import {
  ArchiveScheduleConfirmDialog,
  ArchiveScheduleWarning,
  Button,
} from '@canopy/ui-shared/components';
import {
  SpecimenCell,
  SpecimenGrid,
  SpecimenPanel,
} from './componentsLabParts';

const noop = (): void => undefined;

const ONE = [
  {
    scheduleId: 'hourly-ci',
    scheduleName: 'Hourly CI fix',
    workflowName: 'CI follow-up',
  },
];

const MANY = [
  ...ONE,
  {
    scheduleId: 'nightly',
    scheduleName: 'Nightly dependency review',
    workflowName: 'Nightly dependency review',
  },
  {
    scheduleId: 'long',
    scheduleName:
      'Weekly release notes draft for every repository in the organization, including archived ones',
    workflowName: 'Release notes',
  },
  ...Array.from({ length: 6 }, (_, index) => ({
    scheduleId: `extra-${index}`,
    scheduleName: `Triage queue ${index + 1}`,
    workflowName: 'Issue triage',
  })),
];

const MESSAGE: ArchiveScheduleImpact[] = [
  {
    scheduleId: 'standup-nudge',
    scheduleName: 'Morning stand-up nudge',
    workflowName: 'Morning stand-up nudge',
    kind: 'message',
  },
];

const MIXED: ArchiveScheduleImpact[] = [...ONE, ...MESSAGE];

const CALLED: ArchiveScheduleImpact[] = [
  {
    scheduleId: 'weekly-report',
    scheduleName: 'Weekly report',
    workflowName: 'Report runner',
    calledWorkflow: { id: 'summarize', name: 'Summarize findings' },
  },
];

const takeover = (
  pipelineId: string,
  agentGranted?: true,
): NonNullable<ArchiveScheduleImpact['takeover']> => ({
  pipelineId,
  revision: 1,
  contentDigest: `sha256:${pipelineId}`,
  packageDigest: null,
  ...(agentGranted && { agentGranted }),
});

const TAKEOVER: ArchiveScheduleImpact[] = [
  {
    scheduleId: 'sweep',
    scheduleName: 'Foreman worktree sweep',
    workflowName: 'Foreman worktree sweep',
    takeover: takeover('sweep'),
  },
  {
    scheduleId: 'check-in',
    scheduleName: 'Foreman status check-in',
    workflowName: 'Foreman status check-in',
    takeover: takeover('check-in', true),
  },
];

const TAKEOVER_MIXED: ArchiveScheduleImpact[] = [
  ...TAKEOVER.slice(0, 1),
  ...MESSAGE,
];

type DialogCase =
  | 'chat'
  | 'chats'
  | 'task-delete'
  | 'no-editor'
  | 'make-yours'
  | 'make-yours-mixed'
  | 'make-yours-failed';

const CASES: readonly (readonly [DialogCase, string])[] = [
  ['chat', 'One chat, one schedule'],
  ['chats', 'Several chats, many schedules'],
  ['task-delete', 'Delete a task'],
  ['no-editor', 'No workflow editor (web)'],
  ['make-yours', 'Make yours'],
  ['make-yours-mixed', 'Make yours with a scheduled message'],
  ['make-yours-failed', 'Make yours failed'],
];

function dialogSchedules(open: DialogCase): ArchiveScheduleImpact[] {
  switch (open) {
    case 'chats':
      return MANY;
    case 'make-yours':
    case 'make-yours-failed':
      return TAKEOVER;
    case 'make-yours-mixed':
      return TAKEOVER_MIXED;
    default:
      return ONE;
  }
}

export function ArchiveScheduleSection(): JSX.Element {
  const [open, setOpen] = useState<DialogCase | null>(null);
  const close = (): void => setOpen(null);
  return (
    <SpecimenPanel title="ArchiveScheduleWarning">
      <SpecimenGrid min={280}>
        <SpecimenCell label="inline, one schedule">
          <ArchiveScheduleWarning
            schedules={ONE}
            scope="chat"
            onOpenWorkflow={noop}
          />
        </SpecimenCell>
        <SpecimenCell label="inline, many schedules and long names">
          <ArchiveScheduleWarning
            schedules={MANY}
            scope="chats"
            onOpenWorkflow={noop}
          />
        </SpecimenCell>
        <SpecimenCell label="inline, task removal">
          <ArchiveScheduleWarning
            schedules={ONE}
            scope="task"
            action="delete"
          />
        </SpecimenCell>
        <SpecimenCell label="inline, scheduled message only">
          <ArchiveScheduleWarning
            schedules={MESSAGE}
            scope="chat"
            onOpenWorkflow={noop}
          />
        </SpecimenCell>
        <SpecimenCell label="inline, workflow and scheduled message">
          <ArchiveScheduleWarning
            schedules={MIXED}
            scope="chat"
            onOpenWorkflow={noop}
          />
        </SpecimenCell>
        <SpecimenCell label="inline, dependency from a called workflow">
          <ArchiveScheduleWarning
            schedules={CALLED}
            scope="chat"
            onOpenWorkflow={noop}
          />
        </SpecimenCell>
        <SpecimenCell label="inline, Make yours offered">
          <ArchiveScheduleWarning
            schedules={TAKEOVER}
            scope="chat"
            onOpenWorkflow={noop}
            makeYours
          />
        </SpecimenCell>
        <SpecimenCell label="inline, Make yours and a scheduled message">
          <ArchiveScheduleWarning
            schedules={TAKEOVER_MIXED}
            scope="chat"
            onOpenWorkflow={noop}
            makeYours
          />
        </SpecimenCell>
        <SpecimenCell label="inline, after a partial Make yours">
          <ArchiveScheduleWarning
            schedules={MESSAGE}
            scope="chat"
            onOpenWorkflow={noop}
            makeYours
            madeYoursCount={2}
          />
        </SpecimenCell>
        <SpecimenCell label="inline, bulk removal selection">
          <ArchiveScheduleWarning schedules={MANY} scope="selection" />
        </SpecimenCell>
        <SpecimenCell label="empty (renders nothing)">
          <ArchiveScheduleWarning schedules={[]} scope="chat" />
        </SpecimenCell>
      </SpecimenGrid>
      <SpecimenCell label="Live: each opens the real dialog" wide>
        {CASES.map(([id, label]) => (
          <Button key={id} size="compact" onClick={(): void => setOpen(id)}>
            {label}
          </Button>
        ))}
      </SpecimenCell>
      {open === null ? null : (
        <ArchiveScheduleConfirmDialog
          schedules={dialogSchedules(open)}
          scope={
            open === 'chats'
              ? 'chats'
              : open === 'task-delete'
                ? 'task'
                : 'chat'
          }
          action={open === 'task-delete' ? 'delete' : 'archive'}
          onOpenWorkflow={open === 'no-editor' ? undefined : close}
          onConfirm={close}
          onCancel={close}
          {...(open.startsWith('make-yours') ? { onMakeYours: close } : {})}
          makeYoursError={
            open === 'make-yours-failed'
              ? 'This workflow changed since it was loaded. Reload it first.'
              : null
          }
        />
      )}
    </SpecimenPanel>
  );
}
