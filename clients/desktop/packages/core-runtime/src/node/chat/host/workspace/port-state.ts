import { emptyChatInstallSlot, type ChatInstallSlot } from '../../install-slot';
import type { WorkspacePort } from './port';

export const workspacePortState: ChatInstallSlot<WorkspacePort> =
  emptyChatInstallSlot<WorkspacePort>();
