import { emptyChatInstallSlot, type ChatInstallSlot } from '../../install-slot';
import type { ChatHostDiagnosticsPort } from './port';

export const chatHostDiagnosticsPortState: ChatInstallSlot<ChatHostDiagnosticsPort> =
  emptyChatInstallSlot<ChatHostDiagnosticsPort>();
