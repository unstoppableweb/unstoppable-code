import { clearChatInstallSlot } from '../../install-slot';
import { chatHostDiagnosticsPortState } from './port-state';

export function resetChatHostDiagnosticsPortForTests(): void {
  clearChatInstallSlot(chatHostDiagnosticsPortState);
}
