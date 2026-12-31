import type { JSX } from 'react';
import {
  WorkflowAgentTakeoverNotice,
  WorkflowBrowserApprovalNotice,
  WorkflowTakeoverResultNotice,
} from '@canopy/ui-app/workflows';
import {
  SpecimenCell,
  SpecimenGrid,
  SpecimenPanel,
} from './componentsLabParts';

const NAME = 'Morning PR digest';
const noop = (): void => undefined;
const done = (): Promise<null> => Promise.resolve(null);
const refused = (): Promise<string> =>
  Promise.resolve(
    'This workflow changed since it was loaded. Reload it first.',
  );
const pending = (): Promise<null> => new Promise<null>(() => undefined);

export function WorkflowTakeoverSection(): JSX.Element {
  return (
    <SpecimenPanel title="WorkflowAgentTakeoverNotice">
      <SpecimenGrid min={360}>
        <SpecimenCell label="an agent wrote the workflow">
          <WorkflowAgentTakeoverNotice
            workflowName={NAME}
            scope="workflow"
            onMakeYours={done}
            onDuplicate={noop}
          />
        </SpecimenCell>
        <SpecimenCell label="an agent wrote only a schedule">
          <WorkflowAgentTakeoverNotice
            workflowName={NAME}
            scope="schedule"
            onMakeYours={done}
            onDuplicate={noop}
          />
        </SpecimenCell>
        <SpecimenCell label="the takeover ends an agent's grant">
          <WorkflowAgentTakeoverNotice
            workflowName={NAME}
            scope="workflow"
            endsAgentGrant
            onMakeYours={done}
            onDuplicate={noop}
          />
        </SpecimenCell>
        <SpecimenCell label="refused: the dialog shows why">
          <WorkflowAgentTakeoverNotice
            workflowName={NAME}
            scope="workflow"
            onMakeYours={refused}
          />
        </SpecimenCell>
        <SpecimenCell label="busy: the dialog stays open">
          <WorkflowAgentTakeoverNotice
            workflowName={NAME}
            scope="workflow"
            onMakeYours={pending}
          />
        </SpecimenCell>
        <SpecimenCell label="blocked by unsaved changes">
          <WorkflowAgentTakeoverNotice
            workflowName={NAME}
            scope="workflow"
            blockedReason="Save your changes first, then make the saved version yours."
          />
        </SpecimenCell>
        <SpecimenCell label="after: a schedule was kept">
          <WorkflowTakeoverResultNotice
            text="This workflow is yours, but some schedules an agent created couldn't be changed. Remove them and add them again yourself."
            onDismiss={noop}
          />
        </SpecimenCell>
      </SpecimenGrid>
    </SpecimenPanel>
  );
}

const SITES = ['x.com', 'www.linkedin.com'];

export function WorkflowBrowserApprovalSection(): JSX.Element {
  return (
    <SpecimenPanel title="WorkflowBrowserApprovalNotice">
      <SpecimenGrid min={360}>
        <SpecimenCell label="an installed version nobody approved">
          <WorkflowBrowserApprovalNotice
            workflowName={NAME}
            sites={SITES}
            onApprove={done}
          />
        </SpecimenCell>
        <SpecimenCell label="refused: the dialog shows why">
          <WorkflowBrowserApprovalNotice
            workflowName={NAME}
            sites={SITES}
            onApprove={refused}
          />
        </SpecimenCell>
        <SpecimenCell label="busy: the dialog stays open">
          <WorkflowBrowserApprovalNotice
            workflowName={NAME}
            sites={SITES}
            onApprove={pending}
          />
        </SpecimenCell>
        <SpecimenCell label="blocked by unsaved changes">
          <WorkflowBrowserApprovalNotice
            workflowName={NAME}
            sites={SITES}
            blockedReason="Save your changes first, then approve the saved version."
          />
        </SpecimenCell>
      </SpecimenGrid>
    </SpecimenPanel>
  );
}
