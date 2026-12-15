import { emptyChatInstallSlot, type ChatInstallSlot } from '../../install-slot';
import type { ChatHostDiagnosticsPort } from './port';

/** The one installed diagnostics port, shared by the port and its test-only reset. */
export const chatHostDiagnosticsPortState: ChatInstallSlot<ChatHostDiagnosticsPort> =
  emptyChatInstallSlot<ChatHostDiagnosticsPort>();
