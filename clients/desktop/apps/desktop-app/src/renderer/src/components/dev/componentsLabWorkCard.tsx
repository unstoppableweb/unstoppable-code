import type { JSX } from 'react';
import {
  WorkCard,
  type WorkCardRow,
  type WorkCardStatus,
} from '@canopy/ui-shared/components/bots';
import {
  BranchIcon,
  TaskIcon,
  WorkflowIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import { SpecimenCell, SpecimenPanel } from './componentsLabParts';

const noop = (): void => undefined;

const STATUSES: readonly WorkCardStatus[] = [
  'working',
  'waiting',
  'replied',
  'needs-you',
  'done',
  'failed',
  'started',
  'queued',
  'held',
  'stopped',
];

const BRANCH: readonly WorkCardRow[] = [
  { label: 'Project', value: 'Desktop client' },
  { label: 'Branch', value: 'feat/inline-task-cards' },
];

const LONG_TITLE =
  'Investigate why the release checklist misses the Windows signing step on every second build';
const LONG_ROWS: readonly WorkCardRow[] = [
  { label: 'Project', value: 'A project with a very long name for the row' },
  {
    label: 'Branch',
    value: 'sergii/can-8874-show-work-a-bot-starts-as-inline-task-cards',
  },
];

/** The inline work card (CAN-8874) in every status and layout it can show. */
export function WorkCardSpecimen(): JSX.Element {
  return (
    <div className="flex flex-col gap-6">
      <SpecimenPanel
        title="Statuses"
        hint="A Bot's own Task in each status; Done and Failed only come from workflow runs."
      >
        {STATUSES.map((status) => (
          <SpecimenCell key={status} label={status} wide>
            <WorkCard
              icon={<TaskIcon />}
              kind="Researcher · Task"
              title="Summarize this week's crash reports"
              status={status}
              onOpen={noop}
            />
          </SpecimenCell>
        ))}
      </SpecimenPanel>
      <SpecimenPanel
        title="Kinds and rows"
        hint="Unread after a reply, a worktree with its branch, a run the host can't open (Open disabled)."
      >
        <SpecimenCell label="Replied, unread" wide>
          <WorkCard
            icon={<TaskIcon />}
            kind="Task"
            title="Draft the release notes"
            status="replied"
            unread
            onOpen={noop}
          />
        </SpecimenCell>
        <SpecimenCell label="Worktree" wide>
          <WorkCard
            icon={<BranchIcon />}
            kind="Worktree"
            title="feat/inline-task-cards"
            status="started"
            rows={BRANCH}
            onOpen={noop}
          />
        </SpecimenCell>
        <SpecimenCell label="Open disabled" wide>
          <WorkCard
            icon={<WorkflowIcon />}
            kind="Workflow run"
            title="Ship"
            status="working"
            rows={[{ label: 'Task', value: 'Release 4.2' }]}
          />
        </SpecimenCell>
        <SpecimenCell label="Long text" wide>
          <WorkCard
            icon={<BranchIcon />}
            kind="Worktree"
            title={LONG_TITLE}
            status="queued"
            rows={LONG_ROWS}
            onOpen={noop}
          />
        </SpecimenCell>
      </SpecimenPanel>
    </div>
  );
}
