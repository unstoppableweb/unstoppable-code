import { emptyChatInstallSlot, type ChatInstallSlot } from '../../install-slot';
import type { MessagingPort } from './port';

export const messagingPortState: ChatInstallSlot<MessagingPort> =
  emptyChatInstallSlot<MessagingPort>();
