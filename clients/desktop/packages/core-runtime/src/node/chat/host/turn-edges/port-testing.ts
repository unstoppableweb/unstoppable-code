import { clearChatInstallSlot } from '../../install-slot';
import { turnEdgesPortState } from './port-state';

export function resetTurnEdgesPortForTests(): void {
  clearChatInstallSlot(turnEdgesPortState);
}
