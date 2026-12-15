import { emptyChatInstallSlot, type ChatInstallSlot } from '../../install-slot';
import type { QueuePort } from './port';

export const queuePortState: ChatInstallSlot<QueuePort> =
  emptyChatInstallSlot<QueuePort>();
