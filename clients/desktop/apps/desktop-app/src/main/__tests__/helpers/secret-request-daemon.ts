import { createCanopyDispatcher } from '@canopy/core-runtime';
import {
  AGENT_SECRET_HOST_GRANT,
  CORE_AGENT_SECRET_INSTRUCTION_DEFINITIONS as instructions,
} from '@canopy/protocol/canopy-core';
import { createAgentSecretBroker } from '../../../../../core-daemon/src/agent-secret-requests';
import type { AgentSecretCall } from '../../canopy-runtime/daemon-agent-secret-route';

const broker = createAgentSecretBroker();
const dispatcher = createCanopyDispatcher({
  profile: 'core+worker',
  definitions: { queries: {}, instructions, streams: {} },
  handlers: { queries: {}, instructions: broker.handlers, streams: {} },
});
export const host: {
  online: boolean;
  afterDispatch?: (operation: AgentSecretCall['operation']) => Promise<void>;
  leaseId: string;
  /** The daemon applies this operation once, then its reply is lost. */
  loseReply?: AgentSecretCall['operation'];
} = { online: true, leaseId: 'launch' };

/** Main's lease ends (a daemon restart or a reconnect) and a new one serves. */
export function replaceLease(): void {
  broker.leaseEnded(host.leaseId);
  host.leaseId = `${host.leaseId}-next`;
}

export async function sendAgentSecretCall(
  call: AgentSecretCall,
): Promise<unknown> {
  if (!host.online) throw new Error('unavailable');
  const reply = await dispatcher.instruction(call.operation, call.params, {
    caller: {
      interfaceKind: 'desktop',
      authorityId: 'authority',
      principalId: 'desktop',
      clientInstanceId: 'host',
      dispatchTagPrincipal: 'local-desktop',
      grants: [AGENT_SECRET_HOST_GRANT],
    },
    lease: { leaseId: host.leaseId },
    metadata: {},
  });
  await host.afterDispatch?.(call.operation);
  if (host.loseReply === call.operation) {
    host.loseReply = undefined;
    throw new Error('unavailable');
  }
  return reply;
}
