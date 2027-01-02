import {
  WORKER_AGENT_RUN_INSTRUCTION_DEFINITIONS,
  WORKER_AGENT_TURN_CONTROL_INSTRUCTION_DEFINITIONS,
} from '@canopy/protocol/canopy-core';

import type { OperationServicePort } from '../../operations/service';
import { CORE_CHAT_TURN_RUN_KIND } from './core-chat-turn-runs';
import { CORE_AGENT_SUBAGENT_RUN_KIND } from './core-subagent-runs';

export const DAEMON_CHAT_HOST_CLAIMED_KINDS: ReadonlySet<string> = new Set([
  CORE_CHAT_TURN_RUN_KIND,
  CORE_AGENT_SUBAGENT_RUN_KIND,
  ...Object.keys(WORKER_AGENT_RUN_INSTRUCTION_DEFINITIONS),
  ...Object.keys(WORKER_AGENT_TURN_CONTROL_INSTRUCTION_DEFINITIONS),
]);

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
      const bound: unknown = value.bind(target);
      return bound;
    },
  });
}
