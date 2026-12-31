import type { JSX } from 'react';
import { useInstallWorkspaces } from '@/hooks/useInstallWorkspaces';
import { requestAutomationProjectCreation } from '@/stores/automationInstallContinuationStore';
import { InstallSharedAutomationModal } from './InstallSharedAutomationModal';
import type { PendingAutomationUpdate } from './useAutomationUpdateSource';

export function AutomationUpdateModal({
  update,
  onClose,
}: {
  readonly update: PendingAutomationUpdate;
  readonly onClose: () => void;
}): JSX.Element {
  const workspaces = useInstallWorkspaces();
  return (
    <InstallSharedAutomationModal
      onCreateProject={requestAutomationProjectCreation}
      detail={update.detail}
      source={update.sourceKind}
      staleActivities={[update.activity]}
      workspaces={workspaces}
      onClose={onClose}
      onDone={(): void => {}}
    />
  );
}
