import { useCallback, type MouseEvent } from 'react';
import { useShallow } from 'zustand/shallow';
import { stopWorktreeScript } from '@/components/worktree/worktree-launch';
import { isScriptRunActive, useScriptsStore } from '@/stores/scriptsStore';

export interface WorktreeLaunchStop {
  readonly launchScriptKey: string | null;
  readonly isLaunchStopping: boolean;
  readonly stopLaunch: (event: MouseEvent<HTMLButtonElement>) => void;
}

export function useWorktreeLaunchStop(
  projectId: string,
  worktreeId: string,
): WorktreeLaunchStop {
  const key = `${projectId}/${worktreeId}`;
  const { launchScriptKey, isLaunchStopping } = useScriptsStore(
    useShallow((state) => {
      const runs = state.runs[key];
      if (!runs) return { launchScriptKey: null, isLaunchStopping: false };
      for (const [scriptKey, run] of Object.entries(runs)) {
        if (run.lifecycle === 'launch' && isScriptRunActive(run.status)) {
          return {
            launchScriptKey: scriptKey,
            isLaunchStopping: run.status === 'stopping',
          };
        }
      }
      return { launchScriptKey: null, isLaunchStopping: false };
    }),
  );
  const stopLaunch = useCallback(
    (event: MouseEvent<HTMLButtonElement>): void => {
      event.stopPropagation();
      if (!launchScriptKey || isLaunchStopping) return;
      stopWorktreeScript(projectId, worktreeId, launchScriptKey);
    },
    [launchScriptKey, isLaunchStopping, projectId, worktreeId],
  );
  return { launchScriptKey, isLaunchStopping, stopLaunch };
}
