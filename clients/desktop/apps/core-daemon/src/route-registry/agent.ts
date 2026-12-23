import { BROKERED_HELPER_INSTRUCTIONS } from '@canopy/protocol/canopy-core/worker/agent-brokered-helper';
import {
  CORE_APPROVAL_RULES_MUTATION_OPERATIONS,
  CORE_APPROVAL_RULES_OPERATIONS,
} from '@canopy/core-runtime/node/agent/approvals/daemon';
import {
  CORE_MANAGED_DELEGATION_CONTROL_EXTENSION_INSTRUCTION_DEFINITIONS,
  CORE_CODEX_SPEED_QUERIES,
  CORE_CODEX_SPEED_INSTRUCTIONS,
  CORE_AGENT_SECRET_OPERATIONS,
  CORE_CLAUDE_TERMINAL_QUERY_DEFINITIONS,
  CORE_CLAUDE_TERMINAL_INSTRUCTION_DEFINITIONS,
  CORE_MANAGED_DELEGATION_INSTRUCTION_DEFINITIONS,
  CORE_MANAGED_DELEGATION_QUERY_DEFINITIONS,
  CORE_MANAGED_DELEGATION_READ_QUERY_DEFINITIONS,
  CORE_MANAGED_DELEGATION_READ_STREAM_DEFINITIONS,
  WORKER_AGENT_SUBAGENT_CONTROL_INSTRUCTION_DEFINITIONS,
} from '@canopy/protocol/canopy-core';
import { daemonClaudeWorkerRuntime } from '../agent-claude-worker-runtime';
import { DAEMON_CLAUDE_WORKER_RUNNER_OPERATIONS } from '../agent-claude-worker-runner';
import { daemonCodexSeeds } from '../agent-codex-reconstruction-seeds';
import { daemonCommandSpools } from '../agent-command-spools';
import { CORE_AGENT_DEFERRED_TOOLS_OPERATIONS } from '../agent-deferred-tools';
import { CORE_AGENT_DEFINITIONS_OPERATIONS } from '../agent-definitions';
import { CORE_AGENT_PROCESS_PIDS_OPERATIONS } from '../agent-process-pids';
import { CORE_AGENT_SHARING_OPERATIONS } from '../agent-sharing';
import { daemonUsageLimitedChats } from '../agent-usage-limited-chats';
import { DAEMON_SIGN_IN_HOST_OPERATIONS } from '../sign-in-attempts';
import type { DaemonRouteRegistryDomain } from './types';

export const AGENT_ROUTE_REGISTRY: DaemonRouteRegistryDomain = {
  leaseBoundOperations: [
    'worker.agent.subagent.run',
    'worker.agent.turn.run',
    'worker.agent.turn.steer',
    'worker.agent.turn.control',
    'worker.agent.turn.events',
    ...Object.keys(BROKERED_HELPER_INSTRUCTIONS),
    ...CORE_AGENT_DEFINITIONS_OPERATIONS,
    ...CORE_AGENT_SHARING_OPERATIONS,
    ...CORE_AGENT_DEFERRED_TOOLS_OPERATIONS,
    ...CORE_AGENT_PROCESS_PIDS_OPERATIONS,
    ...Object.keys(CORE_CLAUDE_TERMINAL_QUERY_DEFINITIONS),
    ...Object.keys(CORE_CLAUDE_TERMINAL_INSTRUCTION_DEFINITIONS),
    // CAN-9909: the usage-limited chats registry, main's proven peer only.
    ...daemonUsageLimitedChats.operations,
    ...CORE_AGENT_SECRET_OPERATIONS,
    ...daemonCodexSeeds.operations,
    ...Object.keys(CORE_CODEX_SPEED_QUERIES),
    ...Object.keys(CORE_CODEX_SPEED_INSTRUCTIONS),
    ...daemonClaudeWorkerRuntime.operations,
    ...daemonCommandSpools.operations,
    // CAN-9909 B4 Batch 1: daemon Claude worker runner (owner-only, lease-bound).
    ...DAEMON_CLAUDE_WORKER_RUNNER_OPERATIONS,
    // CAN-9909: the sign-in host channel, owner-only under a live lease.
    ...DAEMON_SIGN_IN_HOST_OPERATIONS,
    // Includes CORE_APPROVAL_RULES_MUTATION_OPERATIONS.
    ...CORE_APPROVAL_RULES_OPERATIONS,
    // CAN-9909 / CAN-9911: managed delegation control & native subagent
    // interrupt are lease-bound to a proven desktop peer.
    ...Object.keys(CORE_MANAGED_DELEGATION_INSTRUCTION_DEFINITIONS),
    ...Object.keys(
      CORE_MANAGED_DELEGATION_CONTROL_EXTENSION_INSTRUCTION_DEFINITIONS,
    ),
    ...Object.keys(WORKER_AGENT_SUBAGENT_CONTROL_INSTRUCTION_DEFINITIONS),
    // CAN-3166 / CAN-9911: delegation reads and change streams require a live lease.
    ...Object.keys(CORE_MANAGED_DELEGATION_QUERY_DEFINITIONS),
    ...Object.keys(CORE_MANAGED_DELEGATION_READ_QUERY_DEFINITIONS),
    ...Object.keys(CORE_MANAGED_DELEGATION_READ_STREAM_DEFINITIONS),
  ],
  leaseBoundPrefixes: [
    // CAN-9909: Antigravity runtime install/control ops are lease-bound
    // to a proven desktop peer.
    'worker.agent.provider.antigravityRuntime.',
  ],
  sameKeyFencedOperations: [...CORE_APPROVAL_RULES_MUTATION_OPERATIONS],
};
