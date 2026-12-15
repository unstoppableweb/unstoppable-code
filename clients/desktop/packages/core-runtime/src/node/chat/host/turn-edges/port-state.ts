import { emptyChatInstallSlot, type ChatInstallSlot } from '../../install-slot';
import type { TurnEdgesPort } from './port';

export const turnEdgesPortState: ChatInstallSlot<TurnEdgesPort> =
  emptyChatInstallSlot<TurnEdgesPort>();
