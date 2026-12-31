import type { JSX } from 'react';
import { Notice, NoticeButton } from '@canopy/ui-shared/components';
import { AgentAssistantIcon } from '@canopy/ui-shared/icons/AppIcons';
import { useNavigationStore } from '@/stores/navigationStore';

export function TerminalModeBanner({
  agentTerminalMode,
  workerId,
  workerQueued,
  onViewWorker,
}: {
  agentTerminalMode?: boolean;
  workerId?: string;
  workerQueued?: boolean;
  onViewWorker?: (workerId: string) => void;
}): JSX.Element | null {
  if (!agentTerminalMode) {
    return null;
  }
  return (
    <Notice
      intent="neutral"
      icon={
        <AgentAssistantIcon size={16} aria-hidden="true" className="fg-info" />
      }
      title={workerQueued ? 'Queued' : 'Running in terminal mode'}
      data-testid="pipeline-step-terminal-mode-banner"
      data-worker-queued={workerQueued ? 'true' : 'false'}
      {...(workerId !== undefined
        ? {
            actions: (
              <NoticeButton
                variant="secondary"
                onClick={() => {
                  if (onViewWorker) {
                    onViewWorker(workerId);
                  } else {
                    useNavigationStore.getState().openWorkers(workerId);
                  }
                }}
                data-testid="pipeline-step-view-worker-button"
              >
                View worker
              </NoticeButton>
            ),
          }
        : {})}
    >
      {workerQueued
        ? 'Waiting for an available Claude Code worker slot.'
        : 'This step runs as a managed Claude Code worker.'}
    </Notice>
  );
}
