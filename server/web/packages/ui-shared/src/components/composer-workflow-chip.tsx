import type { JSX } from 'react';
import type { ChatComposerToolbarChipConfig } from './ChatComposerToolbar';
import { CloseMediumIcon, PipelineIcon } from '../icons/AppIcons';
import { REPLAY_MASK_CLASS } from '../lib/replay-privacy';

export const WORKFLOW_CHIP_ANY_LABEL = 'Workflow';

export interface WorkflowChipOptions {
  workflowName: string | null;
  disabled: boolean;
  onDisable: () => void;
  compact?: boolean;
  descriptionId: string;
  dataTestId?: string;
}

export function buildWorkflowChip({
  workflowName,
  disabled,
  onDisable,
  compact = false,
  descriptionId,
  dataTestId = 'composer-workflow-chip',
}: WorkflowChipOptions): ChatComposerToolbarChipConfig {
  const label = workflowName ?? WORKFLOW_CHIP_ANY_LABEL;
  return {
    onClick: onDisable,
    disabled,
    active: true,
    ariaPressed: true,
    activeTone: 'warning',
    ariaLabel: 'Turn off workflow',
    'aria-describedby': descriptionId,
    icon: <PipelineIcon size="sm" />,
    ...(compact
      ? {}
      : {
          label,
          labelClassName: `max-w-48 truncate ${REPLAY_MASK_CLASS}`,
          trailing: <CloseMediumIcon size="sm" aria-hidden />,
        }),
    variant: 'capsule',
    dataTestId,
  };
}

export function WorkflowChipDescription({
  id,
  workflowName,
}: {
  readonly id: string;
  readonly workflowName: string | null;
}): JSX.Element {
  return (
    <span id={id} className={`sr-only ${REPLAY_MASK_CLASS}`}>
      {workflowName ?? WORKFLOW_CHIP_ANY_LABEL}
    </span>
  );
}
