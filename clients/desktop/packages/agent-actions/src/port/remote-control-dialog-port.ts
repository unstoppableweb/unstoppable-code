import type { AgentActionCall } from '../surface/family';

export type AgentRemoteControlDialogOpenResult =
  | { status: 'opened' }
  | { status: 'unavailable' };

export interface AgentRemoteControlDialogPort<H> {
  open(call: AgentActionCall<H>): Promise<AgentRemoteControlDialogOpenResult>;
  close(call: AgentActionCall<H>): Promise<void>;
}
