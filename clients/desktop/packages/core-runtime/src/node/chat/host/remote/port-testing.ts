import { clearChatInstallSlot } from '../../install-slot';
import { remotePortState } from './port-state';

export function resetRemotePortForTests(): void {
  clearChatInstallSlot(remotePortState);
}
