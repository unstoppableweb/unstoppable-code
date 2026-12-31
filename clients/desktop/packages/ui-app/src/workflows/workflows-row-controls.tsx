'use client';

import type { JSX } from 'react';
import { ToggleSwitch, Tooltip } from '@canopy/ui-shared/components';
import {
  CopyIcon,
  HistoryIcon,
  PencilIcon,
  PlayIcon,
  PlusIcon,
  ShareIcon,
  TrashIcon,
  WorkflowIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import {
  WORKFLOW_LIBRARY_ACTION_LABELS,
  menuWorkflowLibraryActions,
  type WorkflowLibraryAction,
} from './workflow-library-model';
import {
  WorkflowsRowMenu,
  type WorkflowsRowMenuItem,
} from './workflows-controls';

const WORKFLOW_ACTION_MENU_ROWS: Readonly<
  Record<
    WorkflowLibraryAction,
    Pick<WorkflowsRowMenuItem, 'icon' | 'group' | 'destructive'>
  >
> = {
  toggle: { icon: <PlayIcon />, group: 'manage' },
  run: { icon: <PlayIcon />, group: 'manage' },
  add: { icon: <PlusIcon />, group: 'manage' },
  edit: { icon: <PencilIcon />, group: 'manage' },
  'open-workflow': { icon: <WorkflowIcon />, group: 'manage' },
  'view-runs': { icon: <HistoryIcon />, group: 'manage' },
  duplicate: { icon: <CopyIcon />, group: 'manage' },
  share: { icon: <ShareIcon />, group: 'share' },
  'copy-link': { icon: <ShareIcon />, group: 'share' },
  delete: { icon: <TrashIcon />, destructive: true },
};

export interface WorkflowsRowSwitchProps {
  readonly name: string;
  readonly enabled: boolean;
  readonly disabled?: boolean;
  readonly busy?: boolean;
  readonly unavailableReason?: string;
  readonly testId: string;
  readonly onToggle: () => void;
}

export function WorkflowsRowSwitch({
  name,
  enabled,
  disabled = false,
  busy = false,
  unavailableReason,
  testId,
  onToggle,
}: WorkflowsRowSwitchProps): JSX.Element {
  return (
    <Tooltip
      label={unavailableReason ?? (enabled ? 'Turn off' : 'Turn on')}
      showOnTouch={unavailableReason !== undefined}
    >
      <ToggleSwitch
        checked={enabled}
        disabled={disabled}
        busy={busy}
        unavailable={busy || unavailableReason !== undefined}
        label={`${name} is ${enabled ? 'on' : 'off'}`}
        dataTestId={testId}
        onChange={(): void => onToggle()}
      />
    </Tooltip>
  );
}

export interface WorkflowsRowActionsMenuProps {
  readonly name: string;
  readonly testId: string;
  readonly actions: readonly WorkflowLibraryAction[];
  readonly disabled?: boolean;
  readonly onAction: (action: WorkflowLibraryAction) => void;
  readonly extraItems?: readonly WorkflowsRowMenuItem[];
}

export function WorkflowsRowActionsMenu({
  name,
  testId,
  actions,
  disabled = false,
  onAction,
  extraItems = [],
}: WorkflowsRowActionsMenuProps): JSX.Element {
  return (
    <WorkflowsRowMenu
      label={`More actions for ${name}`}
      testId={testId}
      items={[
        ...menuWorkflowLibraryActions(actions).map((action) => ({
          id: action,
          label: WORKFLOW_LIBRARY_ACTION_LABELS[action],
          ...WORKFLOW_ACTION_MENU_ROWS[action],
          disabled,
          onSelect: (): void => onAction(action),
        })),
        ...extraItems,
      ]}
    />
  );
}
