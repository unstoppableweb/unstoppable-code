import { Stack, Button, Surface } from '@canopy/ui-shared/components';
import { useState, type JSX } from 'react';
import type { WorkspaceWorktreeRepairIssue } from '@canopy/desktop-shared/types';
import { ChoiceField } from '@canopy/ui-shared/components';
import { DialogModal } from '../shared';
import { workspaceHealthIssueClassName } from './workspace-health-styles';

interface WorkspaceRepairDialogProps {
  workspaceName: string;
  worktreeId: string;
  branchName: string;
  issues: WorkspaceWorktreeRepairIssue[];
  isPending: boolean;
  onRepair: (restoreClaudeMd: boolean) => void;
  onCancel: () => void;
}

export function WorkspaceRepairDialog({
  workspaceName,
  worktreeId,
  branchName,
  issues,
  isPending,
  onRepair,
  onCancel,
}: WorkspaceRepairDialogProps): JSX.Element {
  const [restoreClaudeMd, setRestoreClaudeMd] = useState(true);

  return (
    <DialogModal
      onClose={onCancel}
      title="Repair project worktree"
      subtitle={workspaceName}
      titleId="workspace-repair-dialog-title"
      maxWidth="lg"
    >
      <div className="flex flex-col gap-4 text-s fg-primary">
        <Surface variant="subtle" padding="compact">
          <div className="flex flex-col text-xs fg-secondary gap-1">
            <div>
              Worktree{' '}
              <span className="font-medium fg-primary">{worktreeId}</span>
            </div>
            <div>
              Branch{' '}
              <span className="font-medium fg-primary">{branchName}</span>
            </div>
          </div>
        </Surface>

        <Stack gap="inline">
          {issues.map((issue) => (
            <Surface variant="outline" key={issue.code}>
              <div
                className={`flex flex-col gap-1 px-3 py-2 text-xs ${workspaceHealthIssueClassName(issue.blocking)}`}
              >
                <div className="font-medium">
                  {issue.blocking ? 'Blocking issue' : 'Warning'}
                </div>
                <div>{issue.message}</div>
              </div>
            </Surface>
          ))}
        </Stack>

        <ChoiceField
          checked={restoreClaudeMd}
          onChange={(event) => setRestoreClaudeMd(event.target.checked)}
          label="Restore project instructions from the project source repo while repairing."
        />

        <div className="flex items-center justify-end gap-2">
          <Button size="compact" onClick={onCancel} disabled={isPending}>
            Cancel and clean up
          </Button>
          <Button
            variant="primary"
            size="compact"
            onClick={() => onRepair(restoreClaudeMd)}
            disabled={isPending}
          >
            {isPending ? 'Repairing…' : 'Repair worktree'}
          </Button>
        </div>
      </div>
    </DialogModal>
  );
}
