import { clearChatInstallSlot } from '../../install-slot';
import { queuePortState } from './port-state';

export function resetQueuePortForTests(): void {
  clearChatInstallSlot(queuePortState);
}
