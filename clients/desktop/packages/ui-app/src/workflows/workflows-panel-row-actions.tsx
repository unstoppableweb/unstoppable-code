'use client';

import { useState, type JSX } from 'react';
import type {
  WorkflowsPanelIntent,
  WorkflowsPanelRowChange,
  WorkflowsPanelRowControls,
} from '@canopy/app-core';
import { ConfirmDialog } from '@canopy/ui-shared/components';
import { PlayIcon } from '@canopy/ui-shared/icons/AppIcons';
import { REPLAY_MASK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import {
  WORKFLOW_MANAGE_UNAVAILABLE_REASON,
  WORKFLOW_ROW_MENU_LABELS,
} from './workflow-library-model';
import {
  WorkflowsRowActionsMenu,
  WorkflowsRowSwitch,
} from './workflows-row-controls';

export const WORKFLOWS_PANEL_PENDING_LABELS: Readonly<
  Record<WorkflowsPanelRowChange, string>
> = {
  'turn-on': 'Turning on…',
  'turn-off': 'Turning off…',
  run: 'Starting…',
  delete: 'Deleting…',
};

function deleteScheduleMessage(
  deletes: WorkflowsPanelRowControls['deletes'],
): string {
  const consequence = 'It stops running and is removed from this computer.';
  const finality = "This can't be undone.";
  switch (deletes) {
    case 'schedule':
      return `${consequence} ${finality}`;
    case 'schedule_and_workflow':
      return `${consequence} Its workflow is deleted too, and any workflow that calls it will fail. ${finality}`;
    case undefined:
      return `${consequence} If its workflow was made only for this schedule, the workflow is deleted too, and any workflow that calls it will fail. ${finality}`;
  }
}

function shownEnabled({
  enabled,
  pending,
}: WorkflowsPanelRowControls): boolean {
  if (pending === 'turn-on') return true;
  if (pending === 'turn-off') return false;
  return enabled;
}

export function WorkflowsPanelRowActions({
  id,
  name,
  controls,
  onIntent,
}: {
  readonly id: string;
  readonly name: string;
  readonly controls: WorkflowsPanelRowControls;
  readonly onIntent: (intent: WorkflowsPanelIntent) => void;
}): JSX.Element {
  const [confirming, setConfirming] = useState(false);
  const busy = controls.pending !== undefined;
  const enabled = shownEnabled(controls);
  const unsupportedReason =
    controls.manage === 'unsupported'
      ? WORKFLOW_MANAGE_UNAVAILABLE_REASON
      : undefined;
  return (
    <>
      <WorkflowsRowSwitch
        name={name}
        enabled={enabled}
        busy={busy}
        unavailableReason={busy || enabled ? undefined : unsupportedReason}
        testId={`automations-panel-toggle-${id}`}
        onToggle={(): void =>
          onIntent({ kind: 'set-enabled', id, enabled: !enabled })
        }
      />
      <WorkflowsRowActionsMenu
        name={name}
        testId={`automations-panel-menu-${id}`}
        actions={['delete']}
        disabled={busy}
        onAction={(): void => setConfirming(true)}
        extraItems={[
          {
            id: 'run-now',
            label: WORKFLOW_ROW_MENU_LABELS.runNow,
            icon: <PlayIcon />,
            group: 'manage',
            disabled: busy || unsupportedReason !== undefined,
            disabledReason: unsupportedReason,
            onSelect: (): void => onIntent({ kind: 'run-now', id }),
          },
        ]}
      />
      {confirming ? (
        <ConfirmDialog
          destructive
          title={
            <>
              Delete “<span className={REPLAY_MASK_CLASS}>{name}</span>”?
            </>
          }
          message={deleteScheduleMessage(controls.deletes)}
          confirmLabel="Delete schedule"
          confirmDisabled={busy}
          confirmTestId="automations-panel-delete-confirm"
          cancelTestId="automations-panel-delete-cancel"
          dataTestId="automations-panel-delete-dialog"
          onCancel={(): void => setConfirming(false)}
          onConfirm={(): void => {
            setConfirming(false);
            onIntent({ kind: 'delete', id });
          }}
        />
      ) : null}
    </>
  );
}
