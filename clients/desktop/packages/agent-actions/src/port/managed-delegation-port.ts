import type {
  CORE_MANAGED_DELEGATION_INSTRUCTION_DEFINITIONS,
  CORE_MANAGED_DELEGATION_QUERY_DEFINITIONS,
} from '@canopy/protocol/canopy-core';
import type {
  AgentDelegationResult,
  AgentDelegationSpawnRequest,
  GetDelegateOutputRequest,
  MessageDelegateRequest,
  RequestSteeringRequest,
} from '@canopy/protocol/delegation';
import type { z } from 'zod';
import type { AgentActionCall } from '../surface/family';

type Queries = typeof CORE_MANAGED_DELEGATION_QUERY_DEFINITIONS;
type Instructions = typeof CORE_MANAGED_DELEGATION_INSTRUCTION_DEFINITIONS;

export type AgentDelegationSnapshotValue = z.output<
  Queries['core.managedDelegation.get']['result']
>;

export type AgentDelegateOutputValue = z.output<
  Queries['core.managedDelegation.output.read']['result']
>;

export type AgentDelegationModelsValue = z.output<
  Queries['core.managedDelegation.models.list']['result']
>;

export type AgentDelegationMessageReceipt = z.output<
  Instructions['core.managedDelegation.message']['result']
>;

export interface AgentDelegationListPage {
  readonly delegations: readonly AgentDelegationSnapshotValue[];
  readonly nextCursor?: string;
}

export interface AgentManagedDelegationPort<H> {
  spawn(
    call: AgentActionCall<H>,
    request: AgentDelegationSpawnRequest,
    key: string,
  ): Promise<AgentDelegationResult<AgentDelegationSnapshotValue>>;
  output(
    call: AgentActionCall<H>,
    request: GetDelegateOutputRequest,
  ): Promise<AgentDelegationResult<AgentDelegateOutputValue>>;
  inspect(
    call: AgentActionCall<H>,
    delegationId: string,
  ): Promise<AgentDelegationResult<AgentDelegationSnapshotValue>>;
  list(
    call: AgentActionCall<H>,
    filter: { readonly underDelegationId?: string; readonly cursor?: string },
  ): Promise<AgentDelegationResult<AgentDelegationListPage>>;
  models(
    call: AgentActionCall<H>,
  ): Promise<AgentDelegationResult<AgentDelegationModelsValue>>;
  stop(
    call: AgentActionCall<H>,
    delegationId: string,
    key: string,
  ): Promise<AgentDelegationResult<{ readonly accepted: boolean }>>;
  message(
    call: AgentActionCall<H>,
    request: MessageDelegateRequest,
    key: string,
  ): Promise<AgentDelegationResult<AgentDelegationMessageReceipt>>;
  requestSteering(
    call: AgentActionCall<H>,
    request: RequestSteeringRequest,
    key: string,
  ): Promise<AgentDelegationResult<{ readonly requestId: string }>>;
}
