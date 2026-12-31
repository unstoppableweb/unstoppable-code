import type { AgentActionCall } from '../surface/family';

export type AgentInventorySyncState = {
  enabled: boolean;
  allowIncoming: boolean;
  signedIn: boolean;
  syncing: boolean;
  pausedReason: 'allow_incoming_off' | null;
  deleteStatus: 'idle' | 'pending' | 'failed';
};

export type AgentInventorySyncWriteResult = {
  changed: boolean;
  stateAtCommit: AgentInventorySyncState;
};

export interface AgentInventorySyncPort<H> {
  getState(call: AgentActionCall<H>): Promise<AgentInventorySyncState>;
  setEnabled(
    request: { enabled: boolean },
    call: AgentActionCall<H>,
  ): Promise<AgentInventorySyncWriteResult>;
}
