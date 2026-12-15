import { clearChatInstallSlot } from '../../install-slot';
import { workspacePortState } from './port-state';

export function resetWorkspacePortForTests(): void {
  clearChatInstallSlot(workspacePortState);
}
