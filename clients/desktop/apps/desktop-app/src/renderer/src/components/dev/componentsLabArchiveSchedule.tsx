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

type DialogCase = 'chat' | 'chats' | 'task-delete' | 'no-editor';

const CASES: readonly (readonly [DialogCase, string])[] = [
  ['chat', 'One chat, one schedule'],
  ['chats', 'Several chats, many schedules'],
  ['task-delete', 'Delete a task'],
  ['no-editor', 'No workflow editor (web)'],
];

/** The archive schedule warning, inline and as the confirmation dialog. */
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
          schedules={open === 'chats' ? MANY : ONE}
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
        />
      )}
    </SpecimenPanel>
  );
}
