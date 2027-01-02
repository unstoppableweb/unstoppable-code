import type { JSX } from 'react';
import { Button } from '@canopy/ui-shared/components';
import { PipelineIcon } from '@canopy/ui-shared/icons/AppIcons';
import type { ComposerMenuItem } from './ComposerMenu';

export const ATTACH_WORKFLOW_COPY = {
  title: 'Attach a workflow',
  subtitle: 'Choose a workflow to run when you send this task',
  insertLabel: 'Insert',
  createLabel: 'Create a workflow',
} as const;

export interface ComposerWorkflowMenuOptions {
  attachedName: string | null;
  onOpen: () => void;
  disabled?: boolean;
  dataTestId: string;
}

export function buildWorkflowMenuItem({
  attachedName,
  onOpen,
  disabled = false,
  dataTestId,
}: ComposerWorkflowMenuOptions): ComposerMenuItem {
  return {
    id: 'pipeline',
    group: 'settings',
    label: 'Workflow',
    description:
      attachedName === null
        ? 'Attach a workflow to run with this task'
        : 'Change the attached workflow',
    value: attachedName ?? undefined,
    icon: <PipelineIcon size="sm" />,
    popupRole: 'dialog',
    ariaChecked: attachedName !== null,
    disabled,
    dataTestId,
    onSelect: onOpen,
  };
}

export function CreateWorkflowButton({
  onCreate,
  disabled = false,
  dataTestId,
}: {
  readonly onCreate: () => void;
  readonly disabled?: boolean;
  readonly dataTestId: string;
}): JSX.Element {
  return (
    <Button
      variant="secondary"
      size="compact"
      className="mr-auto"
      disabled={disabled}
      onClick={onCreate}
      data-testid={dataTestId}
    >
      {ATTACH_WORKFLOW_COPY.createLabel}
    </Button>
  );
}
