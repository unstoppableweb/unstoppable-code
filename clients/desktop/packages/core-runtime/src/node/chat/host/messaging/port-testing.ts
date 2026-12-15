import { clearChatInstallSlot } from '../../install-slot';
import { messagingPortState } from './port-state';

export function resetMessagingPortForTests(): void {
  clearChatInstallSlot(messagingPortState);
}
