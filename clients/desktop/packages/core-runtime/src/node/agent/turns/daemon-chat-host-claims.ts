import {
  WORKER_AGENT_RUN_INSTRUCTION_DEFINITIONS,
  WORKER_AGENT_TURN_CONTROL_INSTRUCTION_DEFINITIONS,
} from '@canopy/protocol/canopy-core';

import type { OperationServicePort } from '../../operations/service';
import { CORE_CHAT_TURN_RUN_KIND } from './core-chat-turn-runs';
import { CORE_AGENT_SUBAGENT_RUN_KIND } from './core-subagent-runs';

/*
 * CAN-6995: one claimant per operation kind. When the compiled ownership rows
 * hand chats to core-daemon, its chat host claims the turn and subagent runs
 * (`core.chat.turn`, `core.agent.subagent`) and their worker children
 * (`worker.agent.turn.run`, `.subagent.run`, `.turn.control`, `.turn.steer`
 * under `core.delegation`) on the shared operation ledger. Another process
 * claiming any of them on that ledger is refused as a double claim, which
 * leaves the chat host without a turn worker. These are the kinds a client
 * of that ledger must leave to the daemon.
 */
export const DAEMON_CHAT_HOST_CLAIMED_KINDS: ReadonlySet<string> = new Set([
  CORE_CHAT_TURN_RUN_KIND,
  CORE_AGENT_SUBAGENT_RUN_KIND,
  ...Object.keys(WORKER_AGENT_RUN_INSTRUCTION_DEFINITIONS),
  ...Object.keys(WORKER_AGENT_TURN_CONTROL_INSTRUCTION_DEFINITIONS),
]);

/**
 * The operation service as a process that leaves chat turns to the daemon
 * chat host sees it: its domain registrations drop every kind in
 * {@link DAEMON_CHAT_HOST_CLAIMED_KINDS}, and a domain left with none is not
 * registered. Everything else reaches the service unchanged.
 */
export function withoutDaemonChatHostClaims(
  operations: OperationServicePort,
): OperationServicePort {
  return new Proxy(operations, {
    get(target, property) {
      if (property === 'registerDomain')
        return (
          domain: Parameters<OperationServicePort['registerDomain']>[0],
        ) => {
          const kinds = domain.kinds.filter(
            (kind) => !DAEMON_CHAT_HOST_CLAIMED_KINDS.has(kind),
          );
          if (kinds.length === 0) return;
          target.registerDomain({ ...domain, kinds });
        };
      const value: unknown = Reflect.get(target, property, target);
      if (typeof value !== 'function') return value;
      // Bound to the service, so its methods keep their own `this`.
      const bound: unknown = value.bind(target);
      return bound;
    },
  });
}
