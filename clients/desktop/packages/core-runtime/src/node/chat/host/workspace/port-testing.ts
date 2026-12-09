import { workspacePortState } from './port-state';

export function resetWorkspacePortForTests(): void {
  workspacePortState.installed = undefined;
}
