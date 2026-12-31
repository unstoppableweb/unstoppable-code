import type { JSX } from 'react';
import { PipelineRunResumeButton } from '@canopy/ui-app';
import { Notice } from '@canopy/ui-shared/components';
import { PIPELINE_RESUME_HELPER } from '@canopy/ui-shared/lib/pipeline-status-reasons';
import {
  SpecimenCell,
  SpecimenGrid,
  SpecimenPanel,
} from './componentsLabParts';

const noop = (): void => undefined;

const states = [
  { label: 'ready', resuming: false, disabled: false },
  { label: 'resuming', resuming: true, disabled: false },
  { label: 'another action running', resuming: false, disabled: true },
] as const;

export function PipelineRunResumeSpecimen(): JSX.Element {
  return (
    <SpecimenPanel
      title="Resume a paused run"
      hint="The main action of a run's paused notice, and one of the actions above a run's steps. The host decides when to offer it."
    >
      {states.map(({ label, ...state }) => (
        <SpecimenCell key={label} label={`Paused notice, ${label}`} wide>
          <div className="w-full">
            <Notice
              intent="attention"
              title="Run paused"
              actions={
                <PipelineRunResumeButton
                  placement="notice"
                  {...state}
                  onResume={noop}
                />
              }
            >
              {PIPELINE_RESUME_HELPER}
            </Notice>
          </div>
        </SpecimenCell>
      ))}
      <SpecimenGrid min={200}>
        {states.map(({ label, ...state }) => (
          <SpecimenCell key={label} label={`Run actions, ${label}`}>
            <PipelineRunResumeButton
              placement="actions"
              {...state}
              onResume={noop}
            />
          </SpecimenCell>
        ))}
      </SpecimenGrid>
    </SpecimenPanel>
  );
}
