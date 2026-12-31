import {
  setChatTabsRequiredDurabilityObserver,
  setChatTabsWriteObserver,
} from '../lib/chat-tabs';
import {
  createChatTabsAuxiliaryProjectionObserver,
  type ChatTabsAuxiliaryProjectionSteps,
} from '../lib/chat-tabs-auxiliary-projection';

export interface CoreChatProjectionHost {
  touchTargetAfterCommit(projectId: string, worktreeId: string): Promise<void>;
  steps: ChatTabsAuxiliaryProjectionSteps;
}

export interface CoreChatProjections {
  uninstall(): void;
}

let installed = false;

export function installCoreChatProjections(
  host: CoreChatProjectionHost,
): CoreChatProjections {
  if (installed) {
    throw new Error('Core chat projections are already installed.');
  }
  installed = true;

  setChatTabsRequiredDurabilityObserver(async (projectId, worktreeId) => {
    await host.touchTargetAfterCommit(projectId, worktreeId);
  });
  setChatTabsWriteObserver(
    createChatTabsAuxiliaryProjectionObserver(host.steps),
  );

  let active = true;
  return {
    uninstall(): void {
      if (!active) return;
      active = false;
      setChatTabsWriteObserver(null);
      setChatTabsRequiredDurabilityObserver(null);
      installed = false;
    },
  };
}
