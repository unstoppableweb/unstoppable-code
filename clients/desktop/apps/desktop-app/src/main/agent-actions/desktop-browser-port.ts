import type { AgentBrowserPort } from '@canopy/agent-actions';
import type { CanopyInjectedToolRuntime } from '../canopy-tools/core';
import { dispatchWorktreeAction } from '../canopy-tools/worktree-actions';

export const desktopBrowserPort: AgentBrowserPort<CanopyInjectedToolRuntime> = {
  dispatch: async (action, call) => {
    const runtime = call.host.worktreeActionRuntime;
    if (!runtime) {
      return {
        text: 'DispatchAction is only available for worktree chats.',
        isError: true,
      };
    }
    return dispatchWorktreeAction({ action }, runtime);
  },
};
