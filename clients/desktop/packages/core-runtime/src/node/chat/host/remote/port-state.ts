import { emptyChatInstallSlot, type ChatInstallSlot } from '../../install-slot';
import type { RemotePort } from './port';

export const remotePortState: ChatInstallSlot<RemotePort> =
  emptyChatInstallSlot<RemotePort>();
