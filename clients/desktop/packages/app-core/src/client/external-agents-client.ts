import type {
  ExternalAgentAccessUpdate,
  ExternalAgentConnectionDetail,
  ExternalAgentPendingAction,
  ExternalAgentsOverview,
  ExternalAgentDesktopList,
  ExternalAgentComputerConnectOutcome,
  ExternalAgentComputerList,
  ExternalAgentComputerRemoval,
} from '@canopy/protocol/external-agents';

export type ExternalAgentsFailure =
  | 'not_found'
  | 'conflict'
  | 'expired'
  | 'invalid_policy'
  | 'unavailable';

export type ExternalAgentsResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: ExternalAgentsFailure };

export interface ExternalAgentsClient {
  getOverview(): Promise<ExternalAgentsResult<ExternalAgentsOverview>>;
  getConnection(
    connectionId: string,
  ): Promise<ExternalAgentsResult<ExternalAgentConnectionDetail>>;
  updateAccess(
    connectionId: string,
    update: ExternalAgentAccessUpdate,
  ): Promise<ExternalAgentsResult<ExternalAgentConnectionDetail>>;
  pause(
    connectionId: string,
    revision: number,
  ): Promise<ExternalAgentsResult<ExternalAgentConnectionDetail>>;
  resume(
    connectionId: string,
    revision: number,
  ): Promise<ExternalAgentsResult<ExternalAgentConnectionDetail>>;
  remove(connectionId: string): Promise<ExternalAgentsResult<null>>;
  getPendingAction(
    pendingActionId: string,
  ): Promise<ExternalAgentsResult<ExternalAgentPendingAction>>;
  decidePendingAction(
    pendingActionId: string,
    decision: 'confirm' | 'decline',
  ): Promise<ExternalAgentsResult<ExternalAgentPendingAction>>;
  getWaitingCount(): Promise<ExternalAgentsResult<number>>;
  listDesktops(): Promise<ExternalAgentsResult<ExternalAgentDesktopList>>;
  readonly computers?: ExternalAgentComputersClient;
}

export interface ExternalAgentComputersClient {
  list(): Promise<ExternalAgentsResult<ExternalAgentComputerList>>;
  connect(
    deviceId: string,
    onCode: (code: string) => void,
    signal: AbortSignal,
  ): Promise<ExternalAgentsResult<ExternalAgentComputerConnectOutcome>>;
  remove(
    remoteId: string,
  ): Promise<ExternalAgentsResult<ExternalAgentComputerRemoval>>;
}
