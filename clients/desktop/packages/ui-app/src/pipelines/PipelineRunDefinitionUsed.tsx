'use client';

import type { JSX } from 'react';
import type { RemoteControlPipelineDefinitionViewModel } from '@canopy/protocol/remote-control/shell';
import { PipelineReadDetail } from './PipelineReadDetail';
import { Surface } from '@canopy/ui-shared/components';

export interface PipelineRunDefinitionUsedProps {
  definition: RemoteControlPipelineDefinitionViewModel | null;
}

export function PipelineRunDefinitionUsed({
  definition,
}: PipelineRunDefinitionUsedProps): JSX.Element {
  return (
    <section
      aria-label="Definition used"
      data-testid="pipeline-run-definition-used"
    >
      {definition === null ? (
        <Surface variant="sunken" corner="8">
          <p
            className="px-4 py-6 text-center text-s fg-secondary"
            data-testid="pipeline-run-definition-used-not-recorded"
          >
            Not recorded
          </p>
        </Surface>
      ) : (
        <PipelineReadDetail definition={definition} flushTop />
      )}
    </section>
  );
}
